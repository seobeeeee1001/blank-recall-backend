// 이 파일은 원본 1125줄 중 일부를 발췌한 것입니다.
import { enqueueAnalytics } from "../analytics/outbox";
/**
 * Postgres-backed durable analysis queue (SCRUM-454).
 *
 * `queued` is a real wait state: only `claimNextAnalysisJob` may move a job to
 * `running`, and it does so in FIFO order with a fresh fencing token. Admission is
 * serialized on `analysis_queue_control` so the backlog cap and daily quota are
 * strict under concurrent submissions.
 */

import { randomUUID } from "node:crypto";
import { dbMany, dbOne, dbRun, withTransaction, type DbExecutor } from "../db/client";
import { analysisUsageDay, getAnalysisDailyLimit } from "./guard";
import {
  DEFAULT_MEMBER_DAILY_STRUCTURE_LIMIT,
  MEMBER_DAILY_LIMIT_CODE,
  NEW_MEMBER_FIRST_DAY_LIMIT,
  type MemberDailyQuota,
} from "./memberQuota";
import { activeStudyPass, purchasedCredits, setCreditSpend } from "../db/studyPasses";
import {
  recordAnalysisQueueClaimed,
  recordAnalysisQueueRequeued,
  recordAnalysisQueueTerminal,
} from "./queueObservability";
import type { AnalysisFailureClass } from "../observability/logger";
import type { StoredFigure } from "./figures";
import type { CurriculumTopic, MaterialLanguage, ResolutionLevel } from "./types";
import { NOTHING_TO_MEMORIZE_MESSAGE } from "../documents/limits";

export type AnalysisJobKind = "structure" | "restructure" | "grade";
export type AnalysisJobStatus = "queued" | "running" | "done" | "failed";

export type StoredJobFile = { key: string; mimeType: string; sha256?: string };

export type AnalysisJobSource =
  | { type: "upload"; files: StoredJobFile[]; text: string | null; filename: string }
  | { type: "material"; materialId: string; title: string }
  /** 통째로 올린 PDF 에서 고른 단원(lib/documents) — 실행할 때 원본에서 그 쪽들만 잘라 구조화한다. */
  | {
      type: "document";
      documentId: string;
      unitId: string;
      sourceKey: string;
      title: string;
      /** 사용자가 고른 쪽(1부터, 오름차순) — 이어지지 않아도 된다. */
      pages: number[];
    };

export type StructureAnalysisJobInput = {
  source: AnalysisJobSource;
  /** 회원 하루 한도에서 빠지는 크레딧 — 접수 때 센다(사진 장수·PDF 쪽수·글 1, 단원 = 고른 쪽수). */
  credits: number;
  level: ResolutionLevel;
  sessionId: string | null;
  materialId: string | null;
  guestTrial: { sessionId: string; materialId: string } | null;
  memberUserId: string | null;
  sourceKind: "image" | "pdf" | "text";
  /** 업로드 화면이 고른 폴더. 분석이 성공할 때 서버가 이 폴더에 자료를 만든다. */
  folderId?: string | null;
};

export type GradeAnalysisJobSource = {
  type: "grade";
  submissionId: string;
  mode: "text" | "image";
  answerText: string | null;
  image: StoredJobFile | null;
};

export type AnalysisJobInput = {
  analyticsContext?: unknown;
  source: AnalysisJobSource | GradeAnalysisJobSource;
  /** structure 작업의 크레딧(StructureAnalysisJobInput). 채점·재구조화와 크레딧 전에 만든 작업엔 없다. */
  credits?: number;
  level: ResolutionLevel;
  sessionId: string | null;
  materialId: string | null;
  guestTrial: { sessionId: string; materialId: string } | null;
  memberUserId: string | null;
  sourceKind: "image" | "pdf" | "text";
  folderId?: string | null;
  topic?: CurriculumTopic;
  fills?: Record<string, string[]> | null;
  language?: MaterialLanguage;
};

export type GradeAnalysisJobInput = AnalysisJobInput & {
  source: GradeAnalysisJobSource;
  topic: CurriculumTopic;
  fills: Record<string, string[]> | null;
  language: MaterialLanguage;
  sessionId: string;
  materialId: string;
  guestTrial: null;
};

/**
 * 구조화가 도는 동안 러너가 적어 두는 진행 미리보기 (SCRUM-539 → SCRUM-560).
 *
 * 대주제는 스트림에 낸 순서로 쌓이고 같은 id는 중복하지 않는다. 검증 전 결과이므로
 * 폴링 대기 화면만 소비하며, 학습·채점·저장은 최종 `result`만 사용한다. `language`는
 * 스트림 머리말이 온 뒤부터 채워진다(모델이 안 내면 null).
 */
export type AnalysisJobPartial = {
  language: string | null;
  /** 스트림에 낸 순서. 대기 화면의 미리보기 목록으로만 쓴다. */
  topics: unknown[];
  /**
   * 지금 스트림에 쓰이고 있는 대주제 (SCRUM-557). 제목이 읽히면 채우고, 그 대주제가
   * 닫히면(`topics`에 들어가면) 비운다. **완성이 아니다** — 화면의 "지금 정리 중" 한 줄
   * 전용이고, 학습 목록에 넣어서는 안 된다.
   */
  pending?: { id: string | null; title: string } | null;
  /**
   * 그림 찾기 결과(SCRUM-645) — 구조화보다 먼저 끝나 대기 화면이 범위 확인을 띄운다.
   * 검증 전 미리보기가 아니라 확정된 검출 결과지만, 학습 정본은 여전히 `result`다.
   */
  figures?: { figures: StoredFigure[]; candidates: StoredFigure[] };
};

