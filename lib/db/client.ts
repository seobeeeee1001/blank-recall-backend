/**
 * DB 어댑터 (SCRUM-324 · 325). SQLite(node:sqlite, 동기)에서 Postgres(비동기)로 옮기며
 * 모든 DB 접근이 지나는 문을 하나로 만든다.
 *
 * - `DATABASE_URL`이 있으면 `pg` Pool(운영 RDS), 없으면 pglite(WASM Postgres — 테스트는
 *   메모리, 로컬은 `PGLITE_DATA_DIR` 파일). 둘 다 같은 SQL 문법이라 "운영에서만 터지는
 *   차이"가 거의 없다.
 * - 자리표시자는 코드에 있는 `?`를 그대로 두고 여기서 `$1, $2 …`로 바꾼다. 192개 문장을
 *   손으로 안 고치기 위해서다. 문자열 리터럴 안의 `?`는 건드리지 않는다.
 * - 트랜잭션은 `withTransaction(fn)`. 풀에서는 BEGIN과 COMMIT이 **같은 커넥션**이어야
 *   하므로 커넥션 하나를 잡아 fn 동안 고정하고, AsyncLocalStorage로 그 안의 모든 호출이
 *   같은 커넥션을 쓰게 한다. 중첩 호출은 바깥 트랜잭션에 합류한다(SQLite 시절엔 중첩이
 *   없었지만 비동기가 되면 우연히 생길 수 있다).
 *
 * 설계 배경: docs/design/scaling-plan.md §5.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, types as pgTypes, type PoolClient, type PoolConfig, type QueryConfig } from "pg";
import type { PGlite } from "@electric-sql/pglite";
import { logError, logEvent } from "../observability/logger";
import { databaseConnectionOptions } from "./ssl";

export type Row = Record<string, unknown>;

/** 한 커넥션(또는 풀) 위에서 SQL을 실행하는 최소 인터페이스. */
export interface DbExecutor {
  /** 여러 행. */
  many<T = Row>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** 첫 행 또는 null. */
  one<T = Row>(sql: string, params?: readonly unknown[]): Promise<T | null>;
  /** INSERT/UPDATE/DELETE. 영향받은 행 수. */
  run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>;
  /** 여러 문장을 한 번에(마이그레이션). 자리표시자 없음. */
  exec(sql: string): Promise<void>;
}

export interface Db extends DbExecutor {
  withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly backend: "pg" | "pglite";
}

// --- ? → $n 변환 ---

const translated = new Map<string, string>();

/**
 * `?`를 `$1, $2 …`로. 작은따옴표 문자열 안('' 이스케이프 포함)과 `--` 주석 안은 건너뛴다.
 * 이미 `$n`을 쓰는 문장은 그대로.
 */
export function translatePlaceholders(sql: string): string {
  const cached = translated.get(sql);
  if (cached) return cached;
  let out = "";
  let n = 0;
  let inString = false;
  let inLineComment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (inLineComment) {
      out += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out += "'";
          i += 1;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      inLineComment = true;
      out += ch;
      continue;
    }
    if (ch === "?") {
      n += 1;
      out += `$${n}`;
      continue;
    }
    out += ch;
  }
  translated.set(sql, out);
  return out;
}

/** SQLite 시절 값 호환: boolean은 0/1 INTEGER 컬럼에 들어가므로 숫자로. undefined는 null로. */
function normalizeParams(params: readonly unknown[] | undefined): unknown[] {
  if (!params) return [];
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    return value;
  });
}

// --- 백엔드 ---

type Queryable = {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null; affectedRows?: number }>;
};

function executorOver(q: Queryable, execRaw: (sql: string) => Promise<void>): DbExecutor {
  return {
    async many<T>(sql: string, params?: readonly unknown[]) {
      const res = await q.query(translatePlaceholders(sql), normalizeParams(params));
      return res.rows as T[];
    },
    async one<T>(sql: string, params?: readonly unknown[]) {
      const res = await q.query(translatePlaceholders(sql), normalizeParams(params));
      return (res.rows[0] as T | undefined) ?? null;
    },
    async run(sql: string, params?: readonly unknown[]) {
      const res = await q.query(translatePlaceholders(sql), normalizeParams(params));
      return { changes: res.rowCount ?? res.affectedRows ?? 0 };
    },
    exec: execRaw,
  };
}

