import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { NextRequest, NextResponse } from "next/server";
import { GET as kakaoCallback } from "../app/api/auth/kakao/callback/route";
import { POST as saveBirthYear } from "../app/api/onboarding/birth-year/route";
import { PATCH as saveProfile } from "../app/api/auth/profile/route";
import { authCookieNames } from "../lib/auth/config";
import { DEFAULT_DISPLAY_NAME, onboardingNameDraft } from "../lib/auth/displayName";
import { createOAuthState, oauthAttemptCookie } from "../lib/auth/oauthAttempt";
import { authProductForPath, authSessionUrl, canSkipAdOnboarding } from "../lib/auth/productPolicy";
import { isKichulPaymentReturnScreen } from "../lib/kichul/checkoutHistory";
import { completeOAuthLogin } from "../lib/auth/completeOAuthLogin";
import { createSessionToken, readSessionToken } from "../lib/auth/session";
import { completeOnboarding, findKichulUserById, findUserById, setBirthYear, skipOnboarding, upsertOAuthUser } from "../lib/db/users";
import type { V2Properties } from "../lib/analytics/protocol";
import { dbOne, getDb } from "../lib/db/client";
import { runMigrations } from "../lib/db/migrate";

const originalFetch = globalThis.fetch;
let providerId = 9945000000;
const analytics = { consent: "granted" as const, properties: { first_utm_source: "meta", first_meta_ad_id: "123456789" } };
beforeEach(() => {
  process.env.APP_URL = "http://localhost:3000";
  process.env.KAKAO_CLIENT_ID = "test-client";
  process.env.KAKAO_REDIRECT_URI = "http://localhost:3000/api/auth/kakao/callback";
  process.env.AUTH_SESSION_SECRET = "test-session-secret-that-is-at-least-32-characters";
  const id = ++providerId;
  globalThis.fetch = async input => String(input) === "https://kauth.kakao.com/oauth/token"
    ? Response.json({ access_token: "test-access", token_type: "bearer", expires_in: 3600 })
    : Response.json({ id, kakao_account: {} });
});
afterEach(() => { globalThis.fetch = originalFetch; });

function sessionFrom(response: Response) {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith(`${authCookieNames.session}=`));
  assert.ok(cookie);
  const session = readSessionToken(decodeURIComponent(cookie.split(";")[0].slice(authCookieNames.session.length + 1)));
  assert.ok(session);
  return session as typeof session & { birthYearRequired?: boolean };
}

test("한능검 결제 복귀에서만 다른 계정의 가입 안내를 미루며 일반 가입·학습과 백지 복습은 유지한다", () => {
  assert.equal(isKichulPaymentReturnScreen("/kichul/checkout/success"), true);
  for (const path of ["/kichul", "/kichul/login", "/kichul/checkout", "/kichul/checkout/fail", "/kichul/home", "/library", "/study", "/checkout/success", "/kichul/checkout/success-extra"]) {
    assert.equal(isKichulPaymentReturnScreen(path), false, path);
  }
});

test("서비스 경계는 정상 한능검 경로만 인정하고 비슷한 이름·외부 URL·상위 이동은 제외한다", () => {
  for (const path of ["/kichul", "/kichul/home", "/kichul/checkup?plan=free&intro=1", "/kichul/checkout?plan=d7", "/kichul#start"]) {
    assert.equal(authProductForPath(path), "kichul");
    assert.equal(authSessionUrl(path), "/api/auth/session?product=kichul");
  }
  for (const path of ["/", "/library", "/kichul-extra", "/kichul/../library", "https://other.invalid/kichul", "//other.invalid/kichul"]) {
    assert.equal(authProductForPath(path), "blank-recall");
  }
});

