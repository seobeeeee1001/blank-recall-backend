// 이 파일은 원본 1360줄 중 일부를 발췌한 것입니다.
/**
 * Process-singleton bounded analysis runner (SCRUM-454).
 *
 * Current deployment boundary: one runner process and no rolling overlap. Execution is
 * at-least-once; a crash may duplicate a Gemini call, while claim-token fencing prevents
 * an obsolete executor from committing results, guest state, metrics, or input cleanup.
 * Heartbeats, stale sweeping, and graceful drain are deliberately follow-up work.
 *
 * Slot liveness (2026-10-13 incident): a slot used to be returned only when the job
 * promise settled, so one await that never settled held the slot until restart. Two
 * bounds now guarantee the return — work after the terminal commit has its own budget
 * (`ANALYSIS_POST_COMMIT_TIMEOUT_MS`), and the runner reclaims any slot whose job
 * outlives `ANALYSIS_JOB_SLOT_TIMEOUT_MS`. Neither can cancel the stuck promise, so a
 * reclaimed executor may still be in memory; fencing keeps it from committing.
 */

import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { ZodError } from "zod";
import { getMaterialSource, insertAnalyzedMaterial, listPastWrongBlanks, listWordChoiceOptions, type CreateMaterialDraftInput } from "../db/filesystem";
import {
  deleteJobInputs,
  readFigureLabels,
  readDocumentPdf,
  readJobInput,
  replaceJobInput,
  warmStorageCredentials,
} from "../images/store";
import { startMaterialSourceStore } from "../images/materialSource";
import { recordServerProductMetric } from "../metrics/server";
import {
  logError,
  logEvent,
  runWithRequestContext,
  type AnalysisFailureClass,
} from "../observability/logger";
import { getAnalysisModelSummary, getStructureOcrHintEnabled } from "./config";
import { wordChoiceGrade, wrongPicks, type WrongPick } from "./wordChoiceGrade";
import {
  claimNextAnalysisJob,
  clearExpiredJobResults,
  completeAnalysisJob,
  failAnalysisJob,
  getAnalysisJobBacklogMax,
  getAnalysisJobLeaseMs,
  handBackAnalysisJob,
  MAX_JOB_ATTEMPTS,
  purgeFinishedJobs,
  requeueStagedAnalysisJob,
  recoverAnalysisJobs,
  renewAnalysisJobLeases,
  savePartialTopics,
  stageAnalysisJobResult,
  type AnalysisJob,
  type AnalysisJobKind,
  type GradeAnalysisJobInput,
  type AnalysisJobPartial,
} from "./jobs";
import {
  commitStagedGradeJob,
  expireGradingInputs,
  failGradeJob,
} from "./gradingSessions";
import {
  emitAnalysisQueueSnapshot,
  recordAnalysisQueueHandedBack,
  type AnalysisQueueSnapshot,
} from "./queueObservability";
import {
  AnalysisProviderRequestError,
  AnalysisProviderTransportError,
  AnalysisOutputTruncatedError,
  describeAnalysisFailure,
  isInvalidPdfRejection,
  isProviderRequestFailure,
  redactCredentials,
} from "./provider";
import { notifyStructureDone } from "../push/structureDone";
import { pageLabel } from "../documents/units";
import { linkUnitMaterial } from "../db/documents";
import { RunLogger, type RunInputRef } from "./runLogger";
import { curriculumSchema, INVALID_PDF_MESSAGE, isClozeLevel, type Curriculum, type StudySource } from "./types";
import { topicResultFromGrade } from "../ui/grading";
// [발췌] 생략: 발췌에서 빠진 부분(모델 호출·그림 준비·채점 본문)만 쓰는 import 17개

export const DEFAULT_ANALYSIS_JOB_CONCURRENCY = 2;
export const DEFAULT_ANALYSIS_RUNNER_POLL_MS = 1_000;
export const DEFAULT_ANALYSIS_QUEUE_SNAPSHOT_MS = 60_000;
/**
 * terminal commit 뒤 부가 작업(run 로그·그림 준비·지표) 전체의 상한. 운영 실측(2026-10-12, 149건)에서
 * commit 부터 슬롯 반납까지 구조화는 중앙값 1.25초·최대 84.9초(그림 준비 포함), 채점은 최대 1.8초였다.
 */
export const DEFAULT_ANALYSIS_POST_COMMIT_TIMEOUT_MS = 300_000;
/** job 하나가 슬롯을 잡을 수 있는 상한. 실측 최장 실행(재시도 포함 약 9분)의 두 배를 둔다. */
export const DEFAULT_ANALYSIS_JOB_SLOT_TIMEOUT_MS = 1_200_000;
/** 슬롯은 잡혀 있는데 DB에는 그만큼 실행 중인 job이 없는 상태가 이만큼 이어지면 알린다. */
export const DEFAULT_ANALYSIS_RUNNER_STALL_ALERT_MS = 600_000;
/**
 * 종료 신호 뒤 실행 중인 job 이 끝나기를 기다리는 상한(ms). 넘기면 대기열에 돌려준다.
 * 컨테이너 종료 유예(docker-compose.yml stop_grace_period 30초) 안에서 HTTP 정리까지 끝나야 하므로 짧게 둔다.
 */
export const DEFAULT_ANALYSIS_SHUTDOWN_DRAIN_MS = 10_000;

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

export function getAnalysisJobConcurrency(): number {
  return positiveIntegerEnv("ANALYSIS_JOB_CONCURRENCY", DEFAULT_ANALYSIS_JOB_CONCURRENCY);
}

export function getAnalysisRunnerPollMs(): number {
  return positiveIntegerEnv("ANALYSIS_RUNNER_POLL_MS", DEFAULT_ANALYSIS_RUNNER_POLL_MS);
}

export function getAnalysisPostCommitTimeoutMs(): number {
  return positiveIntegerEnv("ANALYSIS_POST_COMMIT_TIMEOUT_MS", DEFAULT_ANALYSIS_POST_COMMIT_TIMEOUT_MS);
}