const txStorage = new AsyncLocalStorage<DbExecutor>();

function currentTx(): DbExecutor | undefined {
  return txStorage.getStore();
}

/** 트랜잭션 안이면 그 커넥션으로, 아니면 기본 실행기로 위임하는 실행기. */
function delegating(base: () => DbExecutor): DbExecutor {
  return {
    many: (sql, params) => (currentTx() ?? base()).many(sql, params),
    one: (sql, params) => (currentTx() ?? base()).one(sql, params),
    run: (sql, params) => (currentTx() ?? base()).run(sql, params),
    exec: (sql) => (currentTx() ?? base()).exec(sql),
  };
}

// COUNT(*)·SUM은 int8, AVG는 numeric — pg는 기본이 문자열이다. SQLite 시절 코드는 숫자를
// 기대하므로 숫자로 받는다(우리 수치는 2^53 안). pglite도 같은 규칙으로 맞춘다.
const INT8_OID = 20;
const NUMERIC_OID = 1700;
pgTypes.setTypeParser(INT8_OID, (value) => Number(value));
pgTypes.setTypeParser(NUMERIC_OID, (value) => Number(value));

const STATEMENT_TIMEOUT_MS = 15_000;
const DEFAULT_QUERY_TIMEOUT_MS = 20_000;
// 여러 문장 exec은 statement_timeout이 **문장마다** 따로 걸려(PG 13+) 합계에 상한이 없다.
// 마이그레이션이 합계 20초를 넘는다고 끊기면 안 되므로 exec만 넉넉히 둔다.
const EXEC_QUERY_TIMEOUT_MS = 10 * 60_000;
const KEEPALIVE_INITIAL_DELAY_MS = 10_000;
const ROLLBACK_TIMEOUT_MS = 5_000;

function queryTimeoutMs(env: Record<string, string | undefined>): number {
  const value = Number(env.DATABASE_QUERY_TIMEOUT_MS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_QUERY_TIMEOUT_MS;
}

/**
 * 타임아웃이 셋인 이유 — 각자 다른 멈춤을 막는다.
 * - `connectionTimeoutMillis`: 풀에서 자리를 못 얻거나 새 연결이 안 맺어질 때.
 * - `statement_timeout`: 서버가 오래 도는 쿼리를 스스로 끊는다. 서버가 답을 못 하면 무력하다.
 * - `query_timeout`: 보낸 쿼리에 답이 안 올 때(장애 조치, 조용히 끊긴 연결) 클라이언트가
 *   기다리기를 그만둔다. 서버가 먼저 끊고 그 오류가 도착할 여유를 두려고 더 길게 잡는다.
 * keepAlive는 상대가 사라진 소켓을 OS가 알아채게 한다(10초 무응답 뒤 1초 간격 10회 —
 * libuv 고정값). query_timeout이 긴 exec에서 죽은 연결을 잡는 것은 이쪽이다.
 */
export function pgPoolOptions(
  connectionString: string,
  env: Record<string, string | undefined> = process.env,
): PoolConfig {
  return {
    ...databaseConnectionOptions(connectionString, env.DATABASE_SSL_CA_BASE64),
    max: Number(env.DATABASE_POOL_MAX ?? 10),
    connectionTimeoutMillis: 5000,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: queryTimeoutMs(env),
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
  };
}

/** pg가 query_timeout에서 던지는 오류. 코드가 없어 문구로 가린다(lib/client.js). */
function isQueryReadTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "Query read timeout";
}

