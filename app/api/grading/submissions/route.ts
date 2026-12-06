import { analyticsRequestContext } from "../../../../lib/analytics/requestContext";
import { NextResponse } from "next/server";
import { z } from "zod";
import { withRequestObservability } from "../../../../lib/observability/http";
import { logError } from "../../../../lib/observability/logger";
import { getActor } from "../../../../lib/auth/actor";
import {
  curriculumSchema,
  curriculumTopicSchema,
  materialLanguageSchema,
  MAX_SESSION_TOPICS,
  resolutionLevelSchema,
} from "../../../../lib/analysis/types";
import { analysisAvailabilityDenial, guardDenialResponse } from "../../../../lib/analysis/guard";
import {
  createGradingBatch,
  gradingErrorResponse,
} from "../../../../lib/analysis/gradingSessions";
import { kickAnalysisRunner } from "../../../../lib/analysis/jobRunner";
import { authorizeGuestTrialGrading, GUEST_TRIAL_USED_CODE } from "../../../../lib/db/guestTrials";
import { requireAiTransferConsent } from "../../../../lib/consent/aiTransferServer";
import { hintReportsSchema } from "../../../../lib/analysis/hintReportSchema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestSchema = z.object({
  sessionId: z.string().trim().min(1).max(200),
  materialId: z.string().trim().min(1).max(200),
  submissionId: z.string().trim().min(1).max(240),
  answerVersion: z.number().int().positive().max(1_000),
  topic: curriculumTopicSchema,
  // 빈 답안 제출(SCRUM-603)은 answerText 가 빈 문자열이다 — 러너가 채점 모델을
  // 부르지 않고 전원 누락으로 기록한다. 길이 상한은 그대로 둔다.
  answerText: z.string().max(100_000),
  fills: z.record(z.string(), z.array(z.string().max(2_000)).max(50)).optional(),
  level: resolutionLevelSchema,
  language: materialLanguageSchema,
  curriculum: curriculumSchema,
  contentRevision: z.number().int().nonnegative().nullable().optional(),
  expectedTopicIds: z.array(z.string().min(1).max(200)).min(1).max(MAX_SESSION_TOPICS),
  final: z.boolean().optional(),
  durationMs: z.number().nonnegative().max(24 * 60 * 60 * 1_000).optional(),
  // 답안 화면에서 원본을 연 대주제(063) — 관리 화면 「원본 보고 씀」. 점수에는 안 쓴다.
  sourceViewedTopicIds: z.array(z.string().min(1).max(200)).max(MAX_SESSION_TOPICS).optional(),
  hintReports: hintReportsSchema.optional(),
  // 이어 하기로 연 회차가 채울 원래 복습 회차(073).
  continuesReviewSessionId: z.string().min(1).max(200).nullable().optional(),
});

async function POSTHandler(request: Request) {
  // 사용자 콘텐츠가 외부 AI 로 가는 라우트 — 동의가 없으면 본문을 읽기 전에 428(SCRUM-618).
  const consentRequired = await requireAiTransferConsent(request);
  if (consentRequired) return consentRequired;
  try {
    const body = requestSchema.parse(await request.json());
    const actor = await getActor();
    if (
      actor.isGuest &&
      !await authorizeGuestTrialGrading(actor.userId, body.sessionId, body.materialId)
    ) {
      return NextResponse.json(
        { error: "무료 체험을 완료했어요. 로그인하면 계속 학습할 수 있어요.", code: GUEST_TRIAL_USED_CODE },
        { status: 403 },
      );
    }
    const unavailable = analysisAvailabilityDenial("grade");
    if (unavailable) return guardDenialResponse(unavailable);

    const result = await createGradingBatch({
      analyticsContext: analyticsRequestContext(request),
      userId: actor.userId,
      memberUserId: actor.isGuest ? null : actor.userId,
      sessionId: body.sessionId,
      materialId: body.materialId,
      inputMode: "text",
      level: body.level,
      language: body.language,
      curriculum: body.curriculum,
      contentRevision: body.contentRevision,
      expectedTopicIds: body.expectedTopicIds,
      submissions: [{
        submissionId: body.submissionId,
        topic: body.topic,
        answerVersion: body.answerVersion,
        answer: { mode: "text", answerText: body.answerText, fills: body.fills ?? null },
      }],
      final: body.final === true,
      durationMs: body.durationMs,
      hintReports: body.hintReports,
      sourceViewedTopicIds: body.sourceViewedTopicIds,
      continuesReviewSessionId: body.continuesReviewSessionId ?? null,
    });
    if (result.created.some(Boolean)) kickAnalysisRunner();
    const job = result.jobs[0];
    if (!job) {
      return NextResponse.json({ sessionId: body.sessionId, status: "completed" }, { status: 200 });
    }
    return NextResponse.json(
      { sessionId: body.sessionId, submissionId: body.submissionId, jobId: job.id, status: job.status },
      { status: 202 },
    );
  } catch (error) {
    const response = gradingErrorResponse(error);
    if (response) return response;
    logError("analysis.grade_submission.rejected", error);
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      return NextResponse.json({ error: "채점 요청 형식이 올바르지 않아요." }, { status: 400 });
    }
    return NextResponse.json({ error: "채점 답안을 접수하지 못했어요." }, { status: 500 });
  }
}

export const POST = withRequestObservability(POSTHandler);
