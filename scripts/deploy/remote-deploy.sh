#!/bin/bash
# EC2에서 실행되는 배포 스크립트. 빌드는 하지 않고 지정된 ECR SHA 이미지만 사용한다.
set -Eeuo pipefail

REGION="${AWS_REGION:-ap-northeast-2}"
ECR_REGISTRY=123456789012.dkr.ecr.ap-northeast-2.amazonaws.com
ECR_REPOSITORY=app
APP="${APP_DIR:-/srv/app}"
DATA_DIR="${DATA_DIR:-/data}"
PUBLIC_URL="${PUBLIC_URL:-https://example.com/api/health/ready}"
TARGET_IMAGE="${TARGET_IMAGE:?TARGET_IMAGE is required}"
# 루트 디스크(8GB)는 앱 이미지 1개가 ~900MB다. pull 한 장이 들어갈 여유가 없으면
# `no space left on device`로 배포가 통째로 실패한다(SCRUM-330). 2GiB를 하한으로 둔다.
MIN_FREE_KB="${MIN_FREE_KB:-2097152}"
ROLLBACK_ARMED=false
CURRENT_IMAGE=

expected_prefix="${ECR_REGISTRY}/${ECR_REPOSITORY}:"
target_tag="${TARGET_IMAGE#"$expected_prefix"}"
if [[ "$TARGET_IMAGE" != "$expected_prefix"* || ! "$target_tag" =~ ^[0-9a-f]{40}$ ]]; then
  echo "[deploy] invalid immutable image URI: $TARGET_IMAGE" >&2
  exit 2
fi

DEPLOY_LOG="$DATA_DIR/logs/deploy.log"
mkdir -p "$APP/secrets" "$APP/.deploy" "$DATA_DIR/logs/caddy"
touch "$DEPLOY_LOG"
chmod 640 "$DEPLOY_LOG"
# 줄마다 UTC 시각을 붙인다. 시각이 없으면 CloudWatch Agent 가 몇 초씩 묶어 읽은 시각만 남아서
# 앱 교체에 걸린 시간을 5초 단위로밖에 잴 수 없다(measure-deploy-impact.mjs, 2026-11-17).
stamp_lines() {
  local line
  while IFS= read -r line || [[ -n "$line" ]]; do
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$line"
  done
}
if [[ "${DEPLOY_LOG_TEE:-true}" == "true" ]]; then
  exec > >(stamp_lines | tee -a "$DEPLOY_LOG") 2> >(stamp_lines | tee -a "$DEPLOY_LOG" >&2)
fi
cd "$APP"

# 바꾸기 전 앱의 관리 화면 오류 — 앱 로그는 서버에만 있어(local 드라이버) 컨테이너를 바꾸면 사라진다(10/28 제품 지표 장애).
# 관리 화면 줄만 남긴다 — 회원 요청 로그는 Actions 로그로 내보내지 않는다.
echo "[deploy] recent admin errors before replace:"
docker compose logs --no-log-prefix --since 12h app 2>/dev/null | grep '"level":"error"' | grep -E '"route":"/admin|"event":"admin\.' | tail -n 10 | cut -c1-700 || true
# 최근 24시간 회원 API 오류(문의 원인 찾기) — 시각·경로·상태·오류만(회원 식별값은 로그에 없다).
echo "[deploy] recent API errors before replace:"
# 오류 줄 + 10초 넘게 걸린 줄(프록시가 끊으면 앱은 오류를 안 남긴다).
docker compose logs --no-log-prefix --since 24h app 2>/dev/null | grep '"route":"/api/' \
  | grep -E '"level":"error"|"durationMs":[0-9]{5,}|"event":"dashboard\.' | tail -n 30 \
  | while IFS= read -r line; do printf '%s\n' "$line" | grep -oE '"(timestamp|event|route|operation|status|durationMs|errorType|errorMessage)":("[^"]{0,400}|[0-9]+)' | tr '\n' ' '; echo; done || true
# Apple 웹 로그인 실패 원인(PC·Android) — 시각·이벤트·오류만 남긴다(회원 식별값은 로그에 없다).
echo "[deploy] recent Apple web login events before replace:"
docker compose logs --no-log-prefix --since 24h app 2>/dev/null | grep -E '"event":"auth\.apple\.web' | tail -n 20 \
  | while IFS= read -r line; do printf '%s\n' "$line" | grep -oE '"(timestamp|event|errorType|errorMessage)":"[^"]{0,600}' | tr '\n' ' '; echo; done || true

