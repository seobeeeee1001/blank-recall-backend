type ShutdownState = { drains: Set<() => Promise<void>> };
// 이름은 처음 쓰던 Langfuse 시절 그대로 둔다 — 모든 서버 번들이 같은 키를 봐야 router 가 하나로 유지된다.
const shutdownStateKey = Symbol.for("blank-recall.langfuse.shutdown");

/**
 * 종료 신호(SIGTERM·SIGINT) 때 할 일을 등록한다. 등록된 일(Langfuse 전송, 분석 실행기 정리, 종료 관찰)은
 * 동시에 돌고, 모두 끝난 뒤에 Next.js의 기존 종료 핸들러(HTTP 정리 → 종료)를 부른다. 각 일은 스스로 시간 상한을 지킨다.
 * 이 파일은 다른 모듈을 import 하지 않는다 — 테스트가 소스를 복사해 번들 중복 설치를 재현한다.
 */
export function installShutdownDrain(drain: () => Promise<void>): void {
  // Next.js 서버 번들마다 이 모듈과 클라이언트가 별도로 평가될 수 있다.
  // router를 각각 설치하면 서로를 수집하고 다시 등록하면서 microtask가 무한히 쌓인다.
  // 프로세스 전체에서 한 router만 설치하고 각 클라이언트의 drain을 합친다.
  const sharedProcess = process as NodeJS.Process & { [key: symbol]: ShutdownState | undefined };
  const existing = sharedProcess[shutdownStateKey];
  if (existing) {
    existing.drains.add(drain);
    return;
  }
  const state: ShutdownState = { drains: new Set([drain]) };
  sharedProcess[shutdownStateKey] = state;
  const drainAll = () => Promise.allSettled([...state.drains].map((flush) => Promise.resolve().then(flush)));
  let shuttingDown = false;
  const originals = new Map<NodeJS.Signals, ((signal: NodeJS.Signals) => void)[]>();
  const routers = new Map<NodeJS.Signals, () => void>();
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

  for (const signal of signals) {
    const router = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.removeListener("newListener", added);
      void drainAll().finally(() => {
        const handlers = originals.get(signal) ?? [];
        if (handlers.length) {
          for (const handler of handlers) handler(signal);
        } else {
          process.removeListener(signal, router);
          process.kill(process.pid, signal);
        }
      });
    };
    routers.set(signal, router);
  }

  function collect(): void {
    if (shuttingDown) return;
    for (const signal of signals) {
      const router = routers.get(signal)!;
      const handlers = process.rawListeners(signal).filter((handler) => handler !== router);
      const saved = originals.get(signal) ?? [];
      for (const handler of handlers) {
        process.removeListener(signal, handler);
        saved.push((value) => { Reflect.apply(handler, process, [value]); });
      }
      originals.set(signal, saved);
      if (!process.listeners(signal).includes(router)) process.on(signal, router);
    }
  }
  // instrumentation 평가 후 Next.js가 종료 핸들러를 등록하는 순서도 처리한다.
  function added(event: string | symbol, listener: (...args: unknown[]) => void): void {
    if (signals.includes(event as NodeJS.Signals) && listener !== routers.get(event as NodeJS.Signals)) {
      queueMicrotask(collect);
    }
  }
  process.on("newListener", added);
  collect();
  process.once("beforeExit", () => {
    if (!shuttingDown) {
      shuttingDown = true;
      void drainAll();
    }
  });
}
