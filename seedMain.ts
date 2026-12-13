/**
 * 种子命令入口（npm run seed）：对 PKMS_DB_PATH 或默认 data/pkms.db 执行虚构种子。
 * 仅空库可种；非空拒绝（强制重种需先人工清空，与 docs/04 §4.7 一致）。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/connection.js';
import { runMigrations } from '../db/migrations.js';
import { generateSeed, SeedNotEmptyError } from '../db/seed.js';

function main(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const projectRoot = join(here, '..', '..', '..');
  const dbPath = process.env['PKMS_DB_PATH'] ?? join(projectRoot, 'data', 'pkms.db');
  const db = openDatabase({ path: dbPath });
  try {
    runMigrations(db, { dbPath });
    const result = generateSeed(db, { seed: 42 });
    console.log(`种子完成：${result.notes} 篇虚构笔记、${result.tags} 个标签、${result.links} 条关联（库：${dbPath}）`);
  } catch (err) {
    if (err instanceof SeedNotEmptyError) {
      console.error(`种子拒绝：${err.message}`);
      process.exit(1);
    }
    throw err;
  } finally {
    db.close();
  }
}

main();