export type AnalysisJob = {
  id: string;
  userId: string;
  kind: AnalysisJobKind;
  status: AnalysisJobStatus;
  input: AnalysisJobInput;
  result: unknown | null;
  /**
   * 구조화 스트리밍이 지금까지 내놓은 대주제 (SCRUM-539 후속). `running`일 때만
   * 값이 있고, 끝나면 지운다 — 최종 진실은 `result`다.
   */
  partial: AnalysisJobPartial | null;
  error: string | null;
  attempts: number;
  claimedBy: string | null;
  claimToken: string | null;
  availableAt: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

type Row = {
  id: string;
  user_id: string;
  kind: AnalysisJobKind;
  status: AnalysisJobStatus;
  input_json: string;
  result_json: string | null;
  partial_json: string | null;
  error: string | null;
  attempts: number;
  claimed_by: string | null;
  claim_token: string | null;
  available_at: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export const MAX_JOB_ATTEMPTS = 2;
/**
 * 실행 중인 job 의 임대 기간(무중단 배포 2단계). 실행기는 이 기간의 1/3 마다 임대를 늘리므로, 이벤트 루프가
 * 두 번 넘게 막히지 않는 한 살아 있는 실행기의 job 이 만료로 보이지 않는다. 짧을수록 멈춘 프로세스의 job 을
 * 빨리 넘겨받지만 임대 연장 쓰기가 잦아진다(동시 6개 기준 분당 18건).
 */
export const DEFAULT_ANALYSIS_JOB_LEASE_MS = 60_000;

export function getAnalysisJobLeaseMs(): number {
  return positiveIntegerEnv("ANALYSIS_JOB_LEASE_MS", DEFAULT_ANALYSIS_JOB_LEASE_MS);
}

function leaseUntil(now: Date, leaseMs: number): string {
  return new Date(now.getTime() + leaseMs).toISOString();
}
/**
 * 끝난 job 행과 업로드 원본(job 입력)을 남기는 기간(2026-10-16). 성공·실패 모두 90일 —
 * AI 품질 분석과 실패 재현에 쓴다. 원본을 찾는 열쇠가 이 행이라 원본보다 먼저 지우면 안 된다.
 */
export const FINISHED_JOB_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * done job 의 결과 JSON 을 남기는 기간. 결과는 끝나는 순간 자료·채점 제출로 옮겨지므로
 * 그 뒤로는 새로고침 재진입·복구용 여유분이다. 지난 뒤에는 행만 남기고 결과를 비운다.
 */
export const JOB_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_ANALYSIS_JOB_BACKLOG_MAX = 50;
export const DEFAULT_GRADE_JOB_BACKLOG_MAX = 100;
export const DEFAULT_GRADE_USER_ACTIVE_MAX = 16;

const QUEUE_CONTROL_KEY = "analysis";

async function lockQueueControl(tx: DbExecutor): Promise<void> {
  const control = await tx.one<{ key: string }>(
    "SELECT key FROM analysis_queue_control WHERE key = ? FOR UPDATE",
    [QUEUE_CONTROL_KEY],
  );
  if (!control) throw new Error("analysis queue control row is missing");
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

export function getAnalysisJobBacklogMax(): number {
  return positiveIntegerEnv("ANALYSIS_JOB_BACKLOG_MAX", DEFAULT_ANALYSIS_JOB_BACKLOG_MAX);
}

export function getGradeJobBacklogMax(): number {
  return positiveIntegerEnv("GRADE_JOB_BACKLOG_MAX", DEFAULT_GRADE_JOB_BACKLOG_MAX);
}

export function getGradeUserActiveMax(): number {
  return positiveIntegerEnv("GRADE_USER_ACTIVE_MAX", DEFAULT_GRADE_USER_ACTIVE_MAX);
}

// [발췌] 생략: 회원 하루 크레딧 한도 설정 읽기 (원본 약 16줄)

/** 이 시각이 속한 KST 날짜의 0시와 다음 날 0시(ISO). created_at 이 ISO 문자열이라 그대로 비교된다. */
export function kstDayBounds(now: Date): { start: string; next: string } {
  const start = new Date(`${analysisUsageDay(now)}T00:00:00+09:00`);
  return {
    start: start.toISOString(),
    next: new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString(),
  };
}

// [발췌] 생략: 회원 하루 크레딧 집계: 작업별 크레딧 SQL 식, 오늘 쓴 크레딧 합산 sumMemberCreditsToday, 삭제 자료의 크레딧 보존 keepDeletedJobCredits, 회원별 한도 산정 memberDailyLimitFor, 업로드 화면용 조회 (원본 약 99줄)

/**
 * 남은 크레딧(오늘 하루치 + 충전 크레딧)이 need 이상이면 통과하고 둘의 남은 양을 돌려준다. 무제한이면 null.
 * 일반 업로드는 need = 1 — 이번 자료가 남은 것보다 커도 받고 넘친 만큼 오늘은 0(한 번에 5쪽까지라 넘침이 작다).
 * PDF 단원은 쪽 수에 끝이 없어 고른 쪽이 남은 크레딧에 다 들어가야 한다(`mustFitCredits`).
 */
async function assertMemberDailyQuota(
  executor: Pick<DbExecutor, "one">,
  userId: string,
  now: Date,
  need = 1,
): Promise<{ daily: number; purchased: number } | null> {
  const limit = await memberDailyLimitFor(executor, userId, now);
  if (limit === 0) return null;
  const daily = Math.max(0, limit - (await sumMemberCreditsToday(executor, userId, now)));
  const purchased = await purchasedCredits(executor, userId);
  if (daily + purchased >= need) return { daily, purchased };
  const untilReset = Math.ceil((Date.parse(kstDayBounds(now).next) - now.getTime()) / 1000);
  throw new MemberDailyLimitError(limit, untilReset, daily + purchased);
}

/** 이 작업의 크레딧(쪽당 1) — `JOB_CREDITS_SQL` 과 같은 값을 넣기 전에 읽는다. */
const jobCredits = (input: AnalysisJobInput): number => Math.max(1, input.credits ?? 1);

/** PDF 단원(베타)은 고른 쪽 수만큼 남아 있어야 한다 — 남은 1크레딧으로 100쪽 단원을 열 수 있던 구멍(10/29). */
function mustFitCredits(input: AnalysisJobInput): number {
  return input.source.type === "document" ? jobCredits(input) : 1;
}


/**
 * 서버 전체가 하루(KST)에 받는 새 자료 분석·재구조화 수. 0 = 무제한.
 * 10/13 구조화 1,500건에 약 80만원(건당 ~533원)이 나와 하루 50만원 안쪽으로 묶는다.
 * `ANALYSIS_DAILY_LIMIT`은 채점까지 한 통으로 세서, 채점은 그대로 두고 업로드만 묶으려고 따로 둔다.
 */
export const DEFAULT_STRUCTURE_DAILY_LIMIT = 800;

export function getStructureDailyLimit(): number {
  const raw = process.env.ANALYSIS_STRUCTURE_DAILY_LIMIT?.trim();
  if (!raw) return DEFAULT_STRUCTURE_DAILY_LIMIT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`ANALYSIS_STRUCTURE_DAILY_LIMIT must be a non-negative integer, got "${raw}"`);
  }
  return parsed;
}

/**
 * 실패한 작업도 센다 — 청구서 상한이라 실패하며 쓴 토큰도 돈이다.
 * 학습 이용권이 있는 회원은 이 마감에서 뺀다(돈을 낸 사람이 「접수 마감」에 막히지 않게). 그 회원의 작업도
 * 세기는 하므로 다른 회원의 마감은 그만큼 빨리 온다.
 */
async function assertStructureDailyQuota(
  executor: Pick<DbExecutor, "one">,
  userId: string | null,
  now: Date,
): Promise<void> {
  const limit = getStructureDailyLimit();
  if (limit === 0) return;
  if (userId && (await activeStudyPass(executor, userId, now))) return;
  const row = await executor.one<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM analysis_jobs WHERE kind IN ('structure', 'restructure') AND created_at >= ?",
    [kstDayBounds(now).start],
  );
  if (Number(row?.n ?? 0) >= limit) {
    throw new AnalysisDailyLimitError("오늘은 올리는 분이 많아 새 자료 접수가 마감됐어요. 내일 0시부터 다시 올릴 수 있어요.");
  }
}

