import {readKichulPaidAccess, type KichulPaidAccess} from "./kichulPaidAccess";
export {readKichulPaidAccess, type KichulPaidAccess} from "./kichulPaidAccess";
import { payAppConfig, requestPayAppPayment, payAppCheckoutParams, type PayAppMethod } from "../kichul/payApp";
import { randomUUID } from "node:crypto";
import { dbOne, dbRun, withTransaction } from "./client";
import { KICHUL_PLANS, kichulPlanPoints, findKichulPlan, kichulGrantEndsAt, isKichulPlanAvailable, isKichulPlanPurchasable, type KichulPlanKey } from "../kichul/plans";
import { tossPaymentsConfig, confirmTossPayment, readTossPayment, tossPaymentsReconciliationConfig, TossPaymentLookupError } from "../kichul/tossPayments";
import { logEvent } from "../observability/logger";
import { KichulPaymentOfferError, kichulExtensionOffers, type KichulExtensionKey } from "../kichul/extensions";
import { canSimulateKichulPayment } from "../auth/kichulWithdrawal";

interface OrderRow {
  order_id: string;
  provider: "toss" | "payapp" | "dev";
  provider_request_id: string | null;
  provider_token: string | null;
  user_id: string | null;
  plan_key: KichulPlanKey;
  amount: number;
  status: "created" | "approved";
  payment_key: string | null;
  access_ends_at: string | null;
  revoked_at: string | null;
  extension_key: KichulExtensionKey | null;
  grant_ms: string | number | null;
  grant_deadline: string | null;
  access_starts_at: string | null;
  confirmation_requested_at: string | null;
  confirmation_payment_key: string | null;
}

function daysUntil(endsAt: string, now = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(endsAt) - now) / 86400000));
}

/** 미설정 개발 서버에서만 기존 로컬 플랜 미리보기를 보존한다. */
export async function resolveKichulPlan(userId: string, _requested: KichulPlanKey | null): Promise<{plan: KichulPlanKey; paid: KichulPaidAccess | null}> {
  const paid = await readKichulPaidAccess(userId);
  if (paid) return {plan: paid.plan, paid};
  return {plan: "free", paid: null};
}

export async function createKichulPaymentOrder(userId: string, planKey: KichulPlanKey, options: {extension?: KichulExtensionKey; expectedAmount?: number; provider?: "toss" | "payapp"; phone?: string; payAppMethod?: PayAppMethod} = {}) {
  return createPaymentOrder(userId, planKey, options);
}

