/**
 * 2026-10-13 운영 장애 회귀 테스트: 분석 실행기가 슬롯 2개를 모두 "사용 중"으로 본 채
 * 3시간 동안 한 건도 claim 하지 않았다. 두 job 모두 결과를 DB 에 저장한 뒤(`analysis.queue.completed`)
 * `analysis.job.completed` 를 남기지 못했다 — commit 뒤 await 가 settle 되지 않아 슬롯이 묶였다.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

const workDirectory = mkdtempSync(join(tmpdir(), "blank-recall-runner-slot-leak-test-"));
process.env.UPLOADS_DIR = join(workDirectory, "uploads");
// 구조화 로그를 파일로도 받아 거기서 읽는다. stdout 을 가로채면 그 사이에 나간 테스트 러너의
// 결과 보고까지 삼켜서, 오래 기다리는 테스트에서는 앞 테스트의 결과가 사라진다.
const logPath = join(workDirectory, "app.jsonl");
process.env.OBSERVABILITY_LOG_PATH = logPath;
process.env.ANALYSIS_LOG = "0";
process.env.PRODUCT_METRICS_DISABLED = "1";

import { dbRun, getDb } from "../lib/db/client";
import { resetAnalysisGateForTests } from "../lib/analysis/gate";
import {
  claimNextAnalysisJob,
  completeAnalysisJob,
  createAnalysisJob,
  getAnalysisJobById,
  type AnalysisJob,
  type AnalysisJobInput,
} from "../lib/analysis/jobs";
import {
  AnalysisJobRunner,
  abandonClaimedAnalysisJob,
  resetAnalysisJobRunnerForTests,
  runClaimedAnalysisJob,
} from "../lib/analysis/jobRunner";

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

after(() => {
  rmSync(workDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env = { ...originalEnv };
  process.env.ANALYSIS_PROVIDER = "litellm";
  process.env.LITELLM_BASE_URL = "http://litellm:4000";
  process.env.LITELLM_MASTER_KEY = "test-key";
  process.env.ANALYSIS_RETRY_BASE_MS = "1";
  resetAnalysisGateForTests();
  resetAnalysisJobRunnerForTests();
  await (await getDb()).exec(
    "DELETE FROM analysis_jobs; DELETE FROM analysis_daily_usage; DELETE FROM guest_trials;",
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetAnalysisJobRunnerForTests();
});

function textInput(): AnalysisJobInput {
  return {
    source: {
      type: "upload",
      files: [],
      text: "광합성은 빛에너지를 화학에너지로 바꾼다.",
      filename: "note.txt",
    },
    level: 1,
    sessionId: "s1",
    materialId: "m1",
    guestTrial: null,
    memberUserId: "u1",
    sourceKind: "text",
  };
}

async function enqueueAndClaim(id: string): Promise<AnalysisJob> {
  // 분석이 성공하면 같은 트랜잭션에서 그 사용자의 자료를 만든다 — 사용자 행이 있어야 한다.
  const now = new Date().toISOString();
  await dbRun(
    `INSERT INTO users (id, display_name, created_at, updated_at, last_login_at)
     VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    [`u-${id}`, id, now, now, now],
  );
  await createAnalysisJob({ id, userId: `u-${id}`, kind: "structure", input: { ...textInput(), materialId: id } });
  const job = await claimNextAnalysisJob("slot-leak-runner");
  assert.ok(job?.claimToken);
  return job;
}

function fakeClaimedJob(id: string): AnalysisJob {
  const now = new Date().toISOString();
  return {
    id,
    userId: "fake-user",
    kind: "structure",
    status: "running",
    input: textInput(),
    partial: null,
    result: null,
    error: null,
    attempts: 1,
    claimedBy: "fake-runner",
    claimToken: "fake-token",
    availableAt: now,
    createdAt: now,
    startedAt: now,
    finishedAt: null,
  };
}

function installProxyReturningCurriculum() {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{
          finish_reason: "stop",
          message: {
              content: JSON.stringify({
                topics: [{
                  id: "topic-1",
                  title: "광합성",
                  question: "광합성 과정을 설명해 보세요.",
                  subtopics: [{
                    id: "subtopic-1",
                    title: "명반응",
                    points: [{ id: "point-1", text: "빛에너지로 ATP를 만든다" }],
                  }],
                }],
              }),
          },
        }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition was not met before timeout");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type LogRecord = Record<string, unknown>;

function readLogs(): LogRecord[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogRecord);
}

/** `action` 동안 남은 구조화 로그. 파일 쓰기는 비동기라 `until` 이 참이 될 때까지 기다린다. */
async function captureLogs(
  action: () => unknown,
  until: (records: LogRecord[]) => boolean = () => true,
): Promise<LogRecord[]> {
  const before = readLogs().length;
  await action();
  await waitFor(() => until(readLogs().slice(before)));
  await sleep(20);
  return readLogs().slice(before);
}

