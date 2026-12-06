/**
 * 분석 큐 부하테스트 (SCRUM-464).
 *
 * 재는 대상은 HTTP 응답 속도가 아니라 **비동기 작업 한 건의 전체 수명**이다.
 * `POST /api/structure`는 202와 jobId만 돌려주고 실제 분석은 뒤에서 돈다. 그래서
 * 접수 성공과 작업 완료를 서로 다른 성공으로 나눠 세고, `GET /api/jobs/:id`를
 * terminal 상태까지 폴링해 대기·실행·전체 시간을 각각 기록한다.
 *
 * 실행 방법과 반복 측정 절차는 docs/runbooks/load-testing.md 에 있다.
 * 직접 실행하지 말고 `npm run load` 러너를 쓰는 편이 좋다 — 러너가 반복·냉각·결과
 * 저장을 함께 처리한다.
 */

import http from "k6/http";
import exec from "k6/execution";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

import { describeConfig, resolveLoadTestConfig } from "../lib/config.mjs";
import { parseAccountsFile } from "../lib/accounts.mjs";

// init context. 대상 가드가 여기서 던지면 요청이 한 건도 나가지 않는다.
const CONFIG = resolveLoadTestConfig(__ENV);

const FIXTURE = open(CONFIG.fixtureFile);

const ACCOUNTS =
  CONFIG.authMode === "session"
      ? parseAccountsFile(open(CONFIG.accountsFile), {
        environment: CONFIG.target.environment,
        requiredAccounts: CONFIG.requiredAccounts,
        approval: CONFIG.target.approval,
        source: CONFIG.accountsFile,
      })
    : [];

export const options = CONFIG.k6Options;

// --- 사용자 지정 지표 ---

const submitted = new Counter("analysis_submitted");
const accepted = new Counter("analysis_accepted");
const completed = new Counter("analysis_completed");
const failed = new Counter("analysis_failed");
const timedOut = new Counter("analysis_timed_out");
const rejected = new Counter("analysis_rejected");
const rejectedQueueFull = new Counter("analysis_rejected_queue_full");
const rejectedBusy = new Counter("analysis_rejected_busy");
const rejectedDailyLimit = new Counter("analysis_rejected_daily_limit");
const rejectedPaused = new Counter("analysis_rejected_paused");
const rejectedGuestTrial = new Counter("analysis_rejected_guest_trial");
const idempotentReused = new Counter("analysis_idempotent_reused");
const pollErrors = new Counter("analysis_poll_errors");
/** 문서화된 거절(409·503)이 아닌 응답. threshold가 0으로 묶는 유일한 오류 지표다. */
const unexpectedErrors = new Counter("analysis_unexpected_errors");

const acceptRate = new Rate("analysis_accept_rate");
const completionRate = new Rate("analysis_completion_rate");

const submitMs = new Trend("analysis_submit_ms", true);
const queueWaitMs = new Trend("analysis_queue_wait_ms", true);
const executionMs = new Trend("analysis_execution_ms", true);
const endToEndMs = new Trend("analysis_end_to_end_ms", true);
const clientTotalMs = new Trend("analysis_client_total_ms", true);
const retryAfterSeconds = new Trend("analysis_retry_after_seconds");
/** queued 응답이 알려 주는 "내 앞의 대기 건수". 서버 적체를 클라이언트에서 볼 수 있는 유일한 창이다. */
const queuePosition = new Trend("analysis_queue_position");
const gateQueued = new Trend("analysis_gate_queued");

// --- 도우미 ---

function elapsed(startIso, endIso) {
  if (typeof startIso !== "string" || typeof endIso !== "string") return null;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!isFinite(start) || !isFinite(end)) return null;
  return Math.max(0, end - start);
}

function jsonBody(response) {
  try {
    return response.json();
  } catch {
    return null;
  }
}

