# 분석 큐 적체·처리 정지

대상 알람:

- `[CRITICAL][prod] 분석 큐 가득 참`
- `[WARNING][prod] 분석 큐 용량 80% 지속`
- `[WARNING][prod] 분석 큐 최장 대기 5분 지속`
- `[CRITICAL][prod] 분석 큐 처리 정지 10분`
- `[WARNING][prod] 분석 실행기 슬롯 누수 징후`
- `[WARNING][prod] 분석 부가 작업 시간 초과`
- `[WARNING][prod] Langfuse 전송 지연 반복`
- `[WARNING][prod] 분석 작업 실패 10분 3건`

## 1. 먼저 네 신호를 같이 본다

CloudWatch `app-production` 대시보드에서 알람 전후 30분을 연다.

1. 분당 `requested`와 `completed` — 들어오는 속도보다 끝나는 속도가 낮은가
2. `queued`, `running`, `oldest age` — 적체가 일시적이 아니라 계속 커지는가
3. `runnerActive / runnerConcurrency` — runner 슬롯이 실제로 차 있는가
4. `gateActive / gateQueued`, `Llm429Count` — Gemini 앞에서 막혔는가

한 시점의 queue depth만으로 증설하지 않는다. depth와 oldest age가 함께 오르고 그 상태가
지속되는지 확인한다.

## 2. 원인 판별

| 관측 | 가능성이 큰 원인 | 다음 확인 |
|---|---|---|
| queued > 0, runnerActive = 0 | runner 시작/claim 실패 | `analysis.runner.startup_failed`, `analysis.runner.claim_failed`, DB 오류 |
| runnerActive = runnerConcurrency, queueRunning = 0, queued 증가 | 슬롯 누수 — 끝나지 않는 실행이 슬롯을 전부 잡고 있다(아래 3.1절) | `analysis.runner.stalled`, `analysis.job.post_commit_timeout`, `analysis.langfuse.flush_timeout`, `analysis.runner.slot_reclaimed` |
| runnerActive > queueRunning 이 10분 넘게 유지 | 슬롯 일부 누수 — 용량이 줄어든 채 돌고 있다 | `analysis.runner.slot_leaked`와 위 이벤트. `analysis.queue.completed`는 있는데 `analysis.job.completed`가 없는 job |
| runner 사용률 100%, gateQueued ≈ 0 | job 자체가 오래 걸림 | 입력 크기, `executionMs`, 메모리·CPU |
| gateQueued 증가, 429 증가 | Gemini 동시성/쿼터 병목 | dependency 429·retry·timeout, Vertex/Gemini 상태 |
| snapshot이 끊김 | 앱/DB 또는 관측 경로 문제 | 앱 로그 유입, `analysis.queue.snapshot_failed`, RDS 알람 |
| failed 급증 | 코드·입력·provider 실패 | `analysis.queue.failed`의 `errorClass`(아래 3절 표) → 같은 `requestId`의 `analysis.*.failed` |

## 3. Logs Insights 확인

```text
fields @timestamp, event, analysisJobKind, queueReason,
       queueWaitMs, executionMs, endToEndMs
| filter event like /^analysis\.queue\./
| sort @timestamp desc
| limit 200
```

```text
filter event in ["analysis.runner.startup_failed", "analysis.runner.claim_failed",
                 "analysis.queue.snapshot_failed"]
| fields @timestamp, event, errorType, errorMessage, dependency
| sort @timestamp desc
```

최종 실패는 원인 갈래부터 센다(SCRUM-765). 원문 오류는 같은 `requestId`(`job:<id>`)의
`analysis.*.failed` 줄의 `errorMessage`에 있다. 지나간 구간은 CloudShell 에서
`bash scripts/audit/llm-observation/report.sh <시작> <끝>`(KST 날짜)의 ⑧이 같은 쿼리를 돌린다.

```text
filter event = "analysis.queue.failed"
| stats count(*) as jobs by analysisJobKind, errorClass
| sort jobs desc
```

