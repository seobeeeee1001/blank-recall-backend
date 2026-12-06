// [발췌] 이 파일은 원본 153줄 중 일부를 발췌한 것입니다.
import { randomUUID } from "node:crypto";
import { dbMany, dbOne, withTransaction, type DbExecutor } from "./client";
import { activeStudyPass } from "./studyPasses";
import { notAdminMemberSql } from "./users";
import { FREE_DAILY_RECALL_HINTS, PASS_DAILY_RECALL_HINTS, type RecallHintQuota } from "../ui/recallHint";

/**
 * 백지 막힘 힌트의 저장(083) — 준 힌트 장부(recall_hints). 하루 횟수를 이 표로 센다.
 * 규칙은 lib/ui/recallHint.ts, 흐름은 lib/analysis/recallHintService.ts.
 */

/** 이 회원의 지우지 않은 자료인가. */
export async function ownsMaterial(userId: string, materialId: string): Promise<boolean> {
  return Boolean(
    await dbOne("SELECT 1 FROM materials WHERE id = ? AND user_id = ? AND deleted_at IS NULL", [materialId, userId]),
  );
}

async function quotaWith(
  executor: Pick<DbExecutor, "one">,
  userId: string,
  now: Date,
  day: { start: string; next: string },
): Promise<RecallHintQuota> {
  const pass = Boolean(await activeStudyPass(executor, userId, now));
  const limit = pass ? PASS_DAILY_RECALL_HINTS : FREE_DAILY_RECALL_HINTS;
  const row = await executor.one<{ used: number | string }>(
    "SELECT COUNT(*) AS used FROM recall_hints WHERE user_id = ? AND created_at >= ?",
    [userId, day.start],
  );
  const used = Number(row?.used ?? 0);
  return { limit, used, remaining: Math.max(0, limit - used), pass, resetsAt: day.next };
}

/** 오늘(KST) 힌트 횟수 — 무료 3번, 이용권 회원 100번. `day` 는 lib/analysis/jobs.ts `kstDayBounds(now)`. */
export function recallHintQuota(userId: string, now: Date, day: { start: string; next: string }): Promise<RecallHintQuota> {
  return quotaWith({ one: dbOne }, userId, now, day);
}

/**
 * 준 힌트 한 번을 장부에 적고 그 뒤의 횟수를 돌려준다. 한도를 이미 다 썼으면 적지 않고 null.
 * 회원 행을 잠근 채 세고 적어, 같은 회원의 요청이 겹쳐도 한도를 넘겨 주지 않는다.
 * 잠금은 `FOR NO KEY UPDATE` — 같은 회원의 힌트 기록끼리만 줄을 세운다. `FOR UPDATE` 는 회차 저장이 회원 행에 거는
 * `FOR KEY SHARE`(saveReviewSession)와 부딪쳐, 채점 저장이 도는 동안 힌트가 기다리고 그 반대도 생긴다.
 */
export async function recordRecallHint(input: {
  userId: string;
  materialId: string;
  topicId: string;
  pointId: string;
  source: "model" | "lexical";
  now: Date;
  day: { start: string; next: string };
}): Promise<RecallHintQuota | null> {
  return withTransaction(async (tx) => {
    await tx.one("SELECT id FROM users WHERE id = ? FOR NO KEY UPDATE", [input.userId]);
    const before = await quotaWith(tx, input.userId, input.now, input.day);
    if (before.remaining <= 0) return null;
    await tx.run(
      `INSERT INTO recall_hints (id, user_id, material_id, topic_id, point_id, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), input.userId, input.materialId, input.topicId, input.pointId, input.source, input.now.toISOString()],
    );
    return { ...before, used: before.used + 1, remaining: before.remaining - 1 };
  });
}

// [발췌] 생략: 관리 화면 「활동」의 백지 힌트 통계 타입 RecallHintMetrics와 집계 함수 recallHintMetrics (원본 약 86줄)
