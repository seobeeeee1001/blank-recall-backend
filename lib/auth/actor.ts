import { cookies } from "next/headers";
import { dbRun } from "../db/client";
import { authCookieNames, authCookieOptions } from "./config";
import { GUEST_COOKIE_NAME, guestIdFromCookie, newGuestUserId } from "./guestId";
import { readActiveSession } from "./activeSession";

/**
 * 파일시스템(폴더/자료/복습 기록)의 소유자 = "액터".
 * 로그인 사용자면 그 계정, 아니면 게스트 쿠키로 발급한 임시 계정이다.
 * 어느 쪽이든 users 테이블에 행이 존재하도록 보장해 FK를 만족시킨다.
 */
export interface Actor {
  userId: string;
  isGuest: boolean;
}

const GUEST_COOKIE = GUEST_COOKIE_NAME;
// 쿠키는 1년 유지하지만 게스트 "데이터"는 그보다 훨씬 짧게 보관한다
// (lib/db/guestRetention.ts). 신원이 남아 있어야 재방문 시 빈 상태로 안전하게
// 다시 시작할 수 있고, 도달 불가능해진 데이터만 정리된다.
export const GUEST_MAX_AGE_SECONDS = 60 * 60 * 24 * 365; // 1년

/** users 행이 없으면 게스트 사용자로 만들어 둔다(있으면 그대로). */
export async function ensureGuestUserRow(userId: string): Promise<void> {
  const now = new Date().toISOString();
  // 존재 확인 후 INSERT 대신 충돌 무시 — 동시 요청이 같은 게스트 id로 들어와도 안전하다.
  await dbRun(
    `INSERT INTO users (id, display_name, email, onboarding_completed, created_at, updated_at, last_login_at)
     VALUES (?, ?, NULL, 1, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [userId, "게스트", now, now, now],
  );
}

/**
 * 현재 요청의 액터를 돌려준다. 게스트면 쿠키를 발급/갱신한다.
 * Route Handler·Server Action 안에서만 호출할 것(쿠키 쓰기 때문).
 */
export async function getActor(): Promise<Actor> {
  const store = await cookies();

  const session = await readActiveSession(store.get(authCookieNames.session)?.value);
  if (session) {
    return { userId: session.id, isGuest: false };
  }

  const guestId = guestIdFromCookie(store.get(GUEST_COOKIE)?.value) ?? newGuestUserId();
  await ensureGuestUserRow(guestId);
  store.set(GUEST_COOKIE, guestId, {
    ...authCookieOptions,
    maxAge: GUEST_MAX_AGE_SECONDS,
  });
  return { userId: guestId, isGuest: true };
}

/**
 * 읽기 전용 GET 라우트용 액터(QA N03).
 *
 * getActor는 쿠키 없는 요청마다 새 게스트 UUID를 발급하고 users 행까지
 * 만들었다 — 크롤러·봇이 조회 GET을 칠 때마다 게스트 계정이 DB에 쌓이는
 * 저속 누수. 여기서는 신원을 만들지 않고, 세션·게스트 쿠키가 없으면
 * "존재하지 않는 게스트" 액터를 돌려준다: 모든 조회가 user_id 매칭이라
 * 자연히 빈 결과(또는 404)가 되고, 쿠키도 users 행도 생기지 않는다.
 * 신원 발급은 첫 쓰기(getActor)가 맡는다.
 */
export async function readActor(): Promise<Actor> {
  const peeked = await peekActor();
  if (peeked) return peeked;
  return { userId: newGuestUserId(), isGuest: true };
}

/**
 * 쓰기 없이 액터를 읽기만 한다(Server Component 등에서 사용).
 * 게스트 쿠키가 아직 없으면 null. (첫 쓰기 때 getActor가 발급한다.)
 */
export async function peekActor(): Promise<Actor | null> {
  const store = await cookies();
  const session = await readActiveSession(store.get(authCookieNames.session)?.value);
  if (session) return { userId: session.id, isGuest: false };
  const guestId = guestIdFromCookie(store.get(GUEST_COOKIE)?.value);
  if (guestId) return { userId: guestId, isGuest: true };
  return null;
}

/**
 * 회원만 받는 라우트용. 게스트·신원 없는 요청이면 null — 쿠키도 users 행도 만들지 않는다.
 *
 * 화면은 가입을 먼저 받지만(SCRUM-699) API 가 열려 있으면 소용없다. 게스트 쿠키는 서명이 없어
 * 값을 바꿔 가며 새 신원으로 부를 수 있었다 — 그렇게 하루 구조화 상한을 채우거나, 초안 저장으로
 * OCR·AI 를 한도 없이 돌릴 수 있었다(2026-10-21 보안 감사 H2·H3).
 */
export async function readMember(): Promise<Actor | null> {
  const actor = await peekActor();
  return actor && !actor.isGuest ? actor : null;
}

/** `readMember` 가 null 일 때 돌려줄 응답. */
export function loginRequiredResponse(): Response {
  return Response.json({ error: "로그인한 뒤 다시 시도해 주세요.", code: "login_required" }, { status: 401 });
}