export function getAnalysisJobSlotTimeoutMs(): number {
  return positiveIntegerEnv("ANALYSIS_JOB_SLOT_TIMEOUT_MS", DEFAULT_ANALYSIS_JOB_SLOT_TIMEOUT_MS);
}

export function getAnalysisShutdownDrainMs(): number {
  const raw = process.env.ANALYSIS_SHUTDOWN_DRAIN_MS?.trim();
  const parsed = raw ? Number(raw) : NaN;
  // 0 은 "기다리지 않고 바로 돌려준다"는 뜻이라 허용한다.
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_ANALYSIS_SHUTDOWN_DRAIN_MS;
}

/**
 * 이 프로세스가 앉은 자리 이름. 같은 자리에는 한 번에 프로세스 하나만 있으므로(compose 서비스 하나 = 컨테이너 하나),
 * 기동할 때 같은 자리 이름으로 잡힌 running job 은 이전 프로세스가 죽으며 남긴 것이라 바로 되돌려도 된다.
 * 배포가 컨테이너를 새로 만들어도 이름이 같도록 compose 가 `ANALYSIS_RUNNER_SLOT` 을 준다. 없으면 호스트 이름.
 */
export function getAnalysisRunnerSlot(): string {
  return process.env.ANALYSIS_RUNNER_SLOT?.trim() || hostname();
}

export function getAnalysisRunnerStallAlertMs(): number {
  return positiveIntegerEnv("ANALYSIS_RUNNER_STALL_ALERT_MS", DEFAULT_ANALYSIS_RUNNER_STALL_ALERT_MS);
}

export function userFacingError(error: unknown, kind: AnalysisJobKind): string {
  // 구조화가 시간 초과·출력 상한에 걸리면 같은 자료로 다시 해도 또 걸린다 — 나눠 올리라고 한다(SCRUM-774).
  if (kind !== "grade" && ["timeout", "max_tokens"].includes(classifyAnalysisFailure(error))) {
    return "자료 안에 내용이 너무 많아요. 한 번에 인출할 만큼만 나눠서 올려 주세요.";
  }
  if (isInvalidPdfRejection(error)) return INVALID_PDF_MESSAGE;
  if (error instanceof AnalysisProviderRequestError || error instanceof AnalysisProviderTransportError) {
    return "AI 분석 요청이 실패했어요. 잠시 후 다시 시도해 주세요.";
  }
  if (error instanceof ZodError || error instanceof SyntaxError) {
    return "AI 분석 응답을 읽지 못했어요. 다시 시도해 주세요.";
  }
  if (error instanceof Error && error.message) return error.message;
  return "분석 중 알 수 없는 오류가 났어요.";
}

/** 최종 실패의 원인 갈래(SCRUM-765). 위 문구는 403·503·시간 초과를 한 문장으로 묶어서 따로 가른다. */
export function classifyAnalysisFailure(error: unknown): AnalysisFailureClass {
  if (error instanceof AnalysisProviderRequestError) {
    if (error.status === 401 || error.status === 403) return "access_denied";
    if (error.status === 429) return "rate_limited";
    if (error.status === 408) return "timeout";
    return error.status >= 500 ? "provider_5xx" : "provider_4xx";
  }
  if (error instanceof AnalysisProviderTransportError) return error.kind;
  if (error instanceof ZodError) return "schema";
  if (error instanceof SyntaxError) return "json_parse";
  if (error instanceof AnalysisOutputTruncatedError) return "max_tokens";
  if (error instanceof JobInputMissingError) return "input_missing";
  return "other";
}

/**
 * 관리 화면에서 개발자가 볼 실패 기록(SCRUM-772). 사용자 문구(`userFacingError`)는 원인을 뭉개므로
 * 실패 갈래·프로바이더 진단(상태·사유·응답 본문)·원인 체인·시도·로그 찾을 키·스택을 다 담는다.
 * 우리 쪽 문자열에 섞일 수 있는 자격증명은 지운다. 행 하나가 커지지 않게 자른다.
 */
export function analysisFailureDetail(
  error: unknown,
  job: Pick<AnalysisJob, "id" | "kind" | "attempts" | "input">,
  durationMs: number,
): string {
  const lines = [
    `[${classifyAnalysisFailure(error)}] ${describeAnalysisFailure(error)}`,
    `작업 ${job.kind} · 시도 ${job.attempts}/${MAX_JOB_ATTEMPTS} · ${(durationMs / 1000).toFixed(1)}초 · 형식 ${job.input.sourceKind ?? "—"}`,
    `로그: requestId job:${job.id} · analysisSessionId ${job.input.sessionId ?? "—"}`,
  ];
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 1; cause !== undefined && cause !== null && depth <= 5; depth++) {
    lines.push(`원인 ${depth}: ${cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)}`);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  if (error instanceof Error && error.stack) lines.push("", error.stack);
  return redactCredentials(lines.join("\n")).slice(0, 8_000);
}

class JobInputMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobInputMissingError";
  }
}

// [발췌] 생략: 실행할 입력 읽기(loadStudySource: 업로드·PDF 단원·기존 자료)와 누운 사진 세우기(uprightJobPhoto) (원본 약 85줄)

type AnalysisOutput = {
  result: Curriculum;
  afterCommit?: () => Promise<unknown> | null;
};

// [발췌] 생략: 구조화 진행 미리보기 기록기(createPartialRecorder)와 모델 호출·그림 찾기를 묶는 analyze (원본 약 124줄)

/**
 * terminal commit 뒤에 남은 부가 작업의 단계 이름. 시간 초과 로그가 어느 await 에서 멈췄는지 말해 준다.
 * 2026-10-13 장애는 `run_log` 였다 — CloudWatch 로그만으로는 가를 수 없었고, 호스트의 run.json 기록
 * 시각과 그림 준비 이벤트를 맞춰 보고서야 run.json 기록 뒤의 Langfuse flush 로 좁혔다.
 */
