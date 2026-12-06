// [발췌] 이 파일은 원본 2782줄 중 일부를 발췌한 것입니다.
import { enqueueAnalytics } from "../analytics/outbox";
import { splitWordChoiceKey, wordChoiceKey } from "../ui/wordChoice";
import { lockReviewRequest, reviewRequestHash } from "./reviewSaveRequests";
import { randomUUID } from "node:crypto";
import { materialLanguage, normalizeResolutionLevel, topicSections, type Curriculum, type MaterialLanguage } from "../analysis/types";
import type { FigureLabels, StoredFigure } from "../analysis/figures";
import { curriculumIdentity, curriculumTopicIdentity } from "../analysis/curriculumIdentity";
import { listMaskedFigureIds, readFigureLabels } from "../images/store";
import { figureIdOfTopic, labelsToAnswers, reportFigure } from "../ui/figureLabels";
import { applyFigureTopics } from "../analysis/figureTopics";
import type { ReportFigure, TopicHintReport, TopicResult } from "../ui/types";
import type { TopicGradeStatus as TopicPointStatus } from "../analysis/types";
import { storageKeysFromJobInput } from "./accountDeletion";
import { keepDeletedJobCredits } from "../analysis/jobs";
import { dbMany, dbOne, dbRun, withTransaction } from "./client";
import { computeOverallScore } from "../analysis/score";
import { clozeCaptures, matchBlankFills } from "../analysis/cloze";
import { hiddenWords } from "../analysis/reviewBlanks";
import { verdictForScore } from "../ui/adapter";

// =============================================================================
// 학습 자료 파일시스템 리포지토리
//   folders / materials / review_sessions / review_topic_results /
//   review_point_results 를 다룬다. filesystem-schema.sql 참조.
//
// 규칙: 정식 복습(처음부터 새로 복습)만 review_sessions에 회차를 추가한다.
//       '틀린 부분/폴더 복습'은 status != 'correct' 조회만 하는 읽기 파생 동작.
// =============================================================================

export type SourceKind = "image" | "pdf" | "text";
export type ReviewInputMode = "text" | "image";

// [발췌] 생략: 폴더·자료 요약·복습 회차·오답 항목 레코드 타입 (원본 약 66줄)
// [발췌] 생략: 폴더 목록·생성·이름 변경·이동·삭제, 휴지통 조회·복원·영구 삭제 (원본 약 593줄)
// [발췌] 생략: 자료 목록 SELECT, 원본 경로 인코딩, 행 변환, 목록 계획 진단 (원본 약 110줄)

export interface CreateMaterialDraftInput {
  /** 클라이언트가 만든 자료 id. 같은 값으로 다시 부르면 중복 생성되지 않는다. */
  materialId: string;
  userId: string;
  title: string;
  folderId?: string | null;
  sourceKind: SourceKind;
  sourceText?: string | null;
  curriculum: Curriculum;
  /** null identifies legacy browser input whose source is not recoverable. */
  baseCurriculum?: Curriculum | null;
  /** Initial-analysis replays must not overwrite subsequent content edits. */
  replaceExisting?: boolean;
  level: number;
}

class AnalyzedMaterialOwnershipError extends Error {
  constructor(readonly materialId: string) {
    super(`material ${materialId} belongs to another user`);
    this.name = "AnalyzedMaterialOwnershipError";
  }
}

/**
 * 새 자료 분석이 성공하는 **그 트랜잭션 안에서** 자료 행을 만든다.
 *
 * 회원 하루 한도는 성공한 분석을 센다. 예전에는 자료 행을 화면이 결과를 받은 뒤
 * `/draft`로 따로 만들어서, 그 사이에 탭을 닫으면 한도는 깎였는데 자료가 없었다
 * (10/14 성공 769건 중 63건). 분석 job 의 done 과 같은 트랜잭션에 묶어 "센 것 = 받은 것"으로 맞춘다.
 *
 * 이미 있으면 건드리지 않는다. 남의 자료 id 면 던져서 done 까지 되돌린다 — 그 분석은
 * 실패로 닫혀 한도를 돌려받는다. 폴더는 지금도 이 사용자의 것일 때만 붙인다
 * (분석 도중 지운 폴더면 루트).
 */