async function createPaymentOrder(userId: string, planKey: KichulPlanKey, options: {extension?: KichulExtensionKey; expectedAmount?: number; provider?: "toss" | "payapp" | "dev"; phone?: string; payAppMethod?: PayAppMethod} = {}) {
  const config = tossPaymentsConfig();
  const provider = options.provider ?? "toss";
  if (provider === "dev" && !await canSimulateKichulPayment(userId)) throw new Error("개발 서버나 내부 계정에서만 사용할 수 있어요.");
  const payapp = provider === "payapp" ? payAppConfig() : null;
  if (provider === "payapp" && options.phone !== undefined && !/^01[016789]\d{7,8}$/.test(options.phone)) throw new Error("휴대폰 번호를 확인해 주세요.");
  const paid = options.extension ? await readKichulPaidAccess(userId) : null;
  const plan = findKichulPlan(paid?.plan ?? planKey);
  if ((provider === "toss" && !config) || (provider === "payapp" && !payapp) || !plan || plan.key === "free") throw new Error("현재 결제를 준비 중이에요.");
  if (!isKichulPlanAvailable(plan)) throw new Error("이 이용권의 이용 기간이 끝났어요.");
  if (!options.extension && !isKichulPlanPurchasable(plan)) throw new KichulPaymentOfferError("이 이용권은 현재 구매할 수 없어요. 다른 이용권을 선택해 주세요.");
  const extension = options.extension && paid ? kichulExtensionOffers(paid.endsAt, Date.now()).find((offer) => offer.key === options.extension) : undefined;
  if (options.extension && !extension) throw new KichulPaymentOfferError("연장 가능한 기간이 바뀌었어요. 이용권을 다시 선택해 주세요.");
  const amount = extension?.amount ?? plan.amount;
  if (options.expectedAmount !== undefined && options.expectedAmount !== amount) throw new KichulPaymentOfferError("결제 금액이 바뀌었어요. 화면을 새로 열고 다시 확인해 주세요.");
  const orderId = randomUUID();
  const customerKey = randomUUID();
  await dbRun(
    "INSERT INTO kichul_payment_orders(order_id,user_id,customer_key,plan_key,amount,created_at,extension_key,grant_ms,grant_deadline,provider,provider_token) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    [orderId, userId, customerKey, plan.key, amount, new Date().toISOString(), extension?.key ?? null, (extension?.key ?? plan.key)==="full"?null:(extension?.days ?? plan.days)*86400000, (extension?.key ?? plan.key)==="full"?plan.accessEndsAt ?? findKichulPlan("full")!.accessEndsAt:null, provider, customerKey],
  );
  if (provider === "dev") return {orderId, orderName: plan.name, amount, clientKey: "", customerKey};
  if (provider === "payapp" && payapp) {
    if (!options.phone) {
      const orderName = `백지복습 한능검 ${extension?.name ?? plan.name}`;
      return {orderId, orderName, amount, clientKey: "", customerKey: "", payapp: payAppCheckoutParams(payapp, {orderId, token: customerKey, name: orderName, amount, description: kichulPlanPoints(plan).join(" · "), method: options.payAppMethod})};
    }
    const payment = await requestPayAppPayment(payapp, {orderId, token: customerKey, name: `백지복습 한능검 ${extension?.name ?? plan.name}`, amount, phone: options.phone!});
    await dbRun("UPDATE kichul_payment_orders SET provider_request_id=? WHERE order_id=? AND provider='payapp' AND (provider_request_id IS NULL OR provider_request_id=?)", [payment.requestId, orderId, payment.requestId]);
    return {orderId, orderName: `백지복습 한능검 ${extension?.name ?? plan.name}`, amount, clientKey: "", customerKey: "", payurl: payment.payurl};
  }
  return {orderId, orderName: `백지복습 한능검 ${extension?.name ?? plan.name}`, amount, clientKey: config!.clientKey, customerKey};
}

/** 개발 배포(모든 계정)와 운영의 내부 계정에서만 PG 호출 없이 주문과 이용권을 함께 발급한다. */
export async function simulateKichulPayment(userId: string, planKey: KichulPlanKey, options: {extension?: KichulExtensionKey; expectedAmount?: number} = {}): Promise<KichulPaidAccess> {
  if (!await canSimulateKichulPayment(userId)) throw new Error("개발 서버나 내부 계정에서만 사용할 수 있어요.");
  return withTransaction(async tx => {
    if (!await tx.one("SELECT id FROM users WHERE id=? FOR UPDATE", [userId])) throw new Error("사용자가 없습니다.");
    const order = await createPaymentOrder(userId, planKey, {...options, provider: "dev"});
    return finalizeKichulPaymentOrder(userId, order.orderId, `dev:${order.orderId}`, tx);
  });
}

