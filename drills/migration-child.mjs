/* global process, console */
/**
 * 阶段 11 演练子进程：建 v1 库 + 1 篇虚构笔记后，执行一个耗时的合成 v2 迁移
 * （大表回填），供父进程在迁移中途 SIGKILL，验证事务原子性。
 * 只操作父进程传入的临时目录内数据库路径；路径不在系统临时目录内立即退出。
 */
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { openDatabase } from '../dist/server/db/connection.js';
import { MIGRATIONS, runMigrations } from '../dist/server/db/migrations.js';

const dbPath = process.argv[2];
if (!dbPath || !resolve(dbPath).startsWith(resolve(tmpdir()))) {
  console.error('child: dbPath 必须是系统临时目录内的路径');
  process.exit(2);
}

const db = openDatabase({ path: dbPath });
runMigrations(db, { dbPath });
db.prepare(
  'INSERT INTO notes(title, body, pinned, archived, version, created_at, updated_at) VALUES (?, ?, 0, 0, 1, ?, ?)',
).run('虚构演练笔记', 'kill 演练数据', 1700000000000, 1700000000000);

const V2_SLOW = {
  version: 2,
  name: 'slow-backfill',
  sql: `CREATE TABLE big_table (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        WITH RECURSIVE c(x) AS (
          SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1200000
        )
        INSERT INTO big_table SELECT x, printf('%.60c', x) FROM c;`,
};

console.log('READY');
console.log('MIGRATING');
try {
  runMigrations(db, { dbPath }, [...MIGRATIONS, V2_SLOW]);
  console.log('DONE');
} catch (err) {
  console.log(`FAILED ${err instanceof Error ? err.message : 'unknown'}`);
}
db.close();
