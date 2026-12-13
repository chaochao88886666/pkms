/**
 * 阶段 11 故障演练 3：迁移中断（进程内注入）。
 * 在迁移开始 / DDL 中段 / 版本记录（提交边界）三个位置注入失败，
 * 验证 docs/04 原子性：失败迁移整体回滚、版本停在上一个成功版本、
 * 绝不出现“版本号已升级但 schema 不完整”；修复后可重试成功。
 * 进程级 SIGKILL 中断由 drills/kill-migration.mjs 单独演练（结果见 drills/results/）。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openReadOnly, type Db } from '../src/db/connection.js';
import {
  currentVersion,
  MIGRATIONS,
  MigrationError,
  runMigrations,
  type Migration,
} from '../src/db/migrations.js';
import { NotesService } from '../src/services/notesService.js';
import { cleanupDir, evidence, makeFaultDir, openTempDb } from './fault-helpers.js';

let dir: string;
let db: Db;
let dbPath: string;
let notes: NotesService;
let clock: number;

const V2_GOOD: Migration = {
  version: 2,
  name: 'add-flag',
  sql: `CREATE TABLE extra_flags (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
        ALTER TABLE notes ADD COLUMN flag INTEGER NOT NULL DEFAULT 0;`,
};

function tableExists(name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
  return row !== undefined;
}

function columnExists(table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  return rows.some((r) => r.name === column);
}

beforeEach(() => {
  dir = makeFaultDir('migration');
  const opened = openTempDb(dir);
  db = opened.db;
  dbPath = opened.path;
  clock = 1_700_000_300_000;
  notes = new NotesService(db, () => (clock += 1000));
  notes.create({ title: '虚构甲', body: '迁移前数据', tagNames: ['甲标签'] });
});

afterEach(() => {
  try {
    db.close();
  } catch {
    // 忽略
  }
  cleanupDir(dir);
});

describe('迁移失败注入（三个位置）', () => {
  it('开始即失败（首条 SQL 非法）→ 版本停 v1、数据与 schema 不变、重试成功', () => {
    const before = evidence(db);
    const bad: Migration = { version: 2, name: 'bad-start', sql: 'CREATE TABL broken (' };
    let err: unknown;
    try {
      runMigrations(db, { dbPath }, [...MIGRATIONS, bad]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as MigrationError).version).toBe(2);
    expect(currentVersion(db)).toBe(1);
    expect(evidence(db).hash).toBe(before.hash);
    // 修复后重试：同一版本号用正确 SQL 成功
    const res = runMigrations(db, { dbPath }, [...MIGRATIONS, V2_GOOD]);
    expect(res.applied).toEqual([2]);
    expect(currentVersion(db)).toBe(2);
    expect(tableExists('extra_flags')).toBe(true);
    expect(columnExists('notes', 'flag')).toBe(true);
    expect(evidence(db).notes).toBe(before.notes);
  });

  it('DDL 中段失败（前两条成功、第三条非法）→ 整个迁移回滚，无半成品表/列', () => {
    const bad: Migration = {
      version: 2,
      name: 'bad-middle',
      sql: `CREATE TABLE half_a (id INTEGER PRIMARY KEY);
            CREATE TABLE half_b (id INTEGER PRIMARY KEY);
            INSERT INTO no_such_table VALUES (1);`,
    };
    expect(() => runMigrations(db, { dbPath }, [...MIGRATIONS, bad])).toThrow(MigrationError);
    expect(currentVersion(db)).toBe(1);
    expect(tableExists('half_a')).toBe(false);
    expect(tableExists('half_b')).toBe(false);
    const ev = evidence(db);
    expect(ev.integrity).toBe('ok');
    expect(ev.ftsIntegrity).toBe('ok');
  });

  it('提交边界失败（版本记录插入冲突）→ DDL 与版本记录同事务回滚', () => {
    const bad: Migration = {
      version: 2,
      name: 'bad-commit-boundary',
      sql: `CREATE TABLE boundary_t (id INTEGER PRIMARY KEY);
            INSERT INTO schema_migrations(version, name, checksum, applied_at)
            VALUES (2, 'self-inserted', 'x', 1);`,
    };
    // 运行器在同一事务内再插一行 v2 → 主键冲突 → 整事务回滚
    expect(() => runMigrations(db, { dbPath }, [...MIGRATIONS, bad])).toThrow(MigrationError);
    expect(currentVersion(db)).toBe(1);
    expect(tableExists('boundary_t')).toBe(false);
    // 账本中不存在来路不明的 v2 行
    const rows = db.prepare('SELECT version FROM schema_migrations').all() as unknown as { version: number }[];
    expect(rows.map((r) => r.version)).toEqual([1]);
  });

  it('多迁移部分进度：v2 成功 + v3 失败 → 停在 v2（不跳级、不假报 v3），修复后只补 v3', () => {
    const badV3: Migration = { version: 3, name: 'bad-v3', sql: 'ALTER TABLE missing_table ADD COLUMN x INTEGER;' };
    let err: unknown;
    try {
      runMigrations(db, { dbPath }, [...MIGRATIONS, V2_GOOD, badV3]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as MigrationError).version).toBe(3);
    expect(currentVersion(db)).toBe(2);
    expect(tableExists('extra_flags')).toBe(true);
    const goodV3: Migration = { version: 3, name: 'good-v3', sql: 'CREATE TABLE v3_table (id INTEGER PRIMARY KEY);' };
    const res = runMigrations(db, { dbPath }, [...MIGRATIONS, V2_GOOD, goodV3]);
    expect(res.applied).toEqual([3]);
    expect(currentVersion(db)).toBe(3);
    expect(evidence(db).integrity).toBe('ok');
  });

  it('从有数据的 v1 升级 → 生成 pre-migration 备份且备份可独立打开校验', () => {
    const before = evidence(db);
    const res = runMigrations(db, { dbPath }, [...MIGRATIONS, V2_GOOD]);
    expect(res.backupPath).not.toBeNull();
    const backupPath = res.backupPath as string;
    expect(existsSync(backupPath)).toBe(true);
    const backupDir = join(dir, 'backups');
    expect(readdirSync(backupDir).some((f) => f.startsWith('pre-migration-v1-'))).toBe(true);
    // 备份内容 = 迁移前状态（v1、无 extra_flags、计数一致）
    const ro = openReadOnly(backupPath);
    expect(currentVersion(ro)).toBe(1);
    const rows = ro.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number };
    expect(rows.c).toBe(before.notes);
    ro.close();
  });
});