export async function approveKichulPaymentOrder(userId: string, orderId: string, paymentKey: string, amount: number): Promise<KichulPaidAccess> {
  const config = tossPaymentsConfig();
  if (!config) throw new Error("현재 결제를 확인할 수 없어요.");
  const order = await dbOne<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=? AND user_id=?", [orderId, userId]);
  if (!order || order.provider !== "toss") throw new Error("주문을 찾을 수 없어요.");
  if (order.revoked_at) throw new Error("환불된 주문의 이용권은 다시 발급할 수 없어요.");
  if (order.status === "approved") {
    if (order.payment_key !== paymentKey || order.amount !== amount || !order.access_ends_at) throw new Error("주문 정보가 일치하지 않아요.");
    return {plan: order.plan_key, endsAt: order.access_ends_at, remainingDays: daysUntil(order.access_ends_at)};
  }
  if (!Number.isSafeInteger(amount) || order.amount !== amount || !paymentKey) throw new Error("주문 금액이 일치하지 않아요.");
  await withTransaction(async tx=>{
    await tx.one("SELECT id FROM users WHERE id=? FOR UPDATE",[userId]);
    const locked=await tx.one<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=? AND user_id=? FOR UPDATE",[orderId,userId]);
    if(!locked||locked.revoked_at)throw new Error("환불된 주문의 이용권은 다시 발급할 수 없어요.");
    if(locked.confirmation_payment_key && locked.confirmation_payment_key!==paymentKey)throw new Error("주문 정보가 일치하지 않아요.");
    if(!locked.confirmation_requested_at){
      const plan=KICHUL_PLANS.find(p=>p.key===locked.plan_key)!;
      if(!isKichulPlanAvailable(plan))throw new Error("이 이용권의 이용 기간이 끝났어요.");
      if(locked.extension_key){
        const latest=await tx.one<{access_ends_at:string}>("SELECT access_ends_at FROM kichul_payment_orders WHERE user_id=? AND status='approved' AND revoked_at IS NULL ORDER BY access_ends_at DESC LIMIT 1",[userId]);
        const offer=latest&&kichulExtensionOffers(latest.access_ends_at).find(o=>o.key===locked.extension_key);
        if(!offer||offer.amount!==locked.amount)throw new KichulPaymentOfferError("연장 가능한 기간이나 금액이 바뀌었어요. 이용권을 다시 선택해 주세요.");
      }
      await tx.run("UPDATE kichul_payment_orders SET confirmation_requested_at=?,confirmation_payment_key=?,reconcile_after=? WHERE order_id=?",[new Date(Date.now()).toISOString(),paymentKey,new Date(Date.now()+60000).toISOString(),orderId]);
    }
  });
  // No network call holds a user/entitlement transaction open.
  await confirmTossPayment(config,paymentKey,orderId,amount);
  return finalizeKichulPaymentOrder(userId,orderId,paymentKey);
}

type PaymentTransaction = Parameters<Parameters<typeof withTransaction>[0]>[0];
async function finalizeKichulPaymentOrder(userId:string,orderId:string,paymentKey:string,transaction?:PaymentTransaction):Promise<KichulPaidAccess>{
  const finish = async (tx: PaymentTransaction) => {
    await tx.exec("SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='3000ms'");
    if(!await tx.one("SELECT id FROM users WHERE id=? FOR UPDATE",[userId]))throw new Error("주문 소유 계정이 없습니다.");
    const order=await tx.one<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=? AND user_id=? FOR UPDATE",[orderId,userId]);
    if(!order)throw new Error("주문을 찾을 수 없어요.");
    if(order.revoked_at)throw new Error("환불된 주문의 이용권은 다시 발급할 수 없어요.");
    if((order.payment_key&&order.payment_key!==paymentKey)||(order.confirmation_payment_key&&order.confirmation_payment_key!==paymentKey))throw new Error("주문 정보가 일치하지 않아요.");
    if(order.status==="approved"&&order.access_ends_at)return {plan:order.plan_key,endsAt:order.access_ends_at,remainingDays:daysUntil(order.access_ends_at)};
    const latest=await tx.one<{access_ends_at:string}>(order.extension_key ? "SELECT access_ends_at FROM kichul_payment_orders WHERE user_id=? AND status='approved' AND revoked_at IS NULL ORDER BY access_ends_at DESC LIMIT 1" : "SELECT access_ends_at FROM kichul_payment_orders WHERE user_id=? AND plan_key=? AND status='approved' AND revoked_at IS NULL ORDER BY access_ends_at DESC LIMIT 1",order.extension_key?[userId]:[userId,order.plan_key]);
    const now=Date.now(),plan=findKichulPlan(order.plan_key)!;
    const starts=Math.max(now,latest?Date.parse(latest.access_ends_at):0);
    const endsAt=order.grant_deadline ?? ((order.extension_key??order.plan_key)==="full" ? plan.accessEndsAt! : new Date(order.extension_key ? starts+Number(order.grant_ms??plan.days*86400000) : kichulGrantEndsAt(order.plan_key,starts+Number(order.grant_ms??plan.days*86400000))).toISOString());
    await tx.run("UPDATE kichul_payment_orders SET status='approved',payment_key=?,approved_at=?,access_starts_at=?,access_ends_at=?,reconcile_after=NULL WHERE order_id=?",[paymentKey,new Date(now).toISOString(),new Date(starts).toISOString(),endsAt,orderId]);
    return {plan:order.plan_key,endsAt,remainingDays:daysUntil(endsAt,now)};
  };
  return transaction ? finish(transaction) : withTransaction(finish);
}