set_app_image() {
  local image="$1"
  local temp_file="$APP/.env.deploying"
  local release="${image##*:}"
  if [[ ! "$release" =~ ^[0-9a-f]{40}$ ]]; then
    release=unknown
  fi
  printf 'APP_IMAGE=%s\nAPP_RELEASE_SHA=%s\n' "$image" "$release" > "$temp_file"
  mv "$temp_file" "$APP/.env"
}

root_free_kb() {
  df -Pk / | awk 'NR == 2 { print $4 }'
}

# 인자로 받은 이미지만 남기고 나머지 blank-recall 태그 이미지를 지운다.
# 롤백에 필요한 재고는 "직전 이미지 1개"뿐이고, 그보다 오래된 SHA는 ECR에 남아 있다.
prune_app_images() {
  local repository="${ECR_REGISTRY}/${ECR_REPOSITORY}"
  local image kept keep
  while read -r image; do
    [[ -z "$image" ]] && continue
    # 파이프(printf | grep -q)로 가리면 grep 이 첫 줄에서 먼저 끝나 printf 가 SIGPIPE 를 받고,
    # pipefail 이 그 141 을 "남길 목록에 없음"으로 뒤집는다 — 2026-11-10 배포가 방금 받은 새 이미지를
    # 지우고 로그아웃 뒤 다시 받다가 실패했다. 셸 안에서만 비교한다.
    keep=false
    for kept in "$@"; do
      [[ "$image" == "$kept" ]] && keep=true
    done
    [[ "$keep" == true ]] && continue
    echo "[deploy] removing stale app image: $image"
    docker rmi "$image" >/dev/null 2>&1 \
      || echo "[deploy] could not remove $image (still referenced?)"
  done < <(docker images --filter "reference=${repository}" --format '{{.Repository}}:{{.Tag}}')
}

reclaim_disk() {
  echo "[deploy] reclaiming disk, keeping: ${*:-none}"
  prune_app_images "$@"
  docker image prune -f || true
  # 서버는 빌드하지 않지만(SCRUM-238) 무빌드 전환 이전의 캐시가 남아 있다.
  docker builder prune -af || true
  echo "[deploy] root free after reclaim: $(root_free_kb) KiB"
}

wait_for_healthy() {
  local service="$1" attempts="$2" container_id state restarts
  for attempt in $(seq 1 "$attempts"); do
    container_id="$(docker compose ps -q "$service" 2>/dev/null || true)"
    state=missing
    restarts=0
    if [[ -n "$container_id" ]]; then
      read -r state restarts < <(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}} {{.RestartCount}}' "$container_id" 2>/dev/null || true) || true
    fi
    echo "[deploy] $service health [$attempt/$attempts]: ${state:-unknown}"
    if [[ "$state" == "healthy" ]]; then
      return 0
    fi
    if [[ "$state" == "exited" || "$state" == "dead" ]]; then
      docker compose logs --tail=200 "$service" || true
      return 1
    fi
    # restart: unless-stopped 라 시작 직후 죽는 컨테이너는 exited 로 남지 않고 계속 다시 뜬다 —
    # 상태만 보면 starting/unhealthy 라 끝까지 기다리게 된다 (SCRUM-700).
    if [[ "${restarts:-0}" =~ ^[0-9]+$ && "${restarts:-0}" -ge 2 ]]; then
      echo "[deploy] $service is crash-looping (restarts=$restarts); giving up early"
      docker compose logs --tail=200 "$service" || true
      return 1
    fi
    sleep 5
  done
  docker compose logs --tail=200 "$service" || true
  return 1
}

wait_for_app() {
  wait_for_healthy app 36
}

