/**
 * 번호 마이그레이션 (SCRUM-324 · 327).
 *
 * `db/migrations/NNN_name.sql`을 번호순으로, 아직 안 적용된 것만, 각각 트랜잭션 안에서
 * 적용하고 `schema_migrations`에 기록한다. SQLite 시절의 "부팅 시 CREATE IF NOT EXISTS +
 * PRAGMA table_info로 컬럼 유무 검사"를 대체한다 — 두 DB 스키마가 슬금슬금 어긋나는 걸
 * 막으려면 적용 이력이 DB 안에 있어야 한다.
 *
 * 부팅 시 자동 적용은 유지한다(`getDb()` 첫 호출). compose healthcheck가 마이그레이션이
 * 끝난 뒤에야 healthy가 되는 구조는 그대로다.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./client";

const MIGRATION_FILE = /^(\d{3,})_[A-Za-z0-9_-]+\.sql$/;

export function migrationsDir(): string {
  return process.env.DB_MIGRATIONS_DIR?.trim() || join(process.cwd(), "db", "migrations");
}

export function listMigrationFiles(dir: string = migrationsDir()): { version: string; file: string }[] {
  return readdirSync(dir)
    .filter((name) => MIGRATION_FILE.test(name))
    .sort()
    .map((name) => ({ version: name.replace(/\.sql$/, ""), file: join(dir, name) }));
}

/** 미적용 마이그레이션을 적용하고 적용한 버전 목록을 돌려준다. 멱등. */
export async function runMigrations(db: Db, dir: string = migrationsDir()): Promise<string[]> {
  await db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version TEXT PRIMARY KEY,
       applied_at TEXT NOT NULL
     )`,
  );
  const appliedRows = await db.many<{ version: string }>("SELECT version FROM schema_migrations");
  const applied = new Set(appliedRows.map((row) => row.version));
  const done: string[] = [];
  for (const { version, file } of listMigrationFiles(dir)) {
    if (applied.has(version)) continue;
    const sql = readFileSync(file, "utf8");
    await db.withTransaction(async (tx) => {
      await tx.exec(sql);
      await tx.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [
        version,
        new Date().toISOString(),
      ]);
    });
    done.push(version);
  }
  return done;
}