/** Remove only unused refunded duration and compact surviving grants without restoring consumed time. */
async function compactRemainingGrants(userId:string,tx:Parameters<Parameters<typeof withTransaction>[0]>[0],now=Date.now()){
  const rows=await tx.many<OrderRow>("SELECT * FROM kichul_payment_orders WHERE user_id=? AND status='approved' AND revoked_at IS NULL ORDER BY access_starts_at,approved_at,order_id FOR UPDATE",[userId]);
  let originalCursor=now,removedGaps=0;
  for(const row of rows){
    if(!row.access_ends_at)continue;
    const end=Date.parse(row.access_ends_at),originalStart=Date.parse(row.access_starts_at??row.access_ends_at);
    if(!Number.isFinite(end)||!Number.isFinite(originalStart)||end<=now)continue;
    const start=Math.max(now,originalStart);
    // Preserve overlapping purchases; only close holes left in the paid timeline.
    if(start>originalCursor)removedGaps+=start-originalCursor;
    const nextStart=start-removedGaps;
    const nextEnd=row.grant_deadline?Date.parse(row.grant_deadline):end-removedGaps;
    await tx.run("UPDATE kichul_payment_orders SET access_starts_at=?,access_ends_at=? WHERE order_id=?",[new Date(nextStart).toISOString(),new Date(nextEnd).toISOString(),row.order_id]);
    originalCursor=Math.max(originalCursor,end);
  }
}

/**
 * 토스에 결제 상태를 다시 물어 주문을 맞춘다. `paymentKeyHint` 는 웹훅 본문의 결제 키다 — 믿지 않고
 * 조회 경로로만 쓰며, 응답의 orderId·금액이 우리 주문과 같아야 반영한다.
 */
export async function reconcileKichulPaymentOrder(orderId: string, {paymentKeyHint=null}:{paymentKeyHint?:string|null}={}): Promise<"ignored" | "unchanged" | "revoked" | "approved"> {
  const order = await dbOne<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=?", [orderId]);
  if (!order || order.provider !== "toss") return "ignored";
  if (order.revoked_at) return "unchanged";
  const config = tossPaymentsReconciliationConfig();
  if (!config) throw new Error("결제 조회 설정이 필요해요.");
  // 결제 키로 조회한다(주문번호 조회는 결제창형 라이브 상점에서 404). 결제창을 닫은 주문처럼 우리가
  // 결제 키를 모르는 주문은 웹훅이 준 결제 키를 쓴다.
  const paymentKey = order.payment_key ?? order.confirmation_payment_key ?? paymentKeyHint;
  let payment;
  try {
    payment = await readTossPayment(config, order.order_id, paymentKey);
  } catch (error) {
    // 승인 요청조차 없던 주문(결제창을 닫은 주문 등)이 404면 맞출 결제가 없다. 503으로 답하면 토스가
    // 같은 웹훅을 계속 재전송한다(2026-10-10 운영 44건, 주문번호 조회 404).
    if (error instanceof TossPaymentLookupError && error.status === 404 && order.status === "created" && !order.confirmation_requested_at) return "unchanged";
    throw error;
  }
  if (payment.totalAmount !== order.amount || (order.payment_key && payment.paymentKey !== order.payment_key)) {
    throw new Error("조회한 결제 정보가 주문과 일치하지 않아요.");
  }
  if(payment.status==="DONE"&&order.status==="created"){
    if(!order.user_id){logEvent("error","kichul.payment.orphan_approved",{operation:order.order_id});return "ignored";}
    await finalizeKichulPaymentOrder(order.user_id,order.order_id,payment.paymentKey);return "approved";
  }
  if (payment.status !== "CANCELED" && payment.status !== "PARTIAL_CANCELED") return "unchanged";
  const result = await withTransaction(async (tx) => {
    await tx.exec("SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='2000ms'");
    if (order.user_id) await tx.one("SELECT id FROM users WHERE id=? FOR UPDATE", [order.user_id]);
    const locked = await tx.one<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=? FOR UPDATE", [order.order_id]);
    if (!locked) return "ignored" as const;
    if (locked.revoked_at) return "unchanged" as const;
    if (locked.amount !== payment.totalAmount || (locked.payment_key && locked.payment_key !== payment.paymentKey)) {
      throw new Error("조회한 결제 정보가 주문과 일치하지 않아요.");
    }
    await tx.run("UPDATE kichul_payment_orders SET payment_key=?, revoked_at=?, refund_status=? WHERE order_id=?", [payment.paymentKey, new Date().toISOString(), payment.status, order.order_id]);
    if(locked.user_id)await compactRemainingGrants(locked.user_id,tx);
    return "revoked" as const;
  });
  if (result === "revoked") logEvent("info", "kichul.payment.revoked", {operation: payment.status});
  return result;
}

