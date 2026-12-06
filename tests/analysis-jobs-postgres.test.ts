import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Pool, type PoolClient } from "pg";

const databaseUrl = process.env.ANALYSIS_POSTGRES_TEST_URL?.trim();
const skip = databaseUrl
  ? false
  : "ANALYSIS_POSTGRES_TEST_URL is not set; run the documented Docker PostgreSQL test";

if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
process.env.ANALYSIS_DAILY_LIMIT = "2000";
process.env.ANALYSIS_JOB_BACKLOG_MAX = "50";
process.env.PRODUCT_METRICS_DISABLED = "1";

import { getDb, resetDbForTests } from "../lib/db/client";
import {
  AnalysisQueueFullError,
  claimNextAnalysisJob,
  completeAnalysisJob,
  createAnalysisJob,
  failAnalysisJob,
  getAnalysisJobById,
  handBackAnalysisJob,
  recoverAnalysisJobs,
  renewAnalysisJobLeases,
  type AnalysisJobInput,
} from "../lib/analysis/jobs";

const pool = databaseUrl
  ? new Pool({ connectionString: databaseUrl, ssl: undefined, max: 12 })
  : null;

function input(): AnalysisJobInput {
  return {
    source: { type: "upload", files: [], text: "postgres concurrency", filename: "note.txt" },
    level: 1,
    sessionId: "pg-session",
    materialId: "pg-material",
    guestTrial: null,
    memberUserId: "pg-user",
    sourceKind: "text",
  };
}

async function rawInsert(client: PoolClient, id: string, userId: string, timestamp: string) {
  await client.query(
    `INSERT INTO analysis_jobs
       (id, user_id, kind, status, input_json, attempts, available_at, created_at)
     VALUES ($1, $2, 'structure', 'queued', $3, 0, $4, $4)`,
    [id, userId, JSON.stringify(input()), timestamp],
  );
}

async function rawClaim(client: PoolClient, runnerId: string, claimToken: string) {
  const now = new Date().toISOString();
  return client.query<{ id: string; claim_token: string }>(
    `WITH candidate AS (
       SELECT id
         FROM analysis_jobs
        WHERE status = 'queued' AND available_at <= $1
        ORDER BY available_at, created_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE analysis_jobs AS job
        SET status = 'running', started_at = $1, attempts = attempts + 1,
            claimed_by = $2, claim_token = $3
       FROM candidate
      WHERE job.id = candidate.id AND job.status = 'queued'
      RETURNING job.id, job.claim_token`,
    [now, runnerId, claimToken],
  );
}

beforeEach(async () => {
  if (!databaseUrl) return;
  const db = await getDb();
  assert.equal(db.backend, "pg");
  await db.exec("DELETE FROM analysis_jobs; DELETE FROM analysis_daily_usage;");
  process.env.ANALYSIS_JOB_BACKLOG_MAX = "50";
});

after(async () => {
  if (!databaseUrl) return;
  await resetDbForTests();
  await pool?.end();
});

