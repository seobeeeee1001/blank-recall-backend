import { PUSH_PLATFORMS, type PushEnvironment, type PushPlatform } from "../db/push";
import { logError } from "../observability/logger";

/**
 * 발송 추상화(SCRUM-615). 알림 종류(무엇을 보낼지, lib/push/kinds.ts)와 채널(어디로 어떻게
 * 보낼지)을 가른다. 채널은 iOS → APNs(lib/push/apns.ts), Android → FCM(lib/push/fcm.ts, SCRUM-810).
 * 웹 푸시 등을 붙일 때는 PushChannel 구현을 하나 더 만들어 라우터에 platform 으로 걸고
 * push_devices.platform CHECK(db/migrations/059_push_android.sql)를 넓힌다.
 */

/** 채널에 넘기는 기기 — push_devices 행에서 필요한 것만. */
export interface PushTarget {
  token: string;
  platform: PushPlatform;
  environment: PushEnvironment;
}

/** 채널 공통 메시지. 채널이 자기 형식(APNs aps 등)으로 옮긴다. */
export interface PushMessage {
  title: string;
  body: string;
  /** 앱이 탭 때 열 경로. */
  url: string;
  /** 같은 id 의 알림은 알림 센터에서 하나로 접힌다. */
  collapseId?: string;
  /** push_deliveries 행 id — 앱이 탭 때 돌려줘 열람을 찍는다(SCRUM-725). */
  deliveryId?: string;
}

export type PushSendResult =
  | { status: "sent"; apnsId: string | null }
  | { status: "skipped"; reason: "not_configured" | "unsupported_platform" }
  | {
      status: "failed";
      httpStatus: number | null;
      reason: string;
      /** 그 기기 토큰은 이제 없다 — 비활성화 대상. */
      unregistered: boolean;
      /** 잠시 뒤 같은 요청을 다시 보내 볼 만한 실패(429 · 5xx · 네트워크 · 토큰 만료). */
      transient: boolean;
      /**
       * 채널 설정 자체가 틀렸다(APNs InvalidProviderToken · FCM 인증 401/403 등) — 그 채널의 다음 기기도 똑같이
       * 실패하므로 이번 tick 에서 그 채널만 멈추고(haltOnFatal) 사람이 고쳐야 한다.
       */
      fatal?: boolean;
    };

export interface PushChannel {
  readonly configured: boolean;
  send(target: PushTarget, message: PushMessage): Promise<PushSendResult>;
  /** 열어 둔 연결을 닫는다(스크립트 종료·테스트). */
  close(): void;
}

/** platform → 채널. 없는 platform 이면 null(그 기기는 건너뛴다). */
export type PushChannelRouter = (platform: PushPlatform) => PushChannel | null;

export function channelRouter(channels: Partial<Record<PushPlatform, PushChannel>>): PushChannelRouter {
  return (platform) => channels[platform] ?? null;
}

/**
 * 설정된 채널이 하나라도 있는지. 발송 진입점은 이것으로 "보낼 수 있나"를 본다 — APNs 만 있어도,
 * FCM 만 있어도 돈다. 설정 안 된 채널의 기기는 send 가 not_configured 로 건너뛴다.
 */
export function anyChannelConfigured(router: PushChannelRouter): boolean {
  return PUSH_PLATFORMS.some((platform) => router(platform)?.configured === true);
}

type FatalResult = Extract<PushSendResult, { status: "failed" }>;

/**
 * 한 실행(tick) 동안 설정 오류(fatal)가 난 채널만 멈춘다. 그 플랫폼 기기에는 이번 실행에서 더 보내지 않고
 * (처음 받은 fatal 결과를 그대로 돌려준다) 다른 플랫폼은 계속 보낸다 — 안드로이드 키 실수가 iOS 실사용자
 * 알림을 멈추지 않게, 그 반대도. halted() 는 멈춘 채널과 사유(`android:oauth_401` 꼴, 여럿이면 쉼표).
 */
export function haltOnFatal(router: PushChannelRouter): { channels: PushChannelRouter; halted: () => string | null } {
  const stopped = new Map<PushPlatform, FatalResult>();
  const channels: PushChannelRouter = (platform) => {
    const inner = router(platform);
    if (!inner) return null;
    return {
      configured: inner.configured,
      async send(target, message) {
        const halted = stopped.get(platform);
        if (halted) return halted;
        const result = await inner.send(target, message);
        if (result.status === "failed" && result.fatal && !stopped.has(platform)) {
          stopped.set(platform, result);
          logError("push.channel.halted", new Error(result.reason), {
            dependency: platform === "android" ? "fcm" : "apns",
            dependencyStatus: result.httpStatus ?? undefined,
            operation: `${platform}:${result.reason}`,
          });
        }
        return result;
      },
      close: () => inner.close(),
    };
  };
  const halted = () =>
    stopped.size > 0 ? [...stopped].map(([platform, result]) => `${platform}:${result.reason}`).join(",") : null;
  return { channels, halted };
}