# 사이드카(caddy·litellm)는 입력이 그대로이고 살아 있으면 다시 만들지 않는다. 다시 만드는 몇 초~수십 초
# 동안 caddy 면 사이트 접속이, litellm 이면 채점 호출이 끊긴다. 서비스 정의 변경은 compose 가 직접 감지해
# 다시 만들지만, bind mount 한 파일 내용과 :2 같은 움직이는 태그의 실제 이미지는 감지하지 못해서
# 그 둘을 지문으로 남겨 비교한다. 지문은 healthy 확인 뒤에만 저장해 실패한 배포가 다음 배포를 속이지 않게 한다.
up_sidecar() {
  local service="$1"
  shift
  local image fingerprint previous container_id state
  image="$(docker compose config --format json \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"][sys.argv[1]]["image"])' "$service")"
  fingerprint="$(
    { docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || echo "missing $image"
      sha256sum "$@"; } | sha256sum | cut -d ' ' -f 1
  )"
  (umask 077; printf '%s\n' "$fingerprint" > "$APP/.deploy/$service.fingerprint.pending")
  previous="$(cat "$APP/.deploy/$service.fingerprint" 2>/dev/null || true)"
  container_id="$(docker compose ps -q "$service" 2>/dev/null || true)"
  state="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true)"
  if [[ "$fingerprint" == "$previous" && ( "$state" == healthy || "$state" == running ) ]]; then
    echo "[deploy] reusing unchanged $service ($state)"
    docker compose up -d --no-build --no-deps "$service"
  else
    echo "[deploy] recreating $service (fingerprint ${previous:0:12}→${fingerprint:0:12}, state ${state:-missing})"
    docker compose up -d --no-build --no-deps --force-recreate "$service"
  fi
}

save_sidecar_fingerprint() {
  mv "$APP/.deploy/$1.fingerprint.pending" "$APP/.deploy/$1.fingerprint"
}

# LLM 프록시 사이드카(SCRUM-521). 키가 SSM 에 없으면 띄우지 않는다 — 앱이 vertex 직접
# 호출이면 프록시가 없어도 되고, litellm 을 쓰겠다고 했는데 키가 없으면 여기서 멈춘다
# (앱을 바꾸기 전이라 롤백할 것도 없다). 이미지는 고정 태그라 pull 은 첫 배포 한 번뿐이다.
start_litellm() {
  if ! grep -Eq '^LITELLM_MASTER_KEY=.+' "$APP/.env.litellm"; then
    if grep -Eq '^ANALYSIS_(STRUCTURE_|GRADE_TEXT_|GRADE_IMAGE_|EXTRACT_|GRADE_)?PROVIDER=litellm$' "$APP/.env.production"; then
      echo "[deploy] ANALYSIS_PROVIDER=litellm requires /app/prod/env/LITELLM_MASTER_KEY" >&2
      return 1
    fi
    echo "[deploy] LITELLM_MASTER_KEY is not set; leaving the litellm sidecar down"
    docker compose stop litellm >/dev/null 2>&1 || true
    return 0
  fi
  # 폴백은 앱이 한다(SCRUM-562) — 프록시 config 에는 fallbacks 가 없다. 앱이 프록시를 쓰는데 후보 목록
  # (ANALYSIS_<SLOT>_FALLBACK_MODELS / ANALYSIS_FALLBACK_MODELS)이 하나도 없으면 폴백이 아예 없는 배포라
  # 여기서 멈춘다. 일부러 그렇게 배포하려면 ANALYSIS_ALLOW_NO_FALLBACK=1 을 SSM 에 둔다.
  if grep -Eq '^ANALYSIS_(STRUCTURE_|GRADE_TEXT_|GRADE_IMAGE_|EXTRACT_|GRADE_)?PROVIDER=litellm$' "$APP/.env.production" \
    && ! grep -Eq '^ANALYSIS_([A-Z_]+_)?FALLBACK_MODELS=.+' "$APP/.env.production" \
    && ! grep -Eq '^ANALYSIS_ALLOW_NO_FALLBACK=1$' "$APP/.env.production"; then
    echo "[deploy] ANALYSIS_PROVIDER=litellm but no ANALYSIS_*_FALLBACK_MODELS in SSM — the proxy has no fallbacks of its own (SCRUM-562). Set the chains or ANALYSIS_ALLOW_NO_FALLBACK=1" >&2
    return 1
  fi
  free_kb="$(root_free_kb)"
  if [[ "$free_kb" -lt "$MIN_FREE_KB" ]]; then
    echo "[deploy] free space is below the minimum before the litellm pull; cleaning up"
    reclaim_disk "$TARGET_IMAGE" ${CURRENT_IMAGE:+"$CURRENT_IMAGE"}
  fi
  echo "[deploy] starting LiteLLM sidecar"
  docker compose pull --quiet litellm
  up_sidecar litellm .env.litellm infra/litellm/config.yaml
  wait_for_healthy litellm 24
  save_sidecar_fingerprint litellm
}