const hasEvent = (event: string) => (records: LogRecord[]) =>
  records.some((record) => record.event === event);

/**
 * 그 job 을 잡은 실행기의 로그만. 앞 테스트의 실행기는 멈추기 직전까지 snapshot 마다 알림을 쓰고, 파일 쓰기는
 * 비동기라 전체 테스트로 바쁠 때 그 줄이 다음 테스트의 창에 늦게 닿는다(2026-10-13 pre-push 에서 실제로 실패).
 */
const ofJob = (id: string) => (records: LogRecord[]) =>
  records.filter((record) => String(record.operation ?? "").includes(`:${id}:`));

test("commit 뒤 await 가 끝나지 않으면 실행은 예산 안에서는 슬롯을 계속 잡는다 (장애 재현)", async () => {
  installProxyReturningCurriculum();
  const job = await enqueueAndClaim("post-commit-pending");
  let releaseMetric: (recorded: boolean) => void = () => {};
  let settled = false;
  const run = runClaimedAnalysisJob(job, {
    postCommitTimeoutMs: 60_000,
    recordMetric: () => new Promise<boolean>((resolve) => { releaseMetric = resolve; }),
  }).then(() => { settled = true; });

  // 결과는 이미 공개됐는데 실행 promise 는 돌아오지 않는다 — 운영에서 본 모양 그대로다.
  await waitFor(async () => (await getAnalysisJobById(job.id))?.status === "done");
  await sleep(100);
  assert.equal(settled, false, "commit 뒤 await 가 멈추면 실행 promise 는 settle 되지 않는다");

  releaseMetric(true);
  await run;
});

test("commit 뒤 부가 작업이 예산을 넘기면 로그를 남기고 실행을 끝낸다", async () => {
  installProxyReturningCurriculum();
  const job = await enqueueAndClaim("post-commit-timeout");

  const records = await captureLogs(
    () =>
      runClaimedAnalysisJob(job, {
        postCommitTimeoutMs: 40,
        recordMetric: () => new Promise<boolean>(() => {}),
      }),
    hasEvent("analysis.job.post_commit_timeout"),
  );

  // 결과 저장은 영향받지 않는다 — 넘긴 것은 부가 작업뿐이다.
  assert.equal((await getAnalysisJobById(job.id))?.status, "done");
  const timeout = records.find((record) => record.event === "analysis.job.post_commit_timeout");
  assert.ok(timeout, "시간 초과를 알림 가능한 이벤트로 남긴다");
  assert.equal(timeout.level, "error");
  // 어느 단계에서 멈췄는지가 로그에 있다 — 장애 때는 이것을 가를 근거가 없었다.
  assert.equal(timeout.operation, "structure:product_metric");
  assert.equal(timeout.requestId, `job:${job.id}`);
  assert.equal(
    records.some((record) => record.event === "analysis.job.completed"),
    false,
    "끝나지 않은 실행을 완료로 기록하지 않는다",
  );
});

