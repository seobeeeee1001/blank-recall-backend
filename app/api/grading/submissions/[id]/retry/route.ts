import { NextResponse } from "next/server";
import { withRequestObservability } from "../../../../../../lib/observability/http";
import { getActor } from "../../../../../../lib/auth/actor";
import { analysisAvailabilityDenial, guardDenialResponse } from "../../../../../../lib/analysis/guard";
import {
  gradingErrorResponse,
  retryFailedGradeSubmission,
} from "../../../../../../lib/analysis/gradingSessions";
import { kickAnalysisRunner } from "../../../../../../lib/analysis/jobRunner";
import { requireAiTransferConsent } from "../../../../../../lib/consent/aiTransferServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function POSTHandler(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  // 사용자 콘텐츠가 외부 AI 로 가는 라우트 — 동의가 없으면 본문을 읽기 전에 428(SCRUM-618).
  const consentRequired = await requireAiTransferConsent(request);
  if (consentRequired) return consentRequired;
  try {
    const unavailable = analysisAvailabilityDenial("grade");
    if (unavailable) return guardDenialResponse(unavailable);
    const actor = await getActor();
    const { id } = await params;
    const retryRequestId = request.headers.get("idempotency-key")?.trim();
    if (!retryRequestId || retryRequestId.length > 200) {
      return NextResponse.json(
        { error: "다시 채점 요청 번호가 올바르지 않아요." },
        { status: 400 },
      );
    }
    const job = await retryFailedGradeSubmission(id, actor.userId, retryRequestId);
    if (job.status === "queued") kickAnalysisRunner();
    return NextResponse.json(
      { submissionId: id, jobId: job.id, status: job.status },
      { status: 202 },
    );
  } catch (error) {
    return gradingErrorResponse(error) ?? NextResponse.json(
      { error: "실패한 주제를 다시 접수하지 못했어요." },
      { status: 500 },
    );
  }
}

export const POST = withRequestObservability(POSTHandler);
