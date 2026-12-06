import { gradingOutcome } from "../analytics/gradingObservation";
import { enqueueAnalytics } from "../analytics/outbox";
import { parseAnalyticsContext } from "../analytics/protocol";
import { createHash } from "node:crypto";
import { computeOverallScore } from "./score";
import type {
  Curriculum,
  CurriculumTopic,
  MaterialLanguage,
  ResolutionLevel,
} from "./types";
import { MAX_SESSION_TOPICS } from "./types";
import {
  AnalysisJobAdmissionError,
  AnalysisJobOwnershipError,
  createAnalysisJob,
  getAnalysisJobById,
  type AnalysisJob,
  type GradeAnalysisJobInput,
  type StoredJobFile,
} from "./jobs";
import { dbMany, dbOne, dbRun, withTransaction } from "../db/client";
import {
  appendToReviewSession,
  getMaterialCurriculum,
  saveReviewSession,
  type ReviewInputMode,
  type SourceKind,
} from "../db/filesystem";
import { verdictForScore } from "../ui/adapter";
import { topicForGrading } from "../ui/grading";
import type { TopicHintReport, TopicResult } from "../ui/types";
import type { AnalysisFailureClass } from "../observability/logger";
import { recordAnalysisQueueTerminal } from "./queueObservability";

/** 손글씨 답안 사진 보관 기간 — 업로드 원본(`FINISHED_JOB_TTL_MS`)과 같은 90일(2026-10-16). */
export const GRADING_INPUT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

type SubmissionAnswer =
  | { mode: "text"; answerText: string; fills: Record<string, string[]> | null }
  | { mode: "image"; image: StoredJobFile };

export type GradeSubmissionRequest = {
  submissionId: string;
  topic: CurriculumTopic;
  answerVersion: number;
  answer: SubmissionAnswer;
};

export type CreateGradingBatchInput = {
  analyticsContext?: unknown;
  userId: string;
  memberUserId: string | null;
  sessionId: string;
  materialId: string;
  inputMode: ReviewInputMode;
  level: ResolutionLevel;
  language: MaterialLanguage;
  curriculum: Curriculum;
  /** Absent on legacy clients; frozen sessions never re-check current material revision. */
  contentRevision?: number | null;
  expectedTopicIds: string[];
  submissions: GradeSubmissionRequest[];
  final: boolean;
  durationMs?: number;
  hintReports?: TopicHintReport[];
  /** 답안 화면에서 원본을 연 대주제 id(063). 최종 제출에만 온다. 없으면 모름(NULL). */
  sourceViewedTopicIds?: string[];
  answerImage?: StoredJobFile | null;
  /** 이어 하기로 연 회차면 채울 원래 복습 회차(073). 회차를 처음 만들 때만 기록한다. */
  continuesReviewSessionId?: string | null;
};

