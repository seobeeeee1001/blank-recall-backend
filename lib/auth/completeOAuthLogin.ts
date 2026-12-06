import {prepareKichulLoginDestination} from "./kichulFreeEntry";
import type { NextRequest, NextResponse } from "next/server";
import type { AnalyticsMutationContext as AnalyticsContext } from "../analytics/protocol";
import type { AccountStatus } from "../analytics/types";
import { migrateGuestData } from "../db/guestMigration";
import {
  findSessionVersion,
  findUserById,
  linkKakaoToPasswordAccount,
  oauthAccountExists,
  skipOnboarding,
  upsertOAuthUser,
  type OAuthProvider,
  type UserRecord,
} from "../db/users";
import { linkMetricSubjectAfterLogin } from "../metrics/server";
import { logError } from "../observability/logger";
import { canSkipAdOnboarding, type AuthProduct } from "./productPolicy";
import { authCookieNames, authCookieOptions } from "./config";
import { GUEST_COOKIE_NAME } from "./guestId";
import { createSessionToken, SESSION_MAX_AGE_SECONDS } from "./session";

/**
 * 제공자 검증이 끝난 뒤의 **공통 로그인 마무리**(카카오 콜백 · Apple 네이티브).
 *
 * 라우트는 제공자별 검증(카카오 state·code 교환 / Apple identity token·nonce)만 하고, 검증된
 * 신원을 여기 넘긴다. 여기서 하는 일은 순서까지 두 제공자가 같다:
 *
 * 1. 가입 또는 갱신(`upsertOAuthUser`) — 가입 전 존재 여부로 accountStatus 를 가른다.
 * 2. `afterUpsert` — 제공자 부속 정보 저장(Apple 은 apple_credentials).
 * 3. 제품별 정책에 따라 광고 유입 신규 회원의 가입 온보딩 생략(사용자 결정 2026-09-16).
 * 4. 게스트 → 회원 이전(`transferGuestToMember`) — 새 이전은 그 함수에 더한다.
 * 5. 응답 생성(`buildResponse`: 카카오는 리다이렉트, Apple 은 JSON) → 세션 쿠키 →
 *    지표 subject 연결 → 이전이 끝난 게스트 쿠키 삭제.
 *
 * 실패는 던진다 — 오류 응답 모양이 제공자마다 달라 라우트가 잡는다.
 */
export interface CompleteOAuthLoginInput {
  request: NextRequest;
  /** 제공자 라우트가 검증한 복귀 목적지의 제품. 공통 인증에서 반드시 명시한다. */
  product: AuthProduct;
  provider: OAuthProvider;
  providerUserId: string;
  displayName: string;
  email: string | null;
  /** `upsertOAuthUser` 참고 — Apple 은 재로그인 토큰에 이메일이 없을 수 있다. */
  keepEmailWhenMissing?: boolean;
  linkedPasswordUserId?: string;
  analyticsContext: AnalyticsContext;
  afterUpsert?: (user: UserRecord) => Promise<void>;
  buildResponse: (outcome: OAuthLoginOutcome) => NextResponse;
}

export interface OAuthLoginOutcome {
  user: UserRecord;
  accountStatus: AccountStatus;
  /** 게스트 회차가 실제로 계정에 옮겨졌는지(SCRUM-201) — 화면이 "저장했어요"를 말할 근거. */
  savedResult: boolean;
}

export interface GuestTransferResult {
  /** 게스트 신원이 가리키던 데이터를 다 옮겼는지. true 면 게스트 쿠키를 지운다. */
  migrated: boolean;
  savedResult: boolean;
}

/**
 * 게스트 → 회원 이전 훅. 로그인 직전까지 게스트로 만든 것을 계정에 붙인다.
 *
 * **게스트 소유 상태를 새로 만들면 이전도 여기에 더한다** — 두 로그인 경로가 모두 이 함수를
 * 지나므로 한 곳만 고치면 된다. 게스트 AI 전송 동의(SCRUM-618)는 게스트 행이 지워지기 전에
 * 옮겨야 해서 `migrateGuestData` 트랜잭션 안(`migrateGuestAiConsent`)에서 함께 넘어간다.
 *
 * 이전이 실패해도 로그인은 막지 않되 게스트 쿠키는 남긴다 — 쿠키를 지우면 아직 게스트 소유인
 * 데이터에 다시 닿을 길이 사라진다.
 */
