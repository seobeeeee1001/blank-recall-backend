import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Pool } from "pg";

const databaseUrl = process.env.ANALYSIS_POSTGRES_TEST_URL?.trim();
const skip = databaseUrl ? false : "ANALYSIS_POSTGRES_TEST_URL is not set";
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
process.env.ANALYSIS_LOG = "0";
process.env.PRODUCT_METRICS_DISABLED = "1";
process.env.ANALYSIS_DAILY_LIMIT = "2000";
process.env.GRADE_JOB_BACKLOG_MAX = "100";
process.env.GRADE_USER_ACTIVE_MAX = "16";

import { dbOne, dbRun, getDb, resetDbForTests, withTransaction } from "../lib/db/client";
import { appendToReviewSession, createMaterialDraft, publishAnalyzedMaterialCurriculum, saveReviewSession } from "../lib/db/filesystem";
import { readDailyUsage } from "../lib/analysis/guard";
import {
  createGradingBatch,
  failGradeJob,
  commitStagedGradeJob,
  getGradingSessionForUser,
  GradingConflictError,
  GradingNotFoundError,
} from "../lib/analysis/gradingSessions";
import { claimNextAnalysisJob, stageAnalysisJobResult } from "../lib/analysis/jobs";
import type { Curriculum } from "../lib/analysis/types";
import type { TopicResult } from "../lib/ui/types";

const pool = databaseUrl ? new Pool({ connectionString: databaseUrl, max: 4 }) : null;
const owners = ["pg-grading-owner", "pg-grading-other"];
const curriculum: Curriculum = {
  language: "ko",
  topics: [1, 2, 3].map((index) => ({
    id: `topic-${index}`, title: `주제 ${index}`, question: `주제 ${index}를 설명하세요.`,
    subtopics: [{ id: `sub-${index}`, title: "핵심", points: [{ id: `point-${index}`, text: "사실" }] }],
  })),
};

function request(sessionId: string, index: number, owner = owners[0]) {
  const topic = curriculum.topics[index];
  return {
    userId: owner, memberUserId: owner, materialId: `${owner}-material`, sessionId,
    inputMode: "text" as const, level: 3 as const, language: "ko" as const,
    curriculum, expectedTopicIds: curriculum.topics.map((entry) => entry.id),
    submissions: [{
      submissionId: `${sessionId}:${topic.id}`, topic, answerVersion: 1,
      answer: { mode: "text" as const, answerText: "학생 답안", fills: null },
    }],
    final: index === 2,
  };
}

/**
 * Park the first INSERT behind a table lock. SCRUM-591 orders admission behind
 * queue control to share a lock order with guest migration; competing requests
 * must now wait at either that queue lock or the INSERT barrier.
 * Real independent pg connections are required: PGlite serializes transactions.
 */
async function raceFirstSubmissions(inputs: ReturnType<typeof request>[]) {
  const locker = await pool!.connect();
  await locker.query("BEGIN");
  await locker.query("LOCK TABLE grading_sessions IN SHARE MODE");
  const pending = Promise.allSettled(inputs.map((input) => createGradingBatch(input)));
  let waiting = 0;
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const observed = await pool!.query<{ count: string }>(
        `SELECT COUNT(*) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND (query LIKE '%INSERT INTO grading_sessions%' OR query LIKE '%analysis_queue_control%')
            AND pid <> pg_backend_pid()`,
      );
      waiting = Number(observed.rows[0].count);
      if (waiting === inputs.length) break;
      await setTimeout(10);
    }
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
  const settled = await pending;
  assert.equal(waiting, inputs.length, "All first submissions must reach the admission/INSERT barrier");
  return settled;
}