type PostCommitStep = "run_log" | "figure_prep" | "material_source" | "product_metric";

/**
 * 새 자료 업로드의 분석이 성공하면 만들 자료 행. 재구조화·자료 재분석은 이미 자료가 있어 없다.
 * 화면의 `/draft`와 같은 모양(제목은 첫 대주제)으로 만들어, 뒤이어 오는 `/draft`가 그대로 이어받는다.
 */
/** 쪽 표기뿐인 단원 이름(「20–21, 24쪽」)을 대주제 앞 둘(「프로세스 · 스레드」)로. 이름이 있었으면 그대로. */
export function documentUnitTitle(title: string, pages: readonly number[], curriculum: Curriculum): string {
  if (title !== pageLabel(pages)) return title;
  const topics = curriculum.topics.map((topic) => topic.title?.trim()).filter(Boolean).slice(0, 2);
  return topics.length > 0 ? topics.join(" · ") : title;
}

function uploadedMaterialDraft(job: AnalysisJob, result: Curriculum): CreateMaterialDraftInput | null {
  const { source, materialId } = job.input;
  if (job.kind !== "structure" || (source.type !== "upload" && source.type !== "document") || !materialId) return null;
  // `/draft`가 저장하는 것과 같은 정규화 — 뒤이은 `/draft`의 갱신이 커리큘럼을 바꾸지 않게.
  const curriculum = curriculumSchema.parse(result);
  return {
    materialId,
    userId: job.userId,
    // PDF 단원은 단원 제목 그대로 — 문서 화면과 자료 목록이 같은 이름으로 이어진다. 제목 후보가 없어 「20–21쪽」뿐이면
    // 구조화한 대주제 앞 둘로(11/4 「쪽수만 적어 주냐, 불친절」).
    title: source.type === "document" ? documentUnitTitle(source.title, source.pages, curriculum) : curriculum.topics[0]?.title?.trim() || "학습 자료",
    folderId: job.input.folderId ?? null,
    sourceKind: job.input.sourceKind,
    sourceText: job.input.sourceKind === "text" && source.type === "upload" ? source.text : null,
    curriculum,
    level: job.input.level,
  };
}

/**
 * `work` 가 `timeoutMs` 안에 끝났는지. 넘겨도 `work` 는 취소되지 않고 뒤에서 계속 돈다 —
 * 호출부가 기다리기를 그만둘 뿐이다. 실패(reject)는 예전처럼 호출부로 던진다.
 */
async function settledWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([work.then(() => true as const), expired]);
  } finally {
    clearTimeout(timer);
  }
}

function logPostCommitTimeout(job: AnalysisJob, step: PostCommitStep, timeoutMs: number) {
  logEvent("error", "analysis.job.post_commit_timeout", {
    operation: `${job.kind}:${step}`,
    durationMs: timeoutMs,
    attempt: job.attempts,
  });
}

/** terminal 상태가 이미 저장된 뒤의 run 로그 마감. 끝나지 않아도 슬롯은 돌려준다. */
async function finishRunLogWithin(
  logger: RunLogger | null,
  result: unknown,
  error: string | null,
  job: AnalysisJob,
  timeoutMs: number,
): Promise<void> {
  if (!logger) return;
  if (await settledWithin(logger.finish(result, error), timeoutMs)) return;
  logPostCommitTimeout(job, "run_log", timeoutMs);
}

function logDiscarded(job: AnalysisJob, phase: "complete" | "fail") {
  logEvent("warning", "analysis.job.stale_result_discarded", {
    operation: `${job.kind}:${job.id}:${phase}:runner=${job.claimedBy ?? "unknown"}`,
  });
}

// [발췌] 생략: 채점 보조 조회: 그림 라벨 채점표, 단어 선택 보기, 사람별 채점 기준, 지난 오답 (원본 약 45줄)

async function executeGradeJob(
  job: AnalysisJob,
  claimToken: string,
  postCommitTimeoutMs: number,
): Promise<void> {
  const input = job.input as GradeAnalysisJobInput;
  if (input.source.type !== "grade") throw new Error(`grade job ${job.id} has invalid input`);
  const started = performance.now();
  let logger: RunLogger | null = null;
  // 클로저 안에서 채우므로 TS 가 null 로 좁히지 않게 상자에 담는다.
  const wordChoice: { picks: WrongPick[] | null } = { picks: null };
  let staged = job.result !== null;
  let committed = false;
  try {
    let result = job.result;
    // [발췌] 생략: 개발 서버 전용 가짜 채점 (원본 약 18줄)
    if (!staged) {
      logger = await RunLogger.create(getAnalysisModelSummary(), input.sessionId, input.level, {
        materialId: input.materialId,
      });
      let grade;
      // [발췌] 생략: 채점 본문: 빈 답안·단어 선택·그림 라벨 판정, 글·사진 채점 모델 호출 (원본 약 52줄)
      result = topicResultFromGrade(
        {
          topicId: input.topic.id,
          title: input.topic.title,
          question: input.topic.question,
          answer: input.source.answerText ?? "",
        },
        input.topic,
        grade,
        input.fills ?? undefined,
      );
      if (!await stageAnalysisJobResult(job.id, claimToken, result)) {
        logDiscarded(job, "complete");
        return;
      }
      staged = true;
    }

    const commitResult = await commitStagedGradeJob(job.id, claimToken);
    if (!commitResult.committed) {
      logDiscarded(job, "complete");
      return;
    }
    committed = true;
    // 자료 id·레벨을 run 로그에 같이 남긴다 — 질문 칩 A/B(lib/experiments/questionChips.ts)를 자료 id 로 가르고,
    // 칩이 서는 백지(L3)만 센다. run 기록에는 원래 둘 다 없었다.
    const logged =
      result && typeof result === "object"
        ? { ...result, materialId: input.materialId, level: input.level, ...(wordChoice.picks && { wordChoiceWrongPicks: wordChoice.picks }) }
        : result;
    await finishRunLogWithin(logger, logged, null, job, postCommitTimeoutMs);
    logEvent("info", "analysis.grade.completed", {
      operation: job.id,
      attempt: job.attempts,
    });
  } catch (error) {
    if (committed) {
      logError("analysis.grade.post_commit_failed", error, { operation: job.id });
      return;
    }
    if (staged) {
      // The model output is already durable. Only retry the DB finalization, with
      // bounded exponential delay, and never invoke the provider again.
      const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(job.attempts, 5));
      const requeued = await requeueStagedAnalysisJob(job.id, claimToken, delayMs).catch(() => false);
      logError("analysis.grade.persist_failed", error, {
        operation: job.id,
        finalFailure: !requeued,
        durationMs: delayMs,
      });
      return;
    }
    const message = userFacingError(error, job.kind);
    const detail = analysisFailureDetail(error, job, performance.now() - started);
    if (!await failGradeJob(job.id, claimToken, message, classifyAnalysisFailure(error), detail)) {
      logDiscarded(job, "fail");
      return;
    }
    logError("analysis.grade.failed", error, {
      operation: job.id,
      ...(isProviderRequestFailure(error) && { finalFailure: true }),
    });
    await finishRunLogWithin(logger, null, describeAnalysisFailure(error), job, postCommitTimeoutMs);
  }
}

