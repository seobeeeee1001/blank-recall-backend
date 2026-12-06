/**
 * 분석 job 임대(무중단 배포 2단계, 2026-11-17). 기동할 때 running 을 전부 되돌리던 방식은 앱 두 개가 겹치면
 * 살아 있는 쪽의 job 을 빼앗는다. 이제는 같은 자리의 이전 프로세스가 남긴 job 과 임대가 지난 job 만 되돌리고,
 * 살아 있는 실행기는 임대를 계속 늘린다. 서버 전체 동시 실행 상한은 임대가 살아 있는 running job 으로 센다.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const workDirectory = mkdtempSync(join(tmpdir(), "blank-recall-job-lease-test-"));
process.env.UPLOADS_DIR = join(workDirectory, "uploads");
process.env.ANALYSIS_LOG = "0";
process.env.PRODUCT_METRICS_DISABLED = "1";

import { dbOne, dbRun, getDb } from "../lib/db/client";
import {
  MAX_JOB_ATTEMPTS,
  claimNextAnalysisJob,
  createAnalysisJob,
  getAnalysisJobById,
  handBackAnalysisJob,
  recoverAnalysisJobs,
  renewAnalysisJobLeases,
  type AnalysisJob,
  type AnalysisJobInput,
} from "../lib/analysis/jobs";
import { AnalysisJobRunner, resetAnalysisJobRunnerForTests } from "../lib/analysis/jobRunner";

after(() => {
  rmSync(workDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  resetAnalysisJobRunnerForTests();
  await (await getDb()).exec("DELETE FROM analysis_jobs");
});

const input: AnalysisJobInput = {
  source: { type: "upload", files: [], text: "t", filename: "t.txt" },
  level: 1,
  sessionId: null,
  materialId: null,
  guestTrial: null,
  memberUserId: null,
  sourceKind: "text",
  credits: 1,
};

// 과거 시각으로 claim 하는 테스트가 있어 그보다 앞서 넣는다(넣은 순서는 FIFO 로 유지된다).
let enqueued = 0;
async function enqueue(id: string) {
  enqueued += 1;
  await createAnalysisJob({ id, userId: `u-${id}`, kind: "structure", input, now: new Date(Date.UTC(2026, 0, 1, 0, 0, enqueued)) });
}

async function claimAs(runnerId: string, now = new Date(), leaseMs = 60_000): Promise<AnalysisJob> {
  const job = await claimNextAnalysisJob(runnerId, now, null, { leaseMs });
  assert.ok(job);
  return job;
}

async function leaseOf(id: string): Promise<string | null> {
  return (await dbOne<{ lease_until: string | null }>("SELECT lease_until FROM analysis_jobs WHERE id = ?", [id]))
    ?.lease_until ?? null;
}

async function until(predicate: () => Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) assert.fail("condition was not met before timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("claim 은 임대 기한을 적고, 연장은 자기 토큰의 running job 만 늘린다", async () => {
  await enqueue("a");
  await enqueue("b");
  const now = new Date("2026-11-17T00:00:00.000Z");
  const a = await claimAs("slot-a/1", now, 60_000);
  const b = await claimAs("slot-a/1", now, 60_000);
  assert.equal(await leaseOf("a"), "2026-11-17T00:01:00.000Z");

  const later = new Date("2026-11-17T00:00:30.000Z");
  assert.equal(await renewAnalysisJobLeases([a.claimToken!], later, 60_000), 1);
  assert.equal(await leaseOf("a"), "2026-11-17T00:01:30.000Z");
  assert.equal(await leaseOf("b"), "2026-11-17T00:01:00.000Z");

  // 반납한 job 은 임대도 지워져서, 옛 토큰으로 늘려도 바뀌지 않는다.
  assert.equal(await handBackAnalysisJob(b.id, b.claimToken!), true);
  assert.equal(await leaseOf("b"), null);
  assert.equal(await renewAnalysisJobLeases([b.claimToken!], later, 60_000), 0);
});

test("기동 복구는 같은 자리의 job 과 임대가 지난 job 만 되돌리고, 다른 자리에서 살아 있는 job 은 두다", async () => {
  for (const id of ["own", "other-live", "other-expired", "legacy"]) await enqueue(id);
  const now = new Date();
  await claimAs("app_blue/old-process", now);
  await claimAs("app_green/live", now);
  await claimAs("app_green/frozen", new Date(now.getTime() - 120_000));
  await claimAs("legacy-runner", now);
  // 2단계 이전 코드가 잡은 행에는 임대가 없다.
  await dbRun("UPDATE analysis_jobs SET lease_until = NULL WHERE id = 'legacy'");

  const recovery = await recoverAnalysisJobs(now, "app_blue/");
  assert.deepEqual(recovery.requeuedJobs.map((job) => job.id).sort(), ["legacy", "other-expired", "own"]);
  assert.equal((await getAnalysisJobById("other-live"))?.status, "running");
  assert.equal((await getAnalysisJobById("other-live"))?.claimedBy, "app_green/live");
});

test("자리 이름의 _ 는 LIKE 와일드카드처럼 다른 자리를 잡지 않는다", async () => {
  await enqueue("x");
  await claimAs("appXblue/1");
  const recovery = await recoverAnalysisJobs(new Date(), "app_blue/");
  assert.equal(recovery.requeued, 0);
});

test("주기 정리는 임대가 지난 job 만 되돌리고, 시도를 다 쓴 job 은 lease 사유로 실패 처리한다", async () => {
  await enqueue("live");
  await enqueue("expired");
  await enqueue("exhausted");
  const now = new Date();
  await claimAs("slot-a/1", now);
  await claimAs("slot-b/1", new Date(now.getTime() - 120_000));
  await claimAs("slot-b/1", new Date(now.getTime() - 120_000));
  await dbRun("UPDATE analysis_jobs SET attempts = ? WHERE id = 'exhausted'", [MAX_JOB_ATTEMPTS]);

  const recovery = await recoverAnalysisJobs(now, null);
  assert.deepEqual(recovery.requeuedJobs.map((job) => job.id), ["expired"]);
  assert.deepEqual(recovery.failed.map((job) => job.id), ["exhausted"]);
  assert.equal((await getAnalysisJobById("live"))?.status, "running");
  const detail = await dbOne<{ error_class: string; error_detail: string }>(
    "SELECT error_class, error_detail FROM analysis_jobs WHERE id = 'exhausted'",
  );
  assert.equal(detail?.error_class, "server_restart");
  assert.match(detail?.error_detail ?? "", /^\[lease\]/);
});

test("서버 전체 동시 실행 상한은 임대가 살아 있는 running job 만 센다", async () => {
  for (const id of ["held", "next", "third"]) await enqueue(id);
  const now = new Date();
  await claimAs("slot-old/1", now);
  assert.equal(await claimNextAnalysisJob("slot-new/1", now, null, { maxRunning: 1 }), null);

  // 옛 실행기의 임대가 지나면 더는 자리를 차지하지 않는다.
  const later = new Date(now.getTime() + 61_000);
  assert.equal((await claimNextAnalysisJob("slot-new/1", later, null, { maxRunning: 1 }))?.id, "next");
  // 상한을 걸지 않으면(직접 호출) 예전처럼 가져간다.
  assert.equal((await claimNextAnalysisJob("slot-new/1", later))?.id, "third");
});

test("두 실행기가 겹쳐도 살아 있는 쪽의 job 은 빼앗기지 않고, 멈춘 쪽의 job 은 임대가 지나면 넘어간다", async (context) => {
  await enqueue("shared");
  let releaseA!: () => void;
  const blockedA = new Promise<void>((resolve) => { releaseA = resolve; });
  const runA = new AnalysisJobRunner({
    concurrency: 1, pollMs: 10_000, leaseMs: 300, runnerId: "slot-a/1",
    dependencies: { execute: () => blockedA, snapshot: async () => undefined },
  });
  const executedByB: string[] = [];
  const runB = new AnalysisJobRunner({
    concurrency: 1, pollMs: 50, leaseMs: 300, runnerId: "slot-b/1",
    dependencies: { execute: async (job) => { executedByB.push(job.id); }, snapshot: async () => undefined },
  });
  context.after(() => { releaseA(); runA.stop(); runB.stop(); });

  runA.kick();
  await until(async () => runA.activeCount === 1);
  const tokenA = (await getAnalysisJobById("shared"))?.claimToken;
  // B 가 기동 복구(자기 자리만)를 하고 임대 정리를 여러 번 돌 시간 동안 A 는 임대를 늘린다.
  assert.equal((await recoverAnalysisJobs(new Date(), "slot-b/")).requeued, 0);
  runB.kick();
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal((await getAnalysisJobById("shared"))?.claimToken, tokenA);
  assert.equal(executedByB.length, 0);

  // A 가 멈추면(임대 연장도 멈춤) 임대가 지난 뒤 B 의 주기 정리가 되돌리고 B 가 가져간다.
  runA.stop();
  await until(async () => executedByB.includes("shared"));
});

test("종료 대기 중에는 임대를 계속 늘려서, 대기가 임대보다 길어도 다른 실행기가 가져가지 않는다", async (context) => {
  await enqueue("draining");
  const executedByB: string[] = [];
  const runA = new AnalysisJobRunner({
    concurrency: 1, pollMs: 10_000, leaseMs: 300, runnerId: "slot-a/1",
    dependencies: { execute: () => new Promise(() => {}), snapshot: async () => undefined },
  });
  const runB = new AnalysisJobRunner({
    concurrency: 1, pollMs: 50, leaseMs: 300, runnerId: "slot-b/1",
    dependencies: { execute: async (job) => { executedByB.push(job.id); }, snapshot: async () => undefined },
  });
  context.after(() => { runA.stop(); runB.stop(); });

  runA.kick();
  await until(async () => runA.activeCount === 1);
  runB.kick();
  const result = await runA.shutdown(900);
  assert.equal(result.handedBack, 1);
  // 대기 900ms 동안(임대 300ms 의 세 배) B 는 가져가지 못했고, 반납한 뒤에 가져간다.
  await until(async () => executedByB.includes("draining"));
  assert.equal(executedByB.length, 1);
});
