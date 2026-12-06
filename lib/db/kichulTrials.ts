import {isGuestUserId} from "../auth/guestId";
import {isKichulInternalAccount} from "../auth/kichulInternalAccount";
import {canWithdrawKichulOnDev} from "../auth/kichulWithdrawal";
import { dbOne, dbRun, withTransaction } from "./client";

/** 무료 체험으로 쓸 수 있는 실제 이용 시간. */
export const KICHUL_TRIAL_MS = 60 * 60 * 1000;
/** 이용 시간이 남아 있어도 체험을 시작한 지 이만큼 지나면 끝난다. */
export const KICHUL_TRIAL_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** 학습 기록 사이의 간격은 여기까지만 이용 시간으로 센다 — 자리를 비운 시간은 빼 준다. */
export const KICHUL_TRIAL_IDLE_CAP_MS = 2 * 60 * 1000;

export interface KichulTrialUsage {
  usedMs: number;
  lastActiveAt: string | null;
}
const NO_USAGE: KichulTrialUsage = {usedMs: 0, lastActiveAt: null};

export interface KichulTrialStatus {
  state: "not_started" | "active" | "expired";
  startedAt: string | null;
  endsAt: string | null;
  remainingHours: number;
  unlimited?: boolean;
}

/** 카카오 계정이면 체험 이력을 탈퇴 후에도 남는 대장(카카오 회원번호)에, 아이디 계정이면 계정 행에 둔다. */
async function hasKakaoIdentity(userId: string): Promise<boolean> {
  return Boolean(await dbOne("SELECT id FROM oauth_accounts WHERE user_id=? AND provider='kakao'",[userId]));
}

function unlimitedTrial(): KichulTrialStatus {
  return {state: "active", startedAt: null, endsAt: null, remainingHours: 0, unlimited: true};
}

/** 마지막 학습 기록 뒤로 아직 더하지 않은 이용 시간. 다음 기록이 저장될 때 이만큼 더해진다. */
function pendingUsageMs(usage: KichulTrialUsage, now: number): number {
  const last = usage.lastActiveAt ? Date.parse(usage.lastActiveAt) : NaN;
  return Number.isFinite(last) ? Math.min(KICHUL_TRIAL_IDLE_CAP_MS, Math.max(0, now - last)) : 0;
}

/**
 * 체험은 실제 이용 시간 60분을 다 쓰거나 시작 후 3일이 지나면 끝난다.
 * `endsAt` 은 진행 중이면 "지금부터 쉬지 않고 쓸 때 끝나는 시각"이라 읽을 때마다 달라진다 —
 * 체험을 구분하는 열쇠로는 `startedAt` 을 쓴다.
 */
export function kichulTrialStatus(startedAt: string | null, now = Date.now(), usage: KichulTrialUsage = NO_USAGE): KichulTrialStatus {
  if (!startedAt) return {state: "not_started", startedAt: null, endsAt: null, remainingHours: 0};
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return {state: "expired", startedAt, endsAt: null, remainingHours: 0};
  const windowEnd = start + KICHUL_TRIAL_WINDOW_MS;
  const remaining = Math.max(0, KICHUL_TRIAL_MS - usage.usedMs - pendingUsageMs(usage, now));
  if (remaining > 0 && now < windowEnd) {
    return {state: "active", startedAt, endsAt: new Date(Math.min(now + remaining, windowEnd)).toISOString(), remainingHours: Math.ceil(remaining / 3600000)};
  }
  const last = usage.lastActiveAt ? Date.parse(usage.lastActiveAt) : NaN;
  // 마지막 기록이 없는데 다 쓴 체험은 방식을 바꾸기 전에 끝난 것이다 — 예전 종료 시각(시작 + 60분)을 유지한다.
  const usedUp = Number.isFinite(last) ? last + Math.max(0, KICHUL_TRIAL_MS - usage.usedMs) : start + KICHUL_TRIAL_MS;
  return {state: "expired", startedAt, endsAt: new Date(remaining > 0 ? windowEnd : Math.min(usedUp, windowEnd)).toISOString(), remainingHours: 0};
}