test("durable queue and grading migrations install PostgreSQL columns/indexes", { skip }, async () => {
  const migration = await pool!.query<{ version: string }>(
    "SELECT version FROM schema_migrations WHERE version = '006_durable_analysis_queue'",
  );
  assert.equal(migration.rows[0]?.version, "006_durable_analysis_queue");
  const gradingMigration = await pool!.query<{ version: string }>(
    "SELECT version FROM schema_migrations WHERE version = '010_durable_grading'",
  );
  assert.equal(gradingMigration.rows[0]?.version, "010_durable_grading");
  const retryMigration = await pool!.query<{ version: string }>(
    "SELECT version FROM schema_migrations WHERE version = '011_grading_retry_idempotency'",
  );
  assert.equal(retryMigration.rows[0]?.version, "011_grading_retry_idempotency");
  const retryTable = await pool!.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_name = 'grading_retry_requests'",
  );
  assert.equal(retryTable.rows[0]?.table_name, "grading_retry_requests");
  const columns = await pool!.query<{ column_name: string; is_nullable: string }>(
    `SELECT column_name, is_nullable
       FROM information_schema.columns
      WHERE table_name = 'analysis_jobs'
        AND column_name IN ('claimed_by', 'claim_token', 'available_at')
      ORDER BY column_name`,
  );
  assert.deepEqual(columns.rows, [
    { column_name: "available_at", is_nullable: "NO" },
    { column_name: "claim_token", is_nullable: "YES" },
    { column_name: "claimed_by", is_nullable: "YES" },
  ]);
  const indexes = await pool!.query<{ indexname: string }>(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'analysis_jobs'",
  );
  const names = new Set(indexes.rows.map((row) => row.indexname));
  assert.ok(names.has("analysis_jobs_claim_fifo_idx"));
  assert.ok(names.has("analysis_jobs_user_status_idx"));
  assert.ok(names.has("analysis_jobs_user_structure_active_unique"));
  assert.ok(names.has("analysis_jobs_kind_claim_fifo_idx"));

  await pool!.query(
    `INSERT INTO analysis_jobs
       (id, user_id, kind, status, input_json, attempts, created_at)
     VALUES ('legacy-insert', 'legacy-user', 'structure', 'queued', $1, 0, $2)`,
    [JSON.stringify(input()), new Date().toISOString()],
  );
  const legacy = await pool!.query<{ available_at: string }>(
    "SELECT available_at FROM analysis_jobs WHERE id = 'legacy-insert'",
  );
  assert.equal(legacy.rows[0]?.available_at, "1970-01-01T00:00:00.000Z");
});

test("different PostgreSQL connections never claim the same job", { skip }, async () => {
  const timestamp = new Date("2026-08-27T00:00:00.000Z").toISOString();
  const setup = await pool!.connect();
  await rawInsert(setup, "claim-one", "claim-user-one", timestamp);
  await rawInsert(setup, "claim-two", "claim-user-two", timestamp);
  setup.release();

  const first = await pool!.connect();
  const second = await pool!.connect();
  try {
    const [a, b] = await Promise.all([
      rawClaim(first, "runner-a", "token-a"),
      rawClaim(second, "runner-b", "token-b"),
    ]);
    assert.equal(a.rowCount, 1);
    assert.equal(b.rowCount, 1);
    assert.notEqual(a.rows[0].id, b.rows[0].id);
    assert.deepEqual(new Set([a.rows[0].id, b.rows[0].id]), new Set(["claim-one", "claim-two"]));
  } finally {
    first.release();
    second.release();
  }
});

test("FOR UPDATE SKIP LOCKED skips a candidate locked by another connection", { skip }, async () => {
  const timestamp = new Date("2026-08-27T00:00:00.000Z").toISOString();
  const setup = await pool!.connect();
  await rawInsert(setup, "a-locked", "locked-user", timestamp);
  await rawInsert(setup, "b-free", "free-user", timestamp);
  setup.release();

  const locker = await pool!.connect();
  const claimant = await pool!.connect();
  try {
    await locker.query("BEGIN");
    const locked = await locker.query(
      "SELECT id FROM analysis_jobs WHERE id = 'a-locked' FOR UPDATE",
    );
    assert.equal(locked.rowCount, 1);
    const claimed = await rawClaim(claimant, "runner-free", "token-free");
    assert.equal(claimed.rows[0]?.id, "b-free");
    await locker.query("ROLLBACK");
  } finally {
    locker.release();
    claimant.release();
  }
});

