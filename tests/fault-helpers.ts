/**
 * 阶段 11 故障注入共享助手。
 * 隔离纪律：所有数据库/备份只允许出现在本文件新建的临时目录内；
 * openTempDb 在打开前断言路径归属，路径越界立即抛错停测。
 * 数据证据：快照哈希 + 行数 + schema 版本 + integrity/fk/FTS 检查，
 * 故障断言一律以这些数据证据为准，不只看异常/状态码。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { integrityCheck, openDatabase, type Db } from '../src/db/connection.js';
import { readSnapshot } from '../src/db/dataRepo.js';
import { currentVersion, runMigrations } from '../src/db/migrations.js';
import { contentHashOf } from '../src/shared/canonical.js';

const PROJECT_DATA_DIR = resolve(process.cwd(), 'data');

export function makeFaultDir(label: string): string {
  const dir = makeTempDir(`pkms-fault-${label}-`);
  expect(resolve(dir).startsWith(resolve(tmpdir()))).toBe(true);
  return dir;
}

/** 断言路径位于本次临时目录内，且绝不落入项目数据目录。越界即抛错。 */
export function assertTempPath(dir: string, path: string): void {
  const rp = resolve(path);
  if (!rp.startsWith(resolve(dir))) {
    throw new Error(`隔离断言失败：路径不在临时目录内：${path}`);
  }
  if (rp.startsWith(PROJECT_DATA_DIR)) {
    throw new Error(`隔离断言失败：路径落入项目数据目录：${path}`);
  }
}

export function openTempDb(dir: string, name = 'main.db'): { db: Db; path: string } {
  const path = join(dir, name);
  assertTempPath(dir, path);
  const db = openDatabase({ path });
  runMigrations(db, { dbPath: path });
  return { db, path };
}

export interface Evidence {
  hash: string;
  notes: number;
  tags: number;
  links: number;
  version: number;
  integrity: string;
  fkViolations: number;
  ftsRows: number;
  ftsIntegrity: string;
}

export function evidence(db: Db): Evidence {
  const snap = readSnapshot(db);
  let ftsIntegrity = 'ok';
  try {
    db.exec("INSERT INTO notes_fts(notes_fts) VALUES('integrity-check')");
  } catch (err) {
    ftsIntegrity = err instanceof Error ? err.message : 'error';
  }
  const fk = db.prepare('PRAGMA foreign_key_check').all() as unknown[];
  const ftsCount = db.prepare('SELECT COUNT(*) AS c FROM notes_fts').get() as { c: number };
  return {
    hash: contentHashOf(snap),
    notes: snap.notes.length,
    tags: snap.tags.length,
    links: snap.notes.reduce((acc, n) => acc + n.tagIds.length, 0),
    version: currentVersion(db),
    integrity: integrityCheck(db),
    fkViolations: fk.length,
    ftsRows: ftsCount.c,
    ftsIntegrity,
  };
}

export function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  expect(existsSync(dir)).toBe(false);
}
