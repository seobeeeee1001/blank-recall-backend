import { analyticsRequestContext } from "../../../lib/analytics/requestContext";
import { withRequestObservability } from "../../../lib/observability/http";
import { logError } from "../../../lib/observability/logger";
import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import {
  analysisAvailabilityDenial,
  guardDenialResponse,
} from "../../../lib/analysis/guard";
import {
  AnalysisJobAdmissionError,
  createAnalysisJob,
  failedJobInputWithinRetention,
  getAnalysisJobForUser,
  preflightAnalysisJobAdmission,
} from "../../../lib/analysis/jobs";
import { kickAnalysisRunner } from "../../../lib/analysis/jobRunner";
import { parseUploadedFiles } from "../../../lib/analysis/studySource";
import { loginRequiredResponse, readMember } from "../../../lib/auth/actor";
import {
  deleteJobInputs,
  jobInputsExist,
  storeJobInputs,
} from "../../../lib/images/store";
import {
  DEFAULT_RESOLUTION_LEVEL,
  resolutionLevelSchema,
} from "../../../lib/analysis/types";
import { recordServerProductMetric } from "../../../lib/metrics/server";
import {
  normalizeAnalysisQueueRejectionReason,
  recordAnalysisQueueAdmitted,
  recordAnalysisQueueIdempotentReused,
  recordAnalysisQueueRejected,
  recordAnalysisQueueRequested,
} from "../../../lib/analysis/queueObservability";
import { requireAiTransferConsent } from "../../../lib/consent/aiTransferServer";

export const runtime = "nodejs";

const IMAGE_FIELD_ALIASES = ["studyImage", "sourceImage", "materialImage"];

/** 폼 값(문자열)로 온 해상도 레벨을 검증한다. 없으면 기본 레벨. */
function parseLevel(raw: FormDataEntryValue | null) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return DEFAULT_RESOLUTION_LEVEL;
  }

  return resolutionLevelSchema.parse(Number(raw));
}

/**
 * 별칭 필드들에 담긴 업로드 파일을 모두 모은다. 같은 필드 이름으로 여러 번
 * append 하면 이미지 여러 장 업로드가 된다(SCRUM-202).
 */
function getUploadedFiles(formData: FormData, aliases: readonly string[]) {
  const files: File[] = [];
  for (const alias of aliases) {
    for (const value of formData.getAll(alias)) {
      if (value instanceof File) {
        files.push(value);
      }
    }
  }
  return files;
}

function errorResponse(message: string, status: number, code?: string) {
  return NextResponse.json({ error: message, ...(code ? { code } : {}) }, { status });
}

/** 202 + jobId. 클라이언트는 `GET /api/jobs/:id`로 폴링한다(SCRUM-319). */
function acceptedResponse(jobId: string, status: string) {
  return NextResponse.json({ jobId, status }, { status: 202 });
}

/**
 * 구조화 요청을 job으로 받는다(SCRUM-319). 검증·입구 보호·입력 저장·job
 * 생성까지만 여기서 하고 202를 돌려준 뒤, 실제 분석은 `jobRunner`가 백그라운드로 돈다.
 * 예전에는 이 핸들러가 30~60초 동안 응답을 붙잡고 있었다 — 새로고침·네트워크 끊김이면
 * 결과를 받을 길이 없었다.
 */
