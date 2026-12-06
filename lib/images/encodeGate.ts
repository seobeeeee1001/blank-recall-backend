import { Semaphore } from "../analysis/gate";

/**
 * AVIF 인코딩의 서버 전체 동시 실행 상한.
 *
 * sharp 작업은 libuv 스레드풀(기본 4개)에서 돌고, 새 TCP 연결의 주소 조회(`dns.lookup`)도
 * 같은 풀을 쓴다. 업로드 원본 5장을 한꺼번에 인코딩하면 풀 4개가 몇 초씩 전부 묶여, 그동안
 * DB·외부 API 로 새 연결을 여는 요청이 주소 조회 순서를 기다리다 5초 제한에 걸린다
 * (2026-10-13 운영: DB 연결 24/40 인데 "timeout exceeded when trying to connect" 가 몰려 났다.
 * 로컬 재현: 4032x3024 5장 업로드 1건에 주소 조회 최대 4.7초, 2건 8.2초 / 2장씩이면 수십 ms).
 *
 * 그래서 무거운 인코딩만 이 문을 지나게 해 풀에 빈 스레드를 남긴다. metadata·crop 같은
 * 짧은 작업은 묶지 않는다.
 */
const DEFAULT_IMAGE_ENCODE_CONCURRENCY = 2;

/** `IMAGE_ENCODE_CONCURRENCY`, 기본 2. `UV_THREADPOOL_SIZE` 보다 작아야 의미가 있다. */
export function getImageEncodeConcurrency(): number {
  const raw = process.env.IMAGE_ENCODE_CONCURRENCY?.trim();
  if (!raw) return DEFAULT_IMAGE_ENCODE_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`IMAGE_ENCODE_CONCURRENCY must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

// 프로세스 전체에서 하나. Next.js 는 실행기와 라우트에 모듈을 따로 묶으므로 모듈 변수로 두면
// 문이 두 벌 생겨 상한이 두 배가 된다 — globalThis 에 붙인다.
const ENCODE_GATE_KEY = Symbol.for("blank-recall.image-encode-gate");
type EncodeGateGlobal = typeof globalThis & { [ENCODE_GATE_KEY]?: Semaphore };

function getImageEncodeGate(): Semaphore {
  const g = globalThis as EncodeGateGlobal;
  const limit = getImageEncodeConcurrency();
  if (!g[ENCODE_GATE_KEY] || g[ENCODE_GATE_KEY].limit !== limit) {
    g[ENCODE_GATE_KEY] = new Semaphore(limit);
  }
  return g[ENCODE_GATE_KEY];
}

/** 문을 지나 `encode`를 실행한다. 자리는 끝날 때(실패 포함) 반납한다. */
export async function withImageEncodeSlot<T>(encode: () => Promise<T>): Promise<T> {
  const release = await getImageEncodeGate().acquire();
  try {
    return await encode();
  } finally {
    release();
  }
}

/** 지금 인코딩 중인 수와 기다리는 수. */
export function imageEncodeGateStats(): { active: number; queued: number; limit: number } {
  const gate = getImageEncodeGate();
  return { active: gate.activeCount, queued: gate.queuedCount, limit: gate.limit };
}

/** 테스트 전용: 전역 문을 버린다. */
export function resetImageEncodeGateForTests() {
  delete (globalThis as EncodeGateGlobal)[ENCODE_GATE_KEY];
}