type SessionRow = {
  analytics_context_json: string | null;
  id: string;
  user_id: string;
  material_id: string;
  status: "open" | "finalizing" | "completed";
  input_mode: ReviewInputMode;
  level: ResolutionLevel;
  immutable_hash: string;
  curriculum_json: string;
  content_revision: number | null;
  expected_topic_ids: string;
  final_requested: number | boolean;
  duration_ms: number;
  hint_reports_json: string | null;
  source_viewed_topic_ids: string | null;
  review_session_id: string | null;
  continues_review_session_id: string | null;
  answer_image_key: string | null;
  answer_image_mime: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

type SubmissionRow = {
  id: string;
  session_id: string;
  topic_id: string;
  answer_version: number;
  input_hash: string;
  answer_json: string;
  job_id: string;
  result_json: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

export class GradingConflictError extends Error {
  readonly status = 409;
  readonly code = "grading_idempotency_conflict";

  constructor(message = "같은 제출 번호에 다른 답안이 이미 접수됐어요. 새 버전으로 제출해 주세요.") {
    super(message);
    this.name = "GradingConflictError";
  }
}

export class GradingNotFoundError extends Error {
  readonly status = 404;
  readonly code = "grading_session_missing";

  constructor(message = "채점 회차를 찾을 수 없어요.") {
    super(message);
    this.name = "GradingNotFoundError";
  }
}

function stableHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sessionImmutableHash(input: CreateGradingBatchInput): string {
  return stableHash({
    materialId: input.materialId,
    inputMode: input.inputMode,
    level: input.level,
    language: input.language,
    curriculum: input.curriculum,
    expectedTopicIds: input.expectedTopicIds,
    ...(input.contentRevision != null ? { contentRevision: input.contentRevision } : {}),
  });
}

function answerHash(
  sessionId: string,
  topic: CurriculumTopic,
  answerVersion: number,
  answer: SubmissionAnswer,
): string {
  const stableAnswer = answer.mode === "image"
    ? {
        mode: "image" as const,
        image: { mimeType: answer.image.mimeType, sha256: answer.image.sha256 ?? null },
      }
    : answer;
  return stableHash({ sessionId, topic, answerVersion, answer: stableAnswer });
}

function validExpectedTopics(input: CreateGradingBatchInput): boolean {
  if (input.expectedTopicIds.length === 0 || input.expectedTopicIds.length > MAX_SESSION_TOPICS) return false;
  const unique = new Set(input.expectedTopicIds);
  if (unique.size !== input.expectedTopicIds.length) return false;
  // expected 는 커리큘럼(자료 전체의 판) 대주제를 **순서대로 고른 일부**다 — 주제 고르기로
  // 뺀 대주제는 커리큘럼에 남고 expected 에서만 빠진다.
  let cursor = 0;
  for (const topic of input.curriculum.topics) {
    if (topic.id === input.expectedTopicIds[cursor]) cursor += 1;
  }
  if (cursor !== input.expectedTopicIds.length) return false;
  const submitted = new Set<string>();
  return input.submissions.every((submission) => {
    if (!unique.has(submission.topic.id) || submitted.has(submission.topic.id)) return false;
    submitted.add(submission.topic.id);
    return true;
  });
}

function gradeJobInput(
  input: CreateGradingBatchInput,
  submission: GradeSubmissionRequest,
): GradeAnalysisJobInput {
  return {
    analyticsContext: parseAnalyticsContext(input.analyticsContext),
    source: submission.answer.mode === "text"
      ? {
          type: "grade",
          submissionId: submission.submissionId,
          mode: "text",
          answerText: submission.answer.answerText,
          image: null,
        }
      : {
          type: "grade",
          submissionId: submission.submissionId,
          mode: "image",
          answerText: null,
          image: submission.answer.image,
        },
    topic: submission.topic,
    fills: submission.answer.mode === "text" ? submission.answer.fills : null,
    language: input.language,
    level: input.level,
    sessionId: input.sessionId,
    materialId: input.materialId,
    guestTrial: null,
    memberUserId: input.memberUserId,
    sourceKind: "text",
  };
}

/**
 * Atomically stores answer versions and all matching durable jobs. Duplicate
 * transport sends reuse the original jobs; the same key with different input is
 * rejected before quota or backlog is changed.
 */
export async function createGradingBatch(
  input: CreateGradingBatchInput,
): Promise<{ jobs: AnalysisJob[]; created: boolean[] }> {
  if (!validExpectedTopics(input)) {
    throw new GradingConflictError("채점할 주제 목록이 올바르지 않아요. 학습 화면을 새로고침해 주세요.");
  }
  const material = await getMaterialCurriculum(input.userId, input.materialId);
  if (!material) throw new GradingNotFoundError("학습 자료를 찾을 수 없어요.");
  const immutableHash = sessionImmutableHash(input);
  const now = new Date().toISOString();

  return withTransaction(async (tx) => {
    await tx.one("SELECT key FROM analysis_queue_control WHERE key='analysis' FOR UPDATE");
    let session = await tx.one<SessionRow>(
      "SELECT * FROM grading_sessions WHERE id = ? FOR UPDATE",
      [input.sessionId],
    );
    if (!session) {
      // Serialize the revision check with explicit content publication. Legacy
      // clients are accepted record-only; their rubric is never material source.
      const current = await tx.one<{ content_revision: number }>(
        "SELECT content_revision FROM materials WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE",
        [input.materialId, input.userId],
      );
      if (!current) throw new GradingNotFoundError("학습 자료를 찾을 수 없어요.");
      if (input.contentRevision != null && Number(current.content_revision) !== input.contentRevision) {
        throw new GradingConflictError("자료가 다른 화면에서 바뀌었어요. 새로고침한 뒤 단원을 다시 골라 주세요.");
      }
      // FOR UPDATE cannot lock a missing row. Concurrent first submissions may
      // all get here; let the primary key serialize creation, then lock and
      // validate the winning row just like an already existing session.
      await tx.run(
        `INSERT INTO grading_sessions
           (id, user_id, material_id, status, input_mode, level, immutable_hash,
            curriculum_json, expected_topic_ids, final_requested, duration_ms,
            hint_reports_json, source_viewed_topic_ids, answer_image_key, answer_image_mime, created_at, updated_at,
            continues_review_session_id, content_revision)
         VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        [
          input.sessionId,
          input.userId,
          input.materialId,
          input.inputMode,
          input.level,
          immutableHash,
          JSON.stringify(input.curriculum),
          JSON.stringify(input.expectedTopicIds),
          input.final ? 1 : 0,
          Math.max(0, Math.round(input.durationMs ?? 0)),
          input.hintReports ? JSON.stringify(input.hintReports) : null,
          input.final && input.sourceViewedTopicIds ? JSON.stringify(input.sourceViewedTopicIds) : null,
          input.answerImage?.key ?? null,
          input.answerImage?.mimeType ?? null,
          now,
          now,
          input.continuesReviewSessionId ?? null,
          input.contentRevision ?? null,
        ],
      );
      session = await tx.one<SessionRow>(
        "SELECT * FROM grading_sessions WHERE id = ? FOR UPDATE",
        [input.sessionId],
      );
    }
    if (!session || session.user_id !== input.userId) throw new GradingNotFoundError();
    if (session.immutable_hash !== immutableHash || session.material_id !== input.materialId) {
      throw new GradingConflictError("이미 시작한 채점 회차의 자료나 기준은 바꿀 수 없어요.");
    }

    // Update consent on each explicit mutation; never infer it from server mode.
    await tx.run("UPDATE grading_sessions SET analytics_context_json=? WHERE id=?",[JSON.stringify(parseAnalyticsContext(input.analyticsContext)),input.sessionId]);
    if (input.final) {
      const nextDuration = Math.max(0, Math.round(input.durationMs ?? session?.duration_ms ?? 0));
      const nextHints = input.hintReports
        ? JSON.stringify(input.hintReports)
        : session?.hint_reports_json ?? null;
      if (
        session?.final_requested &&
        (session.duration_ms !== nextDuration || session.hint_reports_json !== nextHints)
      ) {
        throw new GradingConflictError("최종 제출에 고정된 학습 시간이나 힌트 기록은 바꿀 수 없어요.");
      }
      // 원본 연 대주제는 계측이라 최종 제출이 겹쳐 와도 막지 않는다 — 처음 받은 값을 둔다.
      await tx.run(
        `UPDATE grading_sessions
            SET final_requested = 1, duration_ms = ?, hint_reports_json = ?,
                source_viewed_topic_ids = COALESCE(source_viewed_topic_ids, ?), updated_at = ?
          WHERE id = ?`,
        [
          nextDuration,
          nextHints,
          input.sourceViewedTopicIds ? JSON.stringify(input.sourceViewedTopicIds) : null,
          now,
          input.sessionId,
        ],
      );
    }

    const jobs: AnalysisJob[] = [];
    const created: boolean[] = [];
    for (const submission of input.submissions) {
      const curriculumTopic = input.curriculum.topics.find(
        (topic) => topic.id === submission.topic.id,
      );
      if (!curriculumTopic) throw new GradingConflictError();
      // The topic id selects from the frozen session curriculum. Never let a
      // client replace the rubric/question payload that the provider receives.
      const canonicalSubmission: GradeSubmissionRequest = {
        ...submission,
        topic: topicForGrading(curriculumTopic, input.level),
      };
      const hash = answerHash(
        input.sessionId,
        canonicalSubmission.topic,
        canonicalSubmission.answerVersion,
        canonicalSubmission.answer,
      );
      const existing = await tx.one<SubmissionRow>(
        `SELECT * FROM grading_submissions
          WHERE session_id = ? AND topic_id = ? AND answer_version = ? FOR UPDATE`,
        [input.sessionId, submission.topic.id, submission.answerVersion],
      );
      if (existing) {
        if (existing.id !== submission.submissionId || existing.input_hash !== hash) {
          throw new GradingConflictError();
        }
        const job = await getAnalysisJobById(existing.job_id);
        if (!job) throw new Error(`grade job ${existing.job_id} is missing`);
        jobs.push(job);
        created.push(false);
        continue;
      }

      const sameId = await tx.one<SubmissionRow>(
        "SELECT * FROM grading_submissions WHERE id = ? FOR UPDATE",
        [submission.submissionId],
      );
      if (sameId) throw new GradingConflictError();
      if (session?.status === "completed") {
        throw new GradingConflictError("이미 완료한 채점 회차에는 새 답안을 추가할 수 없어요.");
      }

      const jobId = `grade:${submission.submissionId}`;
      const admitted = await createAnalysisJob({
        id: jobId,
        userId: input.userId,
        kind: "grade",
        input: gradeJobInput(input, canonicalSubmission),
      });
      await tx.run(
        `INSERT INTO grading_submissions
           (id, session_id, topic_id, answer_version, input_hash, answer_json,
            job_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          submission.submissionId,
          input.sessionId,
          submission.topic.id,
          submission.answerVersion,
          hash,
          JSON.stringify(canonicalSubmission.answer),
          jobId,
          now,
          now,
        ],
      );
      jobs.push(admitted.job);
      created.push(admitted.created);
    }
    return { jobs, created };
  });
}

async function latestSubmissionRows(
  sessionId: string,
): Promise<SubmissionRow[]> {
  return dbMany<SubmissionRow>(
    `SELECT DISTINCT ON (topic_id) *
       FROM grading_submissions
      WHERE session_id = ?
      ORDER BY topic_id, answer_version DESC`,
    [sessionId],
  );
}

async function observeSettledSession(session: SessionRow) {
  if (!session.final_requested) return;
  const expected=JSON.parse(session.expected_topic_ids) as string[];
  const latest=await latestSubmissionRows(session.id);
  const rows=expected.map(id=>latest.find(row=>row.topic_id===id));
  if (!rows.length || rows.some(row=>!row || (!row.result_json && !row.error))) return;
  const succeeded=rows.filter(row=>row?.result_json).length;
  const failed=rows.length-succeeded;
  const version=createHash("sha256").update(JSON.stringify(rows.map(row=>[row!.id,row!.updated_at]))).digest("hex");
  await enqueueAnalytics({event:gradingOutcome(succeeded,failed),aggregateType:"grading_batch",aggregateId:session.id+":"+version,
    ownerId:session.user_id,context:parseAnalyticsContext(JSON.parse(session.analytics_context_json??"null")),
    properties:{grading_scope:"batch",topic_count:rows.length,succeeded_count:succeeded,failed_count:failed}});
}

async function finalizeLockedSession(session: SessionRow): Promise<string | null> {
  if (!session.final_requested) return null;
  if (session.status === "completed") return session.review_session_id;

  const expected = JSON.parse(session.expected_topic_ids) as string[];
  const latest = await latestSubmissionRows(session.id);
  const byTopic = new Map(latest.map((row) => [row.topic_id, row]));
  if (expected.some((topicId) => !byTopic.get(topicId)?.result_json)) return null;
  const topics = expected.map(
    (topicId) => JSON.parse(byTopic.get(topicId)!.result_json!) as TopicResult,
  );
  // Frozen is the complete active rubric for this attempt (selection is in
  // expected); exclusions may already be removed. It is a record, never the
  // material source. Explicit analysis/figure/wording publication owns source.
  const curriculum = JSON.parse(session.curriculum_json) as Curriculum;
  const material = await getMaterialCurriculum(session.user_id, session.material_id);
  if (!material) throw new GradingNotFoundError("학습 자료가 삭제되어 회차를 저장하지 못했어요.");
  const overallScore = computeOverallScore(topics);
  const hints = session.hint_reports_json
    ? JSON.parse(session.hint_reports_json) as TopicHintReport[]
    : [];

  await dbRun(
    "UPDATE grading_sessions SET status = 'finalizing', updated_at = ? WHERE id = ?",
    [new Date().toISOString(), session.id],
  );
  // 이어 하기(073) — 원래 회차에 덧붙일 수 있으면 덧붙이고, 아니면 새 회차로 저장한다.
  const appended = session.continues_review_session_id
    ? await appendToReviewSession({
        idempotencyKey: `${session.id}:continue`,
        userId: session.user_id,
        materialId: session.material_id,
        reviewSessionId: session.continues_review_session_id,
        curriculum,
        materialWriteMode: "preserve",
        level: session.level,
        topics,
        durationMs: session.duration_ms,
        hintReports: hints,
        sourceViewedTopicIds: session.source_viewed_topic_ids
          ? (JSON.parse(session.source_viewed_topic_ids) as string[])
          : null,
      })
    : null;
  const review = appended ?? await saveReviewSession({
    idempotencyKey: session.id,
    analyticsContext: session.analytics_context_json ? JSON.parse(session.analytics_context_json) : undefined,
    userId: session.user_id,
    materialId: session.material_id,
    title: material.title,
    sourceKind: material.sourceKind as SourceKind,
    curriculum,
    materialWriteMode: "preserve",
    level: session.level,
    inputMode: session.input_mode,
    overallScore,
    verdict: verdictForScore(overallScore),
    topics,
    durationMs: session.duration_ms,
    analysisSessionId: session.id,
    hintReports: hints,
    sourceViewedTopicIds: session.source_viewed_topic_ids
      ? (JSON.parse(session.source_viewed_topic_ids) as string[])
      : null,
  });
  const completedAt = new Date().toISOString();
  await dbRun(
    `UPDATE grading_sessions
        SET status = 'completed', review_session_id = ?, completed_at = ?, updated_at = ?
      WHERE id = ?`,
    [review.sessionId, completedAt, completedAt, session.id],
  );
  return review.sessionId;
}

/** Commit a staged grade and, if it is the last required topic, the review too. */
export async function commitStagedGradeJob(
  jobId: string,
  claimToken: string,
): Promise<{ committed: boolean; reviewSessionId: string | null }> {
  const result = await withTransaction(async (tx) => {
    const job = await tx.one<{
      id: string;
      input_json: string;
      result_json: string | null;
    }>(
      `SELECT id, input_json, result_json FROM analysis_jobs
        WHERE id = ? AND kind = 'grade' AND status = 'running' AND claim_token = ? FOR UPDATE`,
      [jobId, claimToken],
    );
    if (!job || !job.result_json) return { committed: false, reviewSessionId: null };
    const input = JSON.parse(job.input_json) as GradeAnalysisJobInput;
    const now = new Date().toISOString();
    const submission = await tx.one<SubmissionRow>(
      "SELECT * FROM grading_submissions WHERE id = ? AND job_id = ? FOR UPDATE",
      [input.source.submissionId, jobId],
    );
    if (!submission) throw new Error(`grade submission ${input.source.submissionId} is missing`);
    await tx.run(
      "UPDATE grading_submissions SET result_json = ?, error = NULL, updated_at = ? WHERE id = ?",
      [job.result_json, now, submission.id],
    );
    const session = await tx.one<SessionRow>(
      "SELECT * FROM grading_sessions WHERE id = ? FOR UPDATE",
      [input.sessionId],
    );
    if (!session) throw new Error(`grading session ${input.sessionId} is missing`);
    await observeSettledSession(session);
    const reviewSessionId = await finalizeLockedSession(session);
    const updated = await tx.run(
      `UPDATE analysis_jobs
          SET status = 'done', error = NULL, finished_at = ?
        WHERE id = ? AND status = 'running' AND claim_token = ?`,
      [now, jobId, claimToken],
    );
    if (updated.changes === 1) await enqueueAnalytics({event:"grading_completed_v2",aggregateType:"grading_submission",aggregateId:submission.id,
      ownerId:session.user_id,context:input.analyticsContext,properties:{grading_scope:"topic",level:session.level}});
    return { committed: updated.changes === 1, reviewSessionId };
  });
  if (result.committed) {
    const job = await getAnalysisJobById(jobId);
    if (job?.finishedAt) recordAnalysisQueueTerminal(job, "completed", job.finishedAt);
  }
  return result;
}

export type FinishEarlyInput = {
  sessionId: string;
  userId: string;
  /** 이번 회차에 남길 대주제 — 이미 답안을 낸 것만. 순서는 서버 기록을 따른다. */
  keepTopicIds: string[];
  durationMs?: number;
  hintReports?: TopicHintReport[];
  sourceViewedTopicIds?: string[];
};

/**
 * 「여기까지 채점받기」(2026-11-05). 학습 중 나가는 사람의 대부분이 1~2개를 내고
 * 멈추는데, 그때까지 낸 답안은 이미 채점이 돌고 있다. 회차를 낸 대주제로 줄이고 최종
 * 제출로 표시해, 마지막 채점이 끝나는 순간 그 대주제들로 리포트를 확정한다.
 *
 * 회차의 기준 해시는 바꾸지 않는다 — 응답이 유실된 앞 주제의 재전송은 같은 job 을
 * 다시 받아야 한다. 줄인 뒤 다른 대주제가 새로 들어오면 expected 와 맞지 않아 확정에
 * 섞이지 않는다.
 */
export async function finishGradingSessionEarly(
  input: FinishEarlyInput,
): Promise<{ reviewSessionId: string | null; expectedTopicIds: string[] }> {
  return withTransaction(async (tx) => {
    const session = await tx.one<SessionRow>(
      "SELECT * FROM grading_sessions WHERE id = ? FOR UPDATE",
      [input.sessionId],
    );
    if (!session || session.user_id !== input.userId) throw new GradingNotFoundError();
    const expected = JSON.parse(session.expected_topic_ids) as string[];
    if (session.status === "completed" || session.final_requested) {
      // 같은 요청의 재전송이거나 마지막 주제를 이미 냈다 — 지금 기록을 그대로 돌려준다.
      return { reviewSessionId: session.review_session_id, expectedTopicIds: expected };
    }
    const keep = new Set(input.keepTopicIds);
    const kept = expected.filter((topicId) => keep.has(topicId));
    if (kept.length === 0 || kept.length !== keep.size) {
      throw new GradingConflictError("채점받을 주제가 이번 회차에 없어요. 학습 화면을 새로고침해 주세요.");
    }
    const submitted = new Set(
      (await tx.many<{ topic_id: string }>(
        "SELECT DISTINCT topic_id FROM grading_submissions WHERE session_id = ?",
        [input.sessionId],
      )).map((row) => row.topic_id),
    );
    if (kept.some((topicId) => !submitted.has(topicId))) {
      throw new GradingConflictError("아직 접수되지 않은 답안이 있어요. 잠시 뒤 다시 시도해 주세요.");
    }
    // 커리큘럼은 자료 전체의 판이라 그대로 둔다 — 줄이는 것은 이번에 푼 대주제(expected)뿐이다.
    const keptSet = new Set(kept);
    const now = new Date().toISOString();
    await tx.run(
      `UPDATE grading_sessions
          SET expected_topic_ids = ?, final_requested = 1,
              duration_ms = ?, hint_reports_json = ?, source_viewed_topic_ids = ?, updated_at = ?
        WHERE id = ?`,
      [
        JSON.stringify(kept),
        Math.max(0, Math.round(input.durationMs ?? session.duration_ms ?? 0)),
        input.hintReports
          ? JSON.stringify(input.hintReports.filter((report) => keptSet.has(report.topicId)))
          : session.hint_reports_json,
        input.sourceViewedTopicIds
          ? JSON.stringify(input.sourceViewedTopicIds.filter((topicId) => keptSet.has(topicId)))
          : null,
        now,
        input.sessionId,
      ],
    );
    const updated = await tx.one<SessionRow>(
      "SELECT * FROM grading_sessions WHERE id = ? FOR UPDATE",
      [input.sessionId],
    );
    if (!updated) throw new GradingNotFoundError();
    // 남긴 대주제의 채점이 이미 다 끝났으면 지금 확정한다. 아니면 마지막 commit 이 한다.
    await observeSettledSession(updated);
    const reviewSessionId = await finalizeLockedSession(updated);
    return { reviewSessionId, expectedTopicIds: kept };
  });
}

export async function failGradeJob(
  jobId: string,
  claimToken: string,
  message: string,
  errorClass?: AnalysisFailureClass,
  /** 관리 화면용 개발자 기록(SCRUM-772). */
  errorDetail: string | null = null,
): Promise<boolean> {
  const failed = await withTransaction(async (tx) => {
    const row = await tx.one<{ input_json: string; user_id:string }>(
      `SELECT input_json,user_id FROM analysis_jobs
        WHERE id = ? AND kind = 'grade' AND status = 'running' AND claim_token = ? FOR UPDATE`,
      [jobId, claimToken],
    );
    if (!row) return false;
    const input = JSON.parse(row.input_json) as GradeAnalysisJobInput;
    const now = new Date().toISOString();
    await tx.run(
      "UPDATE grading_submissions SET error = ?, updated_at = ? WHERE id = ? AND job_id = ?",
      [message, now, input.source.submissionId, jobId],
    );
    const updated = await tx.run(
      `UPDATE analysis_jobs
          SET status = 'failed', error = ?, error_detail = ?, error_class = ?, finished_at = ?,
              claimed_by = NULL, claim_token = NULL
        WHERE id = ? AND status = 'running' AND claim_token = ?`,
      // 묶기용 열 (SCRUM-766) — jobs.ts failAnalysisJob 과 같은 이유.
      [message, errorDetail, errorClass ?? null, now, jobId, claimToken],
    );
    if (updated.changes === 1) {
      const session=await tx.one<SessionRow>("SELECT * FROM grading_sessions WHERE id=? FOR UPDATE",[input.sessionId]);
      if(session)await observeSettledSession(session);
      await enqueueAnalytics({event:"grading_failed_v2",aggregateType:"grading_submission",aggregateId:input.source.submissionId,ownerId:row.user_id,context:input.analyticsContext,properties:{grading_scope:"topic",failure_kind:"processing"}});
    }
    return updated.changes === 1;
  });
  if (failed) {
    const job = await getAnalysisJobById(jobId);
    if (job?.finishedAt) recordAnalysisQueueTerminal(job, "failed", job.finishedAt, errorClass);
  }
  return failed;
}

export type GradingSessionSnapshot = {
  sessionId: string;
  materialId: string;
  status: SessionRow["status"];
  inputMode: ReviewInputMode;
  level: ResolutionLevel;
  /** 첫 접수 때 확정된 판. 복구할 때 현재 자료와 섞지 않는다. */
  curriculum: Curriculum;
  contentRevision: number | null;
  expectedTopicIds: string[];
  finalRequested: boolean;
  reviewSessionId: string | null;
  submissions: Array<{
    submissionId: string;
    topicId: string;
    answerVersion: number;
    jobId: string;
    status: AnalysisJob["status"];
    result: TopicResult | null;
    error: string | null;
  }>;
};

export async function getGradingSessionForUser(
  sessionId: string,
  userId: string,
): Promise<GradingSessionSnapshot | null> {
  const session = await dbOne<SessionRow>(
    "SELECT * FROM grading_sessions WHERE id = ? AND user_id = ?",
    [sessionId, userId],
  );
  if (!session) return null;
  const rows = await dbMany<SubmissionRow & { job_status: AnalysisJob["status"]; job_error: string | null }>(
    `SELECT s.*, j.status AS job_status, j.error AS job_error
       FROM grading_submissions s
       JOIN analysis_jobs j ON j.id = s.job_id
      WHERE s.session_id = ?
      ORDER BY s.created_at, s.id`,
    [sessionId],
  );
  return {
    sessionId: session.id,
    materialId: session.material_id,
    status: session.status,
    inputMode: session.input_mode,
    level: session.level,
    curriculum: JSON.parse(session.curriculum_json) as Curriculum,
    contentRevision: session.content_revision === null ? null : Number(session.content_revision),
    expectedTopicIds: JSON.parse(session.expected_topic_ids) as string[],
    finalRequested: Boolean(session.final_requested),
    reviewSessionId: session.review_session_id,
    submissions: rows.map((row) => ({
      submissionId: row.id,
      topicId: row.topic_id,
      answerVersion: row.answer_version,
      jobId: row.job_id,
      status: row.job_status,
      result: row.result_json ? JSON.parse(row.result_json) as TopicResult : null,
      error: row.error ?? row.job_error,
    })),
  };
}

/** Manual retry only: failed input is retained, retransmission itself is free. */
export async function retryFailedGradeSubmission(
  submissionId: string,
  userId: string,
  retryRequestId: string,
): Promise<AnalysisJob> {
  return withTransaction(async (tx) => {
    const row = await tx.one<SubmissionRow & { user_id: string; job_status: AnalysisJob["status"] }>(
      `SELECT s.*, gs.user_id, j.status AS job_status
         FROM grading_submissions s
         JOIN grading_sessions gs ON gs.id = s.session_id
         JOIN analysis_jobs j ON j.id = s.job_id
        WHERE s.id = ? FOR UPDATE`,
      [submissionId],
    );
    if (!row || row.user_id !== userId) throw new GradingNotFoundError("실패한 주제를 찾을 수 없어요.");
    const priorRequest = await tx.one<{ submission_id: string }>(
      "SELECT submission_id FROM grading_retry_requests WHERE id = ? FOR UPDATE",
      [retryRequestId],
    );
    if (priorRequest) {
      if (priorRequest.submission_id !== submissionId) throw new GradingConflictError();
      const existing = await getAnalysisJobById(row.job_id);
      if (!existing) throw new GradingNotFoundError();
      return existing;
    }
    const rememberRequest = async () => {
      await tx.run(
        "INSERT INTO grading_retry_requests (id, submission_id, created_at) VALUES (?, ?, ?)",
        [retryRequestId, submissionId, new Date().toISOString()],
      );
    };
    if (row.job_status !== "failed") {
      const existing = await getAnalysisJobById(row.job_id);
      if (!existing) throw new GradingNotFoundError();
      await rememberRequest();
      return existing;
    }
    const old = await getAnalysisJobById(row.job_id);
    if (!old || old.kind !== "grade") throw new GradingNotFoundError();
    const revived = await createAnalysisJob({
      id: old.id,
      userId,
      kind: "grade",
      input: old.input,
    });
    await tx.run(
      "UPDATE grading_submissions SET error = NULL, updated_at = ? WHERE id = ?",
      [new Date().toISOString(), submissionId],
    );
    await rememberRequest();
    return revived.job;
  });
}

/** Return expired image keys after atomically severing their DB references. */
export async function expireGradingInputs(now: Date = new Date()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - GRADING_INPUT_RETENTION_MS).toISOString();
  return withTransaction(async (tx) => {
    const rows = await tx.many<{ id: string; answer_image_key: string }>(
      `SELECT id, answer_image_key FROM grading_sessions gs
        WHERE answer_image_key IS NOT NULL AND updated_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM grading_submissions s JOIN analysis_jobs j ON j.id = s.job_id
             WHERE s.session_id = gs.id AND j.status IN ('queued', 'running')
          )
        FOR UPDATE`,
      [cutoff],
    );
    for (const row of rows) {
      await tx.run(
        "UPDATE grading_sessions SET answer_image_key = NULL, answer_image_mime = NULL WHERE id = ?",
        [row.id],
      );
    }
    return rows.map((row) => row.answer_image_key);
  });
}

export function gradingErrorResponse(error: unknown): Response | null {
  if (
    error instanceof GradingConflictError ||
    error instanceof GradingNotFoundError ||
    error instanceof AnalysisJobAdmissionError
  ) {
    const retryAfter = error instanceof AnalysisJobAdmissionError ? error.retryAfterSeconds : undefined;
    return Response.json(
      { error: error.message, code: "code" in error ? error.code : "grading_rejected" },
      {
        status: error.status,
        headers: retryAfter ? { "retry-after": String(retryAfter) } : undefined,
      },
    );
  }
  if (error instanceof AnalysisJobOwnershipError) {
    return Response.json({ error: "채점 작업을 찾을 수 없어요." }, { status: 404 });
  }
  return null;
}