export async function insertAnalyzedMaterial(
  input: CreateMaterialDraftInput,
): Promise<"created" | "exists"> {
  const existing = await dbOne<{ user_id: string }>(
    "SELECT user_id FROM materials WHERE id = ?",
    [input.materialId],
  );
  if (existing) {
    if (existing.user_id !== input.userId) throw new AnalyzedMaterialOwnershipError(input.materialId);
    return "exists";
  }
  const now = new Date().toISOString();
  await dbRun(
    `INSERT INTO materials
       (id, user_id, folder_id, title, source_kind, source_path, source_text,
        curriculum_json, base_curriculum_json, topic_count, default_level, language, sort_order, created_at, updated_at)
     VALUES (?, ?, (SELECT id FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL),
             ?, ?, NULL, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      input.materialId,
      input.userId,
      input.folderId ?? null,
      input.userId,
      input.title,
      input.sourceKind,
      input.sourceText ?? null,
      JSON.stringify(input.curriculum),
      JSON.stringify(input.curriculum),
      input.curriculum.topics.length,
      input.level,
      input.curriculum.language ?? null,
      now,
      now,
    ],
  );
  return "created";
}

/**
 * 구조화가 끝난 시점에 자료를 미리 만든다(SCRUM-198).
 *
 * 회차 없이 자료만 있는 상태 = "진행 중". 학습을 끝내면 saveReviewSession 이
 * 같은 materialId 로 회차를 추가하므로 재학습과 같은 경로를 탄다. 흐름 중간에
 * 이탈해도 커리큘럼이 서버에 있어 구조화 LLM 을 다시 부르지 않는다.
 *
 * id 를 호출자가 정하는 이유는 멱등성이다. 네트워크 재시도로 같은 요청이 두 번
 * 와도 자료가 둘로 늘지 않는다. 이미 있는 자료면 커리큘럼만 갱신한다(난이도를
 * 바꿔 재구조화한 경우).
 */
export async function createMaterialDraft(
  input: CreateMaterialDraftInput,
): Promise<{ materialId: string; created: boolean } | null> {
  const now = new Date().toISOString();
  // 존재 확인 → UPDATE/INSERT 를 한 트랜잭션에 묶는다.
  return withTransaction(async () => {
    const existing = await dbOne<{ user_id: string }>(
      "SELECT user_id FROM materials WHERE id = ? FOR UPDATE",
      [input.materialId],
    );

    if (existing) {
      // 남의 자료 id 를 들고 오면 아무것도 하지 않는다.
      if (existing.user_id !== input.userId) return null;
      if (input.replaceExisting === false) return { materialId: input.materialId, created: false };
      const curriculumJson = JSON.stringify(input.curriculum);
      await clearCardQuestionsIfCurriculumChanged(input.materialId, curriculumJson);
      await pruneChangedPointPolicies(input.materialId, input.curriculum);
      await dbRun(
        `UPDATE materials
            SET curriculum_json = ?, base_curriculum_json = ?, topic_count = ?, default_level = ?, language = ?,
                content_revision = content_revision + 1, updated_at = ?
          WHERE id = ? AND user_id = ?`,
        [
          curriculumJson,
          input.baseCurriculum === null ? null : JSON.stringify(input.baseCurriculum ?? input.curriculum),
          input.curriculum.topics.length,
          input.level,
          input.curriculum.language ?? null,
          now,
          input.materialId,
          input.userId,
        ],
      );
      return { materialId: input.materialId, created: false };
    }

    await dbRun(
      `INSERT INTO materials
         (id, user_id, folder_id, title, source_kind, source_path, source_text,
          curriculum_json, base_curriculum_json, topic_count, default_level, language, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        input.materialId,
        input.userId,
        input.folderId ?? null,
        input.title,
        input.sourceKind,
        input.sourceText ?? null,
        JSON.stringify(input.curriculum),
        input.baseCurriculum === null ? null : JSON.stringify(input.baseCurriculum ?? input.curriculum),
        input.curriculum.topics.length,
        input.level,
        input.curriculum.language ?? null,
        now,
        now,
      ],
    );
    return { materialId: input.materialId, created: true };
  });
}

// [발췌] 생략: 완료 결과 확인, 자료 조회·목록, 제외 설정, 커리큘럼 갱신 (원본 약 289줄)