export async function readKichulTrial(userId: string | null, now = Date.now()): Promise<KichulTrialStatus> {
  if (!userId) return kichulTrialStatus(null, now);
  if (!await hasKakaoIdentity(userId)) {
    // 아이디 계정은 카카오 없이 바로 체험한다 — 시작 시각과 이용 시간을 계정 행에서 읽는다.
    const own = await dbOne<{started_at: string; used_ms: number; last_active_at: string | null}>(
      "SELECT started_at, used_ms, last_active_at FROM kichul_trials WHERE user_id = ?", [userId]);
    return kichulTrialStatus(own?.started_at ?? null, now, own ? {usedMs: Number(own.used_ms), lastActiveAt: own.last_active_at} : NO_USAGE);
  }
  if (await isKichulInternalAccount(userId)) return unlimitedTrial();
  const identity = await dbOne<{started_at: string; withdrawn_at: string | null; used_ms: number; last_active_at: string | null}>(
    `SELECT i.started_at, i.withdrawn_at, i.used_ms, i.last_active_at FROM kichul_trial_identities i
     JOIN oauth_accounts a ON a.provider='kakao' AND a.provider_user_id=i.kakao_id
     WHERE a.user_id=?`, [userId]);
  const usage = identity ? {usedMs: Number(identity.used_ms), lastActiveAt: identity.last_active_at} : NO_USAGE;
  if (identity?.withdrawn_at) {
    const trial = kichulTrialStatus(identity.started_at, now, usage);
    return {...trial, state: "expired", endsAt: trial.endsAt && trial.endsAt < identity.withdrawn_at ? trial.endsAt : identity.withdrawn_at, remainingHours: 0};
  }
  const row = await dbOne<{started_at: string}>(
    "SELECT started_at FROM kichul_trials WHERE user_id = ?", [userId]);
  if (identity && (!row || identity.started_at < row.started_at)) return kichulTrialStatus(identity.started_at, now, usage);
  return kichulTrialStatus(row?.started_at ?? null, now, usage);
}

/**
 * 학습 기록이 저장될 때 부른다(진도 저장과 같은 트랜잭션, 사용자 행 잠금 뒤).
 * 직전 기록과의 간격을 이용 시간에 더한다. 카카오 계정의 이용 시간은 탈퇴 후에도 남는 대장에,
 * 아이디 계정의 이용 시간은 계정 행에 쌓는다.
 */
export async function recordKichulTrialUsage(userId: string, now = Date.now()): Promise<void> {
  const identity = await dbOne<{kakao_id: string; used_ms: number; last_active_at: string | null}>(
    `SELECT i.kakao_id, i.used_ms, i.last_active_at FROM kichul_trial_identities i
     JOIN oauth_accounts a ON a.provider='kakao' AND a.provider_user_id=i.kakao_id
     WHERE a.user_id=?`, [userId]);
  if (!identity) {
    const own = await dbOne<{used_ms: number; last_active_at: string | null}>(
      `SELECT t.used_ms, t.last_active_at FROM kichul_trials t WHERE t.user_id=?
       AND NOT EXISTS (SELECT 1 FROM oauth_accounts a WHERE a.user_id=t.user_id AND a.provider='kakao')`, [userId]);
    if (!own) return;
    const ownUsedMs = Number(own.used_ms);
    const ownNext = Math.min(KICHUL_TRIAL_MS, ownUsedMs + pendingUsageMs({usedMs: ownUsedMs, lastActiveAt: own.last_active_at}, now));
    await dbRun("UPDATE kichul_trials SET used_ms=?, last_active_at=? WHERE user_id=?", [ownNext, new Date(now).toISOString(), userId]);
    return;
  }
  const usedMs = Number(identity.used_ms);
  const next = Math.min(KICHUL_TRIAL_MS, usedMs + pendingUsageMs({usedMs, lastActiveAt: identity.last_active_at}, now));
  await dbRun("UPDATE kichul_trial_identities SET used_ms=?, last_active_at=? WHERE kakao_id=?", [next, new Date(now).toISOString(), identity.kakao_id]);
}