wait_for_https() {
  for attempt in $(seq 1 30); do
    if curl --fail --silent --show-error --connect-timeout 5 --max-time 15 "$PUBLIC_URL" >/dev/null; then
      echo "[deploy] public HTTPS healthy"
      return 0
    fi
    echo "[deploy] public HTTPS [$attempt/30]: waiting"
    sleep 5
  done
  return 1
}

rollback_on_error() {
  local original_exit="${1:-$?}"
  trap - ERR TERM INT
  set +e
  echo "[deploy] deployment failed (exit=$original_exit)" >&2
  docker compose ps >&2
  docker compose logs --tail=200 app caddy litellm >&2

  if [[ "$ROLLBACK_ARMED" == "true" && -n "$CURRENT_IMAGE" && "$CURRENT_IMAGE" != "$TARGET_IMAGE" ]]; then
    echo "[deploy] rolling back to $CURRENT_IMAGE" >&2
    set_app_image "$CURRENT_IMAGE"
    if ! docker image inspect "$CURRENT_IMAGE" >/dev/null 2>&1; then
      docker pull "$CURRENT_IMAGE"
    fi
    docker compose up -d --no-build --no-deps --force-recreate app
    if wait_for_app; then
      docker compose up -d --no-build --no-deps --force-recreate caddy
      if wait_for_https; then
        echo "[deploy] rollback succeeded: $CURRENT_IMAGE" >&2
      else
        echo "[deploy] rollback app started, but public HTTPS is unhealthy" >&2
      fi
    else
      echo "[deploy] rollback failed: previous app is unhealthy" >&2
    fi
  else
    echo "[deploy] rollback image is unavailable; existing containers were not replaced before this failure" >&2
  fi
  exit "$original_exit"
}
trap 'rollback_on_error $?' ERR
trap 'rollback_on_error 143' TERM INT

# `| head -n 1` 를 쓰지 않는다(SCRUM-251): 리더가 첫 줄만 읽고 파이프를 닫으면
# 앞단이 SIGPIPE(141)로 죽고, set -o pipefail 때문에 배포 전체가 141로 실패한다.
# 출력을 통째로 받아 첫 줄만 취하면 같은 결과를 결정적으로 얻는다.
current_container_ids="$(docker ps -a \
  --filter 'label=com.docker.compose.project=blank-recall' \
  --filter 'label=com.docker.compose.service=app' \
  --format '{{.ID}}')"
current_container="${current_container_ids%%$'\n'*}"
if [[ -n "$current_container" ]]; then
  CURRENT_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$current_container")"
fi
echo "[deploy] current image: ${CURRENT_IMAGE:-none}"
echo "[deploy] target image:  $TARGET_IMAGE"

echo "[deploy] regenerating runtime configuration from SSM"
env_temp="$(mktemp "$APP/.env.production.XXXXXX")"
chmod 600 "$env_temp"
for name in $(aws ssm get-parameters-by-path \
  --path /app/prod/env \
  --region "$REGION" \
  --query 'Parameters[].Name' \
  --output text); do
  key="$(basename "$name")"
  value="$(aws ssm get-parameter \
    --name "$name" \
    --with-decryption \
    --region "$REGION" \
    --query 'Parameter.Value' \
    --output text)"
  # env 파일은 한 줄 값만 — 여러 줄(PEM 등)은 첫 줄만 남아 키가 깨진다(11/10 APPLE_PRIVATE_KEY). 개행은 \n 으로.
  printf '%s=%s\n' "$key" "${value//$'\n'/\\n}" >> "$env_temp"
  # 키 모양만(값은 안 찍는다) — Apple 서명 실패 원인 확인용.
  if [[ "$key" == "APPLE_PRIVATE_KEY" ]]; then
    printf '[deploy] APPLE_PRIVATE_KEY shape: %s chars, %s lines, BEGIN=%s, escaped-n=%s\n' \
      "${#value}" "$(printf '%s\n' "$value" | wc -l | tr -d ' ')" \
      "$([[ "$value" == *"-----BEGIN"* ]] && echo yes || echo no)" "$([[ "$value" == *'\n'* ]] && echo yes || echo no)"
  fi
