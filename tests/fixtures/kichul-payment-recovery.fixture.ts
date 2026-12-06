import assert from "node:assert/strict";
import {test,afterEach,beforeEach,mock} from "node:test";
import {randomUUID} from "node:crypto";
import {dbRun,dbOne,resetDbForTests} from "../../lib/db/client";
import {createKichulPaymentOrder,approveKichulPaymentOrder,reconcileKichulPaymentOrder,readKichulPaidAccess} from "../../lib/db/kichulPayments";
import {recoverPendingKichulPayments} from "../../lib/kichul/paymentRecoveryRunner";
const fetchOriginal=globalThis.fetch;
// 연장 상품은 시험일(시험까지 무제한 종료)까지 남은 날로 정해진다. 실제 날짜를 쓰면 시험이 가까워질수록
// 3일권·7일권 뒤에 붙는 하루 연장이 사라져 실패하므로, 시험 한 달 전으로 시계를 고정한다.
beforeEach(()=>{mock.timers.enable({apis:["Date"],now:Date.parse("2026-09-17T00:00:00.000Z")});});
afterEach(async()=>{mock.timers.reset();globalThis.fetch=fetchOriginal;await resetDbForTests();});
async function seed(){await resetDbForTests();const id=randomUUID(),now=new Date().toISOString();await dbRun("INSERT INTO users(id,display_name,onboarding_completed,created_at,updated_at,last_login_at) VALUES(?,?,1,?,?,?)",[id,"fixture",now,now,now]);return id;}
function confirms(){globalThis.fetch=async (_url,init)=>{const data=JSON.parse(String(init!.body));return Response.json({orderId:data.orderId,paymentKey:data.paymentKey,totalAmount:data.amount,status:"DONE"});};}
test("승인 성공 뒤 DB 저장 장애가 나도 자동 조회로 이용권을 한 번만 복구한다",async()=>{
  const user=await seed(),key=randomUUID();const order=await createKichulPaymentOrder(user,"d1");confirms();
  await dbRun(`ALTER TABLE kichul_payment_orders ADD CONSTRAINT recovery_fixture_failure CHECK(order_id!='${order.orderId}' OR status!='approved')`);
  await assert.rejects(approveKichulPaymentOrder(user,order.orderId,key,order.amount));
  assert.equal(await readKichulPaidAccess(user),null);
  const pending=await dbOne<{confirmation_payment_key:string;confirmation_requested_at:string}>("SELECT * FROM kichul_payment_orders WHERE order_id=?",[order.orderId]);
  assert.equal(pending!.confirmation_payment_key,key);assert.ok(pending!.confirmation_requested_at);
  await dbRun("ALTER TABLE kichul_payment_orders DROP CONSTRAINT recovery_fixture_failure");
  await dbRun("UPDATE kichul_payment_orders SET reconcile_after=? WHERE order_id=?",[new Date(0).toISOString(),order.orderId]);
  globalThis.fetch=async()=>Response.json({orderId:order.orderId,paymentKey:key,totalAmount:order.amount,status:"DONE"});
  assert.equal(await recoverPendingKichulPayments(),1);
  const granted=await readKichulPaidAccess(user);assert.ok(granted);
  assert.equal(await reconcileKichulPaymentOrder(order.orderId),"unchanged");
  assert.deepEqual(await readKichulPaidAccess(user),granted);
  const row=await dbOne<{access_starts_at:string;access_ends_at:string}>("SELECT * FROM kichul_payment_orders WHERE order_id=?",[order.orderId]);
  assert.equal(Date.parse(row!.access_ends_at)-Date.parse(row!.access_starts_at),86400000);
});
test("1일권 환불은 미환불 하루 연장만 남기며 반복 웹훅은 기간을 늘리지 않는다",async()=>{
  const user=await seed(),baseKey=randomUUID();confirms();const base=await createKichulPaymentOrder(user,"d1");await approveKichulPaymentOrder(user,base.orderId,baseKey,base.amount);
  const extra=await createKichulPaymentOrder(user,"d1",{extension:"d1"});await approveKichulPaymentOrder(user,extra.orderId,randomUUID(),extra.amount);
  globalThis.fetch=async()=>Response.json({orderId:base.orderId,paymentKey:baseKey,totalAmount:base.amount,status:"CANCELED"});
  const before=Date.now();assert.equal(await reconcileKichulPaymentOrder(base.orderId),"revoked");
  const granted=await readKichulPaidAccess(user);assert.ok(granted);
  assert.ok(Date.parse(granted!.endsAt)-before<=86400000+1000);
  assert.ok(Date.parse(granted!.endsAt)-before>=86400000-1000);
  assert.equal(await reconcileKichulPaymentOrder(base.orderId),"unchanged");assert.deepEqual(await readKichulPaidAccess(user),granted);
});