function recordRejection(code, response) {
  rejected.add(1);
  const retryAfter = Number(response.headers["Retry-After"] ?? response.headers["retry-after"]);
  if (isFinite(retryAfter) && retryAfter > 0) retryAfterSeconds.add(retryAfter);

  if (code === "analysis_queue_full") rejectedQueueFull.add(1);
  else if (code === "analysis_busy") rejectedBusy.add(1);
  else if (code === "analysis_daily_limit") rejectedDailyLimit.add(1);
  else if (code === "analysis_paused") rejectedPaused.add(1);
  else if (code === "guest_trial_used" || code === "guest_trial_in_progress") {
    rejectedGuestTrial.add(1);
  } else unexpectedErrors.add(1);
}

function requestParams(account, jar, name) {
  const headers = { Accept: "application/json" };
  if (account) headers.Cookie = account.cookie;
  return {
    headers,
    jar,
    timeout: `${CONFIG.knobs.submitTimeoutMs}ms`,
    tags: { name },
  };
}

/** terminal 상태까지 폴링한다. 돌려주는 값은 마지막으로 본 job 본문 또는 null(시간 초과). */
function pollUntilTerminal(jobId, account, jar) {
  const deadline = Date.now() + CONFIG.knobs.pollTimeoutMs;
  const params = requestParams(account, jar, "GET /api/jobs/:id");

  while (Date.now() < deadline) {
    sleep(CONFIG.knobs.pollIntervalMs / 1000);

    const response = http.get(`${CONFIG.target.baseUrl}/api/jobs/${jobId}`, params);
    if (response.status !== 200) {
      pollErrors.add(1);
      if (response.status >= 500 || response.status === 404) unexpectedErrors.add(1);
      continue;
    }

    const body = jsonBody(response);
    if (!body || typeof body.status !== "string") {
      pollErrors.add(1);
      unexpectedErrors.add(1);
      continue;
    }

    if (body.status === "queued") {
      if (typeof body.position === "number") queuePosition.add(body.position);
      if (typeof body.gateQueued === "number") gateQueued.add(body.gateQueued);
      continue;
    }

    if (body.status === "done" || body.status === "failed") return body;
  }

  return null;
}

// --- 시나리오 본문 ---

