import { createHash } from 'node:crypto';
import { dbOne, dbRun } from './client';
export class ReviewSaveConflictError extends Error {
  readonly status = 409;
  constructor() { super('같은 저장 요청 키에 다른 내용이 접수됐어요.'); }
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
export function reviewRequestHash(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex'); }
/** INSERT conflict waits for the competing transaction, then row lock serializes retries. */
export async function lockReviewRequest(userId:string,key:string,hash:string):Promise<string|null> {
  await dbRun(`INSERT INTO review_save_requests(user_id,request_key,request_hash,created_at) VALUES(?,?,?,?)
    ON CONFLICT(user_id,request_key) DO NOTHING`,[userId,key,hash,new Date().toISOString()]);
  const row=await dbOne<{request_hash:string;response_json:string|null}>('SELECT request_hash,response_json FROM review_save_requests WHERE user_id=? AND request_key=? FOR UPDATE',[userId,key]);
  if (!row || row.request_hash!==hash) throw new ReviewSaveConflictError();
  return row.response_json;
}