async function POSTHandler(request: Request) {
  // 사용자 콘텐츠가 외부 AI 로 가는 라우트 — 동의가 없으면 본문을 읽기 전에 428(SCRUM-618).
  const consentRequired = await requireAiTransferConsent(request);
  if (consentRequired) return consentRequired;
  // 회원만 받는다. 화면만 가입을 먼저 받던 때는 게스트 쿠키를 바꿔 가며 서버 하루 상한을 채울 수 있었다.
  const actor = await readMember();
  if (!actor) return loginRequiredResponse();
  let storedKeys: string[] = [];
  let handedOff = false;
  let queueRequestRecorded = false;
  const recordQueueRequestOnce = () => {
    if (queueRequestRecorded) return;
    queueRequestRecorded = true;
    recordAnalysisQueueRequested("structure");
  };

  try {
    const formData = await request.formData();
    const studyFiles = getUploadedFiles(formData, IMAGE_FIELD_ALIASES);

    if (studyFiles.length === 0) {
      return errorResponse("학습 자료 파일이 필요합니다.", 400);
    }

    const sessionRaw = formData.get("sessionId");
    const sessionId = typeof sessionRaw === "string" ? sessionRaw : null;

    // 클라이언트가 미리 만들어 둔 초안 자료 id. job id로도 쓴다 —
    // 같은 자료를 다시 제출해도 job 하나(멱등).
    const materialRaw = formData.get("materialId");
    const materialId = typeof materialRaw === "string" && materialRaw ? materialRaw : null;
    const level = parseLevel(formData.get("level"));
    // 분석이 성공하면 서버가 이 폴더에 자료를 만든다. 남의 폴더면 저장할 때 루트로 간다.
    const folderRaw = formData.get("folderId");
    const folderId = typeof folderRaw === "string" && folderRaw ? folderRaw : null;

    const jobId = materialId ?? randomUUID();

    // 이미 같은 자료의 job이 있으면(더블클릭·새로고침 뒤 재제출) 그 job을 돌려준다.
    // 실패한 job은 아래에서 새 입력으로 되살린다.
    const existing = await getAnalysisJobForUser(jobId, actor.userId);
    if (existing && existing.status !== "failed") {
      recordQueueRequestOnce();
      recordAnalysisQueueIdempotentReused("structure", existing.status);
      return acceptedResponse(existing.id, existing.status);
    }

    const unavailable = analysisAvailabilityDenial("structure");
    if (unavailable) {
      recordQueueRequestOnce();
      recordAnalysisQueueRejected(
        "structure",
        normalizeAnalysisQueueRejectionReason(unavailable.code),
      );
      return guardDenialResponse(unavailable);
    }

    recordQueueRequestOnce();

    // 실패 뒤 90일 안에는 기존 S3 입력을 그대로 되살린다. HEAD로 전부 남아
    // 있음을 확인하므로 일부 유실된 묶음을 분석하거나 같은 원본을 다시 올리지 않는다.
    // 크레딧도 그 입력의 값을 그대로 쓴다(크레딧 전에 실패한 입력이면 없어서 5로 센다).
    if (existing && failedJobInputWithinRetention(existing)) {
      const retainedFiles = existing.input.source.type === "upload"
        ? existing.input.source.files
        : [];
      if (await jobInputsExist(retainedFiles.map((file) => file.key))) {
        const { job, created } = await createAnalysisJob({
          id: jobId,
          userId: actor.userId,
          kind: "structure",
          limitMemberDaily: true,
          input: {
            ...existing.input,
            analyticsContext: analyticsRequestContext(request),
            level,
            sessionId,
            materialId,
            guestTrial: null,
            memberUserId: actor.userId,
            folderId,
          },
        });
        if (created) {
          handedOff = true;
          recordAnalysisQueueAdmitted("structure");
          kickAnalysisRunner();
        } else {
          recordAnalysisQueueIdempotentReused("structure", job.status);
        }
        return acceptedResponse(job.id, job.status);
      }
    }

    // 큐가 이미 찼거나 사용자가 다른 분석을 실행 중이면 파일을 Buffer로 복사하고
    // S3에 쓰기 전에 거절한다. 이 검사는 자리를 예약하지 않으므로 createAnalysisJob이
    // 같은 조건을 transaction 안에서 다시 확인해 동시 요청 경합을 막는다.
    const preflightExisting = await preflightAnalysisJobAdmission({
      id: jobId,
      userId: actor.userId,
      limitMemberDaily: true,
    });
    if (preflightExisting) {
      recordAnalysisQueueIdempotentReused("structure", preflightExisting.status);
      return acceptedResponse(preflightExisting.id, preflightExisting.status);
    }

    // SCRUM-442: PDF와 함께 온 페이지 렌더(그림 검출용). 없으면 빈 배열.
    const pageRenders = getUploadedFiles(formData, ["pageRender"]);
    const parsed = await parseUploadedFiles(studyFiles, pageRenders);
    // 입력을 프로세스 밖에 둔다 — 재시작 뒤에도 job을 다시 돌릴 수 있게.
    // 같은 job을 동시에 올린 요청끼리 S3 key를 공유하면 loser의 cleanup이 winner 입력을
    // 지울 수 있다. admission 전 임시 입력은 요청별 namespace에 둔다.
    storedKeys = await storeJobInputs(`${jobId}-${randomUUID()}`, parsed.files);

    const { job, created } = await createAnalysisJob({
      id: jobId,
      userId: actor.userId,
      kind: "structure",
      limitMemberDaily: true,
      input: {
        analyticsContext: analyticsRequestContext(request),
        source: {
          type: "upload",
          files: storedKeys.map((key, index) => ({
            key,
            mimeType: parsed.files[index].contentType,
          })),
          text: parsed.text,
          filename: parsed.filename,
        },
        credits: parsed.credits,
        level,
        sessionId,
        materialId,
        guestTrial: null,
        memberUserId: actor.userId,
        sourceKind: parsed.sourceKind,
        folderId,
      },
    });
    if (!created) {
      // 같은 요청이 거의 동시에 두 번 왔다. 먼저 만든 쪽의 job을 돌려주고 우리 입력은 버린다.
      recordAnalysisQueueIdempotentReused("structure", job.status);
      return acceptedResponse(job.id, job.status);
    }

    handedOff = true;
    // TTL 안 입력이라도 일부가 사라졌다면 새 요청별 namespace로 교체한다.
    // DB가 새 참조를 소유한 뒤에만 예전의 남은 조각을 정리한다.
    const replacedKeys = existing?.input.source.type === "upload"
      ? existing.input.source.files.map((file) => file.key)
      : [];
    if (replacedKeys.length > 0) await deleteJobInputs(replacedKeys);

    // DB admission 뒤부터 새 입력 수명은 job·draft·purge 경로의 몫이다.
    recordAnalysisQueueAdmitted("structure");
    kickAnalysisRunner();
    try {
      await recordServerProductMetric({
        eventName: "new_upload_started",
        dedupeKey: materialId ?? sessionId ?? `upload:${studyFiles.length}`,
        memberUserId: actor.userId,
        reviewType: "initial",
        sourceKind: parsed.sourceKind,
      });
    } catch (metricError) {
      logError("analysis.structure.metric_failed", metricError);
    }
    return acceptedResponse(job.id, job.status);
  } catch (error) {
    logError("analysis.structure.rejected", error);
    if (error instanceof AnalysisJobAdmissionError) {
      if (queueRequestRecorded) {
        recordAnalysisQueueRejected(
          "structure",
          normalizeAnalysisQueueRejectionReason(error.code),
        );
      }
      return guardDenialResponse(error);
    }
    if (error instanceof Error) {
      return errorResponse(error.message, 400);
    }
    return errorResponse("Unexpected analysis error.", 500);
  } finally {
    if (!handedOff) {
      if (storedKeys.length > 0) await deleteJobInputs(storedKeys);
    }
  }
}

export const POST = withRequestObservability(POSTHandler);