function pgDb(connectionString: string): Db {
  const options = pgPoolOptions(connectionString);
  const pool = new Pool(options);
  // 정상 커넥션의 ROLLBACK은 즉시 끝난다. 호출부가 타임아웃을 삼킨 경우에만 이만큼 기다린다.
  const rollbackTimeoutMs = Math.min(options.query_timeout ?? DEFAULT_QUERY_TIMEOUT_MS, ROLLBACK_TIMEOUT_MS);
  pool.on("error", (error) => {
    logError("dependency.pool.error", error, { dependency: "postgres" });
  });
  // pg는 쿼리별 query_timeout을 읽지만(lib/client.js) @types/pg의 QueryConfig에는 빠져 있다.
  const timed = (text: string, query_timeout: number) => ({ text, query_timeout }) as QueryConfig;
  const execRaw = (q: Pool | PoolClient) => async (sql: string) => {
    await q.query(timed(sql, EXEC_QUERY_TIMEOUT_MS));
  };
  const base = executorOver(pool, execRaw(pool));
  const del = delegating(() => base);

  return {
    backend: "pg",
    ...del,
    async withTransaction(fn) {
      const outer = currentTx();
      if (outer) return fn(outer);
      const client: PoolClient = await pool.connect();
      const tx = executorOver(client, execRaw(client));
      // pg는 query_timeout이 난 쿼리를 커넥션에 「실행 중」으로 남긴다. 그대로 풀에 돌려주면
      // 다음 사용자의 쿼리가 전부 그 뒤에 줄을 서서 타임아웃으로 끝나므로, 상태를 알 수 없는
      // 커넥션은 release(true)로 닫아 버린다(서버는 끊긴 세션의 트랜잭션을 롤백한다).
      let discard = false;
      try {
        await client.query("BEGIN");
        const result = await txStorage.run(tx, () => fn(tx));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        if (isQueryReadTimeout(error)) {
          // ROLLBACK도 멈춘 쿼리 뒤에 줄만 선다 — 기다리지 않는다.
          discard = true;
        } else {
          try {
            await client.query(timed("ROLLBACK", rollbackTimeoutMs));
          } catch {
            // 롤백이 안 되면 커넥션이 죽었거나 멈춘 것이다 — 원래 오류를 우선한다.
            discard = true;
          }
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    async close() {
      await pool.end();
    },
  };
}

/** `loadDataDir`는 메모리 DB 를 빈 상태가 아니라 떠 둔 데이터 디렉터리에서 띄운다(./pgliteSnapshot). */
async function pgliteDb(dataDir: string | undefined, loadDataDir?: Blob): Promise<{ db: Db; lite: PGlite }> {
  const { PGlite } = await import("@electric-sql/pglite");
  const parsers = { [INT8_OID]: (value: string) => Number(value), [NUMERIC_OID]: (value: string) => Number(value) };
  const lite: PGlite = dataDir
    ? await PGlite.create(dataDir, { parsers })
    : await PGlite.create({ parsers, loadDataDir });
  const base = executorOver(
    {
      query: (sql, params) => lite.query(sql, params),
    },
    async (sql) => {
      await lite.exec(sql);
    },
  );
  const del = delegating(() => base);
  // pglite는 커넥션이 하나라 트랜잭션이 직렬화돼야 한다. 동시에 두 트랜잭션이 BEGIN을
  // 치면 섞이므로 잠금 하나로 줄 세운다(테스트·로컬용이라 충분).
  let queue: Promise<unknown> = Promise.resolve();

  const db: Db = {
    backend: "pglite",
    ...del,
    async withTransaction(fn) {
      const outer = currentTx();
      if (outer) return fn(outer);
      const run = async () => {
        return lite.transaction(async (t) => {
          const tx = executorOver(
            { query: (sql, params) => t.query(sql, params) },
            async (sql) => {
              await t.exec(sql);
            },
          );
          return txStorage.run(tx, () => fn(tx));
        });
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next as Promise<Awaited<ReturnType<typeof fn>>>;
    },
    async close() {
      await lite.close();
    },
  };
  return { db, lite };
}

// --- 싱글턴 ---

const DB_KEY = Symbol.for("blank-recall.db");
type DbGlobal = typeof globalThis & { [DB_KEY]?: Promise<Db> };

async function openDb(): Promise<Db> {
  const url = process.env.DATABASE_URL?.trim();
  // 테스트(node:test 자식 프로세스 = NODE_TEST_CONTEXT)는 메모리 pglite — 파일마다 빈 DB.
  const inMemory =
    process.env.NODE_ENV === "test" ||
    process.env.PGLITE_MEMORY === "1" ||
    Boolean(process.env.NODE_TEST_CONTEXT);
  if (url) return migrated(pgDb(url));
  if (inMemory) return memoryPgliteDb();
  return migrated((await pgliteDb(process.env.PGLITE_DATA_DIR?.trim() || "data/pglite")).db);
}

async function migrated(db: Db): Promise<Db> {
  const { runMigrations } = await import("./migrate");
  const applied = await runMigrations(db);
  if (applied.length > 0) {
    logEvent("info", "db.migrations.applied", { operation: applied.join(",") });
  }
  return db;
}

/**
 * 메모리 pglite(테스트). 마이그레이션까지 끝난 상태를 스냅샷으로 남겨 두고, 다음부터는 빈 DB
 * 대신 그걸 불러 띄운다 — 근거와 수치는 ./pgliteSnapshot.
 */
async function memoryPgliteDb(): Promise<Db> {
  const snapshots = await import("./pgliteSnapshot");
  const key = snapshots.snapshotKey();
  const saved = key ? snapshots.readSnapshot(key) : null;
  if (key && saved) {
    let loaded: Db | undefined;
    const exitCodeBefore = process.exitCode;
    try {
      loaded = (await pgliteDb(undefined, saved)).db;
      // 이력이 스냅샷에 들어 있어 적용할 것이 없다. 그래도 한 번 묻는다 — 키가 놓친 차이의 안전망.
      return await migrated(loaded);
    } catch {
      // 깨졌거나 맞지 않는 스냅샷이다. 버리고 아래에서 처음부터 띄운다.
      // pglite 는 초기화에 실패하면 던지면서 process.exitCode 도 1 로 바꿔 둔다 — 되돌리지 않으면
      // 아래에서 멀쩡히 띄워도 테스트 프로세스가 실패로 끝난다.
      process.exitCode = exitCodeBefore;
      snapshots.dropSnapshot(key);
      try {
        await loaded?.close();
      } catch {
        // 이미 닫혔으면 무시.
      }
    }
  }
  const { db, lite } = await pgliteDb(undefined);
  await migrated(db);
  if (key) await snapshots.writeSnapshot(key, () => lite.dumpDataDir("gzip"));
  return db;
}

/**
 * 프로세스에 하나. 첫 호출에서 연결하고 미적용 마이그레이션을 돌린다.
 * Next.js는 모듈을 여러 번 평가할 수 있어 globalThis에 붙인다.
 */
export function getDb(): Promise<Db> {
  const g = globalThis as DbGlobal;
  if (!g[DB_KEY]) {
    g[DB_KEY] = openDb().catch((error) => {
      delete g[DB_KEY];
      throw error;
    });
  }
  return g[DB_KEY];
}

/** 테스트 전용: 연결을 닫고 싱글턴을 버린다. 다음 getDb()는 새 pglite(빈 DB)를 만든다. */
export async function resetDbForTests(): Promise<void> {
  const g = globalThis as DbGlobal;
  const pending = g[DB_KEY];
  delete g[DB_KEY];
  if (pending) {
    try {
      await (await pending).close();
    } catch {
      // 이미 닫혔으면 무시.
    }
  }
}

// --- 편의 함수: 호출부가 getDb()를 매번 await 하지 않게 ---

export async function dbMany<T = Row>(sql: string, params?: readonly unknown[]): Promise<T[]> {
  return (await getDb()).many<T>(sql, params);
}
export async function dbOne<T = Row>(sql: string, params?: readonly unknown[]): Promise<T | null> {
  return (await getDb()).one<T>(sql, params);
}
export async function dbRun(sql: string, params?: readonly unknown[]): Promise<{ changes: number }> {
  return (await getDb()).run(sql, params);
}
export async function withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
  return (await getDb()).withTransaction(fn);
}
