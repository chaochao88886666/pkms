import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { openDatabase, tx, type Db } from '../src/db/connection.js';
import {
  checksumOf,
  currentVersion,
  MIGRATIONS,
  MigrationError,
  runMigrations,
  type Migration,
} from '../src/db/migrations.js';

let db: Db | null = null;
afterEach(() => {
  db?.close();
  db = null;
});

function memDb(): Db {
  db = openDatabase({ path: ':memory:' });
  return db;
}

describe('连接管理', () => {
  it('内存库 PRAGMA：外键开启、busy_timeout=5000', () => {
    const d = memDb();
    const fk = d.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    const busy = d.prepare('PRAGMA busy_timeout').get() as { timeout: number };
    expect(fk.foreign_keys).toBe(1);
    expect(busy.timeout).toBe(5000);
  });

  it('文件库启用 WAL', () => {
    const dir = makeTempDir('pkms-db-');
    const path = join(dir, 'test.db');
    db = openDatabase({ path });
    const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(mode.journal_mode).toBe('wal');
  });
});

describe('迁移运行器', () => {
  it('空库首次迁移 → v1，后续重复运行零迁移（幂等）', () => {
    const d = memDb();
    const first = runMigrations(d, { dbPath: ':memory:' });
    expect(first.applied).toEqual([1]);
    expect(first.currentVersion).toBe(1);
    expect(currentVersion(d)).toBe(1);
    const second = runMigrations(d, { dbPath: ':memory:' });
    expect(second.applied).toEqual([]);
    expect(second.currentVersion).toBe(1);
  });

  it('迁移后 schema 对象齐全（表/索引/触发器/FTS）', () => {
    const d = memDb();
    runMigrations(d, { dbPath: ':memory:' });
    const names = (
      d
        .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((r) => r.name);
    for (const expected of [
      'notes',
      'tags',
      'note_tags',
      'audit_log',
      'app_meta',
      'schema_migrations',
      'notes_fts',
      'idx_notes_list',
      'idx_tags_name_unique',
      'trg_notes_fts_ai',
      'trg_notes_fts_au',
      'trg_notes_fts_ad',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('checksum 被篡改 → 拒绝启动（MigrationError）', () => {
    const d = memDb();
    runMigrations(d, { dbPath: ':memory:' });
    d.prepare("UPDATE schema_migrations SET checksum = 'deadbeef' WHERE version = 1").run();
    expect(() => runMigrations(d, { dbPath: ':memory:' })).toThrow(MigrationError);
  });

  it('账本出现未知版本 → 拒绝启动', () => {
    const d = memDb();
    runMigrations(d, { dbPath: ':memory:' });
    d.prepare(
      "INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (99, 'ghost', 'x', 1)",
    ).run();
    expect(() => runMigrations(d, { dbPath: ':memory:' })).toThrow(MigrationError);
  });

  it('失败迁移回滚：库停留在旧版本，可安全重试修正版', () => {
    const d = memDb();
    const bad: Migration = {
      version: 2,
      name: 'bad',
      sql: 'CREATE TABLE t_bad(id INTEGER); THIS IS NOT SQL;',
    };
    expect(() => runMigrations(d, { dbPath: ':memory:' }, [...MIGRATIONS, bad])).toThrow(
      MigrationError,
    );
    expect(currentVersion(d)).toBe(1);
    const ghost = d
      .prepare("SELECT name FROM sqlite_master WHERE name = 't_bad'")
      .get();
    expect(ghost).toBeUndefined();
    // 修正后重试成功
    const good: Migration = { version: 2, name: 'ok', sql: 'CREATE TABLE t_ok(id INTEGER);' };
    const res = runMigrations(d, { dbPath: ':memory:' }, [...MIGRATIONS, good]);
    expect(res.applied).toEqual([2]);
    expect(res.currentVersion).toBe(2);
  });

  it('文件库升级前生成 pre-migration 备份', () => {
    const dir = makeTempDir('pkms-mig-');
    const path = join(dir, 'app.db');
    db = openDatabase({ path });
    runMigrations(db, { dbPath: path });
    const v2: Migration = { version: 2, name: 'ok', sql: 'CREATE TABLE t_ok(id INTEGER);' };
    const res = runMigrations(db, { dbPath: path }, [...MIGRATIONS, v2]);
    expect(res.backupPath).not.toBeNull();
    expect(res.backupPath !== null && existsSync(res.backupPath)).toBe(true);
    const backups = readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('pre-migration-'));
    expect(backups.length).toBe(1);
  });

  it('checksumOf 对相同 SQL 稳定', () => {
    expect(checksumOf('SELECT 1')).toBe(checksumOf('SELECT 1'));
    expect(checksumOf('SELECT 1')).not.toBe(checksumOf('SELECT 2'));
  });
});

describe('事务边界', () => {
  it('tx 内抛错 → 全部回滚，无部分写入', () => {
    const d = memDb();
    runMigrations(d, { dbPath: ':memory:' });
    expect(() =>
      tx(d, () => {
        d.prepare(
          "INSERT INTO notes(title, body, created_at, updated_at) VALUES ('a', 'b', 1, 1)",
        ).run();
        throw new Error('boom');
      }),
    ).toThrow('boom');
    const count = d.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number };
    expect(count.c).toBe(0);
  });
});