// [발췌] 생략: 그림을 반영한 학습용 커리큘럼 계산 도우미, 캐시 재생성, 자료 내용 충돌 오류 클래스 (원본 약 30줄)

/** Source policy ids survive a new edition only with the same id AND source text. */
async function pruneChangedPointPolicies(materialId: string, next: Curriculum, nextLevel?: number): Promise<void> {
  const row = await dbOne<{ curriculum_json: string; base_curriculum_json: string | null; default_level: number }>(
    "SELECT curriculum_json, base_curriculum_json, default_level FROM materials WHERE id = ?", [materialId],
  );
  if (!row) return;
  const texts = (curriculum: Curriculum) => new Map(curriculum.topics.flatMap((topic) =>
    topicSections(topic).flatMap((section) => section.points.map((point) => [point.id, point.text] as const)),
  ));
  const previousBase = JSON.parse(row.base_curriculum_json ?? row.curriculum_json) as Curriculum;
  const previous = new Map([...texts(previousBase), ...texts(await materialStudyProjection(materialId, previousBase, row.default_level))]);
  const current = new Map([...texts(next), ...texts(await materialStudyProjection(materialId, next, nextLevel ?? row.default_level))]);
  const policies = await dbMany<{ point_id: string }>(
    `SELECT point_id FROM material_excluded_points WHERE material_id = ?
     UNION SELECT point_id FROM material_strict_blanks WHERE material_id = ?`, [materialId, materialId],
  );
  for (const { point_id: pointId } of policies) {
    if (previous.has(pointId) && previous.get(pointId) === current.get(pointId)) continue;
    await dbRun("DELETE FROM material_excluded_points WHERE material_id = ? AND point_id = ?", [materialId, pointId]);
    await dbRun("DELETE FROM material_strict_blanks WHERE material_id = ? AND point_id = ?", [materialId, pointId]);
  }
}

// [발췌] 생략: 그림만 게시하는 함수 publishMaterialFigures (원본 약 20줄)

/** Caller must obtain curriculum/level from an owned, completed restructure job. */
export async function publishAnalyzedMaterialCurriculum(input: {
  userId: string; materialId: string; jobId: string; expectedRevision: number;
  curriculum: Curriculum; level: number;
}) {
  return withTransaction(async (tx) => {
    const row = await tx.one<{ curriculum_json: string; base_curriculum_json: string | null; content_revision: number }>(
      "SELECT curriculum_json, base_curriculum_json, content_revision FROM materials WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE",
      [input.materialId, input.userId],
    );
    if (!row) return null;
    const prior = await tx.one<{ response_json: string }>(
      "SELECT response_json FROM material_content_publications WHERE material_id = ? AND job_id = ? AND expected_revision = ?",
      [input.materialId, input.jobId, input.expectedRevision],
    );
    if (prior) return JSON.parse(prior.response_json) as NonNullable<Awaited<ReturnType<typeof getMaterialCurriculum>>> & { status: "published" };
    if (Number(row.content_revision) !== input.expectedRevision) {
      return { status: "conflict" as const, ...(await getMaterialCurriculum(input.userId, input.materialId))! };
    }
    const stored = JSON.parse(row.base_curriculum_json ?? row.curriculum_json) as Curriculum;
    const base: Curriculum = { ...input.curriculum, figures: stored.figures ?? [],
      ...(stored.figureScan ? { figureScan: stored.figureScan } : {}) };
    const json = JSON.stringify(base);
    const study = await materialStudyProjection(input.materialId, base, input.level);
    await pruneChangedPointPolicies(input.materialId, base, input.level);
    await clearCardQuestionsIfCurriculumChanged(input.materialId, json);
    await tx.run(
      `UPDATE materials SET curriculum_json = ?, base_curriculum_json = ?, topic_count = ?, default_level = ?,
              language = ?, content_revision = content_revision + 1, updated_at = ? WHERE id = ?`,
      [JSON.stringify(study), json, study.topics.length, input.level, base.language ?? null, new Date().toISOString(), input.materialId],
    );
    const result = { status: "published" as const, ...(await getMaterialCurriculum(input.userId, input.materialId))! };
    await tx.run(
      "INSERT INTO material_content_publications (material_id, job_id, expected_revision, response_json) VALUES (?, ?, ?, ?)",
      [input.materialId, input.jobId, input.expectedRevision, JSON.stringify(result)],
    );
    return result;
  });
}

