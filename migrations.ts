/**
 * 版本化迁移运行器（docs/04-data-model.md §4.6）。
 * 规则：序号只增不改；逐迁移单事务；已应用版本校验 checksum；
 * 有待应用迁移且库非空时先做 pre-migration 备份（保留最近 3 份）；
 * 任一步失败 → 抛 MigrationError，库停留在上一个成功版本，绝不静默跳过。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tx, type Db } from './connection.js';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export class MigrationError extends Error {
  readonly version: number | null;
  constructor(message: string, version: number | null) {
    super(message);
    this.name = 'MigrationError';
    this.version = version;
  }
}

export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/** 迁移 v1：docs/04 §4.3 设计基线 DDL（与文档逐字对应）。 */
const V1_SQL = `
CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  checksum   TEXT    NOT NULL,
  applied_at INTEGER NOT NULL
);
CREATE TABLE app_meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT    NOT NULL DEFAULT ''        CHECK (length(title) <= 200),
  body       TEXT    NOT NULL DEFAULT ''        CHECK (length(body)  <= 100000),
  pinned     INTEGER NOT NULL DEFAULT 0         CHECK (pinned   IN (0,1)),
  archived   INTEGER NOT NULL DEFAULT 0         CHECK (archived IN (0,1)),
  version    INTEGER NOT NULL DEFAULT 1         CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER NULL,
  CHECK (updated_at >= created_at)
);
CREATE TABLE tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL                   CHECK (length(name) BETWEEN 1 AND 50),
  color      TEXT    NULL                       CHECK (color IS NULL OR color GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_tags_name_unique ON tags (name COLLATE NOCASE);
CREATE TABLE note_tags (
  note_id    INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (note_id, tag_id)
);
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  action      TEXT    NOT NULL,
  entity_type TEXT    NOT NULL,
  entity_id   INTEGER NULL,
  meta        TEXT    NULL CHECK (meta IS NULL OR length(meta) <= 2000)
);
CREATE VIRTUAL TABLE notes_fts USING fts5(
  title, body,
  content = 'notes',
  content_rowid = 'id',
  tokenize = 'trigram'
);
CREATE TRIGGER trg_notes_fts_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER trg_notes_fts_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body)
  VALUES ('delete', old.id, old.title, old.body);
END;
CREATE TRIGGER trg_notes_fts_au AFTER UPDATE OF title, body ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body)
  VALUES ('delete', old.id, old.title, old.body);
  INSERT INTO notes_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE INDEX idx_notes_list ON notes(deleted_at, pinned DESC, updated_at DESC, id DESC);
CREATE INDEX idx_notes_trash ON notes(deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL;
CREATE INDEX idx_note_tags_tag ON note_tags(tag_id, note_id);
CREATE INDEX idx_audit_ts ON audit_log(ts DESC, id DESC);
`;

export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: 'init', sql: V1_SQL }];

export interface RunMigrationsOptions {
  /** 数据库文件路径（用于判断是否文件库与生成备份）；':memory:' 时跳过备份。 */
  dbPath: string;
  /** 备份目录；默认与数据库同目录下的 backups/。 */
  backupDir?: string;
  now?: () => number;
}

export interface RunMigrationsResult {
  applied: number[];
  currentVersion: number;
  backupPath: string | null;
}

interface AppliedRow {
  version: number;
  checksum: string;
}

function readApplied(db: Db): AppliedRow[] {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
    .get();
  if (table === undefined) return [];
  return db
    .prepare('SELECT version, checksum FROM schema_migrations ORDER BY version')
    .all() as unknown as AppliedRow[];
}

export function currentVersion(db: Db): number {
  const applied = readApplied(db);
  return applied.length === 0 ? 0 : Math.max(...applied.map((r) => r.version));
}

export function runMigrations(
  db: Db,
  opts: RunMigrationsOptions,
  migrations: readonly Migration[] = MIGRATIONS,
): RunMigrationsResult {
  const now = opts.now ?? Date.now;
  const applied = readApplied(db);
  const appliedMap = new Map(applied.map((r) => [r.version, r.checksum]));

  // 1) 漂移校验：已应用版本的 checksum 必须与代码一致；账本里有代码不认识的版本同样拒绝
  for (const row of applied) {
    const def = migrations.find((m) => m.version === row.version);
    if (def === undefined) {
      throw new MigrationError(`账本中存在未知迁移版本 ${row.version}，拒绝启动`, row.version);
    }
    if (checksumOf(def.sql) !== row.checksum) {
      throw new MigrationError(`迁移 v${row.version} 校验和不符（代码与账本漂移），拒绝启动`, row.version);
    }
  }

  const pending = migrations
    .filter((m) => !appliedMap.has(m.version))
    .sort((a, b) => a.version - b.version);
  if (pending.length === 0) {
    return { applied: [], currentVersion: currentVersion(db), backupPath: null };
  }

  // 2) 迁移前备份（仅文件库且已有版本/数据时）
  let backupPath: string | null = null;
  const fromVersion = applied.length === 0 ? 0 : Math.max(...applied.map((r) => r.version));
  if (opts.dbPath !== ':memory:' && fromVersion > 0) {
    const backupDir = opts.backupDir ?? join(opts.dbPath, '..', 'backups');
    backupPath = makePreMigrationBackup(db, backupDir, fromVersion, now());
  }

  // 3) 逐个迁移单事务执行
  const done: number[] = [];
  for (const migration of pending) {
    try {
      tx(db, () => {
        db.exec(migration.sql);
        db.prepare(
          'INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
        ).run(migration.version, migration.name, checksumOf(migration.sql), now());
      });
    } catch (err) {
      throw new MigrationError(
        `迁移 v${migration.version}（${migration.name}）失败，库已回滚到 v${fromVersion + done.length}：${
          err instanceof Error ? err.message : 'unknown'
        }`,
        migration.version,
      );
    }
    done.push(migration.version);
  }

  return { applied: done, currentVersion: currentVersion(db), backupPath };
}

function makePreMigrationBackup(db: Db, backupDir: string, fromVersion: number, ts: number): string {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const file = join(backupDir, `pre-migration-v${fromVersion}-${ts}.db`);
  // VACUUM INTO 生成一致性副本；不能在事务内执行，此处位于迁移事务之前
  db.prepare('VACUUM INTO ?').run(file);
  pruneBackups(backupDir, 3);
  return file;
}

function pruneBackups(backupDir: string, keep: number): void {
  const files = readdirSync(backupDir)
    .filter((f) => f.startsWith('pre-migration-') && f.endsWith('.db'))
    .sort();
  const excess = files.slice(0, Math.max(0, files.length - keep));
  for (const f of excess) {
    try {
      unlinkSync(join(backupDir, f));
    } catch {
      // 清理失败不阻断迁移
    }
  }
}

