/**
 * 부하테스트 대상 차단 가드 (SCRUM-464).
 *
 * 이 모듈은 k6 스크립트와 Node 러너가 **함께** 읽는 단일 판정 지점이다. k6는 init
 * context에서 이 함수를 부르므로, 판정이 실패하면 요청이 한 건도 나가기 전에 실행이
 * 중단된다.
 *
 * 판정은 fail-closed다. 값이 비어 있거나 서로 어긋나면 통과가 아니라 차단이다.
 * 운영 대상 실행은 환경 식별자(`LOADTEST_ENVIRONMENT=production`)와 별도 승인
 * 플래그(`LOADTEST_APPROVAL=SCRUM-숫자`)가 **둘 다** 있어야만 열린다.
 *
 * BASE_URL을 `new URL()`로 파싱하지 않고 직접 뜯는 이유가 있다. 이 코드는 Node와 k6
 * 런타임(goja)에서 모두 도는데, k6 버전에 따라 `URL` 전역이 없을 수 있다. 가드가 런타임
 * 기능 유무에 좌우되면 안 된다. 게다가 `URL`은 관대해서 이상한 입력을 조용히 받아 주는데,
 * 여기서는 모양이 정확히 맞는 것만 통과시키는 편이 맞다.
 */

/** 명시적 허용 없이도 실행할 수 있는 로컬 호스트. */
export const LOCAL_HOSTS = Object.freeze([
  "localhost",
  "127.0.0.1",
  "::1",
  "host.docker.internal",
]);

/**
 * 운영 도메인. 여기에 적힌 호스트는 environment=production 이 아닌 어떤 설정으로도
 * 통과하지 못한다. staging 오타 하나로 운영에 부하가 걸리는 사고를 막는 장치다.
 */
export const PRODUCTION_HOSTS = Object.freeze([
  "example.com",
  "www.example.com",
]);

/** 공용 개발 서버는 staging이라는 모호한 이름으로 우회하지 않고 별도 환경으로 식별한다. */
export const DEVELOPMENT_HOSTS = Object.freeze(["dev.example.com"]);

export const ENVIRONMENTS = Object.freeze(["local", "development", "staging", "production"]);

/**
 * 승인 플래그는 아무 값이나 받지 않는다. 승인 근거가 된 티켓 키를 적게 해서
 * `LOADTEST_APPROVAL=1` 같은 반사적인 통과를 막고, 결과 파일에 감사 흔적을 남긴다.
 */
export const APPROVAL_PATTERN = /^SCRUM-\d+$/;

export class LoadTestGuardError extends Error {
  constructor(message) {
    super(message);
    this.name = "LoadTestGuardError";
  }
}

function trimmed(env, name) {
  const raw = env[name];
  return typeof raw === "string" ? raw.trim() : "";
}

/** IPv6 URL 호스트명의 대괄호를 벗겨 LOCAL_HOSTS와 같은 표기로 맞춘다. */
function normalizeHost(hostname) {
  const lowered = hostname.toLowerCase();
  if (lowered.startsWith("[") && lowered.endsWith("]")) {
    return lowered.slice(1, -1);
  }
  return lowered;
}

const BASE_URL_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)(\/?)$/;
const IPV6_AUTHORITY = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/;
const NAMED_AUTHORITY = /^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/;
const DEFAULT_PORTS = { "http:": "80", "https:": "443" };

/**
 * BASE_URL을 scheme·host·port로 뜯는다. 경로·질의·조각은 받지 않는다 — `URL`은 그것들을
 * 조용히 버리는데, 운영자가 `http://host/app`을 넣고 그대로 동작한다고 믿는 상황을 만든다.
 *
 * @returns {{ origin: string, scheme: string, host: string, port: string | null }}
 */
