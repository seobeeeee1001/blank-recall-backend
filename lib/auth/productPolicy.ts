import { sanitizeReturnTo } from "./config";
import { isAdOrigin } from "./adOrigin";
import type { V2Properties } from "../analytics/protocol";

export type AuthProduct = "blank-recall" | "kichul";

/** 공통 인증을 사용하는 두 제품의 정책 경계. URL을 정규화한 뒤 판정한다. */
export function authProductForPath(path: string | null): AuthProduct {
  return /^\/kichul(?:[/?#]|$)/.test(sanitizeReturnTo(path)) ? "kichul" : "blank-recall";
}

// 제품별 값을 따로 둔다. 백지 복습 정책을 바꿔도 한능검 정책을 함께 바꾸지 않는다.
const SIGNUP_POLICIES = {
  "blank-recall": { skipAdOnboarding: true, requireBirthYear: true },
  kichul: { skipAdOnboarding: false, requireBirthYear: false },
} as const satisfies Record<AuthProduct, { skipAdOnboarding: boolean; requireBirthYear: boolean }>;

export function canSkipAdOnboarding(product: AuthProduct, properties: V2Properties | undefined): boolean {
  return SIGNUP_POLICIES[product].skipAdOnboarding && isAdOrigin(properties);
}

export function requiresSignupProfile(product: AuthProduct, completed: boolean, hasProfile: boolean, skipped: boolean): boolean {
  // 백지 복습에서 생략한 회원도 한능검에 프로필이 없으면 이름 입력을 거친다.
  return (!completed || !hasProfile) && !(SIGNUP_POLICIES[product].skipAdOnboarding && skipped);
}

export function requiresBirthYear(product: AuthProduct, missing: boolean, exempt: boolean): boolean {
  return SIGNUP_POLICIES[product].requireBirthYear && missing && !exempt;
}

export function authSessionUrl(path: string): string {
  return authProductForPath(path) === "kichul" ? "/api/auth/session?product=kichul" : "/api/auth/session";
}
