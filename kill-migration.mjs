/* global process, console, setTimeout, clearTimeout */
/**
 * 阶段 11 演练：迁移中途 SIGKILL（进程级故障注入）。
 * 流程：临时目录建库 → 子进程启动慢迁移 → 父进程在迁移中途 SIGKILL →
 * 重新打开库验证：版本仍 v1、无半成品表、原数据完好、integrity ok。
 * 用法：npm run build && node drills/kill-migration.mjs
 * 结果写 drills/results/kill-migration-<ts>.json；临时目录用后清理。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { integrityCheck, openDatabase } from '../dist/server/db/connection.js';
import { currentVersion } from '../dist/server/db/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const startedAt = new Date().toISOString();
const dir = mkdtempSync(join(tmpdir(), 'pkms-drill-kill-'));
const dbPath = join(dir, 'drill.db');
const result = { drill: 'migration-sigkill', startedAt, tempDir: dir, dbPath, steps: {}, assertions: {}, ok: false };

function assert(name, cond) {
  result.assertions[name] = cond;
  if (!cond) result.ok = false;
}

let childStdout = '';
try {
  const child = spawn(process.execPath, [join(here, 'migration-child.mjs'), dbPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const sawMigrating = new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error('timeout waiting MIGRATING')), 30000);
    child.stdout.on('data', (chunk) => {
      childStdout += chunk.toString();
      if (childStdout.includes('MIGRATING')) {
        clearTimeout(timer);
        resolvePromise();
      }
    });
    child.on('error', rejectPromise);
  });
  await sawMigrating;
  result.steps.reachedMigrating = true;
  // 迁移进行中（大表回填为同步执行）→ 300ms 后强杀
  await new Promise((r) => setTimeout(r, 300));
  child.kill('SIGKILL');
  const exit = await new Promise((resolvePromise) => {
    child.on('exit', (code, signal) => resolvePromise({ code, signal }));
  });
  result.steps.childExit = exit;
  assert('childKilledBySigkill', exit.signal === 'SIGKILL');

  // 重新打开：WAL 恢复后应停留在 v1
  const db = openDatabase({ path: dbPath });
  const version = currentVersion(db);
  const bigTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='big_table'")
    .get();
  const notes = db.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
  const integrity = integrityCheck(db);
  const fk = db.prepare('PRAGMA foreign_key_check').all().length;
  result.steps.afterKill = { version, bigTablePresent: bigTable !== undefined, notes, integrity, fkViolations: fk };
  assert('versionStaysV1', version === 1);
  assert('noPartialTable', bigTable === undefined);
  assert('dataIntact', notes === 1);
  assert('integrityOk', integrity === 'ok');
  assert('fkOk', fk === 0);
  db.close();
  result.ok = Object.values(result.assertions).every(Boolean);
} catch (err) {
  result.error = err instanceof Error ? err.message : String(err);
  result.ok = false;
} finally {
  result.childStdout = childStdout.trim();
  result.finishedAt = new Date().toISOString();
  const outDir = join(here, 'results');
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `kill-migration-${Date.now()}.json`);
  writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(`drill result: ${outFile}`);
  console.log(JSON.stringify(result.assertions));
  console.log(`temp dir exists before cleanup: ${existsSync(dir)}`);
  rmSync(dir, { recursive: true, force: true });
  console.log(`temp dir cleaned: ${!existsSync(dir)}`);
  process.exit(result.ok ? 0 : 1);
}
