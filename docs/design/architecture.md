# 아키텍처

무엇이 어디를 거쳐 흐르는지. 데이터 모델은 → data-model.md, 운영·장애 대응은 → operations.md

읽는 법 (모든 그림 공통):
- **실선** = 동기 호출·강제 경계 · **점선** = 비동기·선택적·관측
- 한 그림 = 질문 하나, 노드 8개 이하. 넘치는 상세는 코드 링크로

---

## 1. 요청은 어디를 거치나

```mermaid
flowchart LR
    B["브라우저<br/>React 19"] --> C["Caddy<br/>TLS 종단 · 80/443만"]
    C --> N["Next.js 16<br/>app/api/** 라우트"]
    N --> A["lib/analysis<br/>구조화·채점 파이프라인"]
    A --> L["LLM provider<br/>litellm 프록시(운영) → Anthropic·OpenAI 직행 그룹(앱이 폴백)<br/>직접 호출: groq / openai / gemini / vertex"]
    N --> D[("RDS PostgreSQL<br/>커넥션 풀 · TLS")]
    N --> S[("S3<br/>업로드 원본")]
    N --> K["카카오<br/>OAuth"]

    style L fill:#fef3c7
    style K fill:#fef3c7
```

- 프론트와 백엔드가 **한 Next.js 프로세스**다. 별도 API 서버 없음
- Caddy는 응답 타임아웃이 없어서 수십 초 걸리는 LLM 채점도 안 끊긴다 (`Caddyfile`)
- 외부 의존(노랑)은 LLM과 카카오 둘뿐. 관측(Langfuse·Amplitude)은 → operations.md §3
- DB는 프로세스 밖의 RDS라 앱을 여러 대로 늘려도 같은 데이터를 본다 (SCRUM-324). 커넥션은 풀로 재사용하며 운영 상한은 20개다 (`DATABASE_POOL_MAX`)
- 이 한 프로세스가 감당하는 트래픽의 실측 한계와 그 근거 → [capacity-and-concurrency.md](./capacity-and-concurrency.md)

---

## 2. 백지복습 한 판 = HTTP 요청 N+2개

> 이 절은 채점이 영속 작업으로 바뀌기 전의 설명입니다. 현재 구조는 README의 채점 흐름 그림을 따릅니다.

세션 상태를 서버가 아니라 **브라우저가 든다** (`app/study/page.tsx`가 조율).
중간에 새로고침하면 진행 중인 판은 사라진다 — 저장은 마지막 요청 하나뿐이다.

```mermaid
sequenceDiagram
    autonumber
    participant B as 브라우저 (app/study)
    participant API as Next.js API
    participant LLM as LLM provider
    participant ST as Postgres · S3

    B->>API: POST /api/structure (자료: 이미지 1~5장·PDF·텍스트)
    API->>ST: 원본을 job 입력으로 보관 + analysis_jobs(queued)
    API-->>B: 202 { jobId } (1초 안)
    Note over API,LLM: 실행기(jobRunner)가 백그라운드로 — SCRUM-319
    API->>LLM: 구조화 — 전송 오류는 backoff, 내용 오류는 피드백 재시도 → §4
    LLM-->>API: 대주제→소주제→point 커리큘럼
    API->>ST: analysis_jobs(done, result)
    loop 2초마다
        B->>API: GET /api/jobs/{jobId}
        API-->>B: status · position | result
    end

    loop 대주제 N개 — 사용자가 답 쓸 때마다
        B->>API: POST /api/grade-topic (답안 텍스트)
        Note over B,API: 답안이 사진이면 /api/grade-topic-image
        API->>LLM: 채점 — 동일 재시도 규칙
        API-->>B: 대주제 점수·point별 상태
    end

    B->>API: POST /api/fs/save-review (커리큘럼+결과+원본 dataURL 전부)
    API->>ST: 원본 보관(이미지→AVIF, PDF 원본) + 회차·채점 결과 저장
    API-->>B: materialId · sessionId
```