for (const returnTo of ["/kichul/home", "/kichul/checkup?plan=free&intro=1", "/kichul/checkout?plan=d7", "/library"]) {
  test(`Meta 신규 가입: ${returnTo}의 가입 정책을 실제 카카오 콜백·DB·세션에서 유지한다`, async () => {
    const state = createOAuthState(returnTo);
    const attempt = encodeURIComponent(JSON.stringify({ state, returnTo, analytics }));
    const response = await kakaoCallback(new NextRequest(`http://localhost:3000/api/auth/kakao/callback?code=test&state=${state}`, {
      headers: { cookie: `${oauthAttemptCookie(state)}=${attempt}` },
    }));
    const session = sessionFrom(response);
    const kichul = returnTo.startsWith("/kichul");
    assert.equal(session.onboardingRequired, kichul, "광고 온보딩 생략은 백지 복습에만 적용한다");
    assert.equal(session.displayName, DEFAULT_DISPLAY_NAME);
    assert.equal(session.birthYearRequired, !returnTo.startsWith("/kichul"));
    assert.equal(onboardingNameDraft(session.displayName), "");
    const row = await dbOne<{ onboarding_skipped_at: string | null }>("SELECT onboarding_skipped_at FROM users WHERE id = ?", [session.id]);
    assert.equal(Boolean(row?.onboarding_skipped_at), !kichul);
  });
}

test("복귀 주소 쿠키가 빠져도 한능검 광고 가입은 이름 입력을 요구한다", async () => {
  const state = createOAuthState("/kichul");
  const response = await kakaoCallback(new NextRequest(`http://localhost:3000/api/auth/kakao/callback?code=test&state=${state}`, {
    headers: { cookie: `${authCookieNames.oauthState}=${state}; ${authCookieNames.analyticsContext}=${encodeURIComponent(JSON.stringify(analytics))}` },
  }));
  assert.equal(new URL(response.headers.get("location")!).pathname, "/kichul");
  assert.equal(sessionFrom(response).onboardingRequired, true);
});

test("백지 복습 가입 생략 이력은 한능검 이름 입력을 면제하지 않는다", async () => {
  const user = await upsertOAuthUser({ provider: "kakao", providerUserId: String(++providerId), displayName: DEFAULT_DISPLAY_NAME, email: null });
  await skipOnboarding(user.id);
  assert.equal((await findUserById(user.id))?.onboardingRequired, false);
  assert.equal((await findKichulUserById(user.id))?.onboardingRequired, true);
  const response = await saveBirthYear(new NextRequest("http://localhost:3000/api/onboarding/birth-year?product=kichul", {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie: `${authCookieNames.session}=${createSessionToken({ ...user, provider: "kakao" })}` },
    body: JSON.stringify({ birthYear: 2000 }),
  }));
  const body = await response.json();
  assert.equal(body.user.birthYearRequired, false);
  assert.equal(body.user.onboardingRequired, true, "백지 복습 생략 이력으로 한능검 이름 입력을 면제하면 안 된다");
  assert.equal(sessionFrom(response).onboardingRequired, true);
  assert.equal((await findUserById(user.id))?.onboardingRequired, false);
  await completeOnboarding(user.id, "입력한 이름", null, "certification");
  assert.equal((await findKichulUserById(user.id))?.onboardingRequired, false);
  assert.equal((await findKichulUserById(user.id))?.displayName, "입력한 이름");
});

test("가입을 완료한 회원은 한능검 재진입에서도 다시 묻지 않는다", async () => {
  const user = await upsertOAuthUser({ provider: "kakao", providerUserId: String(++providerId), displayName: "완료 회원", email: null });
  await setBirthYear(user.id, 2000);
  await completeOnboarding(user.id, "완료 회원", null, "certification");
  assert.equal((await findKichulUserById(user.id))?.onboardingRequired, false);
});

test("한능검은 출생 연도 없이 이름만 저장하고 백지 복습의 출생 연도 확인은 유지한다", async () => {
  const user = await upsertOAuthUser({ provider: "kakao", providerUserId: String(++providerId), displayName: DEFAULT_DISPLAY_NAME, email: null });
  const cookie = `${authCookieNames.session}=${createSessionToken({ ...user, provider: "kakao" })}`;
  const request = (product: string) => new NextRequest(`http://localhost:3000/api/auth/profile${product}`, {
    method: "PATCH", headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ displayName: "한능검 회원", learningGoal: "certification" }),
  });
  const general = await saveProfile(request(""));
  assert.equal(general.status, 409);
  const kichul = await saveProfile(request("?product=kichul"));
  assert.equal(kichul.status, 200);
  const body = await kichul.json();
  assert.equal(body.user.onboardingRequired, false);
  assert.equal(body.user.birthYearRequired, false);
  assert.equal(sessionFrom(kichul).birthYearRequired, false);
  assert.equal((await findUserById(user.id))?.birthYearRequired, true);
  assert.equal((await findKichulUserById(user.id))?.birthYearRequired, false);
  assert.equal((await dbOne<{ birth_year: number | null }>("SELECT birth_year FROM users WHERE id = ?", [user.id]))?.birth_year, null);
});