beforeEach(async () => {
  if (!databaseUrl) return;
  const db = await getDb();
  assert.equal(db.backend, "pg");
  // ANALYSIS_POSTGRES_TEST_URL must point to the disposable test database.
  await db.exec("DELETE FROM analysis_jobs; DELETE FROM analysis_daily_usage;");
  for (const owner of owners) {
    await dbRun("DELETE FROM users WHERE id = ?", [owner]);
    const now = new Date().toISOString();
    await dbRun("INSERT INTO users (id, display_name, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
      [owner, "PostgreSQL 동시 채점 테스트", now, now, now]);
    await createMaterialDraft({
      userId: owner, materialId: `${owner}-material`, title: "동시 채점 자료",
      sourceKind: "text", sourceText: "합성 원문", curriculum, level: 3,
    });
  }
});

after(async () => {
  if (!databaseUrl) return;
  await resetDbForTests();
  await pool?.end();
});

test("동시 최초 제출 3개가 모두 접수되고 마지막 결과에서 회차 하나를 저장한다", { skip }, async () => {
  const sessionId = "pg-first-three";
  const admissions = await raceFirstSubmissions([0, 1, 2].map((index) => request(sessionId, index)));
  assert.deepEqual(admissions.map((r) => r.status), ["fulfilled", "fulfilled", "fulfilled"]);
  assert.equal(await readDailyUsage(), 3);
  const admitted = await getGradingSessionForUser(sessionId, owners[0]);
  assert.equal(admitted?.submissions.length, 3);
  assert.equal(admitted?.finalRequested, true);
  assert.equal(admitted?.reviewSessionId, null);

  const claims = [];
  for (let index = 0; index < 3; index++) {
    const job = await claimNextAnalysisJob("pg-grade-runner", new Date(), ["grade"]);
    assert.ok(job?.claimToken);
    const topic = job.input.topic!;
    const result: TopicResult = {
      topicId: topic.id, title: topic.title, question: topic.question, answer: "학생 답안",
      score: 100, summary: "정답", subtopics: topic.subtopics.map((sub) => ({
        id: sub.id, title: sub.title, points: sub.points.map((point) => ({
          pointId: point.id, text: point.text, status: "correct", quote: "학생 답안", feedback: "정답",
        })),
      })),
    };
    assert.equal(await stageAnalysisJobResult(job.id, job.claimToken, result), true);
    claims.push(job);
  }
  await Promise.all(claims.map((job) => commitStagedGradeJob(job.id, job.claimToken!)));
  const completed = await getGradingSessionForUser(sessionId, owners[0]);
  assert.equal(completed?.status, "completed");
  assert.ok(completed?.reviewSessionId);
  assert.equal(completed?.submissions.every((s) => s.status === "done" && s.result), true);
  assert.equal((await dbOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM review_sessions WHERE user_id = ?", [owners[0]],
  ))?.count, 1);
  assert.equal((await dbOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM review_topic_results WHERE session_id = ?", [completed!.reviewSessionId],
  ))?.count, 3);
});

test("같은 최초 제출의 동시 재전송은 작업과 사용량을 한 번만 만든다", { skip }, async () => {
  const input = request("pg-first-duplicate", 0);
  const results = await raceFirstSubmissions([input, input, input]);
  assert.equal(results.every((r) => r.status === "fulfilled"), true);
  const values = results.map((r) => {
    assert.equal(r.status, "fulfilled");
    return r.value;
  });
  assert.equal(new Set(values.map((r) => r.jobs[0].id)).size, 1);
  assert.equal(values.filter((r) => r.created[0]).length, 1);
  assert.equal(await readDailyUsage(), 1);
});