- 총점(`overall_score`)은 **모델이 아니라 코드가** 계산한다 (`lib/analysis/score.ts`)
- 정식 복습만 이 흐름이다. 틀린 부분/폴더 복습은 저장 없이 기존 결과를 읽기만 → data-model.md §4

### 2-1. 이탈하면 무엇을 잃나 (SCRUM-198)

화면은 `StudyScreen` 6단계고(`lib/ui/types.ts`), 상태는 전부 `app/study/page.tsx`의 `useState`/`useRef`에 있다.

| # | 화면 | 하는 일 | 서버에 남는 것 |
|---|---|---|---|
| 1 | `upload` | 파일 선택 | 없음 |
| 2 | `structuring` | `POST /api/structure` → 202 jobId → `GET /api/jobs/:id` 폴링 → **LLM 구조화** | job 행 + 입력 파일(임시) |
| 3 | `method` | 텍스트/이미지 입력 방식 선택 | 없음 |
| 4 | `study` / `imageStudy` | 답안 작성 | 없음 |
| 5 | `grading` | `POST /api/grade-topic` → **LLM 채점** | 없음 |
| 6 | `achievement` | 결과 표시 → `POST /api/fs/save-review` | **자료 + 회차 저장** |

(SCRUM-319 이전) `/api/structure`는 `getActor()`조차 호출하지 않았다 — 누가 요청했는지 모르고, 파일을 받아 LLM을 돌린 뒤 커리큘럼 JSON만 돌려줬다. 그래서 2단계가 끝나도 서버에는 그 사용자와 이어진 흔적이 없었다. 지금은 job 행(소유자·상태·결과)과 입력 파일이 남아, 새로고침 뒤에도 `sessionStorage`의 jobId로 이어가고 끝나면 `draft?fromJobId`로 자료를 만들어 §… 의 재학습 경로로 합류한다([scaling-plan.md §4](./scaling-plan.md)).

단계별로 이탈 비용이 다르다.

- **1단계** — 잃을 것 없음
- **2단계 이후** — **구조화 LLM 결과 상실**. 같은 자료를 다시 올리면 LLM을 또 호출한다(사용자는 시간, 서비스는 돈)
- **4단계** — 구조화 결과 + 작성 중인 답안
- **5단계** — LLM 두 번 호출분 전부. 다만 채점이 끝나면 곧장 6단계로 넘어가 저장되므로 실제 노출 구간은 짧다

즉 실질적인 손실 지점은 **2단계 이후**다.

**재학습은 이미 복구된다.** `/study?material=<id>` 로 들어오면 저장된 커리큘럼을 서버에서 불러와 3단계로 바로 진입한다. 자료가 서버에 있으면 복구 경로가 이미 존재한다는 뜻이다. 새 자료만 그 상태가 아니다.

### 2-2. 두 축으로 복구한다 (SCRUM-198)

**결과(6단계 이후) — 주소를 준다.** `save-review`가 끝나면 `history.replaceState`로 화면 주소를 `/material/<id>/report/<sessionId>` 로 바꾸므로, 새로고침이나 카카오 OAuth 왕복 뒤에도 같은 리포트로 돌아온다 (`app/study/page.tsx`). 결과는 원래 서버에 있었고 없던 건 **돌아갈 주소**뿐이었다.

**흐름 중간(2~5단계) — 자료를 미리 만든다.** 구조화가 끝나면 `POST /api/fs/materials/draft` 로 커리큘럼과 업로드 원본을 서버에 올린다. 그때부터 이 판은 재학습과 같은 상태여서, 이탈 후 `/study?material=<id>` 로 돌아오면 3단계부터 이어진다 — **구조화 LLM 재호출은 0**이다.

```mermaid
flowchart LR
    S["2. structuring<br/>LLM 구조화"] --> D["POST /api/fs/materials/draft<br/>커리큘럼 + 원본 보관"]
    D --> M["materials 행<br/>회차 0개 = 진행 중"]
    M -.->|"이탈 후 복귀"| R["/study?material=id<br/>3단계부터 재개"]
    M --> SV["6. save-review(materialId)<br/>회차만 추가 = 완료"]

    style M fill:#eeecff
```

