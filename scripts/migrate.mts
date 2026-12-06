/**
 * DB 마이그레이션 적용 (SCRUM-327).
 *
 *   npm run db:migrate
 *
 * `db/migrations/NNN_*.sql` 중 미적용을 순서대로 적용하고 `schema_migrations`에 기록한다.
 * `getDb()`가 첫 연결에서 같은 일을 하므로 앱 부팅만으로도 적용되지만, 컨테이너 entrypoint와
 * 런북에서 "마이그레이션이 끝났다"를 명시적으로 확인하기 위해 따로 둔다.
 *
 * SQLite 시절 스크립트(데이터 백필 포함)는 scripts/sqlite/legacy-migrate.mjs — SQLite→PG
 * 이관 전에 옛 파일을 최신 상태로 맞출 때만 쓴다.
 */
import { getDb } from "../lib/db/client";
import { listMigrationFiles } from "../lib/db/migrate";

const db = await getDb();
const applied = await db.many<{ version: string }>(
  "SELECT version FROM schema_migrations ORDER BY version",
);
const files = listMigrationFiles().map((m) => m.version);
console.log(`[db:migrate] backend=${db.backend} applied=${applied.length}/${files.length}`);
for (const file of files) {
  console.log(`  ${applied.some((a) => a.version === file) ? "✓" : "✗"} ${file}`);
}
await db.close();
