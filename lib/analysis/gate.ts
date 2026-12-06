/**
 * LLM 호출의 문 (SCRUM-314 · 315).
 *
 * 모든 LLM 호출은 `provider.ts`의 `createAnalysisJsonCompletion` 한 곳을 지난다.
 * 여기에 두 장치를 둔다.
 *
 * 1. **세마포어** — 동시에 나가는 호출을 N개로 묶는다. 넘치는 호출은 **거절이 아니라
 *    FIFO로 줄을 선다.** 업로드 1건이 호출 16건(구조화 1 + 검출 5장×3패스)을 동시에
 *    내보내는 구조라, 사용자 20명이면 320건이 한꺼번에 나가 429·메모리 고갈로
 *    프로세스 전체가 죽는다. 줄을 세우면 느려질 뿐 죽지 않는다.
 * 2. **타임아웃** — 세마포어의 짝. 답이 없는 호출을 끊지 않으면 자리를 영구 점유해
 *    결국 아무것도 못 나가는 더 나쁜 상태가 된다.
 *
 * 세부 결정(docs/design/scaling-plan.md §3.6):
 * - 재시도는 자리를 놓지 않는다. 놓고 줄 뒤로 가면 부하 지속 시 그 작업이 영영 못 끝난다.
 * - 사용자별 공정 스케줄링은 하지 않는다. job API 단계에서 검토.
 */

import { logEvent } from "../observability/logger";

export const DEFAULT_MAX_CONCURRENCY = 8;
export const DEFAULT_TIMEOUT_MS = 60_000;

/** 대기열에 들어간 호출을 로그로 남기는 최소 대기 시간. 즉시 통과는 로그하지 않는다. */
const QUEUE_LOG_THRESHOLD_MS = 100;

type Waiter = () => void;

/**
 * FIFO 세마포어. `acquire()`가 돌려주는 함수를 호출해 자리를 반납한다.
 * 반납은 성공·실패·타임아웃 어느 경로에서든 반드시 한 번 일어나야 한다 —
 * 호출부는 `finally`에서 부른다.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`Semaphore limit must be a positive integer, got ${limit}`);
    }
  }

  /** 진행 중(자리를 잡은) 호출 수. */
  get activeCount() {
    return this.active;
  }

  /** 자리를 기다리는 호출 수. 이 값이 계속 늘면 서버를 키울 때다. */
  get queuedCount() {
    return this.waiters.length;
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
      // 앞선 release()가 active를 넘겨준 상태로 깨운다.
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  private release() {
    const next = this.waiters.shift();
    if (next) {
      // active 수를 그대로 다음 대기자에게 넘긴다(감소 후 증가와 같음).
      next();
      return;
    }
    this.active -= 1;
  }
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

/** 동시 실행 상한. `ANALYSIS_MAX_CONCURRENCY`, 기본 8. 초기값 근거는 부하 테스트(SCRUM-318). */
export function getAnalysisMaxConcurrency(): number {
  return positiveIntFromEnv("ANALYSIS_MAX_CONCURRENCY", DEFAULT_MAX_CONCURRENCY);
}

/** 호출 1회의 타임아웃(ms). `ANALYSIS_TIMEOUT_MS`, 기본 60초. */
export function getAnalysisTimeoutMs(): number {
  return positiveIntFromEnv("ANALYSIS_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
}

/**
 * LiteLLM 프록시 경유 호출 1회의 타임아웃(ms). `LITELLM_TIMEOUT_MS`, 기본은
 * `ANALYSIS_TIMEOUT_MS`의 2배. (SCRUM-521)
 *
 * 프록시는 앱 요청 하나 안에서 1순위(Gemini)가 실패하면 2순위(Bedrock Claude)로
 * 폴백한다. 배포별 타임아웃은 55초(`infra/litellm/config.yaml`)라 두 다리를 다
 * 기다리려면 앱 쪽 타임아웃이 110초보다 길어야 한다. 직접 호출과 같은 60초로 두면
 * 폴백이 시작되는 순간 앱이 먼저 끊어 폴백이 있으나 마나가 된다.
 */
export function getLitellmTimeoutMs(): number {
  return positiveIntFromEnv("LITELLM_TIMEOUT_MS", getAnalysisTimeoutMs() * 2);
}

// 프로세스 전체에서 하나. Next.js는 라우트마다 모듈을 따로 평가할 수 있어
// globalThis에 붙여 인스턴스가 하나임을 보장한다(dev HMR 포함).
const GATE_KEY = Symbol.for("blank-recall.analysis-gate");
type GateGlobal = typeof globalThis & { [GATE_KEY]?: Semaphore };

export function getAnalysisGate(): Semaphore {
  const g = globalThis as GateGlobal;
  const limit = getAnalysisMaxConcurrency();
  if (!g[GATE_KEY] || g[GATE_KEY].limit !== limit) {
    g[GATE_KEY] = new Semaphore(limit);
  }
  return g[GATE_KEY];
}

/** 테스트 전용: 전역 게이트를 버린다. */
export function resetAnalysisGateForTests() {
  delete (globalThis as GateGlobal)[GATE_KEY];
}

/**
 * 문을 지나 `fn`을 실행한다. 자리는 `fn`이 끝날 때(재시도 포함) 반납한다.
 * 대기가 있었으면 대기 시간과 그 시점의 대기열 길이를 로그로 남긴다.
 */
export async function withAnalysisGate<T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  const gate = getAnalysisGate();
  const queuedBefore = gate.queuedCount;
  const started = performance.now();
  const release = await gate.acquire();
  const waitMs = Math.round(performance.now() - started);
  if (waitMs >= QUEUE_LOG_THRESHOLD_MS) {
    logEvent("info", "analysis.gate.waited", {
      operation,
      durationMs: waitMs,
      gateActive: gate.activeCount,
      gateQueued: queuedBefore,
    });
  }
  try {
    return await fn();
  } finally {
    release();
  }
}