// [발췌] 생략: 원본 조회, 이름 변경·이동·삭제, 첫 열람 기록 (원본 약 75줄)

// -----------------------------------------------------------------------------
// 저장: 학습 완료 → 자료(최초) + 회차 기록
// -----------------------------------------------------------------------------

/**
 * 우리가 제공한 학습 자료의 출처 (SCRUM-670) — 준비된 자료(/study/prepared)·세트 학습
 * (/study/set). 이 값이 없는 자료가 사용자가 직접 올린 자료다.
 */
export interface MaterialCatalogOrigin {
  kind: "set" | "prepared";
  id: string;
}

export interface SaveReviewInput {
  userId: string;
  materialId?: string; // 있으면 재학습(회차 추가), 없으면 자료를 새로 만든다
  title: string;
  folderId?: string | null;
  sourceKind: SourceKind;
  sourceText?: string | null;
  curriculum: Curriculum;
  /** Frozen rubrics never publish source; replace is legacy-only without a known base. */
  materialWriteMode?: "replace" | "preserve";
  level: number;
  inputMode: ReviewInputMode;
  overallScore: number;
  verdict: string;
  topics: TopicResult[];
  /** 이 복습 세션에 걸린 시간(ms). 미측정이면 0. */
  durationMs?: number;
  /**
   * 관측 세션 UUID(SCRUM-142) — Langfuse 그룹핑·logs/runs 의 sessionId.
   * 이 회차의 토큰·비용을 관측 쪽에서 찾아가는 연결 고리. 없으면 NULL.
   */
  analysisSessionId?: string | null;
  /**
   * L2 학습 계측(SCRUM-224) — 대주제별 힌트 사다리 사용 내역. 문장(2) 세션에서만
   * 오고, 없으면(구버전 클라이언트·다른 레벨) attempt 기록을 건너뛴다.
   */
  hintReports?: TopicHintReport[] | null;
  /**
   * 답안 화면에서 원본을 연 대주제 id(063). 우리 데이터 전용 — 점수·복습 추천에는 안 쓴다.
   * 없으면(이 값을 모르는 경로·예전 클라이언트) 대주제 결과의 source_viewed 는 NULL 이다.
   */
  sourceViewedTopicIds?: readonly string[] | null;
  /**
   * Durable grading session id. When supplied it is also the review row id, so a
   * lost response or finalizer retry returns the original review instead of
   * incrementing attempt_no twice.
   */
  idempotencyKey?: string | null;
  requestHash?: string;
  analyticsContext?: unknown;
  /** 새 자료일 때만 쓴다 — 재학습(materialId 있음)은 자료 행을 만들지 않는다. */
  catalog?: MaterialCatalogOrigin | null;
}

export interface SaveReviewResult {
  materialId: string;
  sessionId: string;
  attemptNo: number;
}

// -----------------------------------------------------------------------------
// L2 학습 계측(SCRUM-224) — study_attempts · hint_events
//
// attempt 는 point 단위(채점 결과 review_point_results 와 1:1)이고, 힌트는
// 슬롯 그룹 단위 사건이라 그룹 안 각 point 에 팬아웃해 기록한다. 그룹 복원은
// slot_group_key 로 한다. final_answer 는 L2(문장)만 저장한다(결정 8).
// -----------------------------------------------------------------------------

/** L2 최종 답안 보존 기간(결정 8). 만료분은 쓰기 시점에 NULL 처리한다. */
const FINAL_ANSWER_RETENTION_DAYS = 90;

// [발췌] 생략: 학습 시도 행 타입과 힌트 리포트를 시도 행으로 바꾸는 순수 함수 buildStudyAttemptRows (원본 약 70줄)
// [발췌] 생략: 회차의 대주제·항목 결과와 힌트 기록을 넣는 도우미 insertReviewResults (원본 약 102줄)

/**
 * 정식 복습 1회를 저장한다.
 *  · materialId 없음 → materials 새 행 + attempt_no=1
 *  · materialId 있음 → 기존 자료에 attempt_no+1 회차 추가
 * review_topic_results / review_point_results 도 함께 기록한다.
 */