| `errorClass` | 뜻 | 먼저 볼 곳 |
|---|---|---|
| `access_denied` | 401·403 — 재시도로 안 풀린다 | LiteLLM Runbook, 직행 키·조직 정책 |
| `rate_limited` | 429 | `Llm429Count`, 아래 4절(동시성 올리지 않기) |
| `provider_5xx` · `timeout` · `network` | provider 장애·프록시 연결 실패 | `/app/prod/litellm` 같은 시각, 폴백 그룹 설정 |
| `provider_4xx` | 요청 형식 거절(입력 크기 등) | `providerErrorMessage` |
| `json_parse` · `schema` · `max_tokens` | 응답은 왔는데 못 읽음 — 코드·프롬프트 쪽 | 같은 세션 run.json(호스트 안에서만), 고치면 `eval:gate` |
| `input_missing` | 업로드·자료가 사라짐 | 저장소 보관 기간, 자료 삭제 시각 |
| `server_restart` | 재시작 recovery가 시도 상한에서 끝냄 | 배포·재시작 시각 |
| `other` | 위에 안 걸림 | `analysis.*.failed`의 `errorType` |

### 3.1 슬롯 누수 (2026-10-13 장애)

runner는 job의 실행 promise가 끝나야 슬롯을 돌려준다. 결과를 DB에 저장한 뒤의 부가
작업(run 로그 마감·그림 준비·지표 기록) 중 하나가 끝나지 않으면 DB에는 `running`이 없는데
슬롯은 계속 잡혀 있다. 2026-10-13에는 이 상태가 슬롯 두 개에 차례로 생겼다(10-12 18:11,
22:19 UTC). 첫 슬롯을 잃은 뒤 4시간은 절반 용량으로 돌았고, 둘째를 잃은 뒤 3시간 동안
claim이 멈춰 대기열이 상한에 닿았으며 업로드 약 930건이 503으로 거절됐다.

멈춘 단계는 run 로그 마감 안의 **Langfuse 전송**(`flushLangfuse`)으로 좁혀졌다. 두 job 모두
run.json은 결과 저장 직후에 기록돼 있었고, 한 건은 그림이 0장이라 그림 준비가 돌지 않았으며
다른 한 건은 그림 준비가 끝까지 완료 기록을 남겼다. 두 시각 모두 서버의 외부 연결이
흔들렸다(같은 시각 옆 슬롯의 마감이 6.6초, OCR `fetch failed`, DB 연결 시간 초과). 남은 불확실성은
둘이다. 그 뒤 단계인 지표 기록을 로그만으로 완전히 배제하지는 못했고, SDK에 요청 5초 제한과
재시도 3회가 있는데도 전송이 왜 돌아오지 않았는지는 재현하지 못했다.

지금은 세 겹으로 막는다.

- Langfuse 전송은 분석 슬롯과 동기 라우트 완료 경로에서 기다리지 않는다. SDK 자동 flush와
  완료 flush를 하나의 전송 루프로 모은다. 요청(본문 수신 포함)은 5초 제한, 일시적 실패는
  0.5초 뒤 한 번만 재시도한다. 401은 재시도하지 않고 긴 Retry-After도 무시하지 않는다.
  전처리·대기 이벤트는 최대 200개, 대기열은 2MiB, 이벤트는 64KiB로 제한한다. 초과 이벤트와
  최종 실패한 배치는 버리고 구조화 로그를 남긴다. CLI·정상 종료만 `LANGFUSE_FLUSH_TIMEOUT_MS`
  (기본 15초) 안에 큐를 비운다. 종료 시 새 관측 이벤트는 받지 않으며 강제 종료에서는 유실될 수 있다. Node가 컨테이너 PID 1로
  실행되며 운영 compose의 종료 유예는 30초다. SDK 3.38.20을 고정했고 업그레이드 시 자동 flush·큐·종료 회귀를 확인한다.
