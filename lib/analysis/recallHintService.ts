import { kstDayBounds } from "./jobs";
// 판정 프롬프트가 든 recallJudge 모듈은 이 레포에 넣지 않았습니다.
import { MAX_JUDGE_CANDIDATES, judgeWrittenCandidates, recallHintEnabled } from "./recallJudge";
import { recallHintQuota, recordRecallHint } from "../db/recallHints";
import {
  answerSegments,
  normalizeRecallText,
  pickRecallTarget,
  writtenPositions,
  type RecallGiven,
  type RecallHintQuota,
  type RecallHintResult,
  type RecallTopic,
} from "../ui/recallHint";

/**
 * 백지 막힘 힌트의 서버 흐름 (2026-11-16). 라우트(app/api/fs/recall-hint)는 신원·동의·요청 모양만 보고 여기로 넘긴다 —
 * 라우트는 요청 범위 밖에서 못 돌려, 흐름을 여기서 테스트한다(tests/recall-hint-service.test.ts).
 *
 * 대주제 글(항목 문장)은 **화면이 보낸 것**을 쓴다. 난이도를 바꿔 다시 만든 첫 회차는 저장 전이라 서버의 자료가 화면과
 * 다르기 때문이다(단어 선택 오답이 그 회차에 안 서는 이유와 같다). 화면이 보낸 글이 무엇이든 힌트로 나가는 말은
 * 그 글을 앞에서부터 자른 덩어리뿐이고(recallCue), 판정 응답은 번호뿐이라 이 통로로 다른 것을 시킬 수 없다.
 */

export { recallHintEnabled };

/** 오늘(KST) 힌트 횟수 — 화면이 힌트 줄을 세울 때 받는다. */
export function recallHintStatus(userId: string, now: Date = new Date()): Promise<RecallHintQuota> {
  return recallHintQuota(userId, now, kstDayBounds(now));
}

/** 답안이 이보다 짧으면(정규화 글자 수) 읽을 것이 없다 — 판정 모델을 부르지 않는다. */
const MIN_JUDGE_ANSWER_CHARS = 4;

/**
 * 힌트 한 번. 순서:
 *  1. 오늘 횟수가 남았는지 본다.
 *  2. 답안을 조각으로 나누고, 글자 일치로 이미 쓴 항목과 쓴 자리를 찾는다. 이어서 작은 모델이 답안을 읽어 「뜻으로는 이미 쓴 것」과
 *     그것을 쓴 조각, 지금 쓰다 만 문장을 더한다. 모델이 꺼졌거나·바쁘거나·늦거나·실패하면 글자 일치 결과만 쓴다(source = lexical).
 *  3. 줄 항목 하나(쓰다 만 문장 → 커서 가까이에 쓴 항목의 다음 것)와 줄 말을 골라 장부에 적는다. 적는 순간 한도를 다시 본다(겹친 요청).
 * 어느 단계에서도 던지지 않게 호출을 감싸지는 않는다 — DB 오류는 라우트가 500 으로 답하고 화면이 글자 일치로 대신한다.
 */
export async function requestRecallHint(input: {
  userId: string;
  materialId: string;
  topic: RecallTopic;
  answer: string;
  /** 답안 안의 커서 위치 — 학생이 쓰던 자리. 없으면 답안 맨 끝으로 본다. */
  caret?: number | null;
  /** 이 대주제에서 이미 받은 힌트 — 같은 말을 두 번 주지 않는다. */
  given: readonly RecallGiven[];
  now?: Date;
}): Promise<RecallHintResult> {
  const now = input.now ?? new Date();
  const day = kstDayBounds(now);
  const quota = await recallHintQuota(input.userId, now, day);
  if (quota.remaining <= 0) return { status: "limit", quota };

  const { topic, answer, given, caret } = input;
  const { segments, cursor } = answerSegments(answer, caret);
  let written = writtenPositions(topic, segments);
  // 모델은 「쓴 항목」을 늘릴 뿐이라, 글자 일치만으로 줄 것이 없으면 부를 필요가 없다.
  if (!pickRecallTarget({ topic, written, given, answer, caret })) return { status: "none", quota };

  let source: "model" | "lexical" = "lexical";
  let writing: string | null = null;
  if (normalizeRecallText(answer).length >= MIN_JUDGE_ANSWER_CHARS) {
    // 보통은 항목 전부를 보낸다(쓴 자리를 모델에게서 받는다). 상한을 넘는 큰 대주제는 글자로 못 가린 항목부터.
    const candidates = topic.points.length <= MAX_JUDGE_CANDIDATES ? topic.points : topic.points.filter((point) => !written.has(point.id));
    const judged = await judgeWrittenCandidates(topic, candidates, segments, cursor);
    if (judged) {
      source = "model";
      written = new Map([...written, ...judged.written]);
      writing = judged.writing;
    }
  }

  const target = pickRecallTarget({ topic, written, writing, given, answer, caret });
  if (!target) return { status: "none", quota };
  const after = await recordRecallHint({
    userId: input.userId,
    materialId: input.materialId,
    topicId: topic.topicId,
    pointId: target.point.id,
    source,
    now,
    day,
  });
  if (!after) return { status: "limit", quota: { ...quota, used: quota.limit, remaining: 0 } };
  return {
    status: "hint",
    pointId: target.point.id,
    word: target.cue.text,
    lead: target.cue.lead,
    section: target.where ? target.point.section : null,
    source,
    quota: after,
  };
}
