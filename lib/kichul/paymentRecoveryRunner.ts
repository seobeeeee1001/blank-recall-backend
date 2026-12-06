import "server-only";
import {withTransaction} from "../db/client";
import {reconcileKichulPaymentOrder} from "../db/kichulPayments";
import {tossPaymentsReconciliationConfig} from "./tossPayments";
import {logError} from "../observability/logger";
export async function recoverPendingKichulPayments(now=Date.now()){
  const orders=await withTransaction(async tx=>{
    const rows=await tx.many<{order_id:string}>("SELECT order_id FROM kichul_payment_orders WHERE provider='toss' AND status='created' AND revoked_at IS NULL AND user_id IS NOT NULL AND confirmation_requested_at IS NOT NULL AND confirmation_requested_at>? AND (reconcile_after IS NULL OR reconcile_after<=?) ORDER BY confirmation_requested_at LIMIT 10 FOR UPDATE SKIP LOCKED",[new Date(now-30*86400000).toISOString(),new Date(now).toISOString()]);
    for(const row of rows)await tx.run("UPDATE kichul_payment_orders SET reconcile_after=? WHERE order_id=?",[new Date(now+300000).toISOString(),row.order_id]);
    return rows;
  });
  for(const row of orders)try{await reconcileKichulPaymentOrder(row.order_id);}catch(error){logError("kichul.payment.recovery_failed",error,{operation:row.order_id});}
  return orders.length;
}
const KEY=Symbol.for("blankRecall.kichulPaymentRecovery");
export function startKichulPaymentRecovery(){
  if(!tossPaymentsReconciliationConfig()||process.env.KICHUL_PAYMENT_RECOVERY_ENABLED==="0")return;
  const shared=globalThis as typeof globalThis & {[KEY]?:{running:boolean;timer:ReturnType<typeof setInterval>}};
  if(shared[KEY])return;
  const state={running:false,timer:null as unknown as ReturnType<typeof setInterval>};
  const tick=async()=>{if(state.running)return;state.running=true;try{await recoverPendingKichulPayments();}catch(error){logError("kichul.payment.recovery_failed",error);}finally{state.running=false;}};
  state.timer=setInterval(()=>void tick(),60000);state.timer.unref();shared[KEY]=state;void tick();
}