test("최초 생성 경쟁에서도 다른 커리큘럼은 409로 거절하고 원래 기준을 보존한다", { skip }, async () => {
  const first = request("pg-first-conflict", 0);
  const other = { ...request("pg-first-conflict", 1), curriculum: structuredClone(curriculum) };
  other.curriculum.topics[0].question = "다른 채점 기준";
  const results = await raceFirstSubmissions([first, other]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected");
  assert.ok(rejected?.reason instanceof GradingConflictError);
  const winner = results[0].status === "fulfilled" ? first : other;
  const saved = await dbOne<{ curriculum_json: string }>(
    "SELECT curriculum_json FROM grading_sessions WHERE id = ?", [first.sessionId],
  );
  assert.deepEqual(JSON.parse(saved!.curriculum_json), winner.curriculum);
  assert.equal(await readDailyUsage(), 1);
});

test("최초 생성 경쟁에서도 다른 사용자에게 회차를 공유하지 않는다", { skip }, async () => {
  const results = await raceFirstSubmissions([
    request("pg-first-owner", 0, owners[0]), request("pg-first-owner", 1, owners[1]),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected");
  assert.ok(rejected?.reason instanceof GradingNotFoundError);
  const winnerIndex = results.findIndex((r) => r.status === "fulfilled");
  assert.ok(await getGradingSessionForUser("pg-first-owner", owners[winnerIndex]));
  assert.equal(await getGradingSessionForUser("pg-first-owner", owners[1 - winnerIndex]), null);
  assert.equal(await readDailyUsage(), 1);
});

test("성공과 실패가 동시에 확정돼도 교착 없이 부분 실패를 한 번 기록한다", {skip}, async()=>{
  const sessionId="pg-mixed-terminal";
  for(const index of [0,1,2])await createGradingBatch(request(sessionId,index));
  const claims=[];
  for(const index of [0,1,2]){
    const job=await claimNextAnalysisJob("pg-mixed-runner",new Date(),["grade"]);
    assert.ok(job?.claimToken);
    if(index!==1)await stageAnalysisJobResult(job.id,job.claimToken,{
      topicId:job.input.topic!.id,title:"synthetic",question:"synthetic",answer:"synthetic",score:100,summary:"ok",subtopics:[],
    });
    claims.push(job);
  }
  await Promise.all(claims.map((job,index)=>index===1 ? failGradeJob(job.id,job.claimToken!,"synthetic failure") : commitStagedGradeJob(job.id,job.claimToken!)));
  const outcome=await dbOne<{n:number}>("SELECT COUNT(*) n FROM analytics_outbox WHERE aggregate_type='grading_batch' AND event_type='grading_partial_failed_v2' AND aggregate_id LIKE ?",[sessionId+":%"]);
  assert.equal(outcome?.n,1);
  assert.equal((await getGradingSessionForUser(sessionId,owners[0]))?.reviewSessionId,null);
});

function reviewResult(index: number): TopicResult {
  const topic = curriculum.topics[index];
  return { topicId: topic.id, title: topic.title, question: topic.question, answer: "답", score: 100, summary: "정답",
    subtopics: topic.subtopics.map((sub) => ({ id: sub.id, title: sub.title, points: sub.points.map((point) => ({
      pointId: point.id, text: point.text, status: "correct", quote: "답", feedback: "정답",
    })) })) };
}

function reviewInput(id: string, index: number) {
  return { userId: owners[0], materialId: `${owners[0]}-material`, title: "동시 회차", sourceKind: "text" as const,
    curriculum, level: 3, inputMode: "text" as const, overallScore: 100, verdict: "완벽",
    topics: [reviewResult(index)], idempotencyKey: id, materialWriteMode: "preserve" as const };
}

async function waitForMaterialWaiter() {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const observed = await pool!.query<{ count: string }>(
      `SELECT COUNT(*) FROM pg_stat_activity WHERE datname = current_database()
         AND wait_event_type = 'Lock' AND query LIKE '%FROM materials%FOR UPDATE%'
         AND pid <> pg_backend_pid()`,
    );
    if (Number(observed.rows[0].count) >= 1) return;
    await setTimeout(10);
  }
  assert.fail("The competing review must wait for the material row lock");
}

test("새 회차가 material을 먼저 잠그면 이어 하기는 옛 회차를 수정하지 않는다", { skip }, async () => {
  const original = await saveReviewSession(reviewInput("pg-append-original", 0));
  let ready!: () => void;
  let release!: () => void;
  const locked = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const newer = withTransaction(async (tx) => {
    await tx.one("SELECT id FROM materials WHERE id = ? FOR UPDATE", [`${owners[0]}-material`]);
    ready();
    await gate;
    return saveReviewSession(reviewInput("pg-append-newer", 2));
  });
  await locked;
  const appended = appendToReviewSession({ userId: owners[0], materialId: original.materialId,
    idempotencyKey: "pg-append-conflict:continue", reviewSessionId: original.sessionId,
    curriculum, level: 3, topics: [reviewResult(1)], materialWriteMode: "preserve" });
  try {
    await waitForMaterialWaiter();
  } finally {
    release();
  }
  assert.equal((await newer).attemptNo, 2);
  assert.equal(await appended, null, "최신 회차 검사도 material 잠금 뒤 실행한다");
  const fallback = await saveReviewSession(reviewInput("pg-append-fallback", 1));
  assert.equal(fallback.attemptNo, 3);
  assert.equal((await dbOne<{ n: number }>("SELECT COUNT(*) AS n FROM review_topic_results WHERE session_id = ?", [original.sessionId]))?.n, 1);
});

test("이어 하기가 material을 먼저 잠그면 합산 뒤 새 회차가 저장된다", { skip }, async () => {
  const original = await saveReviewSession(reviewInput("pg-append-first", 0));
  let ready!: () => void;
  let release!: () => void;
  const appendedInside = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const appended = withTransaction(async () => {
    const result = await appendToReviewSession({ userId: owners[0], materialId: original.materialId,
      idempotencyKey: "pg-append-before:continue", reviewSessionId: original.sessionId,
      curriculum, level: 3, topics: [reviewResult(1)], materialWriteMode: "preserve" });
    ready();
    await gate;
    return result;
  });
  await appendedInside;
  const newer = saveReviewSession(reviewInput("pg-append-after", 2));
  try {
    await waitForMaterialWaiter();
  } finally {
    release();
  }
  assert.equal((await appended)?.sessionId, original.sessionId);
  assert.equal((await newer).attemptNo, 2);
  assert.equal((await dbOne<{ n: number }>("SELECT COUNT(*) AS n FROM review_topic_results WHERE session_id = ?", [original.sessionId]))?.n, 2);
});

test("replace 대기 중 legacy에 base가 게시되면 잠금 뒤 known-base 경계를 적용한다", { skip }, async () => {
  const materialId = `${owners[0]}-material`;
  await dbRun("UPDATE materials SET base_curriculum_json = NULL WHERE id = ?", [materialId]);
  let ready!: () => void;
  let release!: () => void;
  const locked = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const rewritten = structuredClone(curriculum);
  rewritten.topics[0].title = "게시된 정본";
  const publishing = withTransaction(async (tx) => {
    await tx.one("SELECT id FROM materials WHERE id = ? FOR UPDATE", [materialId]);
    ready();
    await gate;
    return publishAnalyzedMaterialCurriculum({ userId: owners[0], materialId, jobId: "pg-guard-source",
      expectedRevision: 0, curriculum: rewritten, level: 1 });
  });
  await locked;
  const saving = saveReviewSession({ ...reviewInput("pg-guard-old-save", 0), materialWriteMode: undefined });
  try {
    await waitForMaterialWaiter();
  } finally {
    release();
  }
  const published = (await publishing)!;
  const saved = await saving;
  const current = (await dbOne<{ curriculum_json: string; base_curriculum_json: string; default_level: number; content_revision: number }>(
    "SELECT curriculum_json, base_curriculum_json, default_level, content_revision FROM materials WHERE id = ?", [materialId],
  ))!;
  assert.deepEqual(JSON.parse(current.curriculum_json), published.curriculum);
  assert.deepEqual(JSON.parse(current.base_curriculum_json), published.baseCurriculum);
  assert.equal(current.default_level, 1);
  assert.equal(current.content_revision, 1);
  assert.equal((await dbOne<{ n: number }>("SELECT COUNT(*) AS n FROM review_topic_results WHERE session_id = ?", [saved.sessionId]))?.n, 1);
});