done
mv "$env_temp" "$APP/.env.production"

# LiteLLM 사이드카 env(SCRUM-521). 서드파티 이미지에는 프록시가 쓰는 키만 준다 —
# DB·카카오·세션 비밀은 .env.production 에만 남는다. 키 목록은 infra/litellm/config.yaml 의
# os.environ/ 참조와 같아야 한다.
litellm_env_temp="$(mktemp "$APP/.env.litellm.XXXXXX")"
chmod 600 "$litellm_env_temp"
grep -E '^(LITELLM_MASTER_KEY|LITELLM_LOG|ANTHROPIC_API_KEY|OPENAI_API_KEY)=' \
  "$APP/.env.production" > "$litellm_env_temp" || true
mv "$litellm_env_temp" "$APP/.env.litellm"

vertex_temp="$(mktemp "$APP/secrets/vertex-sa.json.XXXXXX")"
aws ssm get-parameter \
  --name /app/prod/vertex-sa-json \
  --with-decryption \
  --region "$REGION" \
  --query 'Parameter.Value' \
  --output text > "$vertex_temp"
chmod 600 "$vertex_temp"
mv "$vertex_temp" "$APP/secrets/vertex-sa.json"

# pull 은 여기서 실패하면 되돌릴 것도 없이 배포가 끝난다. 실패하고 나서 치우는 것보다
# 미리 치우고 시작하는 편이 낫다. 아직 롤백 대상은 CURRENT_IMAGE 하나뿐이라 그것만 남긴다.
free_kb="$(root_free_kb)"
echo "[deploy] root free: ${free_kb} KiB (minimum ${MIN_FREE_KB} KiB)"
if [[ "$free_kb" -lt "$MIN_FREE_KB" ]]; then
  echo "[deploy] free space is below the minimum; cleaning up before pull"
  reclaim_disk ${CURRENT_IMAGE:+"$CURRENT_IMAGE"}
fi

echo "[deploy] authenticating and pulling image"
# 비밀번호는 파일·argv 에 남기지 않으려고 파이프로 넘긴다. 다만 docker login 이
# stdin 을 다 읽기 전에 끝나면 앞단 aws 가 SIGPIPE(141)로 죽고 pipefail 이 그
# 141 을 배포 실패로 만든다(SCRUM-251). 이 구간만 pipefail 을 끄고, 우리가 실제로
# 알아야 하는 docker login 의 종료 코드를 PIPESTATUS 로 직접 검사한다.
set +o pipefail
aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin "$ECR_REGISTRY"
docker_login_status="${PIPESTATUS[1]}"
set -o pipefail
if [[ "$docker_login_status" -ne 0 ]]; then
  echo "[deploy] docker login failed (exit=$docker_login_status)" >&2
  exit "$docker_login_status"
fi
docker pull "$TARGET_IMAGE"
docker logout "$ECR_REGISTRY" >/dev/null 2>&1 || true

# 앱을 바꾸기 전에 프록시부터. 여기서 실패하면 롤백 대상이 없고(앱은 그대로) 배포만 멈춘다.
start_litellm

ROLLBACK_ARMED=true
set_app_image "$TARGET_IMAGE"

echo "[deploy] starting app without a host build"
docker compose up -d --no-build --no-deps --force-recreate app
wait_for_app

echo "[deploy] starting Caddy after app readiness"
up_sidecar caddy Caddyfile
wait_for_https
save_sidecar_fingerprint caddy

ROLLBACK_ARMED=false
trap - ERR TERM INT
if [[ -n "$CURRENT_IMAGE" && "$CURRENT_IMAGE" != "$TARGET_IMAGE" ]]; then
  printf '%s\n' "$CURRENT_IMAGE" > "$APP/.deploy/previous-image"
fi
printf '%s\n' "$TARGET_IMAGE" > "$APP/.deploy/current-image"

# dangling 레이어만 지우던 예전 방식으로는 배포마다 ~900MB짜리 앱 이미지가 쌓여
# 루트 디스크 8GB를 채웠다(SCRUM-330). 현재·직전 이미지 2개만 남긴다.
reclaim_disk "$TARGET_IMAGE" ${CURRENT_IMAGE:+"$CURRENT_IMAGE"}
echo "[deploy] deployment succeeded"
docker compose ps
