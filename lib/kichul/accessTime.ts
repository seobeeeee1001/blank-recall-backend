const MINUTE_MS = 60_000;

export function remainingAccessMinutes(endsAt: string | null | undefined, now = Date.now()): number | null {
  const end = endsAt ? Date.parse(endsAt) : NaN;
  return Number.isFinite(end) ? Math.max(0, Math.ceil((end - now) / MINUTE_MS)) : null;
}

/**
 * 한 번의 무료 체험을 가리키는 고정 열쇠(알림 닫기·시작 이벤트 중복 방지용). 종료 시각은
 * 이용 시간에 따라 움직이므로 시작 시각으로 만든다 — 값은 예전 열쇠(시작 + 60분)와 같다.
 */
export function kichulTrialKey(startedAt: string | null | undefined): string | null {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  return Number.isFinite(start) ? new Date(start + 60 * MINUTE_MS).toISOString() : null;
}

export function nextAccessMinuteDelay(endsAt: string | null | undefined, now = Date.now()): number | null {
  const remaining = endsAt ? Date.parse(endsAt) - now : NaN;
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  return (remaining % MINUTE_MS || MINUTE_MS) + 10;
}

export function formatAccessMinutes(minutes: number | null): string {
  if (minutes === null) return "확인 중";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  return [days ? `${days}일` : "", hours ? `${hours}시간` : "", `${minutes % 60}분`].filter(Boolean).join(" ");
}

/** 설정에서는 실제 만료 순간을 한국 시간으로 표시한다(자정도 해당 날짜의 00:00). */
export function formatAccountAccessExpiry(endsAt: string): string {
  const date = new Date(endsAt);
  if (!Number.isFinite(date.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
  return `${value("month")}/${value("day")} ${value("hour")}:${value("minute")}`;
}
