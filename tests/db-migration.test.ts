import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { getDb, resetDbForTests } from "../lib/db/client";
import { listMigrationFiles, migrationsDir, runMigrations } from "../lib/db/migrate";

// =============================================================================
// 마이그레이션 러너 테스트 (SCRUM-327).
//   SQLite 시절엔 "옛 모양의 DB에 부팅 시 ALTER가 붙나"를 봤다(SCRUM-226). 지금은 번호
//   파일 + schema_migrations 이므로 여기서는:
//   - 새 파일(002)이 기존 DB 위에 순서대로 적용되고 기록되는가
//   - 두 번 돌려도 멱등인가
//   - 실패한 마이그레이션은 롤백되고 기록되지 않는가
// =============================================================================

const tempDir = mkdtempSync(join(tmpdir(), "blank-recall-migrations-"));

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetDbForTests();
});

test("새 번호가 기존 것 위에 적용되고 schema_migrations에 순서대로 남는다 · 멱등", async () => {
  // 실제 마이그레이션 전부를 복사하고 그 뒤 번호를 하나 더 만든 임시 디렉토리로 돌린다.
  const real = listMigrationFiles();
  assert.ok(real.length >= 1);
  for (const m of real) copyFileSync(m.file, join(tempDir, `${m.version}.sql`));
  // 번호는 개수가 아니라 **가장 큰 번호 + 1** — 브랜치마다 번호를 나눠 가져 빈 번호가 생길 수 있다
  // (SCRUM-626: 018·019 는 다른 PR, 이 브랜치엔 020 만 있다). 개수로 만들면 019 가 020 앞에 끼어든다.
  const highest = Math.max(...real.map((m) => Number(m.version.slice(0, 3))));
  const nextVersion = `${String(highest + 1).padStart(3, "0")}_add_users_note`;
  writeFileSync(
    join(tempDir, `${nextVersion}.sql`),
    "ALTER TABLE users ADD COLUMN note TEXT;\nCREATE INDEX IF NOT EXISTS users_note_idx ON users(note);\n",
  );

  // getDb()는 기본 디렉토리를 이미 적용했다. 임시 디렉토리로 다시 돌리면 새 번호만 적용돼야 한다.
  const db = await getDb();
  const applied = await runMigrations(db, tempDir);
  assert.deepEqual(applied, [nextVersion]);

  const versions = await db.many<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(versions.map((v) => v.version), [...real.map((m) => m.version), nextVersion]);

  await db.run("INSERT INTO users (id, display_name, created_at, updated_at, last_login_at, note) VALUES (?, ?, ?, ?, ?, ?)", [
    "u1", "A", "2026-01-01", "2026-01-01", "2026-01-01", "hello",
  ]);
  const row = await db.one<{ note: string }>("SELECT note FROM users WHERE id = ?", ["u1"]);
  assert.equal(row?.note, "hello");

  assert.deepEqual(await runMigrations(db, tempDir), [], "두 번째는 아무것도 안 한다");
});

test("실패한 마이그레이션은 롤백되고 기록되지 않는다", async () => {
  const dir = mkdtempSync(join(tempDir, "bad-"));
  const first = listMigrationFiles().find((m) => m.version === "001_initial");
  copyFileSync(first!.file, join(dir, "001_initial.sql"));
  writeFileSync(
    join(dir, "002_broken.sql"),
    "CREATE TABLE tmp_should_roll_back (id TEXT PRIMARY KEY);\nALTER TABLE no_such_table ADD COLUMN x TEXT;\n",
  );
  const db = await getDb();
  await assert.rejects(runMigrations(db, dir), /no_such_table/);
  const versions = await db.many<{ version: string }>("SELECT version FROM schema_migrations");
  assert.ok(!versions.some((v) => v.version === "002_broken"));
  const exists = await db.one<{ reg: string | null }>("SELECT to_regclass('public.tmp_should_roll_back') AS reg");
  assert.equal(exists?.reg, null, "같은 파일 안 앞 문장도 롤백된다");
});

test("기본 마이그레이션 디렉토리는 db/migrations이고 001이 있다", () => {
  assert.match(migrationsDir(), /db\/migrations$/);
  assert.ok(listMigrationFiles().some((m) => m.version === "001_initial"));
});
