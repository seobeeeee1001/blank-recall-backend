import { NextResponse } from "next/server";
import { reconcileKichulPaymentOrder } from "../../../../../lib/db/kichulPayments";
import { logError } from "../../../../../lib/observability/logger";
import { withRequestObservability } from "../../../../../lib/observability/http";
import { allowRequest, clientIp } from "../../../../../lib/rateLimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 65536;

async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) throw new RangeError("body too large");
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new RangeError("body too large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

async function POSTHandler(request: Request) {
  const decision = allowRequest("kichul-payment-webhook", clientIp(request), 120, 60000);
  if (!decision.allowed) return NextResponse.json({error: "too many requests"}, {status: 429, headers: {"Retry-After": String(decision.retryAfterSeconds)}});
  let body: {eventType?: unknown; data?: {orderId?: unknown; paymentKey?: unknown}} | null;
  try {
    body = await readBody(request) as typeof body;
  } catch (error) {
    return NextResponse.json({error: "invalid body"}, {status: error instanceof RangeError ? 413 : 400});
  }
  if (!body || typeof body.eventType !== "string") return NextResponse.json({error: "invalid event"}, {status: 400});
  if (body.eventType !== "PAYMENT_STATUS_CHANGED") return NextResponse.json({received: true});
  const orderId = body.data?.orderId;
  if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(orderId)) return NextResponse.json({error: "invalid order"}, {status: 400});
  // 결제 키는 조회 경로로만 쓴다. 형식이 이상하면 버리고 기존 경로로 조회한다.
  const paymentKey = body.data?.paymentKey;
  const paymentKeyHint = typeof paymentKey === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(paymentKey) ? paymentKey : null;
  try {
    await reconcileKichulPaymentOrder(orderId, {paymentKeyHint});
    return NextResponse.json({received: true}, {headers: {"Cache-Control": "no-store"}});
  } catch (error) {
    // 원인을 남긴다(2026-10-09 전엔 사유 없이 503 만 찍혀 운영에서 원인을 못 봤다). 결제 키·비밀 키·본문은 메시지에 없다.
    logError("kichul.payment.reconciliation_failed", error, {operation: "webhook"});
    return NextResponse.json({error: "payment verification unavailable"}, {status: 503, headers: {"Retry-After": "60", "Cache-Control": "no-store"}});
  }
}

export const POST = withRequestObservability(POSTHandler);
