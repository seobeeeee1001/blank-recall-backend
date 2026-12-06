#!/usr/bin/env bash
# CI 를 로컬에서 그대로 돌린다.
#
#   npm run ci               # CI 7단계 전부. 하나라도 실패하면 거기서 멈춘다 (CI 와 같다)
#   npm run ci -- --quick    # test:postgres·build 를 뺀다 — CI 와 동등하지 않다
#   npm run ci -- --install  # npm ci 를 먼저 돌린다 (CI 와 가장 가까운 판정)
#
# 종료 코드: 0 전부 통과 · 1 어느 단계가 실패 · 2 옵션 오류 ·
#            3 돌린 단계는 다 통과했지만 못 돌린 단계가 있다(Docker 없음 등).
#            3 을 1 과 가른 이유는 pre-push 훅이다 — "코드가 틀렸다"와 "확인을 못 했다"는
#            다른 일이라, 전자는 푸시를 막고 후자는 경고만 하고 보낸다.
#
# 왜 필요한가. 2026-10-09 21:38 이후 Actions 가 결제로 멈췄다 — dev·main·Deploy 까지
# 스텝 0개로 2초 만에 죽어서, PR 에 찍힌 빨간 verify 가 "실제 실패"인지 "시작도 못 함"인지
# 구분되지 않는다. 그리고 결제가 풀려도 두 가지는 여전히 로컬에서 안 돌아간다 —
#   (a) test:postgres. DB 가 필요해 아무도 안 돌린다. PGlite 는 트랜잭션을 직렬화해서
#       첫 제출 경합을 재현하지 못하니, 그 단계에서만 걸리는 버그가 따로 있다.
#   (b) 낡은 설치. 2026-10-10 에 낡은 node_modules 로 타입체크를 돌렸더니 eruda 를 못 찾았다.
#       코드 오류가 아니라 직접 의존성 2개가 빠진 것이었는데, 그걸 코드에서 찾기 시작하면
#       한참을 버린다. 그래서 단계보다 **먼저** 설치를 본다.
set -uo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
WORKFLOW="$ROOT/scripts/ci/workflow.yml"
cd "$ROOT" || exit 1   # CI 도 레포 루트에서 돈다

# CI 의 서비스 컨테이너와 같은 이미지. 포트는 5432 를 피한다 — 로컬에 다른 Postgres 가
# 떠 있어도 충돌하지 않게. 테스트는 URL 을 환경변수로 받으니 번호는 아무래도 좋다.
PG_IMAGE=${CI_PG_IMAGE:-postgres:16-alpine}
PG_PORT=${CI_PG_PORT:-55432}
PG_NAME=${CI_PG_NAME:-blank-recall-ci-pg}
PG_WAIT=${CI_PG_WAIT:-40}   # healthy 를 기다리는 초. 느린 기계에서 늘린다.
PG_DB=blank_recall_test
PG_URL="postgresql://postgres:postgres@127.0.0.1:$PG_PORT/$PG_DB?sslmode=disable"

QUICK=0
INSTALL=0
for arg in "$@"; do
  case "$arg" in
    --quick)   QUICK=1 ;;
    --install) INSTALL=1 ;;
    -h|--help) sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "모르는 옵션: $arg (--quick · --install)" >&2; exit 2 ;;
  esac
done

TMPBASE=${TMPDIR:-/tmp}
LOGDIR=$(mktemp -d "${TMPBASE%/}/blank-recall-ci.XXXXXX") || exit 1
PG_STARTED=
NEXT_DIR=.next.nosync
NEXT_HIDDEN=.next.nosync.ci-hidden
NEXT_MOVED=
# 중단해도(Ctrl-C) 컨테이너를 남기지 않고, 치워 둔 빌드 캐시를 되돌린다.
cleanup() {
  [[ -n "$PG_STARTED" ]] && docker rm -f "$PG_NAME" >/dev/null 2>&1
  [[ -n "$NEXT_MOVED" && -d "$NEXT_HIDDEN" ]] && mv "$NEXT_HIDDEN" "$NEXT_DIR"
  return 0
}
trap cleanup EXIT INT TERM

RESULTS=()
FAILED=0
FORCED_SKIP=0   # 하려고 했는데 못 한 단계. 있으면 녹색이라고 말하지 않는다.

record() { RESULTS+=("$1|$2|$3"); }   # 상태|시간|이름

# ── 단계 하나. 로그는 파일로 보내고 실패했을 때만 꼬리를 보여준다.
run_step() {
  local key=$1 label=$2; shift 2
  printf '── %-16s ' "$label"
  local start=$SECONDS code=0
  "$@" > "$LOGDIR/$key.log" 2>&1 || code=$?
  local secs=$(( SECONDS - start ))
  if [[ $code -eq 0 ]]; then
    printf '✅  %3ds\n' "$secs"
    record ok "$secs" "$label"
  else
    printf '❌  %3ds  (exit %d)\n' "$secs" "$code"
    sed 's/^/   │ /' "$LOGDIR/$key.log" | tail -25
    record "fail($code)" "$secs" "$label"
    FAILED=1
  fi
  return $code
}

