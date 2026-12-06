# syntax=docker/dockerfile:1

# ---- build stage ----
# node:22 (glibc/bookworm) — node:sqlite 내장 + sharp prebuilt(glibc) 호환.
# alpine(musl)은 sharp 바이너리 이슈가 있어 쓰지 않는다.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# NEXT_PUBLIC_* 는 next build 가 브라우저 번들에 문자열로 박아넣으므로, 런타임
# env_file(.env.production)로는 절대 반영되지 않는다 — 빌드 시점에 있어야 한다.
# 비워두면 분석은 no-op 이라 로컬·CI 빌드는 인자 없이 그대로 돌아간다.
# 운영 값은 운영 workflow가 SSM에서 읽어 전달한다. 공용 개발 서버는 세 integration을 끄기 위해 빈 값으로 빌드한다.
ARG NEXT_PUBLIC_ANALYTICS_ENV=""
ENV NEXT_PUBLIC_ANALYTICS_ENV=$NEXT_PUBLIC_ANALYTICS_ENV
ARG NEXT_PUBLIC_AMPLITUDE_API_KEY=""
ENV NEXT_PUBLIC_AMPLITUDE_API_KEY=$NEXT_PUBLIC_AMPLITUDE_API_KEY
ARG NEXT_PUBLIC_META_PIXEL_ID=""
ENV NEXT_PUBLIC_META_PIXEL_ID=$NEXT_PUBLIC_META_PIXEL_ID
ARG NEXT_PUBLIC_CHANNEL_PLUGIN_KEY=""
ENV NEXT_PUBLIC_CHANNEL_PLUGIN_KEY=$NEXT_PUBLIC_CHANNEL_PLUGIN_KEY
ARG NEXT_PUBLIC_KICHUL_CHANNEL_PLUGIN_KEY=""
ENV NEXT_PUBLIC_KICHUL_CHANNEL_PLUGIN_KEY=$NEXT_PUBLIC_KICHUL_CHANNEL_PLUGIN_KEY
ARG CSP_REPORT_ONLY_ENABLED="0"
ENV CSP_REPORT_ONLY_ENABLED=$CSP_REPORT_ONLY_ENABLED
# next build (CI와 동일). 위 공개 키 외의 시크릿 없이 빌드된다.
RUN npm run build

# ---- runtime stage ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
# libuv 스레드풀(기본 4). sharp 인코딩·파일 I/O·주소 조회(dns.lookup)가 같이 쓴다. 4개가 이미지
# 인코딩으로 차면 새 DB·외부 연결의 주소 조회가 밀려 5초 제한에 걸린다(2026-10-13 운영).
# 프로세스 시작 전에만 먹는 값이라 여기에 둔다. .env.production(SSM)의 같은 이름이 이 값을 덮는다.
ENV UV_THREADPOOL_SIZE=16

# 런타임에 필요한 것만 복사.
# sharp/node:sqlite 는 node_modules·내장이라 그대로 필요하고,
# db/*.sql(스키마), scripts(migrate/운영 명령), scripts가 import하는 lib 소스,
# next.config, .next.nosync(빌드 산출물)이 있어야 한다.
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next.nosync ./.next.nosync
COPY --from=build /app/public ./public
COPY --from=build /app/next.config.ts ./next.config.ts
COPY --from=build /app/tsconfig.json ./tsconfig.json
COPY --from=build /app/db ./db
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/lib ./lib
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000
# 부팅 시 db:migrate 실행 후 next start. Node가 PID 1이어야 Docker SIGTERM을 직접 받아
# 관측 전송을 마친 다음 Next.js 종료 핸들러를 실행한다(npm/shell 중간 프로세스 없음).
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "node_modules/next/dist/bin/next", "start"]