export function parseBaseUrl(rawBaseUrl) {
  const example = ' 예: http://localhost:3000';
  const match = BASE_URL_PATTERN.exec(rawBaseUrl);
  if (!match) {
    if (rawBaseUrl.includes("@")) {
      // 자격 증명이 박힌 URL은 로그와 결과 파일로 그대로 새어 나간다.
      throw new LoadTestGuardError(
        "BASE_URL에 사용자 이름이나 비밀번호를 넣을 수 없습니다. 인증은 세션 목록 파일로 전달하세요.",
      );
    }
    throw new LoadTestGuardError(
      `BASE_URL은 "스킴://호스트[:포트]" 형식이어야 합니다(경로·질의 문자열 불가). 지금 값: "${rawBaseUrl}".${example}`,
    );
  }

  const scheme = `${match[1].toLowerCase()}:`;
  if (scheme !== "http:" && scheme !== "https:") {
    throw new LoadTestGuardError(`BASE_URL은 http 또는 https만 허용합니다. 지금 값: "${scheme}"`);
  }

  const authority = match[2];
  if (authority.includes("@")) {
    throw new LoadTestGuardError(
      "BASE_URL에 사용자 이름이나 비밀번호를 넣을 수 없습니다. 인증은 세션 목록 파일로 전달하세요.",
    );
  }

  const ipv6 = IPV6_AUTHORITY.exec(authority);
  const named = ipv6 ? null : NAMED_AUTHORITY.exec(authority);
  if (!ipv6 && !named) {
    throw new LoadTestGuardError(`BASE_URL의 호스트를 읽지 못했습니다: "${authority}".${example}`);
  }

  const host = normalizeHost(ipv6 ? ipv6[1] : named[1]);
  const rawPort = (ipv6 ? ipv6[2] : named[2]) ?? null;
  if (rawPort !== null) {
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new LoadTestGuardError(`BASE_URL의 포트가 올바르지 않습니다: "${rawPort}"`);
    }
  }

  // 기본 포트는 붙이지 않는다. 같은 대상을 두 표기로 적어도 결과가 같은 문자열이 되게 한다.
  const bracketed = ipv6 ? `[${host}]` : host;
  const port = rawPort !== null && rawPort !== DEFAULT_PORTS[scheme] ? rawPort : null;
  const origin = `${scheme}//${bracketed}${port === null ? "" : `:${port}`}`;

  return { origin, scheme, host, port };
}

export function parseHostList(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .map(normalizeHost);
}

/**
 * BASE_URL과 환경 설정을 검증해 대상 정보를 돌려준다. 통과하지 못하면 던진다.
 *
 * @param {Record<string, string | undefined>} env
 */
export function resolveTarget(env = {}) {
  const rawBaseUrl = trimmed(env, "BASE_URL") || "http://localhost:3000";

  const url = parseBaseUrl(rawBaseUrl);

  const environment = trimmed(env, "LOADTEST_ENVIRONMENT") || "local";
  if (!ENVIRONMENTS.includes(environment)) {
    throw new LoadTestGuardError(
      `LOADTEST_ENVIRONMENT는 ${ENVIRONMENTS.join(", ")} 중 하나여야 합니다. 지금 값: "${environment}"`,
    );
  }

  const host = url.host;
  const allowedHosts = parseHostList(trimmed(env, "LOADTEST_ALLOWED_HOSTS"));
  const isLocalHost = LOCAL_HOSTS.includes(host);
  const isProductionHost = PRODUCTION_HOSTS.includes(host);
  const isDevelopmentHost = DEVELOPMENT_HOSTS.includes(host);

  if (isProductionHost && environment !== "production") {
    throw new LoadTestGuardError(
      `"${host}"는 운영 도메인입니다. LOADTEST_ENVIRONMENT=production과 승인 플래그가 있어야 실행할 수 있습니다.`,
    );
  }
  if (isDevelopmentHost && environment !== "development") {
    throw new LoadTestGuardError(
      `"${host}"는 공용 개발 도메인입니다. LOADTEST_ENVIRONMENT=development와 승인 플래그가 있어야 실행할 수 있습니다.`,
    );
  }

  if (environment === "local") {
    if (!isLocalHost) {
      throw new LoadTestGuardError(
        `LOADTEST_ENVIRONMENT=local에서는 ${LOCAL_HOSTS.join(", ")}만 대상으로 삼을 수 있습니다. 지금 대상: "${host}"`,
      );
    }
  } else {
    // 환경 식별자와 실제 대상이 어긋나면 둘 중 하나가 오타다. 통과시키지 않는다.
    if (isLocalHost) {
      throw new LoadTestGuardError(
        `LOADTEST_ENVIRONMENT=${environment}인데 대상이 로컬 호스트("${host}")입니다. 설정이 어긋났습니다.`,
      );
    }
    if (!allowedHosts.includes(host)) {
      throw new LoadTestGuardError(
        `"${host}"는 LOADTEST_ALLOWED_HOSTS에 없습니다. 대상 호스트를 명시적으로 나열해야 실행할 수 있습니다.`,
      );
    }
  }

  const approval = trimmed(env, "LOADTEST_APPROVAL");
  if (environment === "production" || environment === "development") {
    if (!approval) {
      throw new LoadTestGuardError(
        `${environment} 대상 실행에는 LOADTEST_APPROVAL 승인 플래그가 필요합니다. 승인 근거 티켓 키를 넣으세요(예: SCRUM-535).`,
      );
    }
    if (!APPROVAL_PATTERN.test(approval)) {
      throw new LoadTestGuardError(
        `LOADTEST_APPROVAL은 승인 근거 티켓 키여야 합니다(예: SCRUM-464). 지금 값: "${approval}"`,
      );
    }
  }

  return Object.freeze({
    baseUrl: url.origin,
    host,
    environment,
    approval: environment === "production" || environment === "development" ? approval : null,
    allowedHosts: Object.freeze(allowedHosts),
    isLocal: isLocalHost,
  });
}