/** 두 번 눌러도 시작 시각을 다시 쓰지 않는다. */
export async function startKichulTrial(userId: string, now = Date.now()): Promise<KichulTrialStatus> {
  return withTransaction(async () => {
    // 탈퇴·진도 저장과 같은 순서로 잠근다. 이 잠금 뒤에만 이력을 만들거나 읽는다.
    const user = await dbOne("SELECT id FROM users WHERE id=? FOR UPDATE", [userId]);
    if (!user) throw new Error("사용자가 없습니다.");
    // 체험은 회원만 시작한다. 체험 API 는 세션이 있어야 하지만, 게스트 행으로 직접 불러도 열리지 않게 한다.
    if (isGuestUserId(userId)) throw new Error("무료 체험은 로그인 후 시작할 수 있어요.");
    if (await isKichulInternalAccount(userId)) return unlimitedTrial();
    // 아이디로 체험하다가 카카오를 연결한 계정은 그동안 쓴 시간을 대장으로 옮긴다.
    await dbRun(`INSERT INTO kichul_trial_identities(kakao_id,started_at,used_ms,last_active_at)
      SELECT a.provider_user_id, COALESCE(t.started_at,?), COALESCE(t.used_ms,0), t.last_active_at FROM oauth_accounts a
      LEFT JOIN kichul_trials t ON t.user_id=a.user_id
      WHERE a.user_id=? AND a.provider='kakao'
      ON CONFLICT(kakao_id) DO UPDATE SET started_at=LEAST(kichul_trial_identities.started_at,excluded.started_at),
        used_ms=GREATEST(kichul_trial_identities.used_ms,excluded.used_ms)`,
      [new Date(now).toISOString(), userId]);
    const previous = await readKichulTrial(userId, now);
    // 탈퇴·만료된 체험은 직접 시작 API를 호출해도 다시 열리지 않는다.
    if (previous.state === "expired") return previous;
    await dbRun("INSERT INTO kichul_trials(user_id,started_at) VALUES(?,?) ON CONFLICT(user_id) DO NOTHING", [userId, previous.startedAt ?? new Date(now).toISOString()]);
    return readKichulTrial(userId, now);
  });
}

/** OAuth 연결을 지우기 전에 같은 트랜잭션 안에서 부른다. */
export async function retainWithdrawnKichulTrial(userId: string): Promise<void> {
  // 개발 서버는 반복 체험 점검을 위해 탈퇴 시 대장도 초기화한다.
  // APP_URL을 정확히 비교하므로 운영 서버의 중복 체험 방지는 유지된다.
  if (canWithdrawKichulOnDev()) {
    await dbRun(`DELETE FROM kichul_trial_identities WHERE kakao_id IN
      (SELECT provider_user_id FROM oauth_accounts WHERE user_id=? AND provider='kakao')`, [userId]);
    return;
  }
  await dbRun(`INSERT INTO kichul_trial_identities(kakao_id,started_at,withdrawn_at)
    SELECT a.provider_user_id,t.started_at,? FROM oauth_accounts a
    JOIN kichul_trials t ON t.user_id=a.user_id
    WHERE a.user_id=? AND a.provider='kakao'
    ON CONFLICT(kakao_id) DO UPDATE SET
      started_at=LEAST(kichul_trial_identities.started_at,excluded.started_at),
      withdrawn_at=COALESCE(kichul_trial_identities.withdrawn_at,excluded.withdrawn_at)`,
    [new Date().toISOString(), userId]);
  await dbRun(`UPDATE kichul_trial_identities SET withdrawn_at=COALESCE(withdrawn_at,?)
    WHERE kakao_id IN (SELECT provider_user_id FROM oauth_accounts WHERE user_id=? AND provider='kakao')`,
    [new Date().toISOString(), userId]);
}
