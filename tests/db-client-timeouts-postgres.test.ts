import assert from "node:assert/strict";
import { createServer, connect, type Server, type Socket } from "node:net";
import { after, before, test } from "node:test";

const databaseUrl = process.env.ANALYSIS_POSTGRES_TEST_URL?.trim();
const skip = databaseUrl
  ? false
  : "ANALYSIS_POSTGRES_TEST_URL is not set; run the documented Docker PostgreSQL test";

import { getDb, resetDbForTests, type Db } from "../lib/db/client";

/**
 * 응답이 오지 않는 연결에서 pg 풀이 어떻게 되는지 (2026-10-13 실행기 정지 장애 후속).
 *
 * statement_timeout은 서버가 쿼리를 끊는 장치라 서버가 답을 못 하면 동작하지 않는다.
 * 그 자리를 클라이언트 쪽 query_timeout이 막는데, pg는 타임아웃이 난 쿼리를 커넥션에
 * 「실행 중」으로 남겨 둔다 — 그 커넥션이 풀로 돌아가면 다음 사용자의 쿼리가 전부 그 뒤에
 * 줄을 서서 타임아웃으로 끝난다. 풀을 1개로 두면 그 일이 반드시 드러난다.
 *
 * 「답이 안 오는 연결」은 앱과 Postgres 사이에 TCP 중계를 세우고, 열려 있는 연결의 전달만
 * 멈춰서 만든다(소켓은 닫지 않는다 — 닫으면 pg가 바로 알아챈다). PGlite로는 못 본다.
 */

const QUERY_TIMEOUT_MS = 1000;

type Relay = { url: string; blackhole(): void; close(): Promise<void> };

async function startRelay(target: string): Promise<Relay> {
  const upstreamUrl = new URL(target);
  const pairs = new Set<[Socket, Socket]>();
  const server: Server = createServer((client) => {
    const upstream = connect(Number(upstreamUrl.port || 5432), upstreamUrl.hostname);
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    client.pipe(upstream);
    upstream.pipe(client);
    const drop = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("close", drop).on("error", drop);
    upstream.on("close", drop).on("error", drop);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("relay did not bind a TCP port");
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    // 지금 열려 있는 연결만 양방향으로 버린다. 이후에 새로 맺는 연결은 정상이다.
    blackhole() {
      for (const [client, upstream] of pairs) {
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.resume();
        upstream.resume();
      }
    },
    async close() {
      for (const [client, upstream] of pairs) {
        client.destroy();
        upstream.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let relay: Relay | null = null;
let db: Db;

async function backendPid(): Promise<number> {
  const row = await db.one<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  assert.ok(row);
  return row.pid;
}

before(async () => {
  if (!databaseUrl) return;
  relay = await startRelay(databaseUrl);
  process.env.DATABASE_URL = relay.url;
  process.env.DATABASE_POOL_MAX = "1";
  process.env.DATABASE_QUERY_TIMEOUT_MS = String(QUERY_TIMEOUT_MS);
  await resetDbForTests();
  db = await getDb();
  assert.equal(db.backend, "pg");
});

after(async () => {
  await resetDbForTests();
  await relay?.close();
});

test("답이 없는 연결의 쿼리는 query_timeout으로 끝나고, 그 커넥션은 다시 쓰이지 않는다", { skip }, async () => {
  const before = await backendPid();
  relay!.blackhole();

  const started = Date.now();
  await assert.rejects(db.one("SELECT 1 AS n"), /Query read timeout/);
  const waited = Date.now() - started;
  assert.ok(waited >= QUERY_TIMEOUT_MS - 50 && waited < QUERY_TIMEOUT_MS * 2, `waited ${waited}ms`);

  assert.notEqual(await backendPid(), before);
});

test("트랜잭션 도중 멈춘 커넥션은 풀로 돌아가지 않는다", { skip }, async () => {
  const before = await backendPid();

  const started = Date.now();
  await assert.rejects(
    db.withTransaction(async (tx) => {
      assert.deepEqual(await tx.one("SELECT 1 AS n"), { n: 1 });
      relay!.blackhole();
      await tx.one("SELECT 2 AS n");
    }),
    /Query read timeout/,
  );
  // 멈춘 쿼리 뒤에 ROLLBACK을 줄 세워 한 번 더 기다리지 않는다.
  const waited = Date.now() - started;
  assert.ok(waited < QUERY_TIMEOUT_MS * 2, `waited ${waited}ms`);

  // 풀이 1개라, 멈춘 커넥션이 돌아갔다면 이 쿼리도 그 뒤에 줄을 서서 타임아웃이 난다.
  assert.notEqual(await backendPid(), before);
});

test("타임아웃을 삼키고 다른 오류로 끝난 트랜잭션도 멈춘 커넥션을 돌려보내지 않는다", { skip }, async () => {
  const before = await backendPid();

  await assert.rejects(
    db.withTransaction(async (tx) => {
      relay!.blackhole();
      await tx.one("SELECT 1 AS n").catch(() => undefined);
      throw new Error("caller gave up");
    }),
    /caller gave up/,
  );

  assert.notEqual(await backendPid(), before);
});

test("SQL 오류로 롤백된 트랜잭션의 커넥션은 버리지 않고 다시 쓴다", { skip }, async () => {
  const before = await backendPid();

  await assert.rejects(
    db.withTransaction(async (tx) => {
      await tx.one("SELECT 1 / 0 AS n");
    }),
    /division by zero/,
  );

  assert.equal(await backendPid(), before);
});

test("여러 문장 exec(마이그레이션)은 합계가 query_timeout을 넘어도 끝까지 돈다", { skip }, async () => {
  const sleeps = "SELECT pg_sleep(0.6); SELECT pg_sleep(0.6);";

  const started = Date.now();
  await db.exec(sleeps);
  assert.ok(Date.now() - started > QUERY_TIMEOUT_MS);

  const startedInTx = Date.now();
  await db.withTransaction(async (tx) => {
    await tx.exec(sleeps);
  });
  assert.ok(Date.now() - startedInTx > QUERY_TIMEOUT_MS);

  // 문장 하나는 여전히 제한에 걸린다.
  await assert.rejects(db.one("SELECT pg_sleep(1.6)"), /Query read timeout/);
  assert.deepEqual(await db.one("SELECT 1 AS n"), { n: 1 });
});