/**
 * Execute a job already claimed by the bounded runner. This function never claims by id:
 * claim order and slot ownership are both decided by the runner.
 */
export type ClaimedJobOptions = {
  /** terminal commit 뒤 부가 작업의 상한(ms). 기본 `ANALYSIS_POST_COMMIT_TIMEOUT_MS`. */
  postCommitTimeoutMs?: number;
  /** 테스트에서 지표 기록을 갈아끼운다 — commit 뒤 await 가 멈춘 상황을 주입한다. */
  recordMetric?: typeof recordServerProductMetric;
};

export async function runClaimedAnalysisJob(
  job: AnalysisJob,
  options: ClaimedJobOptions = {},
): Promise<void> {
  const claimToken = job.claimToken;
  if (!claimToken || job.status !== "running") {
    throw new Error(`analysis job ${job.id} is missing a running claim token`);
  }
  const postCommitTimeoutMs = options.postCommitTimeoutMs ?? getAnalysisPostCommitTimeoutMs();
  const recordMetric = options.recordMetric ?? recordServerProductMetric;
  const context = {
    requestId: `job:${job.id}`,
    method: "JOB",
    route: `/jobs/${job.kind}`,
    analysisSessionId: job.input.sessionId,
  };

  await runWithRequestContext(context, async () => {
    if (job.kind === "grade") {
      await executeGradeJob(job, claimToken, postCommitTimeoutMs);
      return;
    }
    const started = performance.now();
    let logger: RunLogger | null = null;
    let committed = false;
    try {
      const { studySource, inputs } = await loadStudySource(job);
      logger = await RunLogger.create(
        getAnalysisModelSummary(),
        job.input.sessionId,
        job.input.level,
        // 관리 화면 toJobItem 과 같은 순서 — 업로드 초안 id, 게스트 체험, 재구조화의 원본 자료.
        {
          materialId:
            job.input.materialId ??
            job.input.guestTrial?.materialId ??
            (job.input.source.type === "material" ? job.input.source.materialId : null),
        },
      );
      logger?.recordInputs(studySource.images, inputs);
      const output = await analyze(
        job,
        studySource,
        logger,
        createPartialRecorder(job.id, claimToken),
      );

      // 회원 하루 한도는 성공한 분석을 센다 — 자료 행을 done 과 한 트랜잭션에 묶어
      // "한도에서 빠진 분석 = 내 자료에 있는 자료"가 되게 한다. 화면이 결과를 받기 전에 떠나도 남는다.
      const material = uploadedMaterialDraft(job, output.result);
      const documentSource = job.input.source.type === "document" ? job.input.source : null;
      const completed = await completeAnalysisJob(job.id, claimToken, output.result, {
        inTransaction: material
          ? async () => {
              await insertAnalyzedMaterial(material);
              if (documentSource) await linkUnitMaterial(documentSource.unitId, material.materialId, material.title);
            }
          : undefined,
      });
      if (!completed) {
        logDiscarded(job, "complete");
        return;
      }
      committed = true;
      // 화면이 보는 'done' 과 같은 순간에 알린다 — 그림 준비를 기다리지 않는다(SCRUM-720).
      if (job.kind === "structure") void notifyStructureDone(job, true);

      // 결과는 이미 공개됐다. 여기부터는 부가 작업이라 끝나지 않아도 슬롯을 돌려준다 —
      // 이 구간의 await(run 로그 마감의 Langfuse flush)가 settle 되지 않아 슬롯이
      // 재시작까지 묶였다(2026-10-13). flush 자체에도 상한이 있고 이쪽은 구간 전체의 뒷단이다.
      let step: PostCommitStep = "run_log";
      const postCommit = (async () => {
        const figurePrep = output.afterCommit?.();
        const sourceStore = material
          ? startMaterialSourceStore({
              userId: job.userId,
              materialId: material.materialId,
              sourceKind: material.sourceKind,
              source: job.input.source,
              // PDF 단원은 잘라 둔 단원 PDF 를 원본으로 보관한다 — 원본 보기·난이도 바꾸기가 그대로 돈다.
              ...(documentSource && { dataUrls: [studySource.images[0].dataUrl] }),
            })
          : null;
        await logger?.finish(output.result, null);
        // Figure prep retains the claimed input data URLs. Keep the runner slot until it
        // finishes (or the budget runs out) so background artifact work stays inside the
        // job-memory bound in the normal case.
        step = "figure_prep";
        await figurePrep;
        step = "material_source";
        await sourceStore;
        if (job.kind === "structure") {
          step = "product_metric";
          await recordMetric({
            eventName: "structure_completed",
            dedupeKey: job.input.materialId ?? job.input.sessionId ?? job.id,
            memberUserId: job.input.memberUserId,
            reviewType: "initial",
            sourceKind: job.input.sourceKind,
          });
        }
      })();
      if (!(await settledWithin(postCommit, postCommitTimeoutMs))) {
        logPostCommitTimeout(job, step, postCommitTimeoutMs);
        return;
      }
      logEvent("info", "analysis.job.completed", {
        operation: job.kind,
        durationMs: Math.round(performance.now() - started),
        attempt: job.attempts,
      });
    } catch (error) {
      if (committed) {
        logError("analysis.job.post_commit_failed", error, {
          operation: job.kind,
          durationMs: Math.round(performance.now() - started),
        });
        return;
      }
      const terminal = await failAnalysisJob(
        job.id,
        claimToken,
        userFacingError(error, job.kind),
        classifyAnalysisFailure(error),
        analysisFailureDetail(error, job, performance.now() - started),
      );
      if (!terminal) {
        logDiscarded(job, "fail");
        return;
      }
      if (job.kind === "structure") void notifyStructureDone(job, false);
      logError(`analysis.${job.kind}.failed`, error, {
        operation: job.kind,
        durationMs: Math.round(performance.now() - started),
        ...(isProviderRequestFailure(error) && { finalFailure: true }),
      });
      await finishRunLogWithin(logger, null, describeAnalysisFailure(error), job, postCommitTimeoutMs);
      // 실패 입력은 같은 job을 다시 실행할 수 있도록 7일 보관한다. claim을
      // 잃은 실행자뿐 아니라 유효한 terminal failure도 입력 수명을 끝내지 않는다.
    }
  });
}

