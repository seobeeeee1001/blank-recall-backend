import { NextResponse } from "next/server";
import { z } from "zod";
import { withRequestObservability } from "../../../../../../lib/observability/http";
import { logError } from "../../../../../../lib/observability/logger";
import { getActor } from "../../../../../../lib/auth/actor";
import { MAX_SESSION_TOPICS } from "../../../../../../lib/analysis/types";
import { hintReportsSchema } from "../../../../../../lib/analysis/hintReportSchema";
import {
  finishGradingSessionEarly,
  gradingErrorResponse,
} from "../../../../../../lib/analysis/gradingSessions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestSchema = z.object({
  keepTopicIds: z.array(z.string().min(1).max(200)).min(1).max(MAX_SESSION_TOPICS),
  durationMs: z.number().nonnegative().max(24 * 60 * 60 * 1_000).optional(),
  sourceViewedTopicIds: z.array(z.string().min(1).max(200)).max(MAX_SESSION_TOPICS).optional(),
  hintReports: hintReportsSchema.optional(),
});

/**
 * 「여기까지 채점받기」 — 이미 낸 답안만으로 회차를 닫는다. 새 AI 호출은 없다
 * (접수된 채점 job 을 그대로 기다린다), 그래서 동의 확인·분석 가용성 검사를 하지 않는다.
 */
async function POSTHandler(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const body = requestSchema.parse(await request.json());
    const actor = await getActor();
    const { id } = await params;
    const result = await finishGradingSessionEarly({
      sessionId: id,
      userId: actor.userId,
      keepTopicIds: body.keepTopicIds,
      durationMs: body.durationMs,
      hintReports: body.hintReports,
      sourceViewedTopicIds: body.sourceViewedTopicIds,
    });
    return NextResponse.json({ sessionId: id, ...result });
  } catch (error) {
    const response = gradingErrorResponse(error);
    if (response) return response;
    logError("analysis.grade_finish_early.rejected", error);
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      return NextResponse.json({ error: "요청 형식이 올바르지 않아요." }, { status: 400 });
    }
    return NextResponse.json({ error: "지금까지 낸 답안으로 마무리하지 못했어요." }, { status: 500 });
  }
}

export const POST = withRequestObservability(POSTHandler);