/**
 * 홈 안내용 — 서버 전체 하루 업로드 상한이 찼는지. KST 자정에 세는 날이 바뀌면 저절로 false 로 돌아온다.
 * `userId` 를 주면 그 회원 기준이다(이용권이 있으면 늘 false).
 */
export async function isStructureDailyLimitReached(now: Date = new Date(), userId: string | null = null): Promise<boolean> {
  try {
    await assertStructureDailyQuota({ one: dbOne }, userId, now);
    return false;
  } catch (error) {
    if (error instanceof AnalysisDailyLimitError) return true;
    throw error;
  }
}

/** 실패한 최초 업로드가 같은 job 재시도에 쓰일 수 있는 보관 기간(90일) 안인지 확인한다. */
export function failedJobInputWithinRetention(
  job: AnalysisJob,
  now: Date = new Date(),
): boolean {
  if (job.kind !== "structure" || job.status !== "failed" || !job.finishedAt) return false;
  if (job.input.source.type !== "upload") return false;
  const finishedAt = Date.parse(job.finishedAt);
  if (!Number.isFinite(finishedAt)) return false;
  const age = now.getTime() - finishedAt;
  if (age >= FINISHED_JOB_TTL_MS) return false;
  return job.input.source.text !== null || job.input.source.files.length > 0;
}

/**
 * Best-effort admission check used before upload parsing/S3 writes. This does not
 * reserve capacity: createAnalysisJob repeats every check under the queue-control
 * lock, which is the authoritative race-safe decision.
 *
 * If the same job appeared after the route's first idempotency lookup, return it so
 * a concurrent duplicate can still reuse the winner without doing expensive work.
 */
export async function preflightAnalysisJobAdmission(params: {
  id: string;
  userId: string;
  /** 회원의 새 자료 분석이면 하루 상한도 미리 본다(게스트는 무료 체험 1건이 따로 막는다). */
  limitMemberDaily?: boolean;
  now?: Date;
}): Promise<AnalysisJob | null> {
  const existing = await getAnalysisJobById(params.id);
  if (existing) {
    if (existing.userId !== params.userId) throw new AnalysisJobOwnershipError(params.id);
    if (!jobRunsAgain(existing)) return existing;
  }

  const userActive = await dbOne(
    "SELECT 1 FROM analysis_jobs WHERE user_id = ? AND status IN ('queued', 'running') AND kind IN ('structure', 'restructure') LIMIT 1",
    [params.userId],
  );
  if (userActive) throw new AnalysisJobBusyError();
  const now = params.now ?? new Date();
  if (params.limitMemberDaily) await assertMemberDailyQuota({ one: dbOne }, params.userId, now);
  await assertStructureDailyQuota({ one: dbOne }, params.userId, now);

  const outstanding = await dbOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM analysis_jobs WHERE status IN ('queued', 'running') AND kind IN ('structure', 'restructure')",
  );
  if ((outstanding?.n ?? 0) >= getAnalysisJobBacklogMax()) throw new AnalysisQueueFullError();
  return null;
}

