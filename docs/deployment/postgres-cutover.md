# SQLite → RDS Postgres 운영 전환 런북 (SCRUM-330)

설계·근거: [scaling-plan.md §5](../design/scaling-plan.md). RDS 생성: aws-infra.md §9.
전제: RDS가 떠 있고 SSM `DATABASE_URL`이 등록돼 있으며, 새 이미지(SCRUM-324 브랜치)가 ECR에 있고, staging 리허설을 마쳤다.

**언제:** [10][11] dev→main 승격 창. 새벽(KST 03~05시), 5~10분 점검. 첫날은 킬스위치·모니터링 대기.

## 0. 리허설 (staging, 전환 전 반드시)

```bash
# staging EC2(운영 스냅샷 복원)에서 — 운영 SQLite 사본으로 이관 시간을 재고 검증을 통과시킨다
DATABASE_PATH=/data/blank-recall.sqlite DATABASE_URL=<staging RDS 또는 --allow-pglite> \
  npx tsx scripts/sqlite/migrate-to-postgres.mts --dry      # 계획·행 수
DATABASE_PATH=/data/blank-recall.sqlite DATABASE_URL=... \
  npx tsx scripts/sqlite/migrate-to-postgres.mts            # 실제 (멱등, 몇 번이든)
```
기록할 것: 테이블별 행 수, 소요 시간(→ 점검 창 길이), 앱 스모크(로그인·자료 목록·업로드 1건) 결과.
소요가 1분을 넘으면 점검 창을 그만큼 늘린다.

## 1. 전환 (운영)

```mermaid
flowchart LR
    A["1. 킬스위치 ON<br/>ANALYSIS_ENABLED=false"] --> B["2. 앱 컨테이너 정지<br/>(SQLite 쓰기 멈춤)"]
    B --> C["3. SQLite 백업 복사<br/>+ EBS 스냅샷"]
    C --> D["4. 이관 실행 + 검증"]
    D --> E["5. 새 이미지 + DATABASE_URL 기동"]
    E --> F["6. 스모크"]
    F -- OK --> G["7. 킬스위치 OFF · 열기"]
    F -- 실패 --> R["롤백: 옛 이미지 재기동<br/>SQLite는 손 안 댔음"]
```

```bash
# EC2 (SSM 세션). APP=/srv/app
cd /srv/app

# 1. 킬스위치 (분석 라우트 503, 나머지는 살아 있음)
printf 'ANALYSIS_ENABLED=false\n' >> .env.production
docker compose up -d --no-build --no-deps --force-recreate app

# 2. 쓰기 멈춤 — 앱 정지 (Caddy는 두면 502를 돌려준다. 점검 페이지 없음, 5~10분)
docker compose stop app

# 3. 되돌릴 수 있게 원본 보존
cp /data/blank-recall.sqlite /data/blank-recall.sqlite.pre-pg-$(date +%Y%m%d%H%M)
bash scripts/backup/ebs-snapshot.sh   # 또는 콘솔에서 스냅샷 1회

# 4. 이관 (컨테이너 안에서 — 이미지에 tsx·node:sqlite·pg가 있다)
docker compose run --rm --no-deps \
  -e DATABASE_PATH=/data/blank-recall.sqlite \
  app npx tsx scripts/sqlite/migrate-to-postgres.mts --dry
docker compose run --rm --no-deps \
  -e DATABASE_PATH=/data/blank-recall.sqlite \
  app npx tsx scripts/sqlite/migrate-to-postgres.mts
#   → "완료: N행 이관·검증"이 아니면 여기서 멈추고 롤백(아래).

# 5. 새 이미지로 기동 (DATABASE_URL은 SSM → .env.production 에 이미 있음)
#    remote-deploy.sh TARGET_IMAGE=<새 SHA> 를 그대로 쓴다 — 이미지 pull·env 재생성·기동·healthcheck
bash scripts/deploy/remote-deploy.sh   # 또는 GHA Deploy workflow_dispatch

# 6. 스모크
curl -fsS https://example.com/api/health/ready       # {"status":"ok","database":"ok"}
#   브라우저: 카카오 로그인 → 대시보드 자료 목록 → 자료 하나 열기 → 새 업로드 1건 → 결과
#   RDS: select count(*) from users; 이관 전 SQLite 수와 같아야 함(+ 방금 스모크 분)

# 7. 킬스위치 OFF
sed -i '/^ANALYSIS_ENABLED=false$/d' .env.production   # SSM에 넣었다면 파라미터도 제거
docker compose up -d --no-build --no-deps --force-recreate app
```

## 2. 롤백

롤백이 쉬운 창은 **RDS에 사용자 쓰기가 들어가기 전(6번 스모크까지)**. 그 안이면:

```bash
docker compose stop app
# .env.production 에서 DATABASE_URL 줄 제거 (SSM 파라미터도 잠시 삭제 — 아니면 다음 배포가 다시 넣는다)
sed -i '/^DATABASE_URL=/d' .env.production
# 옛 이미지(SQLite 코드)로 재기동 — remote-deploy.sh 의 롤백 경로 또는 TARGET_IMAGE=<이전 SHA>
bash scripts/deploy/remote-deploy.sh   # 이전 SHA
```
SQLite 파일은 2번 이후 아무도 안 썼으니 그대로다. 열고 난 뒤 몇 시간 지나 문제면 그 사이 RDS 쓰기를 잃는다 —
그래서 첫날 대기. 그 시점의 되돌리기는 "RDS → SQLite 역이관"이 아니라 **문제를 고쳐 앞으로 가는 것**이 원칙.

## 3. 전환 뒤

- SQLite 파일 `/data/blank-recall.sqlite*`는 **30일 보관** 후 삭제. `DATABASE_PATH` 관련 코드·`scripts/sqlite/`
  제거는 별도 티켓.
- 백업: EBS 스냅샷 cron은 로그·업로드 임시 파일용으로 유지하되, DB 백업의 단일 진실은 RDS 자동 백업(PITR 7일).
  operations.md §4 갱신.
- 알람: RDS CPU·FreeStorage·DatabaseConnections CloudWatch 알람 추가([8]).
- 모니터링 첫날: 앱 로그의 `dependency.pool.error`, `/api/health/ready`, RDS 커넥션 수(풀 max 10).