test("끝나지 않는 실행은 슬롯을 영구히 잡지 않는다 — 제한 시간 뒤 회수하고 다음 job 을 실행한다", async (context) => {
  const queue = [fakeClaimedJob("hung"), fakeClaimedJob("next")];
  const executed: string[] = [];
  const abandoned: string[] = [];
  let finishHung: () => void = () => {};
  const runner = new AnalysisJobRunner({
    concurrency: 1,
    pollMs: 10,
    slotTimeoutMs: 40,
    dependencies: {
      claim: async () => queue.shift() ?? null,
      execute: (job) => {
        executed.push(job.id);
        return job.id === "hung"
          ? new Promise<void>((resolve) => { finishHung = resolve; })
          : Promise.resolve();
      },
      abandon: async (job) => { abandoned.push(job.id); },
    },
  });
  context.after(() => runner.stop());

  const records = await captureLogs(async () => {
    runner.kick();
    await waitFor(() => executed.includes("next"), 1_000);
  }, hasEvent("analysis.runner.slot_reclaimed"));

  assert.deepEqual(abandoned, ["hung"], "회수한 job 은 DB 에서도 닫는다");
  const reclaimed = records.find((record) => record.event === "analysis.runner.slot_reclaimed");
  assert.ok(reclaimed);
  assert.equal(reclaimed.level, "error");
  assert.equal(reclaimed.requestId, "job:hung");

  // 멈췄던 실행이 뒤늦게 끝나도 이미 돌려준 슬롯을 한 번 더 돌려주지 않는다.
  await waitFor(() => runner.activeCount === 0);
  finishHung();
  await sleep(20);
  assert.equal(runner.activeCount, 0);
});

test("제때 끝난 job 은 회수 대상이 아니다", async (context) => {
  const queue = [fakeClaimedJob("quick")];
  const abandoned: string[] = [];
  let executed = 0;
  const runner = new AnalysisJobRunner({
    concurrency: 1,
    pollMs: 10,
    slotTimeoutMs: 40,
    dependencies: {
      claim: async () => queue.shift() ?? null,
      execute: async () => { executed += 1; },
      abandon: async (job) => { abandoned.push(job.id); },
    },
  });
  context.after(() => runner.stop());
  runner.kick();
  await waitFor(() => executed === 1);
  await sleep(100);
  assert.deepEqual(abandoned, []);
});

test("회수된 job 은 claim token 조건으로 실패 처리되고, 멈췄던 실행기의 결과는 버려진다", async () => {
  const job = await enqueueAndClaim("abandon-running");
  const records = await captureLogs(
    () => abandonClaimedAnalysisJob(job, 1_200_000),
    hasEvent("analysis.queue.failed"),
  );

  const failed = await getAnalysisJobById(job.id);
  assert.equal(failed?.status, "failed");
  assert.match(failed?.error ?? "", /제한 시간/);
  // 실패 갈래는 로그로 확인한다 — 원인별 집계와 알람이 읽는 값이 이 이벤트다.
  const terminal = records.find((record) => record.event === "analysis.queue.failed");
  assert.equal(terminal?.errorClass, "timeout");

  // 멈췄던 실행기가 뒤늦게 깨어나도 결과를 저장하지 못한다.
  assert.equal(await completeAnalysisJob(job.id, job.claimToken!, { topics: [] }), false);
  assert.equal((await getAnalysisJobById(job.id))?.status, "failed");
});

test("이미 끝난 job 은 회수돼도 상태가 바뀌지 않는다", async () => {
  const job = await enqueueAndClaim("abandon-done");
  assert.equal(await completeAnalysisJob(job.id, job.claimToken!, { topics: [] }), true);
  await abandonClaimedAnalysisJob(job, 1_200_000);
  assert.equal((await getAnalysisJobById(job.id))?.status, "done");
});

test("슬롯이 다 찼는데 DB 에 실행 중인 job 이 없고 대기가 쌓이면 정지를 알린다", async (context) => {
  const queue = [fakeClaimedJob("stuck")];
  const runner = new AnalysisJobRunner({
    concurrency: 1,
    pollMs: 5,
    snapshotMs: 10,
    stallAlertMs: 40,
    slotTimeoutMs: 60_000,
    dependencies: {
      claim: async () => queue.shift() ?? null,
      execute: () => new Promise<void>(() => {}),
      // 장애 때 snapshot 이 보인 값: runnerActive=concurrency, queueRunning=0, queueQueued 증가.
      snapshot: async () => ({ queued: 3, running: 0, outstanding: 3, oldestAgeMs: 90_000 }),
    },
  });
  context.after(() => runner.stop());

  const records = await captureLogs(async () => {
    runner.kick();
  }, hasEvent("analysis.runner.stalled"));

  const stalled = records.filter((record) => record.event === "analysis.runner.stalled");
  assert.ok(stalled.length >= 1, "정지를 알림 가능한 이벤트로 남긴다");
  assert.equal(stalled[0].level, "error");
  assert.equal(stalled[0].runnerActive, 1);
  assert.equal(stalled[0].runnerConcurrency, 1);
  assert.equal(stalled[0].queueRunning, 0);
  assert.equal(stalled[0].queueQueued, 3);
  assert.ok((stalled[0].durationMs as number) >= 40);
  // 어느 job 이 슬롯을 잡고 있는지 바로 찾을 수 있어야 한다.
  assert.match(String(stalled[0].operation), /^structure:stuck:\d+s$/);
});