function toJob(row: Row): AnalysisJob {
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    status: row.status,
    input: JSON.parse(row.input_json) as AnalysisJobInput,
    result: row.result_json ? (JSON.parse(row.result_json) as unknown) : null,
    partial: row.partial_json ? (JSON.parse(row.partial_json) as AnalysisJobPartial) : null,
    error: row.error,
    attempts: row.attempts,
    claimedBy: row.claimed_by,
    claimToken: row.claim_token,
    availableAt: row.available_at,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

const COLUMNS = `id, user_id, kind, status, input_json, result_json, partial_json, error, attempts,
                 claimed_by, claim_token, available_at, created_at, started_at, finished_at`;
const SELECT = `SELECT ${COLUMNS} FROM analysis_jobs`;

export function restructureJobId(materialId: string, level: ResolutionLevel): string {
  return `${materialId}:${level}`;
}

export class AnalysisJobOwnershipError extends Error {
  constructor(readonly jobId: string) {
    super(`analysis job ${jobId} belongs to another user`);
    this.name = "AnalysisJobOwnershipError";
  }
}

export class AnalysisJobAdmissionError extends Error {
  constructor(
    readonly code: string,
    readonly status: 409 | 429 | 503,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AnalysisJobAdmissionError";
  }
}

export class AnalysisJobBusyError extends AnalysisJobAdmissionError {
  constructor() {
    super("analysis_busy", 409, "이미 분석 중인 자료가 있어요. 끝난 뒤 다시 시도해 주세요.");
    this.name = "AnalysisJobBusyError";
  }
}

export class AnalysisQueueFullError extends AnalysisJobAdmissionError {
  constructor() {
    super("analysis_queue_full", 503, "분석 요청이 많아요. 잠시 후 다시 시도해 주세요.", 60);
    this.name = "AnalysisQueueFullError";
  }
}

export class AnalysisDailyLimitError extends AnalysisJobAdmissionError {
  constructor(message = "오늘 AI 분석 사용량이 한도에 닿았어요. 내일 다시 시도해 주세요.") {
    super("analysis_daily_limit", 503, message, 3600);
    this.name = "AnalysisDailyLimitError";
  }
}

export class MemberDailyLimitError extends AnalysisJobAdmissionError {
  constructor(limit: number, secondsUntilReset: number, remaining = 0) {
    super(
      MEMBER_DAILY_LIMIT_CODE,
      429,
      remaining > 0
        ? `남은 크레딧은 ${remaining}이에요. ${remaining}쪽까지 골라 주세요.`
        : `오늘 ${limit}크레딧을 모두 썼어요. 내일 0시에 다시 채워져요.`,
      secondsUntilReset,
    );
    this.name = "MemberDailyLimitError";
  }
}

async function selectJob(executor: DbExecutor, id: string): Promise<AnalysisJob | null> {
  const row = await executor.one<Row>(`${SELECT} WHERE id = ?`, [id]);
  return row ? toJob(row) : null;
}

async function consumeDailyQuotaInTransaction(tx: DbExecutor, now: Date): Promise<void> {
  const limit = getAnalysisDailyLimit();
  if (limit === 0) return;
  const day = analysisUsageDay(now);
  await tx.run(
    "INSERT INTO analysis_daily_usage(day, jobs) VALUES (?, 0) ON CONFLICT (day) DO NOTHING",
    [day],
  );
  const updated = await tx.run(
    "UPDATE analysis_daily_usage SET jobs = jobs + 1 WHERE day = ? AND jobs < ?",
    [day, limit],
  );
  if (updated.changes !== 1) throw new AnalysisDailyLimitError();
}

function isActiveUserUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const dbError = error as { code?: string; constraint?: string; message?: string };
  return dbError.code === "23505" &&
    (dbError.constraint === "analysis_jobs_user_structure_active_unique" ||
      dbError.message?.includes("analysis_jobs_user_structure_active_unique") === true);
}

/**
 * Admit a new job or revive a failed one. The queue control row serializes the
 * idempotency, per-user, backlog, quota, and write decisions in one transaction.
 */
