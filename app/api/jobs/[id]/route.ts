import { withRequestObservability } from "../../../../lib/observability/http";
import { NextResponse } from "next/server";
import { readActor } from "../../../../lib/auth/actor";
import { countQueuedBefore, getAnalysisJobForUser, jobResultCleared } from "../../../../lib/analysis/jobs";
import { getAnalysisGate } from "../../../../lib/analysis/gate";
import { noteStructurePolled } from "../../../../lib/push/structureDone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 비동기 분석 job 상태 조회 (SCRUM-319). 클라이언트가 2초마다 폴링한다.
 *
 * - 소유자만 본다. 남의 id는 존재 여부도 알 수 없게 404.
 * - `queued`면 `position`(앞에 몇 건)과 게이트 대기열 길이를 실어 "왜 기다리는지"를
 *   화면이 말할 수 있게 한다.
 * - `running`이면 `partial`(구조화 스트리밍이 지금까지 낸 대주제)을 싣는다. 로딩 화면의
 *   진행 미리보기 전용이며 학습·저장·채점에는 쓰지 않는다.
 * - `done`이면 `result`(커리큘럼), `failed`면 `error`(사용자 문장).
 * - 캐시 금지 — 프록시가 옛 상태를 돌려주면 폴링이 영영 안 끝난다.
 */
async function GETHandler(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await readActor();
  const { id } = await params;
  const job = await getAnalysisJobForUser(id, actor.userId);
  // 결과를 비운 지난 job(7일 뒤)은 예전에 행이 지워졌던 때와 같은 404 로 답한다.
  if (!job || jobResultCleared(job)) {
    return NextResponse.json(
      { error: "작업을 찾을 수 없습니다." },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  // 대기 화면이 보고 있다 — 이 job 이 끝날 때 완료 알림을 건너뛴다(SCRUM-720).
  if (job.kind === "structure" && (job.status === "queued" || job.status === "running")) {
    noteStructurePolled(job.id);
  }

  const body: Record<string, unknown> = {
    jobId: job.id,
    kind: job.kind,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
  if (job.status === "queued") {
    body.position = await countQueuedBefore(job);
    body.gateQueued = getAnalysisGate().queuedCount;
  } else if (job.status === "running") {
    // 완성된 대주제도 '정리 중' 대주제도 없으면 필드를 비운다 — 화면이 그릴 것이 없다.
    // 완성이 0개라도 '정리 중'이 있으면 내준다(SCRUM-557): 그 한 줄이 목록보다 먼저 뜬다.
    // 그림 찾기 결과(SCRUM-645)도 그릴 것이다 — 구조화 미리보기보다 먼저 올 수 있다.
    if (
      job.partial &&
      (job.partial.topics.length > 0 || job.partial.pending || job.partial.figures)
    )
      body.partial = job.partial;
  } else if (job.status === "done") {
    body.result = job.result;
  } else if (job.status === "failed") {
    body.error = job.error ?? "분석에 실패했어요. 다시 시도해 주세요.";
  }

  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}

export const GET = withRequestObservability(GETHandler);
