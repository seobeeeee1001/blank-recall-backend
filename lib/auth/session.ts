import { createHmac, timingSafeEqual } from "node:crypto";
import type { AuthProvider } from "../db/users";
import { getSessionSecret } from "./config";

const SESSION_PROVIDERS: readonly AuthProvider[] = ["kakao", "apple", "google", "credentials"];

export interface SessionUser {
  id: string;
  displayName: string;
  email: string | null;
  provider: AuthProvider;
  onboardingRequired: boolean;
  /**
   * 발급 당시 `users.session_version`. 서버가 이 회원의 세션을 거두면(버전을 올리면) 옛 토큰은
   * `readActiveSession` 에서 무효가 된다. 이 필드가 없던 옛 토큰은 0 으로 읽는다.
   */
  sessionVersion?: number;
}

interface SessionPayload {
  user: SessionUser;
  issuedAt: number;
  expiresAt: number;
}

export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

function sign(encodedPayload: string): string {
  return createHmac("sha256", getSessionSecret())
    .update(encodedPayload)
    .digest("base64url");
}

export function createSessionToken(
  user: SessionUser,
  options: { maxAgeSeconds?: number } = {},
): string {
  const maxAgeSeconds = options.maxAgeSeconds ?? SESSION_MAX_AGE_SECONDS;
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 60 || maxAgeSeconds > SESSION_MAX_AGE_SECONDS) {
    throw new Error(`세션 만료 시간은 60초 이상 ${SESSION_MAX_AGE_SECONDS}초 이하여야 합니다.`);
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    user,
    issuedAt,
    expiresAt: issuedAt + maxAgeSeconds,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encodedPayload}.${sign(encodedPayload)}`;
}

export function readSessionToken(token: string | undefined): SessionUser | null {
  if (!token) return null;
  const [encodedPayload, signature, extra] = token.split(".");
  if (!encodedPayload || !signature || extra) return null;

  const expected = Buffer.from(sign(encodedPayload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  try {
    const payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as SessionPayload;
    if (!payload.user || payload.expiresAt <= Math.floor(Date.now() / 1000)) return null;
    if (!SESSION_PROVIDERS.includes(payload.user.provider) || typeof payload.user.id !== "string") return null;
    const sessionVersion = Number.isInteger(payload.user.sessionVersion) ? payload.user.sessionVersion : 0;
    return { ...payload.user, onboardingRequired: payload.user.onboardingRequired === true, sessionVersion };
  } catch {
    return null;
  }
}
