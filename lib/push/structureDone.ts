import type { AnalysisJob } from "../analysis/jobs";
import {
  claimPushDelivery,
  disablePushDevice,
  finishPushDelivery,
  getPushSettings,
  listActivePushDevices,
} from "../db/push";
import { logError, logEvent } from "../observability/logger";
import { anyChannelConfigured, type PushChannelRouter, type PushMessage } from "./channel";
import { PUSH_KINDS } from "./kinds";
import { defaultPushChannels, shortTitle } from "./reviewReminder";
import { localClock } from "./time";

/**
 * 구조화 완료·실패 알림(SCRUM-720) — 시각이 아니라 job 이 끝난 순간에 나가는 이벤트 알림.
 *
 * - 업로드로 시작한 첫 구조화만. 재구조화·저장된 자료 불러오기는 /study 로 이어받을 수 없다.
 * - 중복은 러너가 막는다: complete/fail 을 claim 토큰으로 한 번만 커밋하고, 그 뒤에서만 부른다.
 *   발송 행은 열람률(SCRUM-725)용으로만 남긴다 — 하루 한 번 UNIQUE 밖이다(마이그레이션 024).
 * - 대기 화면을 보고 있으면 보내지 않는다. 앱은 앞에 떠 있어도 배너를 띄우고(presentationOptions),
 *   화면은 2초마다 /api/jobs/[id] 를 묻는다. 앱이 뒤로 가면 웹뷰 JS 가 멈추거나 늦춰져 묻기가 끊긴다.
 * - 알림 설정의 켬/끔 하나를 따른다. 시각은 하루 알림용이라 보지 않는다.
 * - 던지지 않는다 — 알림 실패가 job 결과를 흔들면 안 된다.
 */

const KIND = PUSH_KINDS.structureDone;
/** 화면이 2초마다 묻는다 — 이보다 최근에 물었으면 보고 있는 것으로 본다. */
export const STRUCTURE_WATCHING_MS = 10_000;

// ponytail: 프로세스 메모리 — 러너와 /api/jobs 가 한 프로세스라는 지금 배포 전제(jobRunner.ts 머리말).
// 인스턴스가 여럿이 되면 analysis_jobs 에 last_polled_at 컬럼을 두고 그걸 읽는다.
// globalThis 에 두는 건 instrumentation(러너)과 라우트 번들이 모듈 사본을 따로 가질 수 있어서다.
const POLLS_KEY = Symbol.for("blank-recall.push.structure-polls");
type PollsGlobal = typeof globalThis & { [POLLS_KEY]?: Map<string, number> };

function polls(): Map<string, number> {
  const g = globalThis as PollsGlobal;
  g[POLLS_KEY] ??= new Map();
  return g[POLLS_KEY];
}

/** 대기 화면이 job 상태를 물었다. 끝난 job 은 notifyStructureDone 이 지운다. */
export function noteStructurePolled(jobId: string, at: number = Date.now()): void {
  polls().set(jobId, at);
}

function structureDoneMessage(filename: string, ok: boolean): PushMessage {
  // 서버가 이름 없는 파일에 붙이는 "upload"(studySource.ts)는 사용자에게 의미가 없다.
  const name = filename.trim() && filename !== "upload" ? `「${shortTitle(filename)}」` : "올린 자료";
  return {
    title: ok ? "자료 정리 완료" : "자료 정리 실패",
    body: ok
      ? `${name} 정리가 끝났어요. 지금 백지에 떠올려 볼까요?`
      : `${name} 정리에 실패했어요. 앱에서 다시 시도해 주세요.`,
    url: KIND.url,
    collapseId: KIND.collapseId,
  };
}

export async function notifyStructureDone(
  job: Pick<AnalysisJob, "id" | "userId" | "input">,
  ok: boolean,
  options: { channels?: PushChannelRouter; now?: number } = {},
): Promise<void> {
  const polledAt = polls().get(job.id);
  polls().delete(job.id);
  const source = job.input.source;
  if (source.type !== "upload") return;
  const now = options.now ?? Date.now();
  if (polledAt !== undefined && now - polledAt < STRUCTURE_WATCHING_MS) return;
  try {
    const channels = options.channels ?? defaultPushChannels();
    if (!anyChannelConfigured(channels)) return;
    const settings = await getPushSettings(job.userId);
    if (!settings.enabled) return;
    // 설정 안 된 채널(APNs·FCM 키 없음)의 기기는 없는 것처럼 — 실패로 남기지 않는다(둘 다 없을 때와 같다).
    const devices = (await listActivePushDevices(job.userId)).filter((device) => channels(device.platform)?.configured);
    if (devices.length === 0) return;
    const at = new Date(now);
    const deliveryId = await claimPushDelivery({
      userId: job.userId,
      kind: KIND.kind,
      localDate: localClock(at, settings.timezone).date,
      at,
    });
    const message = { ...structureDoneMessage(source.filename, ok), deliveryId: deliveryId ?? undefined };
    let sent = 0;
    const failures: string[] = [];
    for (const device of devices) {
      const result = await channels(device.platform)?.send(device, message);
      if (result?.status === "sent") sent += 1;
      else if (result) failures.push(result.reason);
      if (result?.status === "failed" && result.unregistered) await disablePushDevice(device.token);
    }
    if (deliveryId) {
      await finishPushDelivery(deliveryId, {
        status: sent > 0 ? "sent" : "failed",
        error: failures.length > 0 ? failures.join(",") : null,
        at,
      });
    }
    logEvent("info", "push.structure_done.dispatched", {
      dependency: "apns",
      operation: `${ok ? "done" : "failed"} sent=${sent}/${devices.length}`,
    });
  } catch (error) {
    logError("push.structure_done.failed", error, { dependency: "apns" });
  }
}