- **진행 중과 완료는 회차 수로 구분**한다. 회차 0개 = 아직 안 끝난 자료 — 상태 컬럼을 새로 두지 않는다
- 자료 id는 **클라이언트가 만들어 보낸다**. 같은 요청이 두 번 가도 자료가 둘로 늘지 않는 멱등성의 열쇠다
- 진행 중 자료도 목록에 그대로 보인다 (`MaterialCard`가 `reviewCount === 0`을 "아직 복습 전"으로 이미 처리). 숨기면 사용자가 찾지도 지우지도 못하는 유령 데이터가 된다
- 업로드 화면은 끝내지 못한 학습이 있으면 `이어서 하기 / 새로 시작`을 제안한다 — 복구를 강요하면 자료를 바꾸려는 사용자가 막힌다
- 저장 시점에 자료가 사라졌으면(다른 탭에서 삭제) 새 자료로 저장한다. 그대로 두면 FK 위반으로 방금 받은 채점 결과를 통째로 잃는다

→ [decisions.md](./decisions.md) 2026-08-03

---

## 3. 카카오 로그인 — code가 쿠키가 되기까지

```mermaid
sequenceDiagram
    autonumber
    participant B as 브라우저
    participant N as Next.js
    participant K as 카카오
    participant D as Postgres

    B->>N: GET /api/auth/kakao/login
    N-->>B: state·returnTo 쿠키 심고 kauth로 redirect
    B->>K: 동의 화면
    K-->>B: redirect /api/auth/kakao/callback?code&state
    B->>N: GET callback
    N->>N: state 검증 (timingSafeEqual)
    N->>K: code → access_token 교환
    N->>K: 회원번호·닉네임·이메일 조회
    N->>D: upsertOAuthUser — users + oauth_accounts 트랜잭션
    N-->>B: HMAC 서명 세션 쿠키(7일) 발급, state·returnTo 쿠키 삭제
```

- 카카오 access_token은 **어디에도 저장하지 않는다** — 이 요청 안에서만 쓰고 버린다
- `code`는 일회용 자격증명이라 Caddy access log에서 콜백 경로를 스킵한다 (`Caddyfile`)
- 세션은 서버 저장소 없는 서명 쿠키 → 개별 강제 만료 불가 (data-model.md §8)

### 3-1. 로그인하지 않은 방문자도 주인이 있다

파일시스템(폴더·자료·회차)의 소유자를 **액터**라 부르고, `lib/auth/actor.ts`가 한 곳에서 정한다.

```mermaid
flowchart LR
    R["요청"] --> A{"세션 쿠키 유효?"}
    A -->|"예"| M["회원 users.id"]
    A -->|"아니오"| G["게스트 쿠키<br/>없으면 guest-&lt;uuid&gt; 발급"]
    G --> E["users 행 보장<br/>ensureGuestUserRow"]
    E --> O["게스트 users.id"]
    M --> F["모든 FK·소유권 필터가<br/>동일하게 동작"]
    O --> F
```

- 게스트 전용 테이블이 없다. **회원과 같은 `users` 행**이고 구분은 `guest-` 접두사뿐이라, 저장·조회 코드가 로그인 여부를 몰라도 된다
- `getActor()`는 쿠키를 쓰므로 Route Handler·Server Action 전용이다. 읽기만 하는 곳은 `peekActor()`
- 신원(쿠키 1년)과 데이터(마지막 활동 + 30일)의 수명이 다르다 → operations.md §4

---

## 4. LLM 호출은 실패에 어떻게 버티나

structure·grade 모든 단계가 같은 루프를 탄다 (`lib/analysis/analyze.ts` `parseWithRetry`, `MAX_JSON_ATTEMPTS = 3`).