export async function saveReviewSession(input: SaveReviewInput): Promise<SaveReviewResult> {
  const now = new Date().toISOString();
  return withTransaction(async () => {
    await dbOne("SELECT id FROM users WHERE id=? FOR KEY SHARE",[input.userId]);
    const { analyticsContext: _context, requestHash: _hash, ...domainInput } = input;
    if (input.idempotencyKey) {
      const response = await lockReviewRequest(input.userId, input.idempotencyKey,
        input.requestHash ?? reviewRequestHash(domainInput));
      if (response) return JSON.parse(response) as SaveReviewResult;
      // Compatibility for durable sessions committed before migration 014.
      const existing = await dbOne<{id:string;material_id:string;attempt_no:number}>(
        "SELECT id,material_id,attempt_no FROM review_sessions WHERE id=? AND user_id=?",
        [input.idempotencyKey,input.userId]);
      if (existing) {
        const result = {materialId:existing.material_id,sessionId:existing.id,attemptNo:existing.attempt_no};
        await dbRun("UPDATE review_save_requests SET response_json=? WHERE user_id=? AND request_key=?",[JSON.stringify(result),input.userId,input.idempotencyKey]);
        return result;
      }
    }

    let materialId = input.materialId;
    let hasKnownBase = false;
    if (materialId) {
      // Serialise attempt_no allocation per material. This also proves ownership
      // before any curriculum mutation.
      const owned = await dbOne<{ id: string; base_curriculum_json: string | null }>(
        "SELECT id, base_curriculum_json FROM materials WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE",
        [materialId, input.userId],
      );
      if (!owned) materialId = undefined;
      else hasKnownBase = owned.base_curriculum_json !== null;
    }
    if (input.materialWriteMode === "preserve" && !materialId) {
      throw new Error("기록을 저장할 원본 자료를 찾을 수 없습니다.");
    }
    if (materialId && input.materialWriteMode !== "preserve" && !hasKnownBase) {
      // Legacy callers may replace an unknown source snapshot. Once a verified
      // base exists, only explicit CAS publication may change its edition.
      const curriculumJson = JSON.stringify(input.curriculum);
      await clearCardQuestionsIfCurriculumChanged(materialId, curriculumJson);
      const updated = (
        await dbRun(
          `UPDATE materials
              SET curriculum_json = ?, topic_count = ?, default_level = ?, language = ?,
                  content_revision = content_revision + 1, updated_at = ?
            WHERE id = ? AND user_id = ?`,
          [
            curriculumJson,
            input.curriculum.topics.length,
            input.level,
            input.curriculum.language ?? null,
            now,
            materialId,
            input.userId,
          ],
        )
      ).changes;
      // 자료가 그사이 사라졌거나(다른 탭에서 삭제) 내 것이 아니면 새 자료로
      // 저장한다. 그대로 두면 FK 위반으로 회차 저장이 실패해 방금 받은 채점
      // 결과를 통째로 잃는다.
      if (updated === 0) materialId = undefined;
    }
    if (!materialId) {
      materialId = randomUUID();
      await dbRun(
        `INSERT INTO materials
           (id, user_id, folder_id, title, source_kind, source_path, source_text,
            curriculum_json, topic_count, default_level, language, sort_order, created_at, updated_at,
            catalog_kind, catalog_id)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        [
          materialId,
          input.userId,
          input.folderId ?? null,
          input.title,
          input.sourceKind,
          input.sourceText ?? null,
          JSON.stringify(input.curriculum),
          input.curriculum.topics.length,
          input.level,
          input.curriculum.language ?? null,
          now,
          now,
          input.catalog?.kind ?? null,
          input.catalog?.id ?? null,
        ],
      );
    }

    const attemptRow = await dbOne<{ next: number }>(
      "SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next FROM review_sessions WHERE material_id = ?",
      [materialId],
    );
    const attemptNo = attemptRow?.next ?? 1;

    const sessionId = input.idempotencyKey ?? randomUUID();
    const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));
    await dbRun(
      `INSERT INTO review_sessions
         (id, material_id, user_id, attempt_no, level, input_mode, overall_score, verdict, studied_at, duration_ms, analysis_session_id, curriculum_identity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        materialId,
        input.userId,
        attemptNo,
        input.level,
        input.inputMode,
        Math.round(input.overallScore),
        input.verdict,
        now,
        durationMs,
        input.analysisSessionId ?? null,
        curriculumIdentity(input.curriculum),
      ],
    );

    await insertReviewResults(sessionId, input.level, input.topics, input.hintReports, input.sourceViewedTopicIds ?? null, now, input.curriculum);

    // 결정 8: L2 최종 답안 보존 90일 — 쓰기 시점 lazy purge. 행은 지표용으로
    // 남기고 답안 본문만 지운다(별도 크론 없이 저장 때마다 수행).
    const retentionCutoff = new Date(
      Date.now() - FINAL_ANSWER_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    await dbRun(
      `UPDATE study_attempts SET final_answer = NULL
        WHERE final_answer IS NOT NULL AND submitted_at < ?`,
      [retentionCutoff],
    );

    const result = { materialId, sessionId, attemptNo };
    if (input.idempotencyKey) await dbRun(
      "UPDATE review_save_requests SET response_json=? WHERE user_id=? AND request_key=?",
      [JSON.stringify(result),input.userId,input.idempotencyKey]);
    await enqueueAnalytics({ event: "review_saved_v2", aggregateType: "review_session", aggregateId: sessionId,
      ownerId: input.userId, context: input.analyticsContext,
      properties: { attempt_no: attemptNo, source_kind: input.sourceKind, level: input.level, input_mode: input.inputMode } });
    return result;
  });
}

export interface AppendReviewInput {
  /** 채점 회차 id 에서 만든 멱등 키 — 같은 덧붙이기를 두 번 하지 않는다. */
  idempotencyKey: string;
  userId: string;
  materialId: string;
  /** 덧붙일 원래 회차. */
  reviewSessionId: string;
  /** 덧붙인 뒤 자료의 커리큘럼(호출자가 자료 목록을 지키며 합친 것). */
  curriculum: Curriculum;
  /** replace can update only a legacy material whose base is still unknown. */
  materialWriteMode?: "replace" | "preserve";
  level: number;
  topics: TopicResult[];
  durationMs?: number;
  hintReports?: TopicHintReport[];
  sourceViewedTopicIds?: string[] | null;
}

/**
 * 이어 하기(2026-11-05 「같은 회차에 채우기」) — 원래 회차에 대주제 결과를 덧붙이고 총점을
 * 회차의 모든 대주제로 다시 계산한다. 원래 회차가 그 자료의 **마지막 회차**이고 난이도가
 * 같고 겹치는 대주제가 없을 때만 덧붙인다. 하나라도 어긋나면 null — 호출자가 새 회차로 저장한다.
 * (그 사이 다른 회차를 했다면 옛 회차를 고치는 셈이라 기록 순서가 꼬인다.)
 */
export async function appendToReviewSession(input: AppendReviewInput): Promise<SaveReviewResult | null> {
  const now = new Date().toISOString();
  return withTransaction(async () => {
    // Same lock order as saveReviewSession: material first, review second.
    const material = await dbOne<{ base_curriculum_json: string | null }>(
      "SELECT base_curriculum_json FROM materials WHERE id = ? AND user_id = ? AND deleted_at IS NULL FOR UPDATE",
      [input.materialId, input.userId],
    );
    if (!material) return null;
    const target = await dbOne<{ id: string; material_id: string; attempt_no: number; level: number; curriculum_identity: string | null }>(
      `SELECT s.id, s.material_id, s.attempt_no, s.level, s.curriculum_identity
         FROM review_sessions s
         JOIN materials m ON m.id = s.material_id
        WHERE s.id = ? AND s.user_id = ? AND m.deleted_at IS NULL
        FOR UPDATE OF s`,
      [input.reviewSessionId, input.userId],
    );
    if (!target || target.material_id !== input.materialId) return null;
    const prior = await lockReviewRequest(input.userId, input.idempotencyKey, reviewRequestHash({ ...input, kind: "append" }));
    if (prior) return JSON.parse(prior) as SaveReviewResult;

    const latest = await dbOne<{ attempt_no: number }>(
      "SELECT MAX(attempt_no) AS attempt_no FROM review_sessions WHERE material_id = ?",
      [target.material_id],
    );
    if (Number(latest?.attempt_no) !== Number(target.attempt_no)) return null;
    if (Number(target.level) !== Number(input.level)) return null;
    // Unknown legacy editions cannot prove compatibility with a new rubric.
    if (target.curriculum_identity !== curriculumIdentity(input.curriculum)) return null;
    const existing = new Set(
      (await dbMany<{ topic_id: string }>(
        "SELECT topic_id FROM review_topic_results WHERE session_id = ?",
        [target.id],
      )).map((row) => row.topic_id),
    );
    if (input.topics.length === 0 || input.topics.some((topic) => existing.has(topic.topicId))) return null;

    await insertReviewResults(target.id, input.level, input.topics, input.hintReports, input.sourceViewedTopicIds ?? null, now, input.curriculum);

    // 총점은 회차의 모든 대주제로 다시 잰다 — 새 회차 저장과 같은 자(computeOverallScore).
    const pointRows = await dbMany<{ topic_result_id: string; failed: number; status: string | null }>(
      `SELECT t.id AS topic_result_id, t.failed, p.status
         FROM review_topic_results t
         LEFT JOIN review_point_results p ON p.topic_result_id = t.id
        WHERE t.session_id = ?`,
      [target.id],
    );
    const byTopic = new Map<string, { failed: boolean; subtopics: { points: { status: TopicPointStatus }[] }[] }>();
    for (const row of pointRows) {
      const topic = byTopic.get(row.topic_result_id) ?? { failed: Number(row.failed) === 1, subtopics: [{ points: [] }] };
      if (row.status) topic.subtopics[0].points.push({ status: row.status as TopicPointStatus });
      byTopic.set(row.topic_result_id, topic);
    }
    const overallScore = computeOverallScore([...byTopic.values()]);
    await dbRun(
      `UPDATE review_sessions
          SET overall_score = ?, verdict = ?, duration_ms = duration_ms + ?
        WHERE id = ?`,
      [overallScore, verdictForScore(overallScore), Math.max(0, Math.round(input.durationMs ?? 0)), target.id],
    );

    if (input.materialWriteMode !== "preserve" && material.base_curriculum_json === null) {
      const curriculumJson = JSON.stringify(input.curriculum);
      await clearCardQuestionsIfCurriculumChanged(target.material_id, curriculumJson);
      await dbRun(
      `UPDATE materials SET curriculum_json = ?, topic_count = ?, language = ?,
              content_revision = content_revision + 1, updated_at = ?
        WHERE id = ? AND user_id = ?`,
      [curriculumJson, input.curriculum.topics.length, input.curriculum.language ?? null, now, target.material_id, input.userId],
      );
    }

    const result = { materialId: target.material_id, sessionId: target.id, attemptNo: Number(target.attempt_no) };
    await dbRun(
      "UPDATE review_save_requests SET response_json=? WHERE user_id=? AND request_key=?",
      [JSON.stringify(result), input.userId, input.idempotencyKey],
    );
    return result;
  });
}

// [발췌] 생략: 복습 기록 조회, 회차 리포트, 오답 조회, 오답 질문·카드 질문 저장 (원본 약 502줄)

/**
 * 커리큘럼 스냅샷이 실제로 바뀔 때만 질문 캐시를 비운다. 같은 JSON 재저장
 * (재학습의 관성 UPDATE)은 캐시를 살린다. 넉넉히 지우는 쪽이 안전하다 —
 * 잘못 지우면 재생성 비용이지만, 안 지우면 새 문장에 옛 질문이 붙는다.
 */
async function clearCardQuestionsIfCurriculumChanged(
  materialId: string,
  nextCurriculumJson: string,
): Promise<void> {
  await dbRun(
    `DELETE FROM flashcard_point_questions
      WHERE material_id = ?
        AND EXISTS (
          SELECT 1 FROM materials m
          WHERE m.id = ? AND m.curriculum_json <> ?
        )`,
    [materialId, materialId, nextCurriculumJson],
  );
  await clearWordChoicesOfChangedPoints(materialId, nextCurriculumJson);
}

// [발췌] 생략: 단어 선택 오답 보기 정리 도우미, 보기 캐시 조회·저장, 대시보드 집계, 폴더 진행률 (원본 약 338줄)
