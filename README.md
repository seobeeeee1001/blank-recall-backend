# 백지 복습 백엔드

「백지 복습」은 사용자가 올린 공부 자료(사진, PDF, 글)를 AI가 외울 항목으로 정리하고, 사용자가 빈 화면에 떠올려 쓴 답을 AI가 채점하는 학습 서비스입니다. 같은 인증과 데이터베이스 위에서 한국사능력검정시험 기출 학습 제품(코드 안 이름 `kichul`, 이하 한능검)도 함께 운영합니다.
이 레포는 운영 중인 이 서비스의 백엔드 코드에서 핵심 파일 70개를 골라 옮긴 발췌본입니다.

## 이 레포를 읽는 법

- 이 레포는 빌드되지 않습니다. 원본 저장소에서 일부 파일만 옮겼기 때문에 import 대상 중 상당수가 이 레포에 없습니다. 실행하는 레포가 아니라 읽는 레포입니다.
- 다음 것들은 넣지 않았습니다.

  | 뺀 것 | 이유 |
  | --- | --- |
  | AI 프롬프트와 평가 자료 | 서비스 품질을 정하는 자산이고, 이 레포가 보여 주려는 구조와는 관계가 적습니다. 프롬프트가 든 모듈은 넣지 않았고, 그 모듈을 부르는 자리에는 넣지 않았다는 주석을 남겼습니다(예: [lib/analysis/recallHintService.ts](lib/analysis/recallHintService.ts)). |
  | 학습 콘텐츠 | 기출 문항과 해설 같은 콘텐츠는 저작권과 사업 자산에 속합니다. |
  | 화면 코드 | 페이지와 컴포넌트는 백엔드 범위 밖입니다. |
  | 번호 마이그레이션 SQL (`db/migrations/*.sql`) | 분량이 많아 최종 스키마를 아래 [핵심 테이블](#핵심-테이블) 그림으로 대신합니다. 마이그레이션 실행기 [lib/db/migrate.ts](lib/db/migrate.ts)는 들어 있습니다. |
  | git 이력 | 커밋에 운영 식별자와 내부 기록이 섞여 있어 옮기지 않았습니다. |

- AWS 계정 번호, 도메인, 인스턴스 ID, 설정 경로, AWS 자원 이름, 서버 설치 경로, 사업 식별자는 가짜 값으로 바꿨습니다(예: `123456789012`, `example.com`, `/app/prod/…`, `/srv/app`). 값만 바꿨고 구조는 원본과 같습니다.
- 큰 파일은 일부만 남겼습니다. 그런 파일은 맨 위에 「이 파일은 원본 N줄 중 일부를 발췌한 것입니다」 주석이 있고, 뺀 자리마다 `[발췌] 생략: …` 주석이 있습니다. 남긴 부분은 원본과 같습니다.
- 경로를 옮긴 파일은 두 가지입니다.
  - 원본의 설계 문서 폴더는 이 레포의 [docs/design/](docs/design/)에 있습니다. 코드 주석 안의 그 폴더 경로도 `docs/design/`으로 바꿔 적었습니다.
  - 원본 `.github/workflows/deploy.yml`은 이 레포의 [infra/github-actions/deploy.yml](infra/github-actions/deploy.yml)에 있습니다. 공개 레포에서 워크플로가 실제로 실행되지 않게 하려고 옮겼습니다.

## 전체 구성

운영 환경은 EC2 한 대 위의 Docker Compose(Caddy, app, LiteLLM 프록시)와 같은 서버의 Airflow, 관리형 RDS PostgreSQL, S3로 이루어집니다. API 라우트와 분석 작업 실행기는 같은 Node.js 프로세스 안에서 돕니다. 실선은 요청과 데이터의 경로이고, 점선은 관측과 알림입니다.

```mermaid
flowchart TB
    WEB["웹 브라우저"]
    SHELL["iOS·Android 앱<br/>웹뷰 셸"]

    subgraph HOST["EC2 한 대 · Docker Compose"]
        CADDY["Caddy<br/>TLS 종료 · 80과 443만 공개"]
        subgraph APPC["app 컨테이너"]
            subgraph NODEP["Node.js 프로세스 하나 (next start)"]
                API["API 라우트<br/>app/api/**"]
                RUNNER["분석 작업 실행기<br/>AnalysisJobRunner"]
                PAYREC["결제 복구 실행기<br/>60초마다"]
            end
            CLI["운영 명령<br/>npm run push:dispatch 등"]
        end
        LITELLM["LiteLLM 프록시 사이드카<br/>litellm:4000"]
        AIRFLOW["Airflow 스케줄러"]
        CWA["CloudWatch Agent"]
    end

    RDS[("RDS PostgreSQL")]
    S3[("S3<br/>업로드 원본 · run 로그")]
    MODEL["모델 제공자 API"]
    PUSH["APNs · FCM"]
    TOSS["결제 대행사<br/>Toss Payments"]
    CW["CloudWatch Logs · 알람"]
    SNS["SNS 운영 알림"]
    R53["Route 53 Health Check"]

    WEB -->|"HTTPS"| CADDY
    SHELL -->|"HTTPS"| CADDY
    CADDY -->|"reverse_proxy app:3000<br/>X-Request-Id 부여"| API
    API -->|"접수 트랜잭션 커밋 뒤<br/>202와 jobId 응답"| RDS
    API -->|"업로드 원본 PUT"| S3
    API -.->|"kickAnalysisRunner()"| RUNNER
    RUNNER -->|"SELECT … FOR UPDATE SKIP LOCKED<br/>임대 연장 · 완료 커밋"| RDS
    RUNNER -->|"입력 GET · run 로그 PUT"| S3
    RUNNER -->|"HTTP · 동시 호출 상한 기본 8"| LITELLM
    LITELLM -->|"HTTPS"| MODEL
    RUNNER -->|"구조화 완료 알림"| PUSH
    AIRFLOW -->|"docker exec<br/>push_dispatch 매시 정각"| CLI
    CLI -->|"발송 원장 · 보존 정리"| RDS
    CLI -->|"복습 리마인더"| PUSH
    API -->|"결제 승인 요청"| TOSS
    TOSS -->|"웹훅 POST"| CADDY
    PAYREC -->|"결제 상태 조회"| TOSS
    PAYREC -->|"미확정 주문 SKIP LOCKED 선점"| RDS
    CWA -.->|"app.jsonl · Caddy 접근 로그<br/>Airflow alerts.jsonl"| CW
    LITELLM -.->|"awslogs 드라이버"| CW
    CW -.->|"알람"| SNS
    R53 -.->|"GET /api/health/ready"| CADDY
```

- 서버는 EC2 한 대이고, DB는 관리형 RDS로 서버 밖에 둡니다. 앱은 `DATABASE_URL`로 접속하고, 이 값이 없으면 운영 준비 확인([lib/health.ts](lib/health.ts))이 실패합니다.
- LiteLLM 프록시에는 프록시가 쓰는 키만 추린 `.env.litellm`을 줍니다. DB와 세션 비밀은 서드파티 이미지에 넘기지 않습니다([docker-compose.yml](docker-compose.yml), [scripts/deploy/remote-deploy.sh](scripts/deploy/remote-deploy.sh)).
- Airflow는 시크릿을 받지 않고 app 컨테이너의 운영 명령을 호출합니다.
- 그림에서 OAuth 제공자(카카오, Apple, Google)와 분석 이벤트 수집 서비스는 생략했습니다.

## 업로드 분석: 요청을 접수만 하고 뒤에서 처리

업로드 요청은 검증, 접수 상한 확인, 원본 저장, 작업 행 생성까지만 하고 `202`와 `jobId`를 돌려줍니다. 분석은 같은 프로세스의 실행기가 DB에서 작업을 선점해 처리하고, 클라이언트는 2초마다 상태를 묻습니다. 이 구조 전에는 요청 하나가 30~60초 동안 응답을 붙잡고 있어서, 새로고침이나 네트워크 끊김이 생기면 결과를 받을 길이 없었습니다.

```mermaid
sequenceDiagram
    autonumber
    participant C as 클라이언트
    participant API as Next.js API 라우트
    participant DB as PostgreSQL
    participant S3 as S3
    participant R as 작업 실행기
    participant L as LiteLLM 프록시
    participant P as APNs·FCM

    C->>API: POST /api/structure (파일, materialId)
    Note over API: AI 전송 동의(없으면 428)와 회원 여부 확인
    API->>DB: getAnalysisJobForUser(jobId = materialId)
    opt 같은 id의 작업이 있고 실패 상태가 아님
        API-->>C: 202 기존 jobId (같은 요청은 같은 작업)
    end
    API->>DB: preflightAnalysisJobAdmission<br/>진행 중 작업, 하루 크레딧, 대기열 상한
    opt 상한에 걸림
        API-->>C: 409 analysis_busy 또는 429 크레딧 소진 또는 503 analysis_queue_full
    end
    API->>S3: storeJobInputs, 요청마다 다른 키로 원본 PUT
    API->>DB: createAnalysisJob 트랜잭션<br/>analysis_queue_control FOR UPDATE<br/>같은 검사 반복 뒤 INSERT analysis_jobs (queued)
    API-->>C: 202 jobId, status queued
    API-)R: kickAnalysisRunner()
    R->>DB: claimNextAnalysisJob<br/>FOR UPDATE SKIP LOCKED, running, 새 claim_token, lease_until 60초
    par 임대 유지
        R->>DB: 20초마다 renewAnalysisJobLeases
    and 분석
        R->>S3: readJobInput
        R->>L: 구조화 호출 (gate.ts 세마포어, 호출 타임아웃)
        R->>DB: savePartialTopics 진행 미리보기 (claim_token 조건)
    end
    loop 2초마다
        C->>API: GET /api/jobs/jobId
        API-->>C: queued면 position, running이면 partial, done이면 result
    end
    R->>DB: completeAnalysisJob 한 트랜잭션<br/>job 행 FOR UPDATE (claim_token 일치)<br/>INSERT materials 와 status done
    R-)P: notifyStructureDone (최근 10초 안에 조회한 화면이 있으면 생략)
    R->>S3: 커밋 뒤 부가 작업 (run 로그, 원본 보관, 5분 상한)
```

작업 상태는 `queued`, `running`, `done`, `failed` 네 가지입니다. 실행기가 쓰는 완료, 실패, 반납, 미리보기 UPDATE는 `WHERE status = 'running' AND claim_token = ?` 조건을 갖고, 회수(`recoverAnalysisJobs`)는 행을 `FOR UPDATE`로 잠근 뒤 `claim_token`을 `NULL`로 비웁니다. 그래서 선점을 잃은 실행기가 늦게 쓴 결과는 반영되지 않습니다.

```mermaid
stateDiagram-v2
    [*] --> queued : 접수 createAnalysisJob
    queued --> running : 선점 SKIP LOCKED, 새 claim_token
    note left of running : 20초마다 lease_until 연장
    running --> done : claim_token 일치 커밋
    running --> failed : 오류, 20분 초과, 시도 소진
    running --> queued : 임대 만료, 종료 반납, 채점 재커밋
    failed --> queued : 재제출 또는 재시도로 되살림
    done --> queued : 결과를 비운 재구조화 재요청
    done --> [*] : 90일 뒤 purgeFinishedJobs
    failed --> [*] : 90일 뒤 purgeFinishedJobs
```

선점할 때 `attempts`가 1 늘고, 완료는 `completeAnalysisJob`(구조화)이나 `commitStagedGradeJob`(채점)이 커밋합니다. 실패는 모델이나 입력 오류, 슬롯 20분 초과(`abandonClaimedAnalysisJob`), 시도 2회를 다 쓴 작업의 회수에서 생깁니다. 실패한 작업은 같은 id로 다시 제출하거나 채점 재시도를 요청하면 `createAnalysisJob`이 같은 행을 `queued`로 되살립니다. 7일 뒤 결과를 비운(`clearExpiredJobResults`) 재구조화 작업도 같은 id로 다시 요청하면 `done`에서 `queued`로 되살립니다. `running`에서 `queued`로 되돌아가는 길은 네 가지이고, 시도 횟수를 다루는 방식이 다릅니다.

| 되돌리는 경우 | 함수 | 시도 횟수 |
| --- | --- | --- |
| 다른 실행기의 임대가 지남 | `recoverAnalysisJobs(now, null)`, 실행기마다 30초 간격 | 2회 미만이면 되돌리고, 다 썼으면 `server_restart`로 실패 처리합니다. 결과를 이미 저장한 채점 작업은 예외로 되돌립니다. |
| 같은 자리의 이전 프로세스가 남긴 작업 | 기동할 때 `recoverAnalysisJobs(now, "app/")` | 위와 같습니다. 자리 이름은 compose의 `ANALYSIS_RUNNER_SLOT`입니다. |
| 종료 신호를 받아 반납 | `handBackAnalysisJob` | 이번 선점으로 올린 1회를 되돌리고, `available_at`을 유지해 대기열 순서를 지킵니다. |
| 채점 결과를 저장한 뒤 커밋 실패 | `requeueStagedAnalysisJob` | 2초부터 30초까지 지수로 늘려 기다린 뒤 모델 호출 없이 커밋만 다시 합니다. |

관련 파일

- [app/api/structure/route.ts](app/api/structure/route.ts): 업로드 접수, 멱등 처리, 요청별 S3 키
- [app/api/jobs/[id]/route.ts](app/api/jobs/%5Bid%5D/route.ts): 진행 조회
- [lib/analysis/jobs.ts](lib/analysis/jobs.ts): 접수 트랜잭션, 선점, 임대, 회수, 완료와 실패
- [lib/analysis/jobRunner.ts](lib/analysis/jobRunner.ts): 실행기, 슬롯 감시, 종료 반납, 기동 복구
- [lib/analysis/gate.ts](lib/analysis/gate.ts): 모델 호출 동시 실행 상한
- [lib/push/structureDone.ts](lib/push/structureDone.ts): 구조화 완료 알림
- [docs/runbooks/analysis-queue.md](docs/runbooks/analysis-queue.md): 대기열 운영 런북
- [tests/analysis-job-lease.test.ts](tests/analysis-job-lease.test.ts), [tests/analysis-jobs-postgres.test.ts](tests/analysis-jobs-postgres.test.ts), [tests/analysis-runner-slot-leak.test.ts](tests/analysis-runner-slot-leak.test.ts)

## 채점: 답안 접수와 회차 확정

채점은 대주제 하나마다 작업 하나입니다. 답안 행과 작업 행을 같은 트랜잭션에서 만들고, 마지막 주제의 채점이 커밋되는 트랜잭션 안에서 복습 회차를 한 번만 확정합니다.

```mermaid
sequenceDiagram
    autonumber
    participant C as 클라이언트
    participant API as Next.js API 라우트
    participant DB as PostgreSQL
    participant R as 작업 실행기
    participant L as LiteLLM 프록시

    C->>API: POST /api/grading/submissions<br/>sessionId, submissionId, answerVersion, final
    API->>DB: BEGIN, analysis_queue_control FOR UPDATE, grading_sessions FOR UPDATE
    opt 회차가 아직 없음
        API->>DB: materials FOR UPDATE로 content_revision 확인<br/>INSERT grading_sessions ON CONFLICT (id) DO NOTHING 뒤 다시 FOR UPDATE
    end
    Note over API,DB: immutable_hash가 다르면 409. 같은 (session_id, topic_id, answer_version) 행은 input_hash가 같을 때만 재사용
    API->>DB: INSERT analysis_jobs (id = grade:submissionId)<br/>INSERT grading_submissions, COMMIT
    API-->>C: 202 jobId
    API-)R: kickAnalysisRunner()
    R->>DB: claimNextAnalysisJob (구조화와 채점을 번갈아 선점)
    R->>L: 채점 호출 (빈 답안과 단어 선택은 모델 없이 판정)
    R->>DB: stageAnalysisJobResult, result_json을 먼저 저장
    R->>DB: commitStagedGradeJob 트랜잭션<br/>job FOR UPDATE, grading_submissions 결과 기록, grading_sessions FOR UPDATE
    opt final_requested이고 expected 주제의 결과가 모두 있음
        R->>DB: finalizeLockedSession<br/>status finalizing, saveReviewSession(idempotencyKey = 회차 id)<br/>review_save_requests 잠금, INSERT review_sessions, status completed
    end
    R->>DB: analysis_jobs status done, COMMIT
    opt 커밋 실패
        R->>DB: requeueStagedAnalysisJob, 대기 뒤 모델 호출 없이 커밋만 다시
    end
    C->>API: POST /api/grading/sessions/id/finish (여기까지 채점)
    API->>DB: grading_sessions FOR UPDATE<br/>expected_topic_ids를 낸 주제로 줄이고 final_requested 1<br/>이미 다 끝났으면 이 트랜잭션에서 확정
    C->>API: POST /api/grading/submissions/id/retry, Idempotency-Key 헤더
    API->>DB: grading_retry_requests에 키 기록<br/>같은 키는 같은 job 반환, failed job은 되살림
    C->>API: GET /api/grading/sessions/id (진행 조회)
```

- 회차가 한 번만 확정되는 근거는 세 가지입니다. 확정하는 모든 경로가 `grading_sessions` 행을 `FOR UPDATE`로 잡고 `status`를 다시 확인합니다. `saveReviewSession`은 `review_save_requests`의 기본 키 `(user_id, request_key)`와 요청 해시로 같은 저장을 한 번만 수행합니다. `withTransaction`을 중첩해 부르면 AsyncLocalStorage로 바깥 트랜잭션에 합류하므로([lib/db/client.ts](lib/db/client.ts)), 회차 저장과 job 완료는 함께 커밋되거나 함께 롤백됩니다.
- `FOR UPDATE`는 아직 없는 행을 잠그지 못합니다. 그래서 첫 제출이 동시에 여러 개 오면 `INSERT … ON CONFLICT DO NOTHING`으로 기본 키에 생성을 맡긴 뒤 다시 잠급니다. 테스트용 PGlite는 트랜잭션을 직렬화해 이 경합을 재현하지 못하므로, 실제 PostgreSQL에서 도는 테스트로 확인합니다.
- 채점 결과는 커밋 전에 `result_json`에 먼저 저장합니다. 그 뒤 DB 단계가 실패하거나 프로세스가 재시작되어도 모델을 다시 부르지 않습니다.

관련 파일

- [app/api/grading/submissions/route.ts](app/api/grading/submissions/route.ts): 답안 접수
- [app/api/grading/sessions/[id]/finish/route.ts](app/api/grading/sessions/%5Bid%5D/finish/route.ts): 여기까지 채점
- [app/api/grading/submissions/[id]/retry/route.ts](app/api/grading/submissions/%5Bid%5D/retry/route.ts): 실패한 주제 재시도
- [lib/analysis/gradingSessions.ts](lib/analysis/gradingSessions.ts): 접수, 결과 커밋, 회차 확정, 재시도
- [lib/db/reviewSaveRequests.ts](lib/db/reviewSaveRequests.ts): 저장 요청 원장
- [lib/db/filesystem.ts](lib/db/filesystem.ts): `saveReviewSession`, `insertAnalyzedMaterial`
- [tests/durable-grading-postgres.test.ts](tests/durable-grading-postgres.test.ts): 동시 최초 제출, 재전송, 교착 없는 확정
- [docs/testing/scrum-563-grading-session-race.md](docs/testing/scrum-563-grading-session-race.md): 회차 경합 검증 기록

## 결제 장부(한능검)

결제 대행사의 승인은 우리 DB 트랜잭션 밖에서 성공할 수 있습니다. 그래서 승인을 요청하기 전에 「승인을 요청했다」는 사실을 주문 행에 먼저 기록하고, 클라이언트 복귀, 대행사 웹훅, 주기 복구 실행기의 세 경로가 같은 함수 `finalizeKichulPaymentOrder`로 이용권을 지급합니다.

```mermaid
sequenceDiagram
    autonumber
    participant C as 클라이언트
    participant API as Next.js API 라우트
    participant DB as PostgreSQL
    participant T as Toss Payments
    participant REC as 결제 복구 실행기

    C->>API: POST /api/kichul/payments/orders
    API->>DB: createKichulPaymentOrder<br/>INSERT kichul_payment_orders (status created, 금액은 서버가 정함)
    API-->>C: orderId, amount
    C->>T: 결제창에서 결제
    T-->>C: 성공 주소로 복귀 (paymentKey, orderId, amount)
    C->>API: POST /api/kichul/payments/confirm
    API->>DB: 트랜잭션 안에서 users FOR UPDATE, 주문 FOR UPDATE<br/>confirmation_requested_at, confirmation_payment_key, reconcile_after 기록
    API->>T: confirmTossPayment (DB 트랜잭션 밖에서 호출)
    API->>DB: finalizeKichulPaymentOrder<br/>lock_timeout 1.5초, users FOR UPDATE, 주문 FOR UPDATE<br/>이미 approved면 기존 이용권 반환, 아니면 approved와 access_ends_at 기록
    API-->>C: 이용권
    par 대행사 웹훅
        T->>API: POST /api/kichul/payments/webhook (PAYMENT_STATUS_CHANGED)
        API->>T: readTossPayment로 다시 조회 (웹훅 본문은 믿지 않음)
        API->>DB: DONE이면 finalizeKichulPaymentOrder<br/>CANCELED면 revoked_at 기록과 남은 기간 정리
    and 주기 복구
        REC->>DB: 60초마다 created이면서 승인 요청 기록이 있는 주문<br/>10개 FOR UPDATE SKIP LOCKED, reconcile_after를 5분 뒤로
        REC->>T: readTossPayment
        REC->>DB: DONE이면 finalizeKichulPaymentOrder
    end
```

- 이용권 지급은 사용자 행과 주문 행을 `FOR UPDATE`로 잡은 뒤 상태를 다시 확인하고 합니다. 이미 `approved`이면 기존 결과를 돌려주므로 세 경로가 겹쳐도 한 번만 지급합니다. `payment_key`는 UNIQUE이고, 주문에 기록한 결제 키와 다른 키는 거절합니다.
- 대행사 API 호출은 사용자·이용권 트랜잭션을 연 채로 하지 않습니다. 잠금을 쥔 채 외부 응답을 기다리지 않기 위해서입니다.
- 웹훅 처리 중 조회가 실패하면 `503`과 `Retry-After: 60`을 돌려 대행사가 다시 보내게 합니다. 승인 요청 기록이 없는 주문(결제창을 닫은 주문)의 조회 404는 변경 없음으로 끝내, 같은 웹훅이 계속 재전송되지 않게 합니다.
- 환불되면 남은 이용 기간 중 쓰지 않은 부분만 빼고 뒤 이용권을 앞으로 당깁니다(`compactRemainingGrants`). 다른 대행사(PayApp) 통지도 같은 잠금 순서로 처리합니다.

관련 파일

- [lib/db/kichulPayments.ts](lib/db/kichulPayments.ts): 주문 생성, 승인 의도 선기록, 지급, 대조, 환불
- [lib/kichul/paymentRecoveryRunner.ts](lib/kichul/paymentRecoveryRunner.ts): 주기 복구 실행기
- [app/api/kichul/payments/webhook/route.ts](app/api/kichul/payments/webhook/route.ts): 웹훅 수신, 본문 크기 제한, 요청 수 제한
- [instrumentation.ts](instrumentation.ts): 부팅할 때 복구 실행기 시작
- [tests/fixtures/kichul-payment-recovery.fixture.ts](tests/fixtures/kichul-payment-recovery.fixture.ts): 승인 성공 뒤 DB 저장 장애를 주입하고 자동 조회로 이용권을 한 번만 복구하는지 확인

## 핵심 테이블

원본 `db/migrations`의 SQL을 번호 순서대로 읽어 확인한 최종 형태입니다. 시각은 SQLite 시절 관례대로 ISO 문자열(`TEXT`)로, 참거짓은 `0`과 `1`(`INTEGER`)로 저장합니다. 컬럼은 테이블마다 일부만 적었습니다.

```mermaid
erDiagram
    users {
        TEXT id PK
        TEXT display_name
        TEXT email
        TEXT signup_product
        INTEGER session_version
        TEXT created_at
    }
    materials {
        TEXT id PK
        TEXT user_id FK
        TEXT folder_id FK
        TEXT title
        TEXT curriculum_json
        TEXT base_curriculum_json
        INTEGER content_revision
        INTEGER default_level
        TEXT deleted_at
    }
    analysis_jobs {
        TEXT id PK
        TEXT user_id
        TEXT kind
        TEXT status
        TEXT result_json
        INTEGER attempts
        TEXT claim_token
        TEXT lease_until
        TEXT available_at
    }
    analysis_queue_control {
        TEXT key PK
    }
    grading_sessions {
        TEXT id PK
        TEXT user_id FK
        TEXT material_id FK
        TEXT status
        TEXT immutable_hash
        TEXT expected_topic_ids
        INTEGER final_requested
        TEXT review_session_id FK
        INTEGER content_revision
    }
    grading_submissions {
        TEXT id PK
        TEXT session_id FK
        TEXT topic_id
        INTEGER answer_version
        TEXT input_hash
        TEXT job_id FK
        TEXT result_json
        TEXT error
    }
    review_sessions {
        TEXT id PK
        TEXT material_id FK
        TEXT user_id FK
        INTEGER attempt_no
        INTEGER level
        INTEGER overall_score
        TEXT analysis_session_id
    }
    review_save_requests {
        TEXT user_id PK
        TEXT request_key PK
        TEXT request_hash
        TEXT response_json
        TEXT created_at
    }
    push_devices {
        TEXT id PK
        TEXT user_id FK
        TEXT token UK
        TEXT platform
        TEXT environment
        TEXT disabled_at
    }
    push_deliveries {
        TEXT id PK
        TEXT user_id FK
        TEXT kind
        TEXT local_date
        TEXT status
        TEXT sent_at
        TEXT opened_at
    }
    kichul_payment_orders {
        TEXT order_id PK
        TEXT user_id FK
        INTEGER amount
        TEXT status
        TEXT payment_key UK
        TEXT confirmation_requested_at
        TEXT reconcile_after
        TEXT access_ends_at
        TEXT revoked_at
    }

    users ||--o{ materials : "user_id"
    users ||--o{ analysis_jobs : "user_id, FK 없음"
    users ||--o{ grading_sessions : "user_id"
    materials ||--o{ grading_sessions : "material_id"
    materials ||--o{ review_sessions : "material_id"
    grading_sessions ||--o{ grading_submissions : "session_id"
    analysis_jobs ||--o| grading_submissions : "job_id"
    review_sessions |o--o{ grading_sessions : "review_session_id"
    grading_sessions ||--o| review_save_requests : "request_key, FK 없음"
    users ||--o{ push_devices : "user_id"
    users ||--o{ push_deliveries : "user_id"
    users |o--o{ kichul_payment_orders : "user_id, 탈퇴 시 NULL"
```

- `analysis_jobs.user_id`와 `review_save_requests`에는 외래 키를 걸지 않았습니다. 저장 요청 원장은 지워질 수 있는 게스트 행과 수명을 분리하려고 일부러 독립시켰습니다.
- `analysis_queue_control`은 `key = 'analysis'` 한 행만 있는 테이블입니다. 접수 결정을 직렬화하는 잠금 대상으로만 씁니다.
- `kichul_payment_orders.user_id`는 계정이 탈퇴하면 `NULL`이 되고, 결제 대조에 필요한 주문 이력은 남습니다.

설계상 중요한 제약은 다음과 같습니다.

| 제약 | 막는 문제 |
| --- | --- |
| `analysis_jobs_user_structure_active_unique`: `UNIQUE (user_id, COALESCE(migration_origin_user_id, ''))`, 조건 `status IN ('queued','running') AND kind IN ('structure','restructure')` | 한 사용자가 구조화 작업을 동시에 둘 이상 돌리는 것. 접수 코드의 검사를 지나친 경합도 DB가 `23505`로 거절합니다. |
| `analysis_jobs_kind_claim_fifo_idx`: `(kind, status, available_at, created_at, id)`, 조건 `status = 'queued'` | 선점 쿼리가 대기 중인 행만 인덱스 순서대로 읽게 합니다. |
| `analysis_queue_control` 한 행 `FOR UPDATE` | 대기열 상한과 하루 상한 검사가 동시 요청 사이에서 어긋나는 것 |
| `grading_submissions`: `UNIQUE (session_id, topic_id, answer_version)`, `job_id UNIQUE` | 같은 주제의 같은 답안 버전이 두 번 등록되는 것, 작업 하나가 두 답안에 연결되는 것 |
| `grading_retry_requests`: 기본 키 `id` (Idempotency-Key) | 같은 재시도 요청이 작업을 두 번 되살리는 것 |
| `review_save_requests`: 기본 키 `(user_id, request_key)`와 `request_hash` | 같은 회차 저장이 두 번 실행되는 것, 같은 키에 다른 내용이 들어오는 것(409) |
| `review_sessions`: `UNIQUE (material_id, attempt_no)` | 같은 자료에 같은 회차 번호가 둘 생기는 것 |
| `push_devices.token UNIQUE` | 한 기기 토큰이 여러 행에 남는 것. 다른 회원이 로그인하면 행이 그 회원에게 옮겨 갑니다. |
| `push_deliveries_once_a_day_idx`: `UNIQUE (user_id, kind, local_date)`, 조건 `kind <> 'structure_done'` | 하루 알림이 같은 날 두 번 나가는 것. 구조화 완료 같은 이벤트 알림은 하루 여러 번을 허용합니다. |
| `push_dispatch_leases`: 기본 키 `name`, `lease_until` | 발송 실행 두 개가 겹치는 것. 임대를 놓쳐 겹쳐도 위 UNIQUE가 중복 발송을 막습니다. |
| `kichul_payment_orders`: `payment_key UNIQUE`, `customer_key UNIQUE`, `(provider, provider_request_id)` 부분 UNIQUE | 결제 하나가 주문 둘에 연결되는 것 |
| `kichul_payment_orders_recovery`: `(reconcile_after)`, 조건 `status = 'created' AND confirmation_requested_at IS NOT NULL AND revoked_at IS NULL` | 복구 실행기가 대조할 주문만 읽게 합니다. |

## 배포와 CI

푸시 전에 로컬에서 CI와 같은 검사를 돌리고, `main`에 반영되면 GitHub Actions가 이미지를 만들어 ECR에 올린 뒤 SSM으로 서버의 배포 스크립트를 실행합니다. 서버는 빌드하지 않고 지정된 커밋 SHA 이미지만 받습니다.

```mermaid
flowchart TB
    DEV["개발자 로컬<br/>git push"]
    HOOK["pre-push 훅 · scripts/ci.sh<br/>lint, typecheck, knip, test,<br/>test:postgres, build"]
    PR["dev 브랜치 PR<br/>dev를 main으로 승격"]
    BUILD["GitHub Actions build-image 잡<br/>OIDC로 AWS 역할 사용"]
    SSMP["SSM Parameter Store<br/>/app/prod/env"]
    ECR["ECR<br/>태그 = 커밋 SHA, 변경 불가"]
    DEPLOY["GitHub Actions deploy 잡"]
    BUNDLE["S3<br/>deploy/app.tar.gz"]
    RD["EC2 remote-deploy.sh<br/>SSM Run Command로 실행"]
    LLMUP["litellm 사이드카<br/>healthy 대기"]
    RECREATE["app 컨테이너 재생성<br/>--force-recreate"]
    ENTRY["docker-entrypoint.sh<br/>마이그레이션 뒤 next start"]
    HEALTHY{"app healthy?<br/>/api/health/live"}
    CADDYUP["Caddy 기동<br/>공개 HTTPS /api/health/ready 확인"]
    KEEP["현재와 직전 이미지만 남김"]
    ROLLBACK["rollback_on_error<br/>직전 이미지로 app 재생성"]
    CONTRACT["Actions에서 API 계약 확인<br/>check-api-contract.mjs"]

    DEV --> HOOK
    HOOK -->|"종료 코드 1이면 푸시 막음<br/>3이면 경고만"| PR
    PR -->|"main push"| BUILD
    BUILD -->|"공개 빌드 값 조회"| SSMP
    BUILD -->|"linux/amd64 빌드와 push<br/>다시 pull해 아키텍처 확인"| ECR
    BUILD --> DEPLOY
    DEPLOY -->|"git archive 업로드"| BUNDLE
    DEPLOY -->|"send-command"| RD
    BUNDLE -.->|"aws s3 cp로 내려받아 풀기"| RD
    RD -->|".env.production 재생성"| SSMP
    RD -->|"지정 SHA 이미지 pull"| ECR
    RD --> LLMUP
    LLMUP --> RECREATE
    RECREATE --> ENTRY
    ENTRY --> HEALTHY
    HEALTHY -->|"예"| CADDYUP
    HEALTHY -->|"아니오 또는 재시작 반복"| ROLLBACK
    CADDYUP -->|"성공"| KEEP
    CADDYUP -->|"실패"| ROLLBACK
    KEEP --> CONTRACT
```

- 로컬 CI([scripts/ci.sh](scripts/ci.sh))는 CI와 같은 단계를 같은 순서로 돌리고, `test:postgres`는 Docker로 `postgres:16-alpine` 컨테이너를 띄워 실행합니다. 종료 코드 1은 코드가 틀렸다는 뜻이라 푸시를 막고, 3은 Docker가 없어 일부 단계를 못 돌렸다는 뜻이라 경고만 합니다([.githooks/pre-push](.githooks/pre-push)). [scripts/ci/workflow.yml](scripts/ci/workflow.yml)은 같은 단계를 Linux 컨테이너에서 돌리는 정의이고, `npm run ci:docker`(act)로만 실행합니다.
- 배포 스크립트는 SSM에서 런타임 설정을 다시 만들고, 이미지를 받고, LiteLLM 프록시를 먼저 띄운 뒤 app을 바꿉니다. 프록시나 이미지 단계에서 실패하면 app은 그대로 남습니다.
- app 교체는 옛 컨테이너를 내리고 새 컨테이너를 띄우는 방식입니다. 그 몇 초 동안 Caddy가 `lb_try_duration 30s`로 요청을 붙잡고 다시 시도합니다([Caddyfile](Caddyfile)). 옛 앱의 실행기는 종료 신호를 받으면 진행 중 작업을 대기열에 돌려줍니다([동시성과 장애 대비 장치](#동시성과-장애-대비-장치) 참고).
- 새 컨테이너는 [docker-entrypoint.sh](docker-entrypoint.sh)에서 마이그레이션을 끝낸 뒤에야 Next.js를 띄웁니다. 마이그레이션은 번호마다 트랜잭션 하나로 적용하고 `schema_migrations`에 기록합니다. 실패하면 컨테이너가 healthy가 되지 않아 직전 이미지로 되돌립니다.
- 배포 중 실패는 `trap ERR`로 잡아 직전 이미지로 app을 다시 만들고, healthy와 공개 HTTPS를 다시 확인합니다([scripts/deploy/remote-deploy.sh](scripts/deploy/remote-deploy.sh)).

## 동시성과 장애 대비 장치

| 막으려는 문제 | 장치 | 파일 |
| --- | --- | --- |
| 같은 작업을 두 실행기가 집는 것 | `claimNextAnalysisJob`이 `FOR UPDATE SKIP LOCKED`로 한 행을 고르고 선점마다 새 `claim_token`을 씁니다. 완료, 실패, 미리보기 저장은 모두 `claim_token` 조건 UPDATE라서 선점을 잃은 실행기의 쓰기는 버려집니다. | [lib/analysis/jobs.ts](lib/analysis/jobs.ts) |
| 실행기가 죽어 작업이 `running`에 멈추는 것 | 임대 60초를 20초마다 연장하고, 실행기마다 30초 간격으로 만료된 작업을 회수합니다. 기동할 때는 같은 자리 이름으로 선점된 작업을 바로 회수합니다. 시도 2회를 다 쓰면 실패로 닫습니다. | [lib/analysis/jobs.ts](lib/analysis/jobs.ts), [lib/analysis/jobRunner.ts](lib/analysis/jobRunner.ts), [docker-compose.yml](docker-compose.yml) |
| 끝나지 않는 await 하나가 실행 슬롯을 영구히 잡는 것 | 슬롯마다 20분 감시 타이머를 두어 넘기면 슬롯을 회수하고 작업을 실패로 닫습니다. 완료 커밋 뒤 부가 작업에는 5분 상한을 둡니다. 슬롯은 잡혀 있는데 DB에 실행 중인 작업이 없으면 오류 로그를 남깁니다. | [lib/analysis/jobRunner.ts](lib/analysis/jobRunner.ts), [tests/analysis-runner-slot-leak.test.ts](tests/analysis-runner-slot-leak.test.ts) |
| 같은 업로드 요청이 두 번 저장되는 것 | 작업 id를 클라이언트가 만든 자료 id로 정하고, 접수 트랜잭션 안에서 같은 id를 다시 확인합니다. S3 원본은 요청마다 다른 키에 써서 진 쪽의 정리가 이긴 쪽 입력을 지우지 않게 합니다. 사용자별 부분 유니크 인덱스가 마지막 방어선입니다. | [app/api/structure/route.ts](app/api/structure/route.ts), [lib/analysis/jobs.ts](lib/analysis/jobs.ts) |
| 같은 채점 답안이나 재시도가 두 번 등록되는 것 | `(session_id, topic_id, answer_version)` UNIQUE와 `input_hash` 비교로 같은 답안은 기존 작업을 돌려줍니다. 재시도는 `Idempotency-Key`를 `grading_retry_requests`에 기록합니다. | [lib/analysis/gradingSessions.ts](lib/analysis/gradingSessions.ts) |
| 복습 회차가 두 번 저장되는 것 | 회차 행 `FOR UPDATE`와 상태 확인, `review_save_requests` 원장과 요청 해시를 함께 씁니다. | [lib/analysis/gradingSessions.ts](lib/analysis/gradingSessions.ts), [lib/db/reviewSaveRequests.ts](lib/db/reviewSaveRequests.ts), [lib/db/filesystem.ts](lib/db/filesystem.ts) |
| 동시 접수가 대기열 상한과 하루 상한을 넘기는 것 | `analysis_queue_control` 한 행을 `FOR UPDATE`로 잡고 상한 확인과 INSERT를 같은 트랜잭션에서 합니다. 잠금 없는 사전 검사는 S3에 쓰기 전에 비싼 일을 줄이는 용도로만 씁니다. | [lib/analysis/jobs.ts](lib/analysis/jobs.ts), [tests/analysis-jobs-postgres.test.ts](tests/analysis-jobs-postgres.test.ts) |
| 모델 호출이 한꺼번에 몰려 자리와 메모리가 고갈되는 것 | 프로세스 전체에서 하나인 FIFO 세마포어(기본 8)로 모델 호출을 줄 세우고, 호출마다 타임아웃을 둡니다. 실행기는 동시 작업 수를 프로세스 안 슬롯 수와 서버 전체에서 임대가 살아 있는 `running` 수 양쪽으로 제한합니다. | [lib/analysis/gate.ts](lib/analysis/gate.ts), [lib/analysis/jobRunner.ts](lib/analysis/jobRunner.ts), [lib/analysis/jobs.ts](lib/analysis/jobs.ts) |
| 이미지 인코딩이 libuv 스레드풀을 다 차지해 DB 연결의 주소 조회가 밀리는 것 | AVIF 인코딩만 동시 2개로 묶는 세마포어를 두고, 스레드풀을 16개로 늘렸습니다. | [lib/images/encodeGate.ts](lib/images/encodeGate.ts), [Dockerfile](Dockerfile) |
| 종료할 때 진행 중 작업을 잃는 것 | SIGTERM을 받으면 새 선점을 멈추고 진행 중 작업을 최대 10초 기다린 뒤, 남은 작업은 시도 횟수를 되돌려 대기열에 반납합니다. 반납이 끝날 때까지 임대 연장은 계속합니다. 컨테이너 종료 유예는 30초입니다. | [lib/analysis/jobRunner.ts](lib/analysis/jobRunner.ts), [instrumentation.ts](instrumentation.ts), [docker-compose.yml](docker-compose.yml) |
| 서버 번들마다 종료 처리기가 따로 설치되어 서로 얽히는 것 | 프로세스 객체에 공용 키로 처리기 하나만 설치하고, 등록된 정리 작업을 모두 마친 뒤 Next.js의 원래 종료 처리기를 부릅니다. | [lib/analysis/shutdownDrain.ts](lib/analysis/shutdownDrain.ts) |
| 배포로 app을 바꾸는 동안 요청이 502로 끝나는 것 | Caddy가 app에 붙지 못하면 30초 동안 250ms 간격으로 다시 시도합니다. 이미 응답을 시작한 요청은 다시 보내지 않습니다. | [Caddyfile](Caddyfile) |
| 모델 결과를 받은 뒤 DB 쓰기가 실패해 모델을 다시 부르는 것 | 채점 결과를 먼저 `result_json`에 저장하고, 커밋만 지수 대기로 다시 시도합니다. 회수할 때도 결과가 저장된 채점 작업은 실패로 닫지 않습니다. | [lib/analysis/jobs.ts](lib/analysis/jobs.ts), [lib/analysis/jobRunner.ts](lib/analysis/jobRunner.ts) |
| 결제 승인은 성공했는데 이용권을 기록하기 전에 프로세스가 죽는 것 | 승인 요청 전에 `confirmation_requested_at`을 커밋하고, 복구 실행기가 60초마다 이런 주문을 `SKIP LOCKED`로 나눠 가져가 대행사에 다시 조회합니다. | [lib/db/kichulPayments.ts](lib/db/kichulPayments.ts), [lib/kichul/paymentRecoveryRunner.ts](lib/kichul/paymentRecoveryRunner.ts) |
| 결제 웹훅이 두 번 오거나 승인 요청과 겹치는 것 | 사용자 행과 주문 행을 `FOR UPDATE`로 잡고 `approved`이면 기존 결과를 돌려줍니다. 웹훅 본문 대신 대행사 조회 결과를 쓰고, 금액과 결제 키가 주문과 같을 때만 반영합니다. | [lib/db/kichulPayments.ts](lib/db/kichulPayments.ts), [app/api/kichul/payments/webhook/route.ts](app/api/kichul/payments/webhook/route.ts) |
| DB 쿼리가 끝나지 않는 것 | 서버 쪽 `statement_timeout` 15초, 클라이언트 쪽 `query_timeout` 20초, 연결 대기 5초, TCP keepalive를 둡니다. 응답 없이 시간이 지난 커넥션은 풀에 돌려주지 않고 버립니다. 결제 트랜잭션은 `lock_timeout` 1.5초로 잠금 대기를 끊습니다. | [lib/db/client.ts](lib/db/client.ts), [lib/db/kichulPayments.ts](lib/db/kichulPayments.ts), [tests/db-client-timeouts-postgres.test.ts](tests/db-client-timeouts-postgres.test.ts) |
| 복습 리마인더가 같은 날 두 번 나가는 것 | 발송 실행은 `push_dispatch_leases` 임대 행을 잡아야 돌고 사용자마다 임대를 연장합니다. 사용자별 발송 기록은 각자 바로 커밋하고, 발송 원장의 UNIQUE가 겹친 실행의 중복을 막습니다. | [lib/push/scheduler.ts](lib/push/scheduler.ts) |

## 읽는 순서

10분 경로

1. [app/api/structure/route.ts](app/api/structure/route.ts): 요청을 어디까지 받고 무엇을 뒤로 넘기는지
2. [lib/analysis/jobs.ts](lib/analysis/jobs.ts): `createAnalysisJob`, `claimNextAnalysisJob`, `recoverAnalysisJobs`
3. [lib/analysis/jobRunner.ts](lib/analysis/jobRunner.ts): `AnalysisJobRunner` 클래스와 `runClaimedAnalysisJob`
4. [lib/analysis/gradingSessions.ts](lib/analysis/gradingSessions.ts): `createGradingBatch`, `commitStagedGradeJob`, `finalizeLockedSession`
5. [lib/db/client.ts](lib/db/client.ts): 트랜잭션 합류와 타임아웃

20분 경로(10분 경로에 더해)

1. [lib/analysis/gate.ts](lib/analysis/gate.ts), [lib/images/encodeGate.ts](lib/images/encodeGate.ts): 프로세스 안 동시 실행 상한
2. [instrumentation.ts](instrumentation.ts), [lib/analysis/shutdownDrain.ts](lib/analysis/shutdownDrain.ts): 부팅 복구와 종료 반납
3. [lib/db/kichulPayments.ts](lib/db/kichulPayments.ts), [lib/kichul/paymentRecoveryRunner.ts](lib/kichul/paymentRecoveryRunner.ts): 결제 장부
4. [scripts/deploy/remote-deploy.sh](scripts/deploy/remote-deploy.sh), [infra/github-actions/deploy.yml](infra/github-actions/deploy.yml): 배포와 되돌리기
5. [tests/analysis-jobs-postgres.test.ts](tests/analysis-jobs-postgres.test.ts), [tests/durable-grading-postgres.test.ts](tests/durable-grading-postgres.test.ts): 실제 PostgreSQL에서 확인한 경합
6. [docs/design/capacity-and-concurrency.md](docs/design/capacity-and-concurrency.md), [docs/design/zero-downtime-deploy-status.md](docs/design/zero-downtime-deploy-status.md): 용량 측정과 무중단 배포 작업 기록

## 폴더 안내

| 폴더 | 내용 |
| --- | --- |
| [app/api/](app/api/) | HTTP 진입점(Next.js Route Handler)입니다. 업로드, 작업 조회, 채점, 결제 웹훅, 준비 확인이 있습니다. |
| [lib/analysis/](lib/analysis/) | 작업 대기열, 실행기, 채점 회차, 모델 호출 상한, 종료 처리입니다. |
| [lib/db/](lib/db/) | DB 어댑터, 마이그레이션 실행기, 자료·회차·결제·힌트 저장입니다. |
| [lib/auth/](lib/auth/) | 회원과 게스트를 같은 `users` 행으로 다루는 액터, 세션, OAuth 로그인 마무리, 제품별 가입 정책입니다. |
| [lib/push/](lib/push/) | 푸시 채널 추상화(APNs, FCM), 발송 스케줄러, 구조화 완료 알림입니다. |
| [lib/kichul/](lib/kichul/) | 한능검 이용 시간 계산, 결제 복구 실행기, 앱 내장 브라우저 판별입니다. |
| [lib/images/](lib/images/) | 이미지 인코딩 동시 실행 상한입니다. |
| [tests/](tests/) | PGlite와 실제 PostgreSQL에서 도는 테스트입니다. 파일 이름이 `-postgres`로 끝나면 실제 PostgreSQL이 필요합니다. |
| [scripts/](scripts/) | 로컬 CI, 서버 배포 스크립트, 마이그레이션 명령, 부하 테스트 대상 차단 장치, SQLite에서 PostgreSQL로의 데이터 이관입니다. |
| [infra/github-actions/](infra/github-actions/) | 배포 워크플로입니다. 원본 위치는 `.github/workflows/`입니다. |
| [docs/](docs/) | 설계 문서(`design`), 배포 런북(`deployment`), 운영 런북(`runbooks`), 검증 기록(`testing`)입니다. |
| [.githooks/](.githooks/) | 푸시 전에 로컬 CI를 돌리는 훅입니다. |
| 루트 | [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml), [Caddyfile](Caddyfile), [docker-entrypoint.sh](docker-entrypoint.sh), [package.json](package.json), 린트와 미사용 코드 검사 설정, 작업 규칙 문서 [AGENTS.md](AGENTS.md)가 있습니다. |
