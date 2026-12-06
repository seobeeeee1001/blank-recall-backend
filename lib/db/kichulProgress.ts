import { dbOne, withTransaction } from "./client";
import { applyOperation, emptyDocument, hasUsedKichulCheckup, type Legacy, type SyncDocument, type SyncOperation } from "../kichul/syncModel";
import { readKichulTrial, recordKichulTrialUsage } from "./kichulTrials";
import {LINKED_VERSION} from "../kichul/linked/types";
import { QUICK_CHECKUP_QUESTION_COUNT } from "../kichul/checkupBasics";
import { adOpensFreeFullCheckup } from "../kichul/freeFullCheckup";
import { firstKichulAdContent } from "./kichulEvents";

export async function readKichulDocument(userId: string): Promise<SyncDocument> {
  return (await dbOne<{document: SyncDocument}>("SELECT document FROM kichul_progress WHERE user_id=?", [userId]))?.document ?? emptyDocument();
}
export async function readLinkedUiDocument(userId: string): Promise<SyncDocument> {
  return (await dbOne<{document: SyncDocument}>("SELECT document FROM kichul_linked_documents WHERE user_id=?", [userId]))?.document ?? emptyDocument();
}
/** 학습 권한이 있어야 저장되는 기록 종류. 무료 체험 이용 시간도 이 기록들로 센다. */
const LEARNING_KINDS: string[] = ["answer", "view", "supplement", "draft", "attempt"];
export class KichulSyncConflict extends Error {}
export class KichulProgressCapacityError extends Error {}
export class KichulLearningAccessError extends Error {}
export async function updateKichulDocument(userId: string, operations: SyncOperation[], imported?: {sourceId: string; data: Legacy}, storage: "legacy" | "linked" = "legacy"): Promise<SyncDocument> {
  const progressTable = storage === "linked" ? "kichul_linked_documents" : "kichul_progress";
  const operationTable = storage === "linked" ? "kichul_linked_operations" : "kichul_progress_operations";
  return withTransaction(async tx => {
    // Lock user first: same order as account deletion and guest migration.
    const user = await tx.one("SELECT id FROM users WHERE id=? FOR UPDATE", [userId]);
    if (!user) throw new KichulSyncConflict("사용자가 없습니다.");
    // A stale legacy request may have passed its route guard before an unused pilot was prepared.
    const enrollment = await tx.one<{version: string}>("SELECT version FROM kichul_curriculum_enrollments WHERE user_id=?", [userId]);
    if (storage === "legacy" && enrollment?.version === LINKED_VERSION) throw new KichulSyncConflict("새 학습 화면에서 다시 시도해 주세요.");
    const now = new Date().toISOString();
    const paid = await tx.one("SELECT order_id FROM kichul_payment_orders WHERE user_id=? AND status='approved' AND revoked_at IS NULL AND access_ends_at>? LIMIT 1", [userId, now]);
    const trial = paid ? null : await readKichulTrial(userId, Date.parse(now));
    const learningAllowed = Boolean(paid) || trial?.state === "active";
    await tx.run(`INSERT INTO ${progressTable}(user_id,document,updated_at) VALUES(?,?::jsonb,?) ON CONFLICT DO NOTHING`, [userId, JSON.stringify(emptyDocument()), now]);
    let d = (await tx.one<{document: SyncDocument}>(`SELECT document FROM ${progressTable} WHERE user_id=? FOR UPDATE`, [userId]))!.document;
    // 이전 클라이언트의 이관 요청도 ACK만 하고 서버 문서는 변경하지 않는다.
    void imported;
    let learned = false;
    // 광고 유입 회원의 무료 정식 테스트 1회. 막힐 기록일 때만 원장을 읽고, 한 요청 안에서는 한 번만 읽는다.
    let freeFullAd: boolean | undefined;
    const freeFullOpen = async (document: SyncDocument) => !paid && !document.freeFullCheckupUsed && (freeFullAd ??= adOpensFreeFullCheckup(await firstKichulAdContent(userId)));
    for (const op of operations) {
      if (op.base > d.revision) throw new KichulSyncConflict("진도 버전이 맞지 않습니다.");
      const receipt = await tx.one<{payload: SyncOperation}>(`SELECT payload FROM ${operationTable} WHERE user_id=? AND operation_id=?`, [userId, op.id]);
      if (receipt) {
        // jsonb key order differs from JS: compare normalized operations by value.
        const { isDeepStrictEqual } = await import("node:util");
        if (!isDeepStrictEqual(receipt.payload, op)) throw new KichulSyncConflict("같은 요청 번호의 내용이 다릅니다.");
        continue;
      }
      const next = applyOperation(d, op);
      const kind = op.change.kind;
      const fullAttempt = op.change.kind === "attempt" && op.change.attempt.total > QUICK_CHECKUP_QUESTION_COUNT;
      // 이용권 없는 대상 회원의 정식 테스트는 무료 1회를 쓴다(체험이 무제한인 내부 계정도 같다).
      const usesFreeFull = !paid && fullAttempt && await freeFullOpen(d);
      if (storage === "linked" && !paid && fullAttempt && !usesFreeFull) throw new KichulLearningAccessError("정식 진단은 이용권이 필요해요.");
      if (LEARNING_KINDS.includes(kind) && !learningAllowed) throw new KichulLearningAccessError("1시간 무료 체험이 끝났어요. 이용권을 선택해 주세요.");
      const checkupStamp = op.change.kind === "draft" ? `draft:${op.change.answer.questionId}` : op.change.kind === "attempt" ? `attempt:${op.change.attempt.id}` : null;
      if (!paid && !trial?.unlimited && checkupStamp && next.stamps[checkupStamp] === next.revision && hasUsedKichulCheckup(d)) {
        // 간이 진단을 이미 쓴 회원도 대상 광고 유입이면 정식 테스트(풀이 중 답안 포함)를 한 번 저장할 수 있다.
        if (!(usesFreeFull || (kind === "draft" && await freeFullOpen(d)))) throw new KichulLearningAccessError("무료 진단 테스트 1회를 모두 이용했어요. 이용권을 선택해 주세요.");
      }
      if (usesFreeFull) next.freeFullCheckupUsed = true;
      if(next.history.length>1000 || Object.keys(next.stamps).length>200000 || Buffer.byteLength(JSON.stringify(next))>4_000_000)throw new KichulProgressCapacityError("저장할 기록이 많아요. 고객센터에 문의해 주세요.");
      d = next;
      learned ||= LEARNING_KINDS.includes(kind);
      await tx.run(`INSERT INTO ${operationTable}(user_id,operation_id,payload,created_at) VALUES(?,?,?::jsonb,?)`, [userId, op.id, JSON.stringify(op), now]);
    }
    // 무료 체험은 실제로 학습한 시간만 센다. 다시 보낸 요청(영수증 있음)은 세지 않는다.
    if (learned && !paid && trial && !trial.unlimited) await recordKichulTrialUsage(userId, Date.parse(now));
    await tx.run(`UPDATE ${progressTable} SET document=?::jsonb,updated_at=? WHERE user_id=?`, [JSON.stringify(d), now, userId]);
    return d;
  });
}