export async function transferGuestToMember(
  guestId: string,
  memberUserId: string,
  analyticsContext: AnalyticsContext,
): Promise<GuestTransferResult> {
  // 자료·회차(SCRUM-199). id 가 그대로라 returnTo 가 가리키는 결과 주소도 계속 열린다.
  try {
    const moved = await migrateGuestData(guestId, memberUserId, analyticsContext);
    return {
      migrated: moved !== null,
      // 회차가 실제로 넘어온 경우에만 "저장했어요"라고 말할 수 있다.
      savedResult: (moved?.review_sessions ?? 0) > 0,
    };
  } catch (migrationError) {
    logError("auth.guest_migration.failed", migrationError);
    return { migrated: false, savedResult: false };
  }
}

export async function completeOAuthLogin(input: CompleteOAuthLoginInput): Promise<OAuthLoginOutcome & { response: NextResponse }> {
  const { request, provider, analyticsContext } = input;
  const existedBeforeLogin = Boolean(input.linkedPasswordUserId) || await oauthAccountExists(provider, input.providerUserId);
  let user = input.linkedPasswordUserId && provider === "kakao" ? await linkKakaoToPasswordAccount(input.linkedPasswordUserId,input.providerUserId) : await upsertOAuthUser({
    provider,
    providerUserId: input.providerUserId,
    displayName: input.displayName,
    email: input.email,
    keepEmailWhenMissing: input.keepEmailWhenMissing,
    product: input.product,
  });
  await input.afterUpsert?.(user);

  // 광고 가입 생략은 백지 복습만 허용한다. 한능검은 광고 유입도 이름 입력을 거친다.
  // 리포트 저장으로 들어온 사람에게 이름·유형·목표를 먼저 묻지 않고 결과로 보낸다.
  if (!existedBeforeLogin && canSkipAdOnboarding(input.product, analyticsContext.properties)) {
    user = (await skipOnboarding(user.id)) ?? user;
  }

  // 가입 생략 여부를 세션/응답에 싣기 전에 해당 제품의 규칙으로 다시 읽는다.
  user = (await findUserById(user.id, input.product)) ?? user;

  const guestId = request.cookies.get(GUEST_COOKIE_NAME)?.value;
  const transfer: GuestTransferResult = guestId
    ? await transferGuestToMember(guestId, user.id, analyticsContext)
    : { migrated: false, savedResult: false };

  const accountStatus: AccountStatus = !existedBeforeLogin
    ? "new"
    : user.onboardingRequired
      ? "incomplete"
      : "existing";
  const outcome: OAuthLoginOutcome = { user, accountStatus, savedResult: transfer.savedResult };
  const response = input.buildResponse(outcome);
  const location = await prepareKichulLoginDestination(user.id, response.headers.get("location"));
  if (location) response.headers.set("location", location);

  // 발급 당시 세션 버전을 싣는다 — 서버가 세션을 거두면(consent-revoked) 이 토큰은 무효가 된다.
  const sessionVersion = (await findSessionVersion(user.id)) ?? 0;
  response.cookies.set(
    authCookieNames.session,
    createSessionToken({ ...user, provider, sessionVersion }),
    { ...authCookieOptions, maxAge: SESSION_MAX_AGE_SECONDS },
  );
  // **반드시 기다린다.** 이 함수는 response에 지표 subject 쿠키를 심는다 —
  // 안 기다리면 응답이 먼저 나가 쿠키가 유실되고, 로그인 전후 지표가 끊긴다.
  await linkMetricSubjectAfterLogin(request, response, user.id);
  // 이전이 끝난 게스트 신원은 더 가리킬 데이터가 없다. 남겨 두면 로그아웃 뒤
  // 빈 계정으로 돌아가므로 지운다 — 다음 게스트 활동에서 새로 발급된다.
  if (transfer.migrated) response.cookies.delete(GUEST_COOKIE_NAME);

  return { ...outcome, response };
}
