import type { Instrumentation } from "next";

/**
 * 서버 부팅 시 한 번. running job을 fencing한 뒤 bounded runner를 시작하고 오래된
 * job을 정리한다(SCRUM-454). 종료 신호 때 할 일도 여기서 건다. 빌드 시점·edge 런타임에서는 아무것도 안 한다.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  // 종료 신호 때: 남은 HTTP 요청을 관찰하고, 분석 실행기는 새 job 을 멈추고 끝내지 못한 job 을 대기열에 돌려준다.
  // 둘 다 끝난 뒤에 Next.js 가 HTTP 를 닫고 종료한다(shutdownDrain.ts).
  const { installShutdownDrain } = await import("./lib/analysis/shutdownDrain");
  const { observeShutdown } = await import("./lib/observability/shutdownObserver");
  const { shutdownAnalysisJobRunner } = await import("./lib/analysis/jobRunner");
  installShutdownDrain(observeShutdown);
  installShutdownDrain(async () => {
    await shutdownAnalysisJobRunner();
  });
  const { startAnalyticsOutboxRunner } = await import("./lib/analytics/outbox");
  startAnalyticsOutboxRunner();
  const { initializeAnalysisJobRunner } = await import("./lib/analysis/jobRunner");
  const { logError } = await import("./lib/observability/logger");
  initializeAnalysisJobRunner().catch((error) => {
    logError("analysis.jobs.resume_failed", error);
  });
  // 프롬프트 캐시 유지 핑 목록을 배포 전 프로세스에서 이어 받는다(cacheKeepalive.ts, 스위치 꺼지면 만료 행만 지움).
  const { resumePromptCacheKeepalive } = await import("./lib/analysis/provider");
  resumePromptCacheKeepalive().catch((error) => logError("analysis.cache.keepalive_resume_failed", error));
  // "오늘 복습할 것" 푸시(SCRUM-615) — 로컬 개발용 앱 안 tick. PUSH_SCHEDULER=1 이고 APNs 키가 있을 때만
  // 돈다. 운영은 Airflow DAG push_dispatch 가 매시 `npm run push:dispatch` 를 돌린다.
  const { startPushScheduler } = await import("./lib/push/scheduler");
  startPushScheduler();
  const {startKichulPaymentRecovery} = await import("./lib/kichul/paymentRecoveryRunner");
  startKichulPaymentRecovery();
}

export const onRequestError: Instrumentation.onRequestError = async (
  error,
  request,
  context,
) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { emitLog, buildLogRecord, normalizeRequestId } = await import(
    "./lib/observability/logger"
  );
  const header = request.headers["x-request-id"];
  const requestId = normalizeRequestId(
    Array.isArray(header) ? header[0] : header,
  );
  const metadata = error as Error & { digest?: string };
  emitLog(
    buildLogRecord(
      "error",
      "next.request.unhandled_error",
      {
        errorType: metadata.name,
        errorMessage: metadata.message,
        stack: metadata.stack,
        routerKind: context.routerKind,
        routeType: context.routeType,
      },
      {
        requestId,
        method: request.method,
        route: context.routePath,
        analysisSessionId: null,
      },
    ),
  );
};