export async function createAnalysisJob(params: {
  id: string;
  userId: string;
  kind: AnalysisJobKind;
  input: AnalysisJobInput;
  now?: Date;
  /** 회원의 새 자료 분석(structure)이면 하루 상한을 잠금 안에서 확정한다. */
  limitMemberDaily?: boolean;
}): Promise<{ job: AnalysisJob; created: boolean }> {
  try {
    return await withTransaction(async (tx) => {
      await lockQueueControl(tx);

      const existing = await selectJob(tx, params.id);
      if (existing) {
        if (existing.userId !== params.userId) throw new AnalysisJobOwnershipError(params.id);
        if (!jobRunsAgain(existing)) return { job: existing, created: false };
      }

      if (params.kind === "grade") {
        const userActive = await tx.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM analysis_jobs WHERE user_id = ? AND status IN ('queued', 'running') AND kind = 'grade'",
          [params.userId],
        );
        if ((userActive?.n ?? 0) >= getGradeUserActiveMax()) throw new AnalysisJobBusyError();
      } else {
        const userActive = await tx.one(
          "SELECT 1 FROM analysis_jobs WHERE user_id = ? AND status IN ('queued', 'running') AND kind IN ('structure', 'restructure') LIMIT 1",
          [params.userId],
        );
        if (userActive) throw new AnalysisJobBusyError();
      }

      const outstanding = await tx.one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM analysis_jobs
          WHERE status IN ('queued', 'running')
            AND ${params.kind === "grade" ? "kind = 'grade'" : "kind IN ('structure', 'restructure')"}`,
      );
      const backlogMax = params.kind === "grade"
        ? getGradeJobBacklogMax()
        : getAnalysisJobBacklogMax();
      if ((outstanding?.n ?? 0) >= backlogMax) throw new AnalysisQueueFullError();

      const now = params.now ?? new Date();
      const timestamp = now.toISOString();
      // 서버 전체 쿼터를 쓰기 전에 본다 — 한도에 걸린 회원이 전체 쿼터를 깎지 않게.
      // 하루 크레딧을 먼저 쓰고 넘는 쪽만 충전 크레딧에서 뺀다.
      let purchasedSpend = 0;
      if (params.limitMemberDaily && params.kind === "structure") {
        const left = await assertMemberDailyQuota(tx, params.userId, now, mustFitCredits(params.input));
        if (left) purchasedSpend = Math.min(Math.max(0, jobCredits(params.input) - left.daily), left.purchased);
      }
      if (params.kind !== "grade") await assertStructureDailyQuota(tx, params.userId, now);
      await consumeDailyQuotaInTransaction(tx, now);

      if (existing) {
        const updated = await tx.run(
          `UPDATE analysis_jobs
              SET status = 'queued', input_json = ?, result_json = NULL, partial_json = NULL,
                  error = NULL, error_detail = NULL,
                  attempts = 0, claimed_by = NULL, claim_token = NULL, available_at = ?,
                  created_at = ?, started_at = NULL, finished_at = NULL
            WHERE id = ? AND (status = 'failed' OR (kind = 'restructure' AND status = 'done' AND result_json IS NULL))`,
          [JSON.stringify(params.input), timestamp, timestamp, params.id],
        );
        if (updated.changes !== 1) throw new Error(`analysis job ${params.id} changed during revival`);
      } else {
        await tx.run(
          `INSERT INTO analysis_jobs
             (id, user_id, kind, status, input_json, attempts, available_at, created_at)
           VALUES (?, ?, ?, 'queued', ?, 0, ?, ?)`,
          [params.id, params.userId, params.kind, JSON.stringify(params.input), timestamp, timestamp],
        );
      }
      // 되살린 작업이면 지난번 사용 기록을 이번 것으로 갈아 끼운다.
      if (params.kind === "structure") await setCreditSpend(tx, params.id, params.userId, purchasedSpend, timestamp);

      const job = await selectJob(tx, params.id);
      if (!job) throw new Error(`analysis job ${params.id} vanished after admission`);
      await recordJobConversion(job,"requested");
      return { job, created: true };
    });
  } catch (error) {
    if (isActiveUserUniqueViolation(error)) throw new AnalysisJobBusyError();
    throw error;
  }
}

export async function getAnalysisJobById(id: string): Promise<AnalysisJob | null> {
  const row = await dbOne<Row>(`${SELECT} WHERE id = ?`, [id]);
  return row ? toJob(row) : null;
}

export async function getAnalysisJobForUser(id: string, userId: string): Promise<AnalysisJob | null> {
  const row = await dbOne<Row>(`${SELECT} WHERE id = ? AND user_id = ?`, [id, userId]);
  return row ? toJob(row) : null;
}

export type ClaimOptions = {
  leaseMs?: number;
  /**
   * 서버 전체에서 임대가 살아 있는 running job 이 이만큼이면 가져가지 않는다. 배포 때 두 앱이 겹쳐도 분석
   * 메모리가 두 배가 되지 않게 하려는 것이다. 동시에 claim 하는 프로세스 수만큼 잠깐 넘을 수 있다(잠금 없이 센다).
   */
  maxRunning?: number | null;
};

/** Atomically claim the next available FIFO job with a fresh fencing token. */
export async function claimNextAnalysisJob(
  runnerId: string,
  now: Date = new Date(),
  kinds: readonly AnalysisJobKind[] | null = null,
  options: ClaimOptions = {},
): Promise<AnalysisJob | null> {
  const timestamp = now.toISOString();
  const token = randomUUID();
  const kindFilter = kinds && kinds.length > 0
    ? `AND kind IN (${kinds.map((kind) => `'${kind}'`).join(", ")})`
    : "";
  const maxRunning = options.maxRunning ?? null;
  const capFilter = maxRunning === null
    ? ""
    : `AND (SELECT COUNT(*) FROM analysis_jobs WHERE status = 'running' AND lease_until >= ?) < ${Math.floor(maxRunning)}`;
  const capParams = maxRunning === null ? [] : [timestamp];
  return withTransaction(async () => {
  const row = await dbOne<Row>(
    `WITH candidate AS (
       SELECT id
         FROM analysis_jobs
        WHERE status = 'queued' AND available_at <= ? ${kindFilter} ${capFilter}
        ORDER BY available_at, created_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE analysis_jobs AS job
        SET status = 'running', started_at = ?, attempts = attempts + 1,
            claimed_by = ?, claim_token = ?, partial_json = NULL, lease_until = ?
       FROM candidate
      WHERE job.id = candidate.id AND job.status = 'queued'
      RETURNING job.id, job.user_id, job.kind, job.status, job.input_json,
                job.result_json, job.partial_json, job.error, job.attempts, job.claimed_by,
                job.claim_token, job.available_at, job.created_at,
                job.started_at, job.finished_at`,
    [timestamp, ...capParams, timestamp, runnerId, token, leaseUntil(now, options.leaseMs ?? getAnalysisJobLeaseMs())],
  );
  if (!row) return null;
  const job = toJob(row);
  recordAnalysisQueueClaimed(job);
  await recordJobConversion(job,"started");
  return job;
  });
}

/**
 * Persist an AI result under the current fencing token before any derived writes.
 * A crash after this point can finish DB work without paying for the model again.
 */
export async function stageAnalysisJobResult(
  id: string,
  claimToken: string,
  result: unknown,
): Promise<boolean> {
  const updated = await dbRun(
    `UPDATE analysis_jobs SET result_json = ?
      WHERE id = ? AND status = 'running' AND claim_token = ?`,
    [JSON.stringify(result), id, claimToken],
  );
  return updated.changes === 1;
}

/** Release a claim after a post-AI DB failure while retaining the staged result. */
export async function requeueStagedAnalysisJob(
  id: string,
  claimToken: string,
  delayMs: number,
): Promise<boolean> {
  const availableAt = new Date(Date.now() + Math.max(0, delayMs)).toISOString();
  const updated = await dbRun(
    `UPDATE analysis_jobs
        SET status = 'queued', available_at = ?, started_at = NULL,
            claimed_by = NULL, claim_token = NULL
      WHERE id = ? AND kind = 'grade' AND status = 'running'
        AND claim_token = ? AND result_json IS NOT NULL`,
    [availableAt, id, claimToken],
  );
  if (updated.changes === 1) {
    const job = await getAnalysisJobById(id);
    if (job) recordAnalysisQueueRequeued(job);
  }
  return updated.changes === 1;
}

/**
 * 종료하는 프로세스가 끝내지 못한 job 을 대기열로 돌려준다. 배포로 끊긴 것은 job 탓이 아니므로
 * 이번 claim 이 올린 시도 횟수를 되돌린다 — 배포가 두 번 겹쳐도 `server_restart` 로 영구 실패하지 않는다.
 * `available_at` 은 그대로라 대기열 앞자리를 지킨다. 저장해 둔 AI 결과(`result_json`)는 남겨서
 * 다음 실행이 같은 결과를 다시 사지 않는다. 토큰을 지우므로 계속 돌던 옛 실행기의 쓰기는 버려진다.
 */
export async function handBackAnalysisJob(id: string, claimToken: string): Promise<boolean> {
  const updated = await dbRun(
    `UPDATE analysis_jobs
        SET status = 'queued', attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
            started_at = NULL, partial_json = NULL, claimed_by = NULL, claim_token = NULL, lease_until = NULL
      WHERE id = ? AND status = 'running' AND claim_token = ?`,
    [id, claimToken],
  );
  return updated.changes === 1;
}

/** 실행기가 살아 있는 동안 자기 job 들의 임대를 늘린다. 이미 끝났거나 claim 을 잃은 job 은 건드리지 않는다. */
export async function renewAnalysisJobLeases(
  claimTokens: readonly string[],
  now: Date = new Date(),
  leaseMs: number = getAnalysisJobLeaseMs(),
): Promise<number> {
  if (claimTokens.length === 0) return 0;
  const updated = await dbRun(
    `UPDATE analysis_jobs SET lease_until = ?
      WHERE status = 'running' AND claim_token IN (${claimTokens.map(() => "?").join(", ")})`,
    [leaseUntil(now, leaseMs), ...claimTokens],
  );
  return updated.changes;
}

export async function hasValidAnalysisClaim(id: string, claimToken: string): Promise<boolean> {
  return Boolean(
    await dbOne(
      "SELECT 1 FROM analysis_jobs WHERE id = ? AND status = 'running' AND claim_token = ?",
      [id, claimToken],
    ),
  );
}

async function selectClaimedJob(
  tx: DbExecutor,
  id: string,
  claimToken: string,
): Promise<AnalysisJob | null> {
  const row = await tx.one<Row>(
    `${SELECT} WHERE id = ? AND status = 'running' AND claim_token = ? FOR UPDATE`,
    [id, claimToken],
  );
  return row ? toJob(row) : null;
}

async function markGuestReady(tx: DbExecutor, job: AnalysisJob, now: string): Promise<void> {
  const trial = job.input.guestTrial;
  if (!trial) return;
  const updated = await tx.run(
    `UPDATE guest_trials SET status = 'ready', updated_at = ?
      WHERE user_id = ? AND session_id = ? AND material_id = ? AND status = 'structuring'`,
    [now, job.userId, trial.sessionId, trial.materialId],
  );
  if (updated.changes !== 1) throw new Error("게스트 체험 상태를 완료하지 못했습니다.");
}

async function releaseGuest(tx: DbExecutor, job: AnalysisJob): Promise<void> {
  const trial = job.input.guestTrial;
  if (!trial) return;
  await tx.run(
    `DELETE FROM guest_trials
      WHERE user_id = ? AND session_id = ? AND material_id = ? AND status = 'structuring'`,
    [job.userId, trial.sessionId, trial.materialId],
  );
}

/** Finish only the currently fenced claim. Guest readiness commits in the same transaction. */
/**
 * 구조화 중간 상태를 적는다 (SCRUM-539 후속).
 *
 * 러너가 메모리에 들고 있는 스냅샷을 통째로 덮어쓴다 — job 하나는 claim token 하나가
 * 독점하므로 읽고-고쳐-쓰기 경합이 없고, UPDATE 한 번이면 끝난다. 펜싱 조건은
 * `completeAnalysisJob`과 같다: 클레임을 잃은 옛 실행기는 아무것도 못 적는다.
 *
 * 실패해도 던지지 않는다 — 중간 표시가 한 번 늦는 것과 분석이 죽는 것을 맞바꿀 수 없다.
 */
export async function savePartialTopics(
  id: string,
  claimToken: string,
  partial: AnalysisJobPartial,
): Promise<boolean> {
  try {
    const updated = await dbRun(
      `UPDATE analysis_jobs
          SET partial_json = ?
        WHERE id = ? AND status = 'running' AND claim_token = ?`,
      [JSON.stringify(partial), id, claimToken],
    );
    return updated.changes === 1;
  } catch {
    return false;
  }
}

export async function completeAnalysisJob(
  id: string,
  claimToken: string,
  result: unknown,
  options: {
    /**
     * done 과 같은 트랜잭션에서 돌릴 쓰기 — 새 자료 분석은 여기서 자료 행을 만든다.
     * 던지면 done 도 되돌아가고 호출부가 실패로 닫는다(회원 한도에서 빠진다).
     */
    inTransaction?: () => Promise<unknown>;
  } = {},
): Promise<boolean> {
  const completed = await withTransaction(async (tx) => {
    const job = await selectClaimedJob(tx, id, claimToken);
    if (!job) return null;
    const now = new Date().toISOString();
    await markGuestReady(tx, job, now);
    await options.inTransaction?.();
    const updated = await tx.run(
      `UPDATE analysis_jobs
          SET status = 'done', result_json = ?, partial_json = NULL, error = NULL, finished_at = ?
        WHERE id = ? AND status = 'running' AND claim_token = ?`,
      [JSON.stringify(result), now, id, claimToken],
    );
    if (updated.changes === 1) await recordJobConversion(job,"completed");
    return updated.changes === 1 ? { job, finishedAt: now } : null;
  });
  if (completed) recordAnalysisQueueTerminal(completed.job, "completed", completed.finishedAt);
  return completed !== null;
}

/** Fail only the currently fenced claim. Guest release commits in the same transaction. */
export async function failAnalysisJob(
  id: string,
  claimToken: string,
  error: string,
  errorClass?: AnalysisFailureClass,
  /** 관리 화면용 개발자 기록(SCRUM-772). `error` 는 사용자에게 보이는 문구다. */
  errorDetail: string | null = null,
): Promise<boolean> {
  const failed = await withTransaction(async (tx) => {
    const job = await selectClaimedJob(tx, id, claimToken);
    if (!job) return null;
    const now = new Date().toISOString();
    await releaseGuest(tx, job);
    const updated = await tx.run(
      `UPDATE analysis_jobs
          SET status = 'failed', partial_json = NULL, error = ?, error_detail = ?, error_class = ?, finished_at = ?
        WHERE id = ? AND status = 'running' AND claim_token = ?`,
      // error_class 는 묶기용이다 — error 는 사용자 문구, error_detail 은 8KB 자유 텍스트라
      // 둘 다 GROUP BY 가 안 된다 (SCRUM-766).
      [error, errorDetail, errorClass ?? null, now, id, claimToken],
    );
    // 하루 크레딧이 실패한 작업을 세지 않는 것과 같은 규칙 — 「외울 내용 없음」은 모델이 다 읽었으니 돌려주지 않는다.
    if (updated.changes === 1 && error !== NOTHING_TO_MEMORIZE_MESSAGE) await setCreditSpend(tx, id, job.userId, 0, now);
    if (updated.changes === 1) await recordJobConversion(job,"failed",errorClass ?? "other");
    return updated.changes === 1 ? { job, finishedAt: now } : null;
  });
  if (failed) recordAnalysisQueueTerminal(failed.job, "failed", failed.finishedAt, errorClass);
  return failed !== null;
}

/** Queue position uses the exact same tuple ordering as claim. */
export async function countQueuedBefore(job: AnalysisJob): Promise<number> {
  const row = await dbOne<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM analysis_jobs
      WHERE status = 'queued'
        AND (available_at < ?
          OR (available_at = ? AND created_at < ?)
          OR (available_at = ? AND created_at = ? AND id < ?))`,
    [job.availableAt, job.availableAt, job.createdAt, job.availableAt, job.createdAt, job.id],
  );
  return row?.n ?? 0;
}

// [발췌] 생략: 대기·실행 중 작업 수 집계 countOutstandingAnalysisJobs (원본 약 6줄)

export type RecoveryResult = {
  requeued: number;
  requeuedJobs: AnalysisJob[];
  failed: AnalysisJob[];
};

/**
 * 주인이 죽은 running job 을 대기열로 되돌린다. Invalidating the old token fences any old executor;
 * only jobs below the attempts ceiling return to the queue.
 *
 * `deadOwnerPrefix` 로 무엇을 죽었다고 볼지 정한다(무중단 배포 2단계).
 * - 생략: running 전부(실행기가 하나뿐이라고 가정하던 예전 기동 복구. 테스트·수동 복구용).
 * - 문자열: 그 접두사로 claim 한 job(기동하는 프로세스의 자리 — 같은 자리의 이전 프로세스는 확실히 죽었다)
 *   + 임대가 지났거나 없는 job. 다른 자리에서 살아 있는 실행기의 job 은 건드리지 않는다.
 * - null: 임대가 지났거나 없는 job 만(주기 정리).
 */
export async function recoverAnalysisJobs(
  now: Date = new Date(),
  deadOwnerPrefix?: string | null,
): Promise<RecoveryResult> {
  const timestamp = now.toISOString();
  const scope = deadOwnerPrefix === undefined
    ? { sql: "", params: [] as unknown[] }
    : deadOwnerPrefix === null
      ? { sql: "AND (lease_until IS NULL OR lease_until < ?)", params: [timestamp] }
      : {
        sql: "AND (left(claimed_by, ?) = ? OR lease_until IS NULL OR lease_until < ?)",
        params: [deadOwnerPrefix.length, deadOwnerPrefix, timestamp],
      };
  const reason = deadOwnerPrefix === null ? "lease" : "restart";
  const result = await withTransaction(async (tx) => {
    await lockQueueControl(tx);
    const rows = await tx.many<Row>(
      `${SELECT} WHERE status = 'running' ${scope.sql} ORDER BY available_at, created_at, id FOR UPDATE`,
      scope.params,
    );
    const failed: AnalysisJob[] = [];
    const requeuedJobs: AnalysisJob[] = [];
    let requeued = 0;
    for (const row of rows) {
      const job = toJob(row);
      if (job.attempts >= MAX_JOB_ATTEMPTS && !(job.kind === "grade" && job.result !== null)) {
        await releaseGuest(tx, job);
        await tx.run(
          `UPDATE analysis_jobs
              SET status = 'failed', partial_json = NULL, error = ?, error_detail = ?,
                  error_class = 'server_restart', finished_at = ?,
                  claimed_by = NULL, claim_token = NULL, lease_until = NULL
            WHERE id = ? AND status = 'running'`,
          // 갈래는 아래 recordAnalysisQueueTerminal 이 쓰는 것과 같은 값이다 (SCRUM-766).
          [
            "서버가 재시작되어 분석이 중단됐어요. 다시 시도해 주세요.",
            // 실행 도중 프로세스가 죽었다 — 예외가 없으니 남길 수 있는 건 마지막 실행의 흔적뿐이다.
            (reason === "lease"
              ? `[lease] 실행기의 임대가 끝나(멈췄거나 죽음) 주기 정리가 실패 처리했다. 시도 ${job.attempts}/${MAX_JOB_ATTEMPTS} 소진.\n`
              : `[restart] 서버 재시작 복구 때 실행 중이던 작업이라 실패 처리했다. 시도 ${job.attempts}/${MAX_JOB_ATTEMPTS} 소진.\n`) +
              `마지막 실행자 ${job.claimedBy ?? "—"} · 시작 ${job.startedAt ?? "—"} · 복구 ${timestamp}\n` +
              `로그: requestId job:${job.id} · analysisSessionId ${job.input.sessionId ?? "—"}`,
            timestamp,
            job.id,
          ],
        );
        await setCreditSpend(tx, job.id, job.userId, 0, timestamp);
        failed.push({
          ...job,
          status: "failed",
          claimedBy: null,
          claimToken: null,
          finishedAt: timestamp,
        });
      } else {
        await tx.run(
          `UPDATE analysis_jobs
              SET status = 'queued', started_at = NULL, partial_json = NULL,
                  claimed_by = NULL, claim_token = NULL, lease_until = NULL
            WHERE id = ? AND status = 'running'`,
          [job.id],
        );
        requeued += 1;
        requeuedJobs.push({
          ...job,
          status: "queued",
          claimedBy: null,
          claimToken: null,
          startedAt: null,
        });
      }
    }
    return { requeued, requeuedJobs, failed };
  });
  for (const job of result.requeuedJobs) recordAnalysisQueueRequeued(job);
  for (const job of result.failed) {
    recordAnalysisQueueTerminal(job, "failed", timestamp, "server_restart");
    // 재시작으로 끝난 job 도 v2 실패로 남긴다 — 빠지면 구조화·채점 실패율이 낮게 잡힌다.
    // 상태는 이미 커밋됐다. 분석 기록이 실패해도 기동 복구를 멈추지 않는다.
    await recordJobConversion(job, "failed", "server_restart").catch(() => undefined);
  }
  return result;
}

export async function purgeFinishedJobs(now: Date = new Date()): Promise<AnalysisJob[]> {
  const cutoff = new Date(now.getTime() - FINISHED_JOB_TTL_MS).toISOString();
  const rows = await dbMany<Row>(
    `DELETE FROM analysis_jobs WHERE status IN ('done', 'failed') AND finished_at < ?
     RETURNING ${COLUMNS}`,
    [cutoff],
  );
  return rows.map(toJob);
}

/**
 * 결과를 넘겨준 지 `JOB_RESULT_TTL_MS` 가 지난 done job 의 결과·미리보기 JSON 을 비운다.
 * 행(상태·시간·원본 키)은 `purgeFinishedJobs` 가 지울 때까지 남는다. 비운 행 수를 돌려준다.
 */
export async function clearExpiredJobResults(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - JOB_RESULT_TTL_MS).toISOString();
  const { changes } = await dbRun(
    `UPDATE analysis_jobs SET result_json = NULL, partial_json = NULL
      WHERE status = 'done' AND finished_at < ?
        AND (result_json IS NOT NULL OR partial_json IS NOT NULL)`,
    [cutoff],
  );
  return changes;
}

/** 결과를 비운 done job — 화면에는 끝난 지 오래돼 없는 작업과 같다. */
export function jobResultCleared(job: AnalysisJob): boolean {
  return job.status === "done" && job.result === null;
}

/**
 * 같은 id 로 다시 받으면 새로 돌리는 job — 실패한 job, 그리고 결과를 비운 재구조화 job.
 * 재구조화 id 는 `자료:레벨` 로 고정이라, 7일 전에 같은 레벨로 바꾼 자료를 다시 바꾸면 결과 없는 done job 이
 * 그대로 돌아와 화면이 404 를 받았다(행을 90일 남기면서 생긴 구멍). 업로드 구조화는 원본 키가 행에 있어
 * 덮어쓰지 않는다 — 그쪽 id 는 업로드마다 새로 만든다.
 */
export function jobRunsAgain(job: AnalysisJob): boolean {
  return job.status === "failed" || (job.kind === "restructure" && jobResultCleared(job));
}

// [발췌] 생략: 대기·실행 중 작업 목록 조회 listOutstandingAnalysisJobs (원본 약 7줄)

export async function recordJobConversion(job:AnalysisJob, stage:"requested"|"started"|"completed"|"failed", failureReason?:AnalysisFailureClass) {
  await enqueueAnalytics({event:`${job.kind==="grade"?"grading":"structure"}_${stage}_v2`,aggregateType:"analysis_job",
    aggregateId:`${job.id}:${job.createdAt}:${stage === "started" ? job.attempts : 0}`,ownerId:job.userId,context:job.input.analyticsContext,
    properties:{...(job.kind==="grade"?{grading_scope:"topic"}:{}),attempt_no:job.attempts,source_kind:job.input.sourceKind,level:job.input.level,
      ...(failureReason?{failure_kind:"processing",failure_reason:failureReason}:{})}});
}