test("기존 광고 가입 생략 회원도 한능검에 오면 출생 연도를 요구하지 않는다", async () => {
  const user = await upsertOAuthUser({ provider: "kakao", providerUserId: String(++providerId), displayName: DEFAULT_DISPLAY_NAME, email: null });
  await skipOnboarding(user.id);
  const kichul = await findKichulUserById(user.id);
  assert.equal(kichul?.onboardingRequired, true);
  assert.equal(kichul?.birthYearRequired, false);
  assert.equal((await findUserById(user.id))?.birthYearRequired, true);
});

test("공통 OAuth 경로는 제공자가 Apple이어도 한능검 정책을 적용한다", async () => {
  const { user } = await completeOAuthLogin({
    request: new NextRequest("http://localhost:3000/api/auth/apple/native"),
    provider: "apple", product: "kichul", providerUserId: String(++providerId),
    displayName: DEFAULT_DISPLAY_NAME, email: null, analyticsContext: analytics,
    buildResponse: () => NextResponse.json({ ok: true }),
  });
  assert.equal(user.onboardingRequired, true);
});


test("광고 유입 판정 변경이 한능검 가입에 영향을 주지 않도록 두 제품의 계약을 고정한다", () => {
  for (const product of ["blank-recall", "kichul"] as const) {
    for (const properties of ([{first_utm_source: "meta"}, {visit_utm_source: "instagram"}, {first_utm_medium: "paid_social"}, {visit_meta_ad_id: "123456"}] as V2Properties[])) {
      assert.equal(canSkipAdOnboarding(product, properties), product === "blank-recall");
    }
    for (const properties of ([undefined, {}, {first_utm_source: "naver", first_utm_medium: "organic"}] as (V2Properties | undefined)[])) {
      assert.equal(canSkipAdOnboarding(product, properties), false);
    }
  }
});

test("한능검에 일반 회원 조회를 가져오면 별칭을 써도 lint가 차단한다", async () => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint();
  const [result] = await eslint.lintText('import { findUserById as readUser } from "../../../../lib/db/users";\nvoid readUser("test");', {filePath: "app/api/kichul/account/route.ts"});
  assert.ok(result.messages.some(message => message.ruleId === "no-restricted-imports" && message.severity === 2));
});

test("한능검에서 온보딩 생략 함수나 백지 복습 가입 화면을 가져오면 lint가 차단한다", async () => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint();
  for (const source of [
    'import { skipOnboarding as skip } from "../../lib/db/users"; void skip("test");',
    'import Signup from "../../components/SignupOnboarding"; void Signup;',
  ]) {
    const [result] = await eslint.lintText(source, {filePath: "app/kichul/KichulSignupOnboarding.tsx"});
    assert.ok(result.messages.some(message => message.ruleId === "no-restricted-imports" && message.severity === 2));
  }
});

test("백지 복습에서 생략한 기존 회원이 광고로 한능검에 재로그인해도 이름 입력을 거친다", async () => {
  const user = await upsertOAuthUser({provider: "kakao", providerUserId: String(providerId), displayName: DEFAULT_DISPLAY_NAME, email: null});
  await skipOnboarding(user.id);
  const returnTo = "/kichul/home";
  const state = createOAuthState(returnTo);
  const response = await kakaoCallback(new NextRequest(`http://localhost:3000/api/auth/kakao/callback?code=test&state=${state}`, {
    headers: {cookie: `${oauthAttemptCookie(state)}=${encodeURIComponent(JSON.stringify({state, returnTo, analytics}))}`},
  }));
  assert.equal(sessionFrom(response).id, user.id);
  assert.equal(sessionFrom(response).onboardingRequired, true);
  assert.equal(sessionFrom(response).birthYearRequired, false);
  assert.equal((await findUserById(user.id))?.onboardingRequired, false);
});