/**
 * 슬롯을 회수당한 job 을 DB 에서 닫는다. 실행기는 멈춰 있어 스스로 닫지 못하므로, 두면
 * 행이 `running` 으로 남아 그 사용자의 다음 요청을 "이미 분석 중"으로 막는다. claim token
 * 조건이라 이미 terminal 인 job 은 건드리지 않고, 멈췄던 실행기가 뒤늦게 깨어나 결과를
 * 저장하려 해도 같은 조건에 걸려 버려진다.
 */
export async function abandonClaimedAnalysisJob(job: AnalysisJob, heldMs: number): Promise<void> {
  const claimToken = job.claimToken;
  if (!claimToken) return;
  const message = "분석이 제한 시간 안에 끝나지 않았어요. 잠시 후 다시 시도해 주세요.";
  const detail =
    `[timeout] runner slot reclaimed after ${(heldMs / 1000).toFixed(0)}s without settling\n` +
    `작업 ${job.kind} · 시도 ${job.attempts}/${MAX_JOB_ATTEMPTS} · 형식 ${job.input.sourceKind ?? "—"}\n` +
    `로그: requestId job:${job.id} · analysisSessionId ${job.input.sessionId ?? "—"}`;
  const failed = job.kind === "grade"
    ? await failGradeJob(job.id, claimToken, message, "timeout", detail)
    : await failAnalysisJob(job.id, claimToken, message, "timeout", detail);
  if (failed && job.kind === "structure") void notifyStructureDone(job, false);
}

type RunnerDependencies = {
  claim: (
    runnerId: string,
    kinds?: readonly AnalysisJob["kind"][],
  ) => Promise<AnalysisJob | null>;
  execute: (job: AnalysisJob) => Promise<void>;
  /** 큐 상태를 돌려주면 runner 가 정지 여부를 판정한다. 돌려주지 않으면 판정을 건너뛴다. */
  snapshot: (
    runnerActive: number,
    runnerConcurrency: number,
  ) => Promise<AnalysisQueueSnapshot | void>;
  abandon: (job: AnalysisJob, heldMs: number) => Promise<void>;
  /** 종료 대기 안에 끝나지 않은 job 을 대기열에 돌려준다. 이미 끝났거나 claim 을 잃었으면 false. */
  handBack: (job: AnalysisJob) => Promise<boolean>;
  /** 실행 중인 job 들의 임대를 늘린다. */
  renew: (claimTokens: string[]) => Promise<unknown>;
  /** 임대가 지난 running job(다른 프로세스가 멈췄거나 죽음)을 되돌린다. 되돌린 수를 돌려준다. */
  sweep: () => Promise<number>;
};

export type AnalysisJobRunnerOptions = {
  concurrency?: number;
  pollMs?: number;
  snapshotMs?: number;
  /** job 하나가 슬롯을 잡을 수 있는 상한(ms). 넘기면 슬롯을 회수하고 job 을 실패로 닫는다. */
  slotTimeoutMs?: number;
  /** 슬롯은 잡혀 있는데 DB 에 그만큼 실행 중인 job 이 없는 상태를 이만큼 본 뒤 알린다(ms). */
  stallAlertMs?: number;
  runnerId?: string;
  /** job 임대 기간(ms). 이 기간의 1/3 마다 연장하고, 1/2 마다 만료된 job 을 정리한다. */
  leaseMs?: number;
  dependencies?: Partial<RunnerDependencies>;
};

type RunnerSlot = {
  job: AnalysisJob;
  startedAt: number;
  watchdog: ReturnType<typeof setTimeout>;
  /** 실행이 끝나면(성공·실패 무관) settle 된다. 종료 대기가 이것을 기다린다. */
  done: Promise<void>;
};

export type RunnerShutdownResult = { finished: number; handedBack: number; durationMs: number };

/**
 * A bounded pump: it owns at most `concurrency` job promises. Queue depth never
 * creates additional promises or input loads.
 */
export class AnalysisJobRunner {
  readonly runnerId: string;
  readonly concurrency: number;
  readonly pollMs: number;
  readonly snapshotMs: number;
  readonly slotTimeoutMs: number;
  readonly stallAlertMs: number;
  private readonly dependencies: RunnerDependencies;
  // 슬롯 하나 = 실행 중인 job 하나. 회수된 슬롯은 여기서 빠지므로 크기가 곧 사용 중인 슬롯 수다.
  private readonly slots = new Set<RunnerSlot>();
  private stalledSince: number | null = null;
  private wakeRequested = false;
  private draining: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  readonly leaseMs: number;
  private stopped = false;
  private lastSnapshotAt = 0;
  private nextKind: "structure" | "grade" = "structure";