/** Authenticated PayApp notifications are the only authority for PayApp grants. */
export async function applyPayAppNotification(data: URLSearchParams) {
  const orderId = data.get("var1") ?? "";
  const partial = ["70", "71"].includes(data.get("pay_state") ?? "");
  const requestId = data.get(partial ? "orig_mul_no" : "mul_no") ?? "";
  const amount = data.get(partial ? "orig_price" : "price") ?? "";
  if (!/^\d+$/.test(requestId) || !/^\d+$/.test(amount)) throw new Error("Invalid payment notification");
  const existing = await dbOne<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=? AND provider='payapp'", [orderId]);
  if (!existing) throw new Error("Unknown PayApp order");
  return withTransaction(async tx => {
    if (existing.user_id) await tx.one("SELECT id FROM users WHERE id=? FOR UPDATE", [existing.user_id]);
    const order = await tx.one<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=? AND provider='payapp' FOR UPDATE", [orderId]);
    if (!order || order.provider_token !== data.get("var2") || order.amount !== Number(amount) || (order.provider_request_id && order.provider_request_id !== requestId)) throw new Error("Payment does not match order");
    // Bind the request even if a notification wins the race with the API response.
    await tx.run("UPDATE kichul_payment_orders SET provider_request_id=? WHERE order_id=?", [requestId, orderId]);
    if (order.revoked_at) return;
    const state = data.get("pay_state");
    const paymentKey = `payapp:${requestId}`;
    if (state === "4") {
      if (!order.user_id) return; // deleted accounts must never be granted access
      await finalizeKichulPaymentOrder(order.user_id, orderId, paymentKey, tx);
    } else if (["8", "16", "31", "32", "9", "64", "70", "71"].includes(state ?? "")) {
      await tx.run("UPDATE kichul_payment_orders SET payment_key=?,revoked_at=?,refund_status=? WHERE order_id=?", [paymentKey, new Date().toISOString(), partial ? "PARTIAL_CANCELED" : "CANCELED", orderId]);
      if (order.user_id) await compactRemainingGrants(order.user_id, tx);
    }
  });
}

export async function readPayAppOrderStatus(userId: string, orderId: string) {
  return readOrderStatus(userId, orderId, "payapp");
}

export async function readTossOrderStatus(userId: string, orderId: string) {
  return readOrderStatus(userId, orderId, "toss");
}

async function readOrderStatus(userId: string, orderId: string, provider: "toss" | "payapp") {
  const order = await dbOne<OrderRow>("SELECT * FROM kichul_payment_orders WHERE order_id=? AND user_id=? AND provider=?", [orderId, userId, provider]);
  if (!order) return null;
  return {amount: order.amount, revoked: Boolean(order.revoked_at), access: order.status === "approved" && !order.revoked_at && order.access_ends_at ? {plan: order.plan_key, endsAt: order.access_ends_at, remainingDays: daysUntil(order.access_ends_at)} : null};
}