- 결과 저장 뒤 부가 작업은 `ANALYSIS_POST_COMMIT_TIMEOUT_MS`(기본 5분)를 넘기면
  `analysis.job.post_commit_timeout`을 남기고 슬롯을 돌려준다. `operation`의 뒷부분이 멈춘
  단계다: `run_log`(run.json·Langfuse flush) · `figure_prep`(그림 크롭·OCR·라벨) ·
  `product_metric`(지표 기록).
- 어느 단계든 job이 `ANALYSIS_JOB_SLOT_TIMEOUT_MS`(기본 20분)를 넘기면 runner가 슬롯을
  회수하고(`analysis.runner.slot_reclaimed`) job을 `errorClass=timeout`으로 닫는다. 멈췄던
  실행이 뒤늦게 끝나도 claim token 조건에 걸려 결과는 저장되지 않는다.

셋 다 멈춘 promise를 취소하지는 못한다. 회수가 반복되면 멈춘 실행이 메모리에 쌓이므로
원인을 찾을 때까지의 완충일 뿐이다. `slot_reclaimed`가 반복되거나 실제 누수·정지가
지속되면 증거를 보존한 뒤 앱을 재시작하고 원인 단계를 본다.

알람은 세 갈래로 나눈다. 슬롯 알람은 `slot_reclaimed`·`slot_leaked`·`stalled`만,
부가 작업 알람은 `post_commit_timeout`만 센다. `flush_timeout`·`export_failed`·`events_dropped`는 별도 Langfuse 알람으로
최근 5분 구간 3개 중 2개 이상에서 발생할 때 알린다. 2026-10-13 오후의 반복 알람은
전송 타임아웃 8건이 전부였고, 추적한 job은 그 직후 완료됐으며 대기열과 슬롯도 정상으로
돌아왔다. 전송 타임아웃만으로 누수라고 판단하거나 앱을 재시작하지 않는다. 같은
`requestId`의 완료 로그와 snapshot을 확인하고, 전송 경로·SDK의 실패 원인을 조사한다. `analysis.langfuse.request_completed`·`request_failed`·
`request_retry`·`export_completed`·`export_failed`는 `operation`의 전송 배치 ID로 연결한다.
HTTP 상태·요청 시간·시도 번호·최종 실패를 기록하며 인증 키·본문·사용자 원문은 남기지 않는다.

상한이 뚫려 슬롯이 계속 잡혀 있으면 runner가 알린다. 60초 snapshot이
`ANALYSIS_RUNNER_STALL_ALERT_MS`(기본 10분) 동안 연속으로 `runnerActive > queueRunning`이고
그만큼 오래 잡힌 슬롯이 있으면 `analysis.runner.slot_leaked`를, 슬롯이 전부 그렇고 대기까지
있으면 `analysis.runner.stalled`를 snapshot마다 남긴다. `operation`에 슬롯을 잡은 job id와
잡은 시간이 들어 있다.

조사할 때 `console.*` 출력은 CloudWatch에 없다(구조화 로그 파일만 전송한다). 단계를 가르는
근거는 호스트에만 있으므로 **재시작하기 전에** `/data/logs/runs/<run>/run.json`의 기록 시각과
`docker compose logs app`을 먼저 떠 둔다.

```text
filter event in ["analysis.runner.stalled", "analysis.runner.slot_leaked",
                 "analysis.runner.slot_reclaimed", "analysis.job.post_commit_timeout",
                 "analysis.langfuse.flush_timeout", "analysis.runner.abandon_failed"]
| fields @timestamp, event, requestId, operation, durationMs,
         runnerActive, runnerConcurrency, queueQueued, queueRunning
| sort @timestamp desc
```

결과를 저장하고도 완료 로그가 없는 job(슬롯을 잡고 멈춘 후보)은 이렇게 찾는다.

```text
filter event in ["analysis.queue.completed", "analysis.job.completed", "analysis.grade.completed"]
| stats count(*) as lines, min(@timestamp) as committedAt by requestId
| filter lines = 1
| sort committedAt desc
```