export function submitAndAwait() {
  const startedAt = Date.now();
  const vuId = exec.vu.idInTest;
  const account = CONFIG.authMode === "session" ? ACCOUNTS[vuId - 1] : null;

  if (CONFIG.authMode === "session" && !account) {
    // 설정 검증을 통과했다면 도달할 수 없다. 도달했다면 계정 배분이 깨진 것이므로
    // 잘못된 수치를 남기지 말고 실행을 끝낸다.
    unexpectedErrors.add(1);
    exec.test.abort(`VU ${vuId}에 배정할 전용 테스트 계정이 없습니다.`);
    return;
  }

  // 자료 id가 곧 job id다(멱등). 실행 태그·VU·반복 번호를 조합해 매번 새 job을 만든다.
  const iteration = exec.scenario.iterationInTest;
  const materialId = `loadtest-${CONFIG.runTag}-vu${vuId}-it${iteration}`;
  const sessionId = `loadtest-${CONFIG.runTag}-vu${vuId}`;

  // 반복마다 새 쿠키 병을 쓴다. 게스트 모드에서 이전 반복의 게스트 신원이 새어 들어오면
  // 두 번째 반복부터 전부 체험 소진으로 튕긴다.
  const jar = new http.CookieJar();

  const payload = {
    studyImage: http.file(FIXTURE, "loadtest-note.txt", "text/plain"),
    sessionId,
    materialId,
    level: String(CONFIG.knobs.level),
  };

  submitted.add(1);
  const response = http.post(
    `${CONFIG.target.baseUrl}/api/structure`,
    payload,
    requestParams(account, jar, "POST /api/structure"),
  );
  submitMs.add(response.timings.duration);

  const body = jsonBody(response);
  const documented =
    response.status === 202 || response.status === 409 || response.status === 503 ||
    response.status === 403;
  check(response, {
    "접수 응답이 문서화된 상태 코드다": () => documented,
  });

  if (response.status !== 202) {
    acceptRate.add(false);
    if (documented) recordRejection(body && body.code, response);
    else unexpectedErrors.add(1);
    return;
  }

  acceptRate.add(true);
  accepted.add(1);

  const hasJobId = Boolean(body && typeof body.jobId === "string" && body.jobId);
  check(response, { "202 응답에 jobId가 있다": () => hasJobId });
  if (!hasJobId) {
    unexpectedErrors.add(1);
    return;
  }

  // 같은 자료 id가 이미 job으로 있으면 서버가 그 job을 그대로 돌려준다. 새 작업이 아니므로
  // 처리량 계산에서 구분해 둔다. 정상 실행에서는 0이어야 한다.
  if (body.status !== "queued") idempotentReused.add(1);

  const terminal = pollUntilTerminal(body.jobId, account, jar);
  clientTotalMs.add(Date.now() - startedAt);

  if (!terminal) {
    timedOut.add(1);
    completionRate.add(false);
    return;
  }

  const hasTimestamps = check(terminal, {
    "terminal 응답에 시각 세 개가 있다": (value) =>
      typeof value.createdAt === "string" &&
      typeof value.startedAt === "string" &&
      typeof value.finishedAt === "string",
  });

  if (hasTimestamps) {
    const wait = elapsed(terminal.createdAt, terminal.startedAt);
    const execution = elapsed(terminal.startedAt, terminal.finishedAt);
    const endToEnd = elapsed(terminal.createdAt, terminal.finishedAt);
    if (wait !== null) queueWaitMs.add(wait);
    if (execution !== null) executionMs.add(execution);
    if (endToEnd !== null) endToEndMs.add(endToEnd);
  }

  if (terminal.status === "done") {
    completed.add(1);
    completionRate.add(true);
  } else {
    failed.add(1);
    completionRate.add(false);
  }
}

// --- 요약 출력 ---

function formatValue(value) {
  if (typeof value !== "number") return String(value);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/**
 * 원격 jslib를 가져오지 않기 위해 요약을 직접 그린다. 부하테스트 스크립트가 실행할 때마다
 * 외부 코드를 내려받으면 공급망과 오프라인 실행이 모두 문제가 된다.
 */
function renderTextSummary(data) {
  const lines = [];
  lines.push("");
  lines.push(`시나리오: ${CONFIG.scenario} / 환경: ${CONFIG.target.environment} / 대상: ${CONFIG.target.baseUrl}`);
  lines.push(`실행 태그: ${CONFIG.runTag}`);
  lines.push("");

  const names = Object.keys(data.metrics)
    .filter((name) => name.startsWith("analysis_") || name === "dropped_iterations")
    .sort();
  for (const name of names) {
    const values = data.metrics[name].values ?? {};
    const parts = Object.keys(values)
      .filter((key) => key !== "count" || values.count !== undefined)
      .map((key) => `${key}=${formatValue(values[key])}`);
    lines.push(`  ${name}: ${parts.join(" ")}`);
  }

  lines.push("");
  lines.push("이 수치 한 번으로 서버 용량 기준선을 정하지 않는다. 같은 설정으로 최소 3회 반복한 뒤");
  lines.push("`npm run load:aggregate`로 집계한 결과만 기준선 후보가 된다.");
  lines.push("");
  return lines.join("\n");
}

export function handleSummary(data) {
  const output = {
    stdout: renderTextSummary(data),
  };

  const summaryPath = (__ENV.LOADTEST_SUMMARY_PATH || "").trim();
  if (summaryPath) {
    output[summaryPath] = JSON.stringify(
      { config: describeConfig(CONFIG), summary: data },
      null,
      2,
    );
  }

  return output;
}