```mermaid
flowchart LR
    A["provider 호출"] --> B["JSON.parse"]
    B -->|파싱 실패| R
    B --> C["Zod 스키마 검증"]
    C -->|검증 실패| R["실패 사유를<br/>프롬프트에 넣어 재호출"]
    R -->|"시도 < 3"| A
    R -->|"3회 소진"| F["요청 실패 응답"]
    C -->|통과| S["결과 반환"]

    A -.->|"시도마다 기록"| O["logs/runs/&lt;id&gt;<br/>+ Langfuse generation"]

    style F fill:#fecaca
    style S fill:#ddd6fe
```

- 재시도마다 Langfuse generation이 하나씩 생기므로 **재시도분 토큰·비용도 합산**된다 (observability.md)
- ~~Gemini/Vertex 한정: `ANALYSIS_RESPONSE_SCHEMA=1`이면 responseSchema 제약 디코딩~~ — 10-15 Gemini 경로와 함께 제거

---

## 5. 코드는 어느 방향으로 의존하나

```mermaid
flowchart TD
    APP["app/** — 페이지 + API 라우트"] --> AUTH["lib/auth"]
    APP --> AN["lib/analysis"]
    APP --> DB["lib/db"]
    APP --> IMG["lib/images"]
    APP --> UI["lib/ui"]
    APP --> ON["lib/onboarding"]
    APP --> AM["lib/analytics"]
    UI --> AN
    ON -.->|"타입만"| UI
    DB -->|"게스트 id 규약"| AUTH
    DB -->|"추천 규칙"| RC["lib/recommendation"]
    DB -.->|"타입만"| AN
    DB -.->|"타입만"| UI

    style APP fill:#eeecff
```

- 화살표는 위→아래로만. **lib은 app을 모른다** — `lib/analysis`가 `lib/db`를 부르는 곳은 지금도 0건이다
- `lib/db`가 다른 lib을 쓰는 건 타입 import 3건(`filesystem.ts` 2 · `users.ts` 1)과 **값 import 2건**이다. 둘 다 "규칙은 밖, 조회는 안"이라는 같은 모양이고 순환은 없다
  - `guestRetention.ts` → `lib/auth/guestId`: 게스트 id 규약(`guest-` 접두사)을 두 곳에 복제하지 않으려고. `guestId.ts`는 `next/headers`에 의존하지 않아 정리 스크립트에서도 쓸 수 있다
  - `recommendations.ts` → `lib/recommendation/engine`: 추천 **규칙**은 엔진에, **조회와 '오늘' 경계 계산**은 컬렉터에 둔다
- `lib/recommendation/engine.ts`는 **import이 하나도 없다** — DB도 시계도 모른다. `lib/onboarding/entry.ts`(첫 방문 진입 분기표, SCRUM-195)도 같은 모양이라, 둘 다 신호를 인자로 받아 결정만 돌려주고 테스트가 DB·DOM 없이 돈다
- 새 코드에서 이 방향을 거스르면 (예: lib/analysis가 lib/db 호출) 구조 논의 먼저

---

## 6. 민감 데이터는 어디까지 나가나

학습 자료·답안 사진이 가장 민감한 데이터다. 나가는 경계를 명시한다.

```mermaid
flowchart LR
    U["학습 자료·답안 이미지"] --> N["Next.js 서버"]
    N -->|"채점 목적 · base64"| L["LLM provider"]
    N -->|"보관 · AVIF"| S[("S3 private 버킷")]
    N -.->|"텍스트 프롬프트·응답만<br/>이미지는 개수만"| LF["Langfuse"]
    N -.->|"행동 이벤트만<br/>학습 내용 없음"| AM["Amplitude"]

    style L fill:#fef3c7
    style LF fill:#fef3c7
    style AM fill:#fef3c7
```

- 이미지가 Langfuse로 안 나가는 건 설정이 아니라 **코드가 보장** — `lib/analysis/provider.ts`가 메타에 base64를 담지 않는다
- S3 버킷은 Block Public Access 전면 차단, 접근은 EC2 IAM 역할로만 (키 없음)
- Amplitude는 사용자 동의 후에만 초기화 (analytics.md)