# forced=1 이면 "하려고 했는데 못 했다" — 판정에서 녹색을 빼앗는다.
# forced=0 은 --quick 처럼 사용자가 일부러 뺀 것이라 실패로 치지 않는다.
skip_step() {
  local label=$1 reason=$2 forced=$3
  printf '── %-16s ⏭   건너뜀 — %s\n' "$label" "$reason"
  record skip 0 "$label"
  [[ $forced -eq 1 ]] && FORCED_SKIP=1
  return 0
}

# ── 설치부터 본다 (가짜 실패 예방) ────────────────────────────────────────────
# node_modules 가 심링크면 npm ci 가 **가리키는 쪽**을 지울 수 있다. 공유 설치본을
# 심링크로 끌어다 쓰던 워크트리에서 실제로 밟기 직전까지 갔다 (2026-10-10).
if [[ -L "node_modules" ]]; then
  echo "⚠️  node_modules 가 심링크다 ($(readlink node_modules))." >&2
  echo "    npm ci 는 가리키는 쪽을 지울 수 있다 — 'rm node_modules' 로 링크만 끊고 다시." >&2
  [[ $INSTALL -eq 1 ]] && exit 1
fi

if [[ $INSTALL -eq 1 ]]; then
  run_step install "npm ci" npm ci || { echo; echo "설치부터 실패했다. 로그: $LOGDIR"; exit 1; }
fi

# 빠진 패키지를 찾는다. 버전 어긋남까지 보지는 않는다 — 그건 --install 이 보장한다.
if ! python3 - <<'PY'
import json, os, sys
pkg = json.load(open("package.json", encoding="utf-8"))
deps = sorted(set(pkg.get("dependencies", {})) | set(pkg.get("devDependencies", {})))
if not os.path.isdir("node_modules"):
    print("  node_modules 가 없다.", file=sys.stderr)
    sys.exit(1)
missing = [d for d in deps if not os.path.exists(os.path.join("node_modules", d))]
if missing:
    print("  직접 의존성 %d개가 설치돼 있지 않다:" % len(missing), file=sys.stderr)
    for m in missing:
        print("    - " + m, file=sys.stderr)
    sys.exit(1)
print("· 설치 OK (직접 의존성 %d개 — 버전 어긋남은 --install 로 본다)" % len(deps))
PY
then
  cat >&2 <<'MSG'

설치가 package.json 과 어긋난다. 이대로 돌리면 **코드와 무관한 오류**가 난다 —
빠진 패키지를 "모듈을 못 찾는다"는 타입 오류로 읽고 엉뚱한 곳을 파게 된다.

  npm ci          (또는)  npm run ci -- --install
MSG
  exit 1
fi

# CI 가 못 박은 node 버전과 다르면 알려만 준다 (막지는 않는다).
WANT_NODE=$(grep -oE 'node-version: *"[0-9.]+"' "$WORKFLOW" 2>/dev/null | grep -oE '[0-9.]+' | head -1)
HAVE_NODE=$(node -v 2>/dev/null | tr -d v)
if [[ -z "$WANT_NODE" || "$WANT_NODE" == "$HAVE_NODE" ]]; then
  echo "· node $HAVE_NODE (CI 와 같다)"
else
  echo "· node $HAVE_NODE (CI 는 $WANT_NODE)"
  if [[ "${WANT_NODE%%.*}" != "${HAVE_NODE%%.*}" ]]; then
    echo "  ⚠️  메이저가 다르다 — 결과가 CI 와 갈릴 수 있다." >&2
  fi
fi
echo

# ── CI 와 같은 순서로 ────────────────────────────────────────────────────────
# 병렬로 돌리지 말 것: tsx --test 두 개가 동시에 돌면 둘 다 멈춘다 (실측, 2026-09-14).
run_step lint "lint" npm run lint || true

