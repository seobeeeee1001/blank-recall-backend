import { randomUUID } from "node:crypto";
import {
  acquirePushDispatchLease,
  releasePushDispatchLease,
  renewPushDispatchLease,
} from "../db/push";
import { logError, logEvent } from "../observability/logger";
import { isApnsConfigured, type EnvLike } from "./apns";
import { isFcmConfigured } from "./fcm";
import { dispatchReviewReminders, type ReminderDispatchSummary } from "./reviewReminder";

/**
 * 리마인더 스케줄러(SCRUM-615).
 *
 * - 운영: Airflow DAG `push_dispatch`(infra/airflow/dags/push_dispatch.py)가 매시 정각
 *   `docker exec <app> npm run push:dispatch` 를 돌린다(purge_* DAG 와 같은 벡터). 앱 안의
 *   tick 은 운영(pg)에서 기본 꺼짐 — PUSH_SCHEDULER=1 로만 켠다.
 * - 로컬 개발: PUSH_SCHEDULER=1 이면 instrumentation.ts 가 부팅 때 한 번 부르고 setTimeout
 *   tick 이 5분마다 돈다(unref 라 종료를 막지 않는다).
 * - 단일 실행: tick 을 트랜잭션으로 묶지 않는다. 트랜잭션 안에서 발송하면(AsyncLocalStorage 가
 *   모든 쿼리를 그 커넥션으로 보낸다) 사용자별 claim·sent 기록이 tick 끝까지 미커밋이라,
 *   중간 SQL 오류(aborted tx)나 프로세스 종료 한 번에 전부 롤백되고 재발송된다. 대신
 *   push_dispatch_leases 행 하나를 잡는 순간 커밋하고(lease), 사용자를 끝낼 때마다 연장하며,
 *   사용자별 기록은 각자 즉시 커밋한다. 프로세스가 죽으면 lease 가 만료된 뒤 다음 실행이 잡는다.
 *   lease 를 놓쳐 둘이 겹쳐도 push_deliveries UNIQUE claim 이 같은 날 두 번을 막는다.
 * - APNs·FCM 키가 둘 다 없거나 못 읽으면 시작하지 않는다(로그 한 줄). 하나만 있으면 그 플랫폼만 보낸다.
 */

export const PUSH_DISPATCH_LEASE_NAME = "review_reminder";
/** 한 사용자 발송이 이보다 오래 걸릴 일은 없다 — 사용자마다 연장한다. */
const PUSH_DISPATCH_LEASE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_TICK_DELAY_MS = 30 * 1000;

export type SchedulerDecision =
  | { enabled: true }
  | { enabled: false; reason: "env_off" | "default_off" | "not_configured" };

/** 앱 안 tick 은 PUSH_SCHEDULER=1 일 때만(로컬 개발용). 운영은 Airflow 가 push:dispatch 를 돌린다. */
export function pushSchedulerDecision(env: EnvLike): SchedulerDecision {
  const flag = env.PUSH_SCHEDULER?.trim().toLowerCase();
  if (flag === "0" || flag === "false") return { enabled: false, reason: "env_off" };
  if (flag !== "1" && flag !== "true") return { enabled: false, reason: "default_off" };
  if (!isApnsConfigured(env) && !isFcmConfigured(env)) return { enabled: false, reason: "not_configured" };
  return { enabled: true };
}

function pushSchedulerIntervalMs(env: EnvLike = process.env): number {
  const raw = Number(env.PUSH_SCHEDULER_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 1000 ? raw : DEFAULT_INTERVAL_MS;
}

export type LockedRunResult =
  | { ran: true; summary: ReminderDispatchSummary }
  | { ran: false; reason: "locked" };

/**
 * lease 아래에서 한 번 돌린다. 다른 실행이 lease 를 쥐고 있으면 건너뛴다.
 * 스크립트(push:dispatch)와 앱 안 tick 이 같은 문을 지난다.
 */
export async function runReviewReminderTickWithLock(
  options: Parameters<typeof dispatchReviewReminders>[0] = {},
): Promise<LockedRunResult> {
  const holder = randomUUID();
  const clock = () => new Date();
  const acquired = await acquirePushDispatchLease(
    PUSH_DISPATCH_LEASE_NAME,
    holder,
    clock(),
    PUSH_DISPATCH_LEASE_TTL_MS,
  );
  if (!acquired) return { ran: false, reason: "locked" };
  try {
    const summary = await dispatchReviewReminders({
      ...options,
      onUserDone: async () => {
        await options.onUserDone?.();
        const kept = await renewPushDispatchLease(
          PUSH_DISPATCH_LEASE_NAME,
          holder,
          clock(),
          PUSH_DISPATCH_LEASE_TTL_MS,
        );
        if (!kept) {
          // 만료돼 다른 실행이 가져갔다 — 계속해도 UNIQUE claim 이 중복을 막지만 흔적은 남긴다.
          logEvent("warning", "push.scheduler.lease_lost", { operation: PUSH_DISPATCH_LEASE_NAME });
        }
      },
    });
    return { ran: true, summary };
  } finally {
    try {
      await releasePushDispatchLease(PUSH_DISPATCH_LEASE_NAME, holder);
    } catch (error) {
      // 못 놓아도 TTL 뒤 만료된다.
      logError("push.scheduler.lease_release_failed", error);
    }
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = false;

export function startPushScheduler(env: EnvLike = process.env): void {
  if (timer) return;
  const decision = pushSchedulerDecision(env);
  if (!decision.enabled) {
    // env 는 프로세스 안에서 바뀌지 않는다 — 한 번 알리고 끝.
    logEvent("info", "push.scheduler.disabled", { operation: decision.reason });
    return;
  }
  stopped = false;
  const intervalMs = pushSchedulerIntervalMs(env);
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(tick, delay);
    timer.unref();
  };
  const tick = async () => {
    timer = undefined;
    try {
      await runReviewReminderTickWithLock();
    } catch (error) {
      // 알림이 제품 서버를 넘어뜨리면 안 된다 — 로그만 남기고 다음 tick.
      logError("push.scheduler.tick_failed", error, { dependency: "apns" });
    }
    schedule(intervalMs);
  };
  schedule(Math.min(FIRST_TICK_DELAY_MS, intervalMs));
}