test("partial unique index rejects concurrent active submissions for one user", { skip }, async () => {
  const timestamp = new Date().toISOString();
  const first = await pool!.connect();
  const second = await pool!.connect();
  try {
    await first.query("BEGIN");
    await rawInsert(first, "unique-first", "same-user", timestamp);
    // 경쟁 삽입은 첫 트랜잭션이 COMMIT 되는 순간 거절된다. 그 거절이 아래 COMMIT을
    // 기다리는 사이에 먼저 도착하면 처리기가 없어 unhandledRejection으로 테스트가
    // 죽는다(CI 우연 실패 2026-09-16). 약속을 만들자마자 결과를 받아 두는 형태로 바꾼다.
    const competing = rawInsert(second, "unique-second", "same-user", timestamp).then(
      () => null,
      (error: unknown) => error,
    );
    await first.query("COMMIT");
    const rejection = (await competing) as { code?: string; constraint?: string } | null;
    assert.ok(rejection, "경쟁 삽입이 거절되지 않았다");
    assert.equal(rejection.code, "23505");
    assert.equal(rejection.constraint, "analysis_jobs_user_structure_active_unique");
  } finally {
    first.release();
    second.release();
  }
});

test("queue control row makes concurrent strict backlog admission stay at the cap", { skip }, async () => {
  process.env.ANALYSIS_JOB_BACKLOG_MAX = "3";
  const settled = await Promise.allSettled(
    Array.from({ length: 12 }, (_, index) =>
      createAnalysisJob({
        id: `cap-${index}`,
        userId: `cap-user-${index}`,
        kind: "structure",
        input: input(),
      }),
    ),
  );
  assert.equal(settled.filter((result) => result.status === "fulfilled").length, 3);
  assert.ok(
    settled
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .every((result) => result.reason instanceof AnalysisQueueFullError),
  );
  const count = await pool!.query<{ n: string }>(
    "SELECT COUNT(*) AS n FROM analysis_jobs WHERE status IN ('queued', 'running')",
  );
  assert.equal(Number(count.rows[0].n), 3);
});

test("stale claim token terminal updates are rejected on PostgreSQL", { skip }, async () => {
  await createAnalysisJob({
    id: "pg-fence",
    userId: "pg-fence-user",
    kind: "structure",
    input: input(),
  });
  const oldClaim = await claimNextAnalysisJob("runner-old");
  assert.ok(oldClaim?.claimToken);
  await recoverAnalysisJobs();
  const currentClaim = await claimNextAnalysisJob("runner-current");
  assert.ok(currentClaim?.claimToken);
  assert.notEqual(currentClaim.claimToken, oldClaim.claimToken);
  assert.equal(await completeAnalysisJob("pg-fence", oldClaim.claimToken!, { stale: true }), false);
  assert.equal(await failAnalysisJob("pg-fence", oldClaim.claimToken!, "stale"), false);
  assert.equal((await getAnalysisJobById("pg-fence"))?.status, "running");
  assert.equal(await completeAnalysisJob("pg-fence", currentClaim.claimToken!, { fresh: true }), true);
});

test("임대·자리 범위 복구·서버 전체 상한·반납이 PostgreSQL 매개변수 타입으로도 돈다", { skip }, async () => {
  const past = new Date(Date.now() - 300_000);
  for (const [index, id] of ["pg-lease-own", "pg-lease-other", "pg-lease-next"].entries()) {
    await createAnalysisJob({ id, userId: `${id}-user`, kind: "structure", input: input(), now: new Date(past.getTime() + index) });
  }
  const own = await claimNextAnalysisJob("app_blue/old", new Date(), null, { leaseMs: 60_000, maxRunning: 6 });
  const other = await claimNextAnalysisJob("app_green/live", new Date(), null, { leaseMs: 60_000, maxRunning: 6 });
  assert.equal(own?.id, "pg-lease-own");
  assert.equal(other?.id, "pg-lease-other");
  assert.equal(await claimNextAnalysisJob("app_green/live", new Date(), null, { maxRunning: 2 }), null);
  assert.equal(await renewAnalysisJobLeases([other!.claimToken!]), 1);

  const recovery = await recoverAnalysisJobs(new Date(), "app_blue/");
  assert.deepEqual(recovery.requeuedJobs.map((job) => job.id), ["pg-lease-own"]);
  assert.equal((await recoverAnalysisJobs(new Date(), null)).requeued, 0);
  assert.equal(await handBackAnalysisJob(other!.id, other!.claimToken!), true);
  assert.equal((await getAnalysisJobById("pg-lease-other"))?.attempts, 0);
});