## 4. 즉시 완화

- queue full이 반복되고 서버·DB·provider 오류도 동반되면 `ANALYSIS_ENABLED=false`로 신규
  admission을 잠시 멈춘다. 이미 queued/running인 job은 runner가 계속 처리한다.
- runner가 0으로 멈췄고 DB는 정상이면 앱 컨테이너를 한 번 재시작한다. startup recovery가
  running claim을 fencing한 뒤 재큐잉한다.
- `analysis.runner.stalled`·`slot_leaked`가 찍히는데 회수(`slot_reclaimed`)를 기다릴 수 없으면
  역시 앱 컨테이너를 재시작한다. 슬롯은 프로세스 메모리 상태라 재시작하면 모두 비워진다.
- `gateQueued`나 429가 원인이면 `ANALYSIS_MAX_CONCURRENCY`를 즉시 올리지 않는다. 쿼터와
  재시도 상태를 먼저 확인한다. 동시성을 올리면 실패 폭만 커질 수 있다.
- 적체 중 `ANALYSIS_JOB_BACKLOG_MAX`를 올리지 않는다. 이는 처리량을 늘리지 않고 대기·S3
  임시 입력만 늘린다.
- `ANALYSIS_JOB_CONCURRENCY` 증가는 반복 k6 결과와 메모리 여유가 확인된 경우에만 한다.

킬스위치 절차는 operations.md의 AI 요청 보호와 킬스위치를 따른다.

## 5. 정상화 판정

- 15분 동안 queue full 신규 발생 없음
- `queued`와 `oldest age`가 연속 감소해 0으로 복귀
- `completed`가 다시 발생하고 failed 비율이 평소 범위
- runner/gate/429 원인 지표가 정상화

정상화 뒤 알람 임계값을 즉흥적으로 바꾸지 않는다. incident 시각, 유입·처리량, queue wait,
서버·RDS·Gemini 지표를 남겨 다음 k6 반복 측정과 비교한다.

반복 측정 절차와 시나리오는 부하테스트 Runbook에 있다. 이번 incident의
관측값은 기준선 결과 템플릿의 CloudWatch 대조 표와 같은
항목으로 남겨 두면 다음 측정에서 그대로 비교할 수 있다.

## 6. 영속 주제 채점 (SCRUM-561)

일반 `/study` 채점은 구조화와 같은 `analysis_jobs` 원장과 claim token을 사용한다. 차이는
회차(`grading_sessions`) 아래에 주제·답안 버전별 제출(`grading_submissions`)이 있고,
텍스트 제출은 답안 행과 job 행을 한 트랜잭션으로 만든다는 점이다. 사진은 서버 저장소에
한 번 보관하고 회차의 모든 주제 job이 같은 key를 참조한다.

- 재전송: `(session, topic, answer_version)`과 `submissionId`가 같고 입력 hash도 같으면
  기존 job을 반환한다. 이 경로는 일일 quota를 다시 차감하지 않는다. 같은 키의 다른 입력은
  `409 grading_idempotency_conflict`; 수정 답안은 새 `answer_version`이어야 한다.
- 실패: provider 전송 재시도 3회가 자동 budget의 전부다. 그 뒤 주제는 terminal failed이며
  자동 반복하지 않는다. 사용자가 `실패 주제만 다시 채점`을 눌렀을 때만 같은 입력을 다시
  queue에 넣고 quota를 1회 차감한다. retry 응답 유실 재전송은 이미 queued인 job을 재사용한다.
- 저장: AI 결과를 claim token 조건으로 `analysis_jobs.result_json`에 먼저 staging한다. 이어지는
  제출 결과/최종 review 저장이 실패하면 staged 결과를 둔 채 backoff하여 저장만 재시도한다.
  재시작 recovery도 staged grade는 provider를 다시 부르지 않는다.