test("슬롯 일부만 놓지 않아도 알린다 — 처리가 완전히 멈춘 것과는 이름을 가른다", async (context) => {
  // 2026-10-13 의 첫 4시간: 슬롯 2개 중 1개를 잃고 절반 용량으로 돌았다. 대기가 없던 시간도 있었다.
  const queue = [fakeClaimedJob("leaked")];
  const runner = new AnalysisJobRunner({
    concurrency: 2,
    pollMs: 5,
    snapshotMs: 10,
    stallAlertMs: 40,
    slotTimeoutMs: 60_000,
    dependencies: {
      claim: async () => queue.shift() ?? null,
      execute: () => new Promise<void>(() => {}),
      snapshot: async () => ({ queued: 0, running: 0, outstanding: 0, oldestAgeMs: 0 }),
    },
  });
  context.after(() => runner.stop());

  const records = await captureLogs(async () => {
    runner.kick();
  }, hasEvent("analysis.runner.slot_leaked"));

  const leaked = records.find((record) => record.event === "analysis.runner.slot_leaked");
  assert.ok(leaked);
  assert.equal(leaked.level, "error");
  assert.equal(leaked.runnerActive, 1);
  assert.equal(leaked.runnerConcurrency, 2);
  assert.equal(leaked.queueRunning, 0);
  assert.match(String(leaked.operation), /^structure:leaked:\d+s$/);
  assert.equal(hasEvent("analysis.runner.stalled")(ofJob("leaked")(records)), false);
});

test("슬롯 수만큼 DB 에 실행 중인 job 이 있으면 알리지 않는다", async (context) => {
  const queue = [fakeClaimedJob("busy")];
  const runner = new AnalysisJobRunner({
    concurrency: 1,
    pollMs: 5,
    snapshotMs: 10,
    stallAlertMs: 40,
    slotTimeoutMs: 60_000,
    dependencies: {
      claim: async () => queue.shift() ?? null,
      execute: () => new Promise<void>(() => {}),
      snapshot: async () => ({ queued: 3, running: 1, outstanding: 4, oldestAgeMs: 90_000 }),
    },
  });
  context.after(() => runner.stop());
  const records = await captureLogs(async () => {
    runner.kick();
    await sleep(200);
  });
  assert.equal(hasEvent("analysis.runner.stalled")(ofJob("busy")(records)), false);
  assert.equal(hasEvent("analysis.runner.slot_leaked")(ofJob("busy")(records)), false);
});

test("부가 작업 중인 job 이 snapshot 마다 바뀌는 바쁜 시간대는 알리지 않는다", async (context) => {
  // snapshot 은 늘 "슬롯 1 > DB 실행 중 0" 을 보지만, 슬롯을 잡은 job 은 계속 바뀐다(각 20ms).
  // 기준(1초)을 job 길이의 50배로 둔다 — 기계가 바빠 타이머가 밀려도 한 job 이 기준을 넘기지 않게.
  let claimed = 0;
  const runner = new AnalysisJobRunner({
    concurrency: 1,
    pollMs: 5,
    snapshotMs: 10,
    stallAlertMs: 1_000,
    slotTimeoutMs: 60_000,
    dependencies: {
      claim: async () => fakeClaimedJob(`turnover-${(claimed += 1)}`),
      execute: () => sleep(20),
      snapshot: async () => ({ queued: 2, running: 0, outstanding: 2, oldestAgeMs: 1_000 }),
    },
  });
  context.after(() => runner.stop());
  const records = await captureLogs(async () => {
    runner.kick();
    // 연속 관측 시간이 기준을 넘도록 돈다 — 그래야 "오래 잡힌 슬롯이 없다"가 알림을 막는 것을 본다.
    await sleep(1_400);
  });
  assert.ok(claimed >= 5, "슬롯이 계속 돌았다");
  assert.equal(hasEvent("analysis.runner.stalled")(records), false);
  assert.equal(hasEvent("analysis.runner.slot_leaked")(records), false);
});