test("기존 한능검 생략 회원은 배포 후 입력창을 띄우지 않고 신규·백지 복습 전용 회원은 면제하지 않는다", async () => {
  const makeUser = async () => upsertOAuthUser({provider: "kakao", providerUserId: String(++providerId), displayName: DEFAULT_DISPLAY_NAME, email: null});
  const existingKichul = await makeUser();
  const generalOnly = await makeUser();
  await skipOnboarding(existingKichul.id);
  await skipOnboarding(generalOnly.id);
  const db = await getDb();
  await db.run("INSERT INTO kichul_trials (user_id, started_at) VALUES (?, ?)", [existingKichul.id, new Date().toISOString()]);
  // 배포 이전 DB를 재현한 뒤 실제 마이그레이션으로 기존 이용자만 보호한다.
  await db.exec("ALTER TABLE users DROP COLUMN kichul_onboarding_exempt");
  await db.run("DELETE FROM schema_migrations WHERE version = ?", ["048_kichul_signup_boundary"]);
  assert.deepEqual(await runMigrations(db), ["048_kichul_signup_boundary"]);
  assert.equal((await findKichulUserById(existingKichul.id))?.onboardingRequired, false);
  assert.equal((await findKichulUserById(existingKichul.id))?.birthYearRequired, false);
  assert.equal((await findKichulUserById(generalOnly.id))?.onboardingRequired, true);
  const newKichul = await makeUser();
  await skipOnboarding(newKichul.id);
  await db.run("INSERT INTO kichul_trials (user_id, started_at) VALUES (?, ?)", [newKichul.id, new Date().toISOString()]);
  assert.deepEqual(await runMigrations(db), [], "기존 면제는 재실행·재접속으로 확대하지 않는다");
  assert.equal((await findKichulUserById(newKichul.id))?.onboardingRequired, true);
  assert.equal((await findUserById(generalOnly.id))?.onboardingRequired, false);
});

test("가입 서비스는 계정이 생길 때의 제품으로 적고, 기존 회원은 한능검 기록만 있으면 한능검으로 채운다", async () => {
  const signupProduct = async (id: string) =>
    (await dbOne<{ signup_product: string }>("SELECT signup_product FROM users WHERE id = ?", [id]))?.signup_product;
  const login = (product: "blank-recall" | "kichul", providerUserId: string) => completeOAuthLogin({
    request: new NextRequest("http://localhost:3000/api/auth/kakao/callback"),
    provider: "kakao", product, providerUserId,
    displayName: DEFAULT_DISPLAY_NAME, email: null, analyticsContext: analytics,
    buildResponse: () => NextResponse.json({ ok: true }),
  });
  const kichulId = String(++providerId);
  const general = (await login("blank-recall", String(++providerId))).user;
  const kichul = (await login("kichul", kichulId)).user;
  assert.equal(await signupProduct(general.id), "blank-recall");
  assert.equal(await signupProduct(kichul.id), "kichul");
  // 한능검으로 가입한 회원이 나중에 백지 복습으로 로그인해도 가입 서비스는 바뀌지 않는다.
  await login("blank-recall", kichulId);
  assert.equal(await signupProduct(kichul.id), "kichul");

  // 배포 이전 DB를 재현한 뒤 실제 마이그레이션으로 기존 회원을 채운다.
  const makeUser = () => upsertOAuthUser({provider: "kakao", providerUserId: String(++providerId), displayName: DEFAULT_DISPLAY_NAME, email: null});
  const kichulOnly = await makeUser();
  const both = await makeUser();
  const db = await getDb();
  const now = new Date().toISOString();
  for (const user of [kichulOnly, both]) await db.run("INSERT INTO kichul_trials (user_id, started_at) VALUES (?, ?)", [user.id, now]);
  await db.run(
    `INSERT INTO materials (id, user_id, title, source_kind, curriculum_json, created_at, updated_at)
     VALUES (?, ?, '자료', 'text', '{"topics":[]}', ?, ?)`,
    [`material-${both.id}`, both.id, now, now],
  );
  await db.exec("ALTER TABLE users DROP COLUMN signup_product");
  await db.run("DELETE FROM schema_migrations WHERE version = ?", ["056_users_signup_product"]);
  assert.deepEqual(await runMigrations(db), ["056_users_signup_product"]);
  assert.equal(await signupProduct(kichulOnly.id), "kichul");
  assert.equal(await signupProduct(both.id), "blank-recall", "백지 복습 자료가 있으면 백지 복습 회원으로 본다");
  assert.equal(await signupProduct(general.id), "blank-recall");
});