- 확정: 최종 제출 표시가 있고 모든 기대 주제의 최신 버전이 성공했을 때만 서버가 총점,
  `review_sessions`, topic/point 결과, L2 hint/attempt를 한 트랜잭션으로 저장한다. grading session
  id가 review idempotency key라 중복 finalizer도 회차를 늘리지 않는다. 실패/미채점 주제는 0점
  회차나 통계로 확정되지 않는다.
- 복구: `/study?material=…&gradingSession=…`에서 DB 회차와 job 상태를 다시 읽는다. 일시 polling
  오류는 failed/0점으로 바꾸지 않으며 UI는 연결 재확인을 제공한다. 성공 주제는 유지되고
  terminal failed 주제만 명시 재시도할 수 있다.
- 보관: 사진 답안은 terminal job이 없고 마지막 활동 후 7일이 지나면 startup cleanup에서
  DB 참조를 먼저 끊고 저장소 객체를 삭제한다. 이 기간은 실패 재시도/복구 창과 같다.

용량 노브는 `GRADE_JOB_BACKLOG_MAX`(기본 100), `GRADE_USER_ACTIVE_MAX`(기본 16)다. 구조화
backlog/singleton과 분리되어 채점 여러 주제가 구조화 입장을 막지 않는다. runner는 free slot마다
structure 계열과 grade를 교대로 우선 claim하고, 선호 queue가 비면 반대 queue에 slot을 빌려준다.
provider 호출은 종류와 무관하게 `ANALYSIS_MAX_CONCURRENCY` gate를 공유한다.

임대와 종료 처리(무중단 배포 1·2단계, 2026-11-17, 상태 문서 `docs/design/zero-downtime-deploy-status.md`):

- 임대: claim 때 `lease_until = 지금 + ANALYSIS_JOB_LEASE_MS`(기본 60초)를 적고, 실행기는 1/3 마다(20초) 자기
  job 의 임대를 늘린다. 각 실행기는 1/2 마다(30초) 임대가 지났거나 없는 running 행을 되돌린다(`analysis.jobs.lease_expired`).
  시도를 다 쓴 행은 `server_restart`로 실패하며 `error_detail`이 `[lease]`로 시작한다.
- 기동 복구: running 전부가 아니라 같은 자리(`ANALYSIS_RUNNER_SLOT`, compose 가 `app`으로 줌)로 claim 한 행과 임대가
  지난 행만 되돌린다. 다른 자리에서 살아 있는 실행기의 job 은 건드리지 않는다. `claimed_by`는 `<자리>/<uuid>`다.
- 서버 전체 상한: 실행기는 임대가 살아 있는 running 행이 `ANALYSIS_JOB_CONCURRENCY` 이상이면 claim 하지 않는다. 두 앱이
  겹쳐도 분석 작업 합계가 이 수를 넘지 않는다(잠금 없이 세므로 동시에 claim 하는 프로세스 수만큼 잠깐 넘을 수 있다).
- 종료: SIGTERM 을 받으면 새 claim 을 멈추고 `ANALYSIS_SHUTDOWN_DRAIN_MS`(기본 10초) 동안 기다린 뒤 남은 job 을 시도 횟수를
  되돌려 반납한다(`analysis.queue.handed_back`). 기다리는 동안에도 임대는 늘린다. 종료가 30초 유예를 넘겨 강제 종료되면
  반납하지 못한 job 은 다음 기동(같은 자리) 또는 임대 만료 정리가 되돌린다.
- 프로세스가 죽지 않고 멈추면(이벤트 루프 막힘) 임대가 끝난 뒤(최대 60초) 다른 프로세스가 넘겨받는다. 늦게 깨어난 옛
  실행기의 쓰기는 claim 토큰으로 버려진다.

배포는 아직 옛 앱을 먼저 내리는 방식이다(`remote-deploy.sh` `--force-recreate`). 새 앱을 먼저 띄우는 전환은 3단계에서 한다.