test("겹치는 미환불 이용권의 기간을 이중 합산하지 않는다",async(t)=>{
  // 판매 종료 전에 생성된 기존 3일권·5일권을 승인·연장·환불해도 기간은 보존한다.
  const realNow=Date.now,shift=Date.parse("2026-10-05T00:00:00.000Z")-realNow();Date.now=()=>realNow()+shift;t.after(()=>{Date.now=realNow;});
  const user=await seed(),extraKey=randomUUID();confirms();
  const three=await createKichulPaymentOrder(user,"d1");
  await dbRun("UPDATE kichul_payment_orders SET plan_key='d3', amount=2000, grant_ms=? WHERE order_id=?",[3*86400000,three.orderId]);three.amount=2000;
  await approveKichulPaymentOrder(user,three.orderId,randomUUID(),three.amount);
  const seven=await createKichulPaymentOrder(user,"d1");
  await dbRun("UPDATE kichul_payment_orders SET plan_key='d5', amount=3900, grant_ms=? WHERE order_id=?",[5*86400000,seven.orderId]);seven.amount=3900;
  const before=await approveKichulPaymentOrder(user,seven.orderId,randomUUID(),seven.amount);
  const extra=await createKichulPaymentOrder(user,"d5",{extension:"d1"});await approveKichulPaymentOrder(user,extra.orderId,extraKey,extra.amount);
  globalThis.fetch=async()=>Response.json({orderId:extra.orderId,paymentKey:extraKey,totalAmount:extra.amount,status:"CANCELED"});
  await reconcileKichulPaymentOrder(extra.orderId);
  assert.equal((await readKichulPaidAccess(user))!.endsAt,before.endsAt);
});

test("결제창을 닫아 승인 요청이 없던 주문은 조회 404를 실패로 보지 않는다",async()=>{
  const user=await seed();const order=await createKichulPaymentOrder(user,"d1");const urls:string[]=[];
  globalThis.fetch=async url=>{urls.push(String(url));return Response.json({code:"NOT_FOUND_MERCHANT"},{status:404});};
  assert.equal(await reconcileKichulPaymentOrder(order.orderId),"unchanged");
  assert.match(urls[0],/\/v1\/payments\/orders\//);
  assert.equal(await readKichulPaidAccess(user),null);
});

test("웹훅이 준 결제 키로 조회하고, 토스가 확인한 승인만 반영한다",async()=>{
  const user=await seed(),key=randomUUID();const order=await createKichulPaymentOrder(user,"d1");const urls:string[]=[];
  globalThis.fetch=async url=>{urls.push(String(url));return Response.json({orderId:order.orderId,paymentKey:key,totalAmount:order.amount,status:"DONE"});};
  assert.equal(await reconcileKichulPaymentOrder(order.orderId,{paymentKeyHint:key}),"approved");
  assert.ok(urls[0].endsWith(`/v1/payments/${key}`));
  assert.ok(await readKichulPaidAccess(user));
  const other=await createKichulPaymentOrder(user,"d1");
  globalThis.fetch=async()=>Response.json({orderId:order.orderId,paymentKey:key,totalAmount:order.amount,status:"DONE"});
  await assert.rejects(reconcileKichulPaymentOrder(other.orderId,{paymentKeyHint:key}));
});

test("승인 요청이 있던 주문의 조회 404는 계속 실패로 남긴다",async()=>{
  const user=await seed(),key=randomUUID();const order=await createKichulPaymentOrder(user,"d1");
  await dbRun("UPDATE kichul_payment_orders SET confirmation_requested_at=?,confirmation_payment_key=? WHERE order_id=?",[new Date().toISOString(),key,order.orderId]);
  globalThis.fetch=async()=>Response.json({code:"NOT_FOUND_PAYMENT"},{status:404});
  await assert.rejects(reconcileKichulPaymentOrder(order.orderId),/HTTP 404/);
});
