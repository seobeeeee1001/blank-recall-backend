/**
 * 앱 안에 내장된 브라우저(인스타그램·에브리타임·카카오톡 등)인지. 이 브라우저들은 카카오 로그인
 * 상태가 없고, 카카오톡 앱으로 넘어가는 로그인 버튼을 제대로 처리하지 못해 로그인이 끊긴다
 * (2026-10-09 운영 로그: 안드로이드 인앱 로그인 시작 17명 중 성공 0명).
 *
 * `everytimeApp` 은 에브리타임 앱의 표시다. 안드로이드 에브리타임은 `; wv)` 로도 잡히지만 아이폰
 * 에브리타임은 이 표시밖에 없어, 빠져 있던 동안 안내 없이 바로 카카오로 넘어갔다.
 */
export function isInAppBrowser(userAgent: string): boolean {
  return /\bInstagram\b|FBAN|FBAV|KAKAOTALK|NAVER|\bLine\/|everytimeApp|; wv\)/i.test(userAgent);
}

export function isInstagramInAppBrowser(userAgent: string): boolean {
  return /\bInstagram\b/i.test(userAgent);
}

/**
 * 에브리타임 앱 안 브라우저인지. 아이폰 에브리타임에서는 「여기서 진행」으로 카카오 로그인을 시작해도
 * 돌아오지 못한다(2026-10-09 운영: #719 배포 뒤 6명 시도·성공 0명, 배포 전 18명 중 2명).
 */
export function isEverytimeApp(userAgent: string): boolean {
  return /everytimeApp/i.test(userAgent);
}

export function isAndroid(userAgent: string): boolean {
  return /\bAndroid\b/i.test(userAgent);
}

/**
 * 안드로이드 인앱 브라우저에서 크롬을 바로 여는 주소. 크롬이 없으면 같은 주소를 기본 브라우저로 연다
 * (`S.browser_fallback_url`). 주소의 `#조각`은 intent 구분자와 겹치므로 버린다.
 */
export function androidChromeIntentHref(absoluteUrl: string): string {
  const url = new URL(absoluteUrl);
  url.hash = "";
  return `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(url.href)};end`;
}

/** Keep the selected report when switching to another browser. */
export function browserHandoffHref(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.delete("previewBrowser");
  // 이전 전환에서 받은 신원은 버린다 — 지금 브라우저의 신원은 복사하는 순간 withHandoffIdentity 가 새로 붙인다.
  for (const key of [HANDOFF_DEVICE_PARAM, HANDOFF_SUBJECT_PARAM, HANDOFF_EXPIRY_PARAM]) params.delete(key);
  const query = params.toString();
  return pathname + (query ? `?${query}` : "");
}

/**
 * 인앱 브라우저에서 복사한 링크를 다른 브라우저로 열어도 같은 방문자로 이어지게 하는 쿼리.
 * `ampDeviceId`·`ampTimestamp` 는 Amplitude SDK 가 init 때 직접 읽는 이름이고(만료 시각이 지나면 무시),
 * `kh` 는 자사 원장(/api/kichul/events)의 방문자 id 다. 링크가 남에게 공유돼도 10분 뒤에는 이어지지 않는다.
 */
const HANDOFF_DEVICE_PARAM = "ampDeviceId";
const HANDOFF_EXPIRY_PARAM = "ampTimestamp";
const HANDOFF_SUBJECT_PARAM = "kh";
const HANDOFF_TTL_MS = 10 * 60_000;
const SUBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function withHandoffIdentity(absoluteUrl: string, ids: {deviceId?: string | null; subjectId?: string | null}, now = Date.now()): string {
  const url = new URL(absoluteUrl);
  const subjectId = ids.subjectId && SUBJECT_ID.test(ids.subjectId) ? ids.subjectId : null;
  if (!ids.deviceId && !subjectId) return url.href;
  if (ids.deviceId) url.searchParams.set(HANDOFF_DEVICE_PARAM, ids.deviceId);
  if (subjectId) url.searchParams.set(HANDOFF_SUBJECT_PARAM, subjectId);
  url.searchParams.set(HANDOFF_EXPIRY_PARAM, String(now + HANDOFF_TTL_MS));
  return url.href;
}

/** 전환 링크로 들어왔을 때 이어받을 원장 방문자 id. 만료됐거나 모양이 틀리면 null. */
export function handoffSubjectFrom(search: string, now = Date.now()): string | null {
  const params = new URLSearchParams(search);
  const subjectId = params.get(HANDOFF_SUBJECT_PARAM);
  const expiresAt = Number(params.get(HANDOFF_EXPIRY_PARAM));
  return subjectId && SUBJECT_ID.test(subjectId) && Number.isFinite(expiresAt) && now < expiresAt ? subjectId : null;
}
