import { NextResponse } from "next/server";
import { recallHintRequestSchema } from "../../../../lib/analysis/recallHintSchema";
import { recallHintEnabled, recallHintStatus, requestRecallHint } from "../../../../lib/analysis/recallHintService";
import { getActor } from "../../../../lib/auth/actor";
import { hasAiTransferConsent } from "../../../../lib/consent/aiTransferServer";
import { ownsMaterial } from "../../../../lib/db/recallHints";
import { withRequestObservability } from "../../../../lib/observability/http";
import { allowRequest } from "../../../../lib/rateLimit";
import type { RecallStatusResponse } from "../../../../lib/ui/recallHint";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const OFF: RecallStatusResponse = { enabled: false };

/**
 * 백지 막힘 힌트를 쓸 수 있는가와 오늘 횟수 (2026-11-16) — 화면이 힌트 줄을 세울지 정한다.
 * 손님이거나, 기능이 꺼졌거나(`ANALYSIS_RECALL_HINT_MODELS` 빔), AI 전송 동의가 없거나, 내 자료가 아니면 `enabled: false`.
 */
async function GETHandler(request: Request) {
  const actor = await getActor();
  if (actor.isGuest || !recallHintEnabled()) return NextResponse.json(OFF);
  const materialId = new URL(request.url).searchParams.get("materialId")?.trim() ?? "";
  if (!materialId || materialId.length > 100) return NextResponse.json({ error: "잘못된 요청입니다." }, { status: 400 });
  if (!(await hasAiTransferConsent(request)) || !(await ownsMaterial(actor.userId, materialId))) return NextResponse.json(OFF);
  const body: RecallStatusResponse = { enabled: true, quota: await recallHintStatus(actor.userId) };
  return NextResponse.json(body);
}

/**
 * 백지 막힘 힌트 한 번. 학생이 힌트를 누르면 지금까지 쓴 답안과 대주제 글을 받아, 다음에 쓸 항목 하나와 그 문장을 여는 말을
 * 돌려준다(흐름은 lib/analysis/recallHintService.ts). 하루 횟수는 여기서만 센다.
 * 응답 `status`: hint(힌트) · none(줄 힌트 없음) · limit(오늘 횟수 끝) · off(꺼짐).
 */
async function POSTHandler(request: Request) {
  const actor = await getActor();
  if (actor.isGuest) return NextResponse.json({ error: "로그인이 필요해요." }, { status: 401 });
  if (!recallHintEnabled()) return NextResponse.json({ status: "off" });
  const parsed = recallHintRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "잘못된 요청입니다." }, { status: 400 });
  const { materialId, topic, answer, caret, given } = parsed.data;
  if (!(await hasAiTransferConsent(request))) return NextResponse.json({ status: "off" });
  if (!(await ownsMaterial(actor.userId, materialId))) {
    return NextResponse.json({ error: "자료를 찾을 수 없어요." }, { status: 404 });
  }
  // 하루 횟수와 별개의 속도 제한 — 힌트가 없다는 답(none)은 횟수에서 빠지지 않아, 연타가 판정 모델을 계속 부를 수 있다.
  const rate = allowRequest("recall-hint", actor.userId, 20, 60_000);
  if (!rate.allowed) {
    return NextResponse.json({ error: "잠시 후 다시 시도해 주세요." }, { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } });
  }
  return NextResponse.json(await requestRecallHint({ userId: actor.userId, materialId, topic, answer, caret, given }));
}

export const GET = withRequestObservability(GETHandler);
export const POST = withRequestObservability(POSTHandler);