# typecheck 은 CI 와 같은 입력으로 돌린다 — .next.nosync 를 잠깐 치운다.
#
# tsconfig 의 include 가 .next.nosync/types/**/*.ts 를 집어가고(`**/*.ts` 도 같은 걸
# 집는다. exclude 는 node_modules 뿐이다), 그 디렉터리에 들어 있는 것은 **이 워크트리가
# 마지막으로 빌드한 브랜치**의 생성물이다. CI 는 새 체크아웃이라 typecheck 시점에 그게
# 아예 없다. 그래서 로컬만, 지금 브랜치에 없는 라우트를 가리키며 떨어진다
# (2026-10-12 실측: 이틀 전 빌드가 남긴 app/kichul/verify 참조 TS2307).
# 워크트리가 21개라 「마지막 빌드가 다른 브랜치」가 오히려 보통이고, 가짜 실패는
# SKIP_CI=1 을 길들인다 — 그래서 경고가 아니라 입력을 맞춘다.
#
# 잃는 것은 없다: 라우트 타입 검증은 CI 와 똑같이 build 단계가 한다(next build 가 제
# typecheck 을 돌리고 next.config.ts 에 ignoreBuildErrors 가 없다).
# 지우지 않고 옮기기만 한다 — 빌드 캐시라 지우면 다음 빌드가 처음부터 돈다.
if [[ $FAILED -eq 0 ]]; then
  # 앞선 실행이 SIGKILL 로 죽어 치운 채로 남았으면 먼저 되돌린다.
  [[ -d "$NEXT_HIDDEN" && ! -d "$NEXT_DIR" ]] && mv "$NEXT_HIDDEN" "$NEXT_DIR"
  if [[ -d "$NEXT_DIR" && ! -e "$NEXT_HIDDEN" ]] && mv "$NEXT_DIR" "$NEXT_HIDDEN" 2>/dev/null; then
    NEXT_MOVED=1
  fi
  run_step typecheck "typecheck" npm run typecheck
  if [[ -n "$NEXT_MOVED" ]]; then
    mv "$NEXT_HIDDEN" "$NEXT_DIR"
    NEXT_MOVED=
  fi
fi
# 안 쓰는 파일·export 가 다시 쌓이지 않게 막는다(설정은 knip.json). 몇 초면 끝나서 test 앞에 둔다.
# knip 을 devDependency 로 넣으면 lockfile 이 zod 같은 런타임 의존성까지 끌어올려서 npx 로 버전만 고정한다.
[[ $FAILED -eq 0 ]] && run_step knip "knip" npm run knip
[[ $FAILED -eq 0 ]] && run_step test "test" npm test

# ── test:postgres — CI 의 services.postgres 를 직접 띄운다 ───────────────────
if [[ $FAILED -ne 0 ]]; then
  :
elif [[ $QUICK -eq 1 ]]; then
  skip_step "test:postgres" "--quick" 0
elif ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
  skip_step "test:postgres" "Docker 데몬이 안 떠 있다" 1
else
  printf '── %-16s ' "postgres 준비"
  docker rm -f "$PG_NAME" >/dev/null 2>&1
  if docker run -d --name "$PG_NAME" -p "127.0.0.1:$PG_PORT:5432" \
       -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB="$PG_DB" \
       --health-cmd "pg_isready -U postgres -d $PG_DB" --health-interval 2s \
       --health-timeout 5s --health-retries 15 "$PG_IMAGE" > "$LOGDIR/pg-run.log" 2>&1
  then
    PG_STARTED=1
    ready=0
    for _ in $(seq 1 "$PG_WAIT"); do
      [[ "$(docker inspect -f '{{.State.Health.Status}}' "$PG_NAME" 2>/dev/null)" == healthy ]] && { ready=1; break; }
      sleep 1
    done
    if [[ $ready -eq 1 ]]; then
      printf '✅  %s → 127.0.0.1:%s\n' "$PG_IMAGE" "$PG_PORT"
      ANALYSIS_POSTGRES_TEST_URL="$PG_URL" KICHUL_POSTGRES_TEST_URL="$PG_URL" \
        run_step test-postgres "test:postgres" npm run test:postgres || true
    else
      printf '❌  healthy 가 안 됐다\n'
      skip_step "test:postgres" "컨테이너가 준비되지 않았다" 1
    fi
  else
    printf '❌  못 띄웠다\n'
    sed 's/^/   │ /' "$LOGDIR/pg-run.log" | tail -5
    skip_step "test:postgres" "컨테이너를 못 띄웠다" 1
  fi
fi

if [[ $FAILED -eq 0 ]]; then
  if [[ $QUICK -eq 1 ]]; then
    skip_step "build" "--quick" 0
  else
    run_step build "build" npm run build || true
  fi
fi

# ── 판정 ─────────────────────────────────────────────────────────────────────
echo
printf '%-18s %-10s %s\n' "단계" "결과" "시간"
total=0
for row in "${RESULTS[@]}"; do
  IFS='|' read -r st secs label <<< "$row"
  printf '%-18s %-10s %ss\n' "$label" "$st" "$secs"
  total=$(( total + secs ))
done
printf '%-18s %-10s %ss\n' "합계" "" "$total"
echo
echo "로그: $LOGDIR"

if [[ $FAILED -ne 0 ]]; then
  echo "❌ 실패 — CI 도 같은 데서 떨어진다."
  exit 1
fi
if [[ $FORCED_SKIP -eq 1 ]]; then
  echo "⚠️  돌린 단계는 전부 통과했지만 못 돌린 단계가 있다 — **CI 와 동등하지 않다**."
  exit 3
fi
if [[ $QUICK -eq 1 ]]; then
  echo "✅ 돌린 단계는 전부 통과 — 다만 --quick 이라 test:postgres·build 는 안 봤다."
  exit 0
fi
echo "✅ CI 7단계 전부 통과 — Actions 가 멈춰 있어도 이게 녹색 판정이다."
