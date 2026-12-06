#!/bin/sh
set -e

# 부팅 시 DB 마이그레이션(멱등). DATABASE_URL(RDS)이 없으면 pglite(PGLITE_DATA_DIR)로 뜬다.
# 마이그레이션이 끝나기 전에는 Next.js가 뜨지 않으므로 compose healthcheck가 그걸 기다린다.
echo "[entrypoint] running db:migrate ..."
npx tsx scripts/migrate.mts

# 넘어온 CMD(npm start) 실행.
exec "$@"