  constructor(options: AnalysisJobRunnerOptions = {}) {
    this.runnerId = options.runnerId ?? `${getAnalysisRunnerSlot()}/${randomUUID()}`;
    this.leaseMs = options.leaseMs ?? getAnalysisJobLeaseMs();
    this.concurrency = options.concurrency ?? getAnalysisJobConcurrency();
    this.pollMs = options.pollMs ?? getAnalysisRunnerPollMs();
    this.snapshotMs = options.snapshotMs ?? DEFAULT_ANALYSIS_QUEUE_SNAPSHOT_MS;
    this.slotTimeoutMs = options.slotTimeoutMs ?? getAnalysisJobSlotTimeoutMs();
    this.stallAlertMs = options.stallAlertMs ?? getAnalysisRunnerStallAlertMs();
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new Error(`AnalysisJobRunner concurrency must be positive, got ${this.concurrency}`);
    }
    if (!Number.isInteger(this.pollMs) || this.pollMs < 1) {
      throw new Error(`AnalysisJobRunner pollMs must be positive, got ${this.pollMs}`);
    }
    if (!Number.isInteger(this.snapshotMs) || this.snapshotMs < 1) {
      throw new Error(`AnalysisJobRunner snapshotMs must be positive, got ${this.snapshotMs}`);
    }
    if (!Number.isInteger(this.slotTimeoutMs) || this.slotTimeoutMs < 1) {
      throw new Error(`AnalysisJobRunner slotTimeoutMs must be positive, got ${this.slotTimeoutMs}`);
    }
    if (!Number.isInteger(this.stallAlertMs) || this.stallAlertMs < 1) {
      throw new Error(`AnalysisJobRunner stallAlertMs must be positive, got ${this.stallAlertMs}`);
    }
    this.dependencies = {
      // 동시 실행 상한을 서버 전체(임대가 살아 있는 running job) 기준으로도 건다 — 배포 때 옛 앱이 마무리 중인
      // job 과 새 앱의 job 을 합쳐도 이 수를 넘지 않는다. 앱이 하나일 때는 프로세스 상한과 같은 효과다.
      claim: options.dependencies?.claim ?? ((runnerId, kinds) =>
        claimNextAnalysisJob(runnerId, new Date(), kinds ?? null, { leaseMs: this.leaseMs, maxRunning: this.concurrency })),
      execute: options.dependencies?.execute ?? runClaimedAnalysisJob,
      snapshot: options.dependencies?.snapshot ?? ((runnerActive, runnerConcurrency) =>
        emitAnalysisQueueSnapshot({
          runnerActive,
          runnerConcurrency,
          backlogMax: getAnalysisJobBacklogMax(),
        })),
      abandon: options.dependencies?.abandon ?? abandonClaimedAnalysisJob,
      handBack: options.dependencies?.handBack ?? ((job) =>
        job.claimToken ? handBackAnalysisJob(job.id, job.claimToken) : Promise.resolve(false)),
      renew: options.dependencies?.renew ?? ((tokens) => renewAnalysisJobLeases(tokens, new Date(), this.leaseMs)),
      sweep: options.dependencies?.sweep ?? (async () => {
        const recovery = await recoverAnalysisJobs(new Date(), null);
        if (recovery.requeued + recovery.failed.length > 0) {
          logEvent("warning", "analysis.jobs.lease_expired", {
            operation: `requeued=${recovery.requeued} abandoned=${recovery.failed.length}`,
          });
        }
        return recovery.requeued;
      }),
    };
  }

  get activeCount(): number {
    return this.slots.size;
  }

  kick(): void {
    if (this.stopped) return;
    this.startLeaseTimers();
    this.wakeRequested = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
        if (this.wakeRequested && !this.stopped) this.kick();
      });
    }
  }

  stop(): void {
    this.halt();
    this.stopLeaseRenewal();
  }

  /** 새 job 가져오기와 정리를 멈춘다. 임대 연장은 남겨 둔다 — 종료 대기 중인 job 이 만료로 보여 빼앗기지 않게. */
  private halt(): void {
    this.stopped = true;
    this.wakeRequested = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const slot of this.slots) clearTimeout(slot.watchdog);
  }

  private stopLeaseRenewal(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private startLeaseTimers(): void {
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => void this.renewLeases(), Math.max(1, Math.floor(this.leaseMs / 3)));
      this.heartbeatTimer.unref?.();
    }
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => void this.sweepExpired(), Math.max(1, Math.floor(this.leaseMs / 2)));
      this.sweepTimer.unref?.();
    }
  }

  private async renewLeases(): Promise<void> {
    const tokens = [...this.slots].flatMap((slot) => (slot.job.claimToken ? [slot.job.claimToken] : []));
    if (tokens.length === 0) return;
    try {
      await this.dependencies.renew(tokens);
    } catch (error) {
      logError("analysis.runner.lease_renew_failed", error, { operation: this.runnerId });
    }
  }

  private async sweepExpired(): Promise<void> {
    if (this.stopped) return;
    try {
      if ((await this.dependencies.sweep()) > 0) this.kick();
    } catch (error) {
      logError("analysis.runner.lease_sweep_failed", error, { operation: this.runnerId });
    }
  }

  /**
   * 종료 신호를 받았을 때. 새 job 을 더 가져오지 않고, 실행 중인 job 이 `waitMs` 안에 끝나기를 기다린 뒤
   * 남은 job 은 대기열에 돌려준다. 돌려준 job 의 실행은 멈추지 못하지만(promise 취소 불가) claim 토큰을
   * 잃었으므로 그 뒤의 쓰기는 버려지고, 프로세스가 곧 끝나면서 함께 사라진다.
   */
  async shutdown(waitMs: number): Promise<RunnerShutdownResult> {
    const started = Date.now();
    // 기다리는 동안에도 임대는 계속 늘린다. 끝난 뒤(반납까지 마친 뒤)에 멈춘다.
    this.halt();
    // 막 claim 하던 중이면 그 job 까지 슬롯에 들어온 뒤에 센다.
    await this.draining?.catch(() => undefined);
    const initial = this.slots.size;
    if (initial > 0 && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.slots].map((slot) => slot.done)),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); }),
      ]);
      clearTimeout(timer);
    }
    const remaining = [...this.slots];
    const results = await Promise.allSettled(remaining.map(async (slot) => {
      const handed = await this.dependencies.handBack(slot.job);
      if (handed) recordAnalysisQueueHandedBack(slot.job, Date.now() - slot.startedAt);
      return handed;
    }));
    for (const result of results) {
      if (result.status === "rejected") logError("analysis.runner.hand_back_failed", result.reason);
    }
    this.stopLeaseRenewal();
    const handedBack = results.filter((result) => result.status === "fulfilled" && result.value).length;
    const outcome = { finished: initial - remaining.length, handedBack, durationMs: Date.now() - started };
    logEvent(handedBack < remaining.length ? "warning" : "info", "analysis.runner.shutdown", {
      operation: this.runnerId,
      durationMs: outcome.durationMs,
      jobsFinished: outcome.finished,
      jobsHandedBack: handedBack,
      runnerActive: remaining.length,
      runnerConcurrency: this.concurrency,
    });
    return outcome;
  }

  private schedulePoll(): void {
    if (this.stopped || this.pollTimer) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.kick();
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  private async drain(): Promise<void> {
    while (this.wakeRequested && !this.stopped) {
      this.wakeRequested = false;
      while (this.slots.size < this.concurrency && !this.stopped) {
        let job: AnalysisJob | null;
        try {
          // Alternate queue classes at each free slot. If the preferred class is
          // empty, lend the slot to the other class. This keeps capacity busy but
          // prevents a permanent grade backlog from starving structure (and vice
          // versa). All underlying LLM calls still share gate.ts.
          const preferred = this.nextKind;
          const alternate = preferred === "structure" ? "grade" : "structure";
          const preferredKinds = preferred === "structure"
            ? (["structure", "restructure"] as const)
            : (["grade"] as const);
          const alternateKinds = alternate === "structure"
            ? (["structure", "restructure"] as const)
            : (["grade"] as const);
          job = await this.dependencies.claim(this.runnerId, preferredKinds);
          if (!job) job = await this.dependencies.claim(this.runnerId, alternateKinds);
          if (job) this.nextKind = alternate;
        } catch (error) {
          logError("analysis.runner.claim_failed", error, { operation: this.runnerId });
          break;
        }
        if (!job) break;
        this.occupy(job);
      }
      // 관측 쿼리가 느려져도 claim pump를 막지 않는다. 실패는 helper 안에서 로그로 닫는다.
      void this.maybeEmitSnapshot();
    }
    this.schedulePoll();
  }

  /**
   * 슬롯 하나를 잡고 job 을 실행한다. 슬롯은 job 이 끝나거나 `slotTimeoutMs` 를 넘기면
   * 돌아온다 — 어느 쪽이 먼저든 한 번만. 끝나지 않는 promise 를 취소할 수는 없으므로
   * 회수 뒤에는 멈춘 실행기가 메모리에 남을 수 있다(슬롯 수 상한의 예외, 회수 로그로 드러난다).
   */
  private occupy(job: AnalysisJob): void {
    const release = (): boolean => {
      if (!this.slots.delete(slot)) return false;
      clearTimeout(slot.watchdog);
      this.kick();
      return true;
    };
    const slot: RunnerSlot = {
      job,
      startedAt: Date.now(),
      watchdog: setTimeout(() => {
        if (this.stopped || !release()) return;
        const heldMs = Date.now() - slot.startedAt;
        runWithRequestContext(
          {
            requestId: `job:${job.id}`,
            method: "JOB",
            route: `/jobs/${job.kind}`,
            analysisSessionId: job.input.sessionId,
          },
          () => {
            logEvent("error", "analysis.runner.slot_reclaimed", {
              operation: job.kind,
              durationMs: heldMs,
              attempt: job.attempts,
              runnerActive: this.slots.size,
              runnerConcurrency: this.concurrency,
            });
            // 슬롯을 먼저 돌려준 뒤에 닫는다 — DB 가 멈춘 원인이어도 회수는 끝난다.
            void this.dependencies.abandon(job, heldMs).catch((error) => {
              logError("analysis.runner.abandon_failed", error, { operation: job.kind });
            });
          },
        );
      }, this.slotTimeoutMs),
      done: Promise.resolve(),
    };
    slot.watchdog.unref?.();
    this.slots.add(slot);
    slot.done = this.dependencies.execute(job).catch((error) => {
      logError("analysis.job.crashed", error, { operation: job.id });
    }).finally(release);
  }

  private async maybeEmitSnapshot(): Promise<void> {
    const now = Date.now();
    if (now - this.lastSnapshotAt < this.snapshotMs) return;
    this.lastSnapshotAt = now;
    const active = this.slots.size;
    try {
      const queue = await this.dependencies.snapshot(active, this.concurrency);
      if (queue) this.checkStalled(active, queue, now);
    } catch (error) {
      logError("analysis.queue.snapshot_failed", error);
    }
  }

  /**
   * 슬롯은 잡혀 있는데 DB 에는 그만큼 실행 중인 job 이 없는 상태 — 끝난 job 이 슬롯을 놓지 않고 있다.
   * 2026-10-13 에는 이렇게 슬롯 하나를 잃고 4시간을 절반 용량으로 돌다가 나머지 하나도 잃었다.
   *
   * 정상일 때도 commit 뒤 부가 작업 동안은 이렇게 보인다(중앙값 1초대, 최대 85초). 그래서 60초 간격
   * snapshot 이 `stallAlertMs` 동안 **연속으로** 그렇고, 그만큼 오래 잡힌 슬롯이 실제로 있을 때만
   * 알린다. 상태가 풀릴 때까지 snapshot 마다 반복한다(건수 알람을 걸 수 있게). 슬롯이 전부 그렇고 대기까지 쌓였으면 처리가 완전히 멈춘 것이라
   * 이름을 갈라 남긴다.
   */
  private checkStalled(active: number, queue: AnalysisQueueSnapshot, now: number): void {
    if (active <= queue.running) {
      this.stalledSince = null;
      return;
    }
    this.stalledSince ??= now;
    const stalledMs = now - this.stalledSince;
    if (stalledMs < this.stallAlertMs) return;
    // 바쁜 시간대에는 snapshot 마다 "다른" job 이 부가 작업 중이라 연속으로 보일 수 있다. 놓지 않는
    // 슬롯은 같은 job 이 그 시간 내내 잡고 있으므로, 그만큼 오래 잡힌 슬롯이 있을 때만 알린다.
    const longestHeldMs = Math.max(0, ...[...this.slots].map((slot) => now - slot.startedAt));
    if (longestHeldMs < this.stallAlertMs) return;
    const halted = active >= this.concurrency && queue.running === 0 && queue.queued > 0;
    logEvent("error", halted ? "analysis.runner.stalled" : "analysis.runner.slot_leaked", {
      // 슬롯을 잡은 job 과 잡은 시간 — `requestId = "job:<id>"` 로 마지막 로그를 바로 찾는다.
      operation: [...this.slots]
        .map((slot) => `${slot.job.kind}:${slot.job.id}:${Math.round((now - slot.startedAt) / 1000)}s`)
        .join(","),
      durationMs: stalledMs,
      queueQueued: queue.queued,
      queueRunning: queue.running,
      queueOldestAgeMs: queue.oldestAgeMs,
      runnerActive: active,
      runnerConcurrency: this.concurrency,
    });
  }
}

