/**
 * SQLite → Postgres 데이터 이관 (SCRUM-324 · 329).
 *
 *   DATABASE_PATH=/data/blank-recall.sqlite DATABASE_URL=postgres://… \
 *     npx tsx scripts/sqlite/migrate-to-postgres.mts [--dry] [--allow-pglite]
 *
 * - 멱등: 대상의 모든 테이블을 TRUNCATE … CASCADE 한 뒤 다시 채운다(몇 번 연습해도 됨).
 * - FK 순서대로 테이블을 옮기고, folders(자기참조)는 부모 먼저.
 * - 검증: 테이블별 행 수 + id 집합 해시(있는 테이블만)가 원본과 같아야 성공. 하나라도 다르면
 *   트랜잭션을 롤백하고 실패 종료.
 * - 안전장치: 대상이 pglite(로컬)이면 `--allow-pglite` 없이는 안 돈다 — 운영 URL을 빠뜨린 채
 *   "성공"으로 착각하는 것을 막는다.
 *
 * 절차·롤백은 docs/design/scaling-plan.md §5.4, 런북은 operations.md(이 레포에 없음).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { getDb, type DbExecutor } from "../../lib/db/client";

/** FK 부모 → 자식 순서. 001_initial.sql과 같은 집합이어야 한다. */
const TABLES = [
  "users",
  "oauth_accounts",
  "learner_profiles",
  "analysis_daily_usage",
  "analysis_jobs",
  "folders",
  "materials",
  "guest_trials",
  "review_sessions",
  "review_topic_results",
  "review_point_results",
  "material_excluded_points",
  "exams",
  "flashcard_sessions",
  "flashcard_results",
  "study_attempts",
  "hint_events",
  "product_metric_subjects",
  "product_metric_sessions",
  "product_metric_events",
  "product_metric_cohort_snapshots",
] as const;

const BATCH = 500;
const dryRun = process.argv.includes("--dry");
const allowPglite = process.argv.includes("--allow-pglite");

const sqlitePath = process.env.DATABASE_PATH?.trim();
if (!sqlitePath || !existsSync(sqlitePath)) {
  console.error(`DATABASE_PATH가 없거나 파일이 없습니다: ${sqlitePath ?? "(미설정)"}`);
  process.exit(1);
}
const source = new DatabaseSync(sqlitePath, { readOnly: true });
const target = await getDb();
if (target.backend !== "pg" && !allowPglite) {
  console.error("대상이 pglite입니다. 운영 이관은 DATABASE_URL이 필요합니다. 리허설이면 --allow-pglite.");
  process.exit(1);
}

type Row = Record<string, unknown>;

function sqliteColumns(table: string): string[] {
  const rows = source.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.map((r) => r.name);
}
function sqliteHasTable(table: string): boolean {
  const row = source
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { n: number };
  return row.n > 0;
}
async function pgColumns(tx: DbExecutor, table: string): Promise<string[]> {
  const rows = await tx.many<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position",
    [table],
  );
  return rows.map((r) => r.column_name);
}

/** id 집합 해시. id 컬럼이 없는 테이블은 null. */
function idHashSqlite(table: string, cols: string[]): string | null {
  if (!cols.includes("id")) return null;
  const rows = source.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[];
  return createHash("sha256").update(rows.map((r) => String(r.id)).join("\n")).digest("hex");
}
async function idHashPg(tx: DbExecutor, table: string, cols: string[]): Promise<string | null> {
  if (!cols.includes("id")) return null;
  const rows = await tx.many<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`);
  return createHash("sha256").update(rows.map((r) => String(r.id)).join("\n")).digest("hex");
}

/** folders는 자기참조라 부모가 먼저 들어가야 한다. 깊이 순으로 정렬. */
function orderFolders(rows: Row[]): Row[] {
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const depth = new Map<string, number>();
  const depthOf = (id: string, guard = 0): number => {
    if (depth.has(id)) return depth.get(id)!;
    const row = byId.get(id);
    const parent = row?.parent_id ? String(row.parent_id) : null;
    const d = parent && byId.has(parent) && guard < 1000 ? depthOf(parent, guard + 1) + 1 : 0;
    depth.set(id, d);
    return d;
  };
  return [...rows].sort((a, b) => depthOf(String(a.id)) - depthOf(String(b.id)));
}

const started = performance.now();
const plan: { table: string; rows: number; columns: string[]; missingInPg: string[] }[] = [];

await target.withTransaction(async (tx) => {
  // 계획 + 검사
  for (const table of TABLES) {
    if (!sqliteHasTable(table)) {
      plan.push({ table, rows: 0, columns: [], missingInPg: [] });
      continue;
    }
    const sCols = sqliteColumns(table);
    const pCols = await pgColumns(tx, table);
    const columns = sCols.filter((c) => pCols.includes(c));
    const missingInPg = sCols.filter((c) => !pCols.includes(c));
    const rows = (source.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    plan.push({ table, rows, columns, missingInPg });
  }
  console.log(`원본 ${sqlitePath} → 대상 ${target.backend}`);
  for (const p of plan) {
    console.log(
      `  ${p.table.padEnd(32)} ${String(p.rows).padStart(7)}행${p.missingInPg.length ? `  ⚠ PG에 없는 컬럼: ${p.missingInPg.join(", ")}` : ""}`,
    );
  }
  if (dryRun) {
    console.log("--dry 이므로 여기서 멈춥니다.");
    throw new DryRunStop();
  }

  // 비우고 채우기 (자식→부모 순으로 비워도 CASCADE라 순서 무관)
  await tx.exec(`TRUNCATE ${[...TABLES].reverse().join(", ")} CASCADE`);
  for (const p of plan) {
    if (p.rows === 0) continue;
    let rows = source.prepare(`SELECT ${p.columns.join(", ")} FROM ${p.table}`).all() as Row[];
    if (p.table === "folders") rows = orderFolders(rows);
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      const values: unknown[] = [];
      const tuples = chunk.map((row) => {
        const marks = p.columns.map(() => "?");
        for (const c of p.columns) values.push(row[c] ?? null);
        return `(${marks.join(", ")})`;
      });
      await tx.run(
        `INSERT INTO ${p.table} (${p.columns.join(", ")}) VALUES ${tuples.join(", ")}`,
        values,
      );
    }
    process.stdout.write(`  ✓ ${p.table} ${rows.length}행\n`);
  }

  // 검증
  const problems: string[] = [];
  for (const p of plan) {
    const pgCount = (await tx.one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${p.table}`))?.n ?? 0;
    if (pgCount !== p.rows) problems.push(`${p.table}: 행 수 원본 ${p.rows} ≠ 대상 ${pgCount}`);
    if (p.rows > 0) {
      const a = idHashSqlite(p.table, p.columns);
      const b = await idHashPg(tx, p.table, p.columns);
      if (a !== b) problems.push(`${p.table}: id 집합 해시 불일치`);
    }
  }
  if (problems.length > 0) {
    console.error("검증 실패 — 롤백합니다:");
    for (const line of problems) console.error(`  ✗ ${line}`);
    throw new Error("verification failed");
  }
}).catch((error) => {
  if (error instanceof DryRunStop) return;
  throw error;
});

const total = plan.reduce((sum, p) => sum + p.rows, 0);
console.log(
  dryRun
    ? `대상 ${total}행 (미실행)`
    : `완료: ${total}행 이관·검증, ${((performance.now() - started) / 1000).toFixed(1)}초`,
);
source.close();
await target.close();

class DryRunStop extends Error {}