const RUNNER_KEY = Symbol.for("blank-recall.analysis-job-runner");
const STARTUP_KEY = Symbol.for("blank-recall.analysis-job-runner-startup");
type RunnerGlobal = typeof globalThis & {
  [RUNNER_KEY]?: AnalysisJobRunner;
  [STARTUP_KEY]?: Promise<RunnerStartupResult>;
};

function singletonRunner(): AnalysisJobRunner {
  const global = globalThis as RunnerGlobal;
  if (!global[RUNNER_KEY]) global[RUNNER_KEY] = new AnalysisJobRunner();
  return global[RUNNER_KEY];
}

export type RunnerStartupResult = { requeued: number; abandoned: number; purged: number };

/**
 * Bounded startup recovery. It normalizes old running rows first, then starts one
 * bounded pump; it never creates one promise per backlog row.
 */
export function initializeAnalysisJobRunner(): Promise<RunnerStartupResult> {
  const global = globalThis as RunnerGlobal;
  if (global[STARTUP_KEY]) return global[STARTUP_KEY];
  global[STARTUP_KEY] = (async () => {
    // 아래 정리와 첫 job 이 막 뜬 컨테이너에서 S3 자격증명 없이 나가지 않게 먼저 받아 둔다.
    await warmStorageCredentials();
    // 같은 자리의 이전 프로세스가 남긴 job 과 임대가 지난 job 만 되돌린다. 다른 자리(배포 때 겹친 앱)에서
    // 살아 있는 실행기의 job 은 건드리지 않는다.
    const recovery = await recoverAnalysisJobs(new Date(), `${getAnalysisRunnerSlot()}/`);
    await clearExpiredJobResults();
    const purged = await purgeFinishedJobs();
    const expiredGradeKeys = await expireGradingInputs();
    const purgedKeys = purged.flatMap((job) =>
      job.input.source.type === "upload" ? job.input.source.files.map((file) => file.key) : [],
    );
    if (purgedKeys.length > 0) await deleteJobInputs(purgedKeys);
    if (expiredGradeKeys.length > 0) await deleteJobInputs(expiredGradeKeys);

    singletonRunner().kick();
    if (recovery.requeued + recovery.failed.length + purged.length > 0) {
      logEvent("info", "analysis.jobs.recovered", {
        operation: `requeued=${recovery.requeued} abandoned=${recovery.failed.length} purged=${purged.length}`,
      });
    }
    return {
      requeued: recovery.requeued,
      abandoned: recovery.failed.length,
      purged: purged.length,
    };
  })().catch((error) => {
    delete (globalThis as RunnerGlobal)[STARTUP_KEY];
    throw error;
  });
  return global[STARTUP_KEY];
}

/**
 * 프로세스 종료 신호 때 한 번(instrumentation.ts 가 종료 대기 목록에 건다). 끝내지 못한 job 은 시도 횟수를
 * 쓰지 않고 대기열로 돌아가 다음 프로세스가 이어 받는다. 기동 복구가 아직 끝나지 않아 실행기가 없더라도
 * 멈춘 실행기를 만들어 둔다 — 복구가 끝난 뒤의 kick 이 종료 중에 job 을 가져가지 않게.
 */
export async function shutdownAnalysisJobRunner(): Promise<RunnerShutdownResult> {
  return singletonRunner().shutdown(getAnalysisShutdownDrainMs());
}

/** Wake immediately after enqueue; polling remains the lost-kick fallback. */
export function kickAnalysisRunner(): void {
  void initializeAnalysisJobRunner().then(() => singletonRunner().kick()).catch((error) => {
    logError("analysis.runner.startup_failed", error);
  });
}

/** Test-only singleton cleanup. Active dependency promises are not force-cancelled. */
export function resetAnalysisJobRunnerForTests(): void {
  const global = globalThis as RunnerGlobal;
  global[RUNNER_KEY]?.stop();
  delete global[RUNNER_KEY];
  delete global[STARTUP_KEY];
}
