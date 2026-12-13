/**
 * 笔记仓储（数据层：本层是唯一允许写 SQL 的层之一；全部参数化）。
 * 业务规则（404/409 语义、事务、审计）在服务层，本层只做数据存取。
 */
import type { Db } from './connection.js';

export interface NoteRow {
  id: number;
  title: string;
  body: string;
  pinned: number;
  archived: number;
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const NOTE_COLS = 'id, title, body, pinned, archived, version, created_at, updated_at, deleted_at';

export function insertNote(
  db: Db,
  input: { title: string; body: string; pinned: boolean; now: number },
): number {
  const info = db
    .prepare(
      'INSERT INTO notes(title, body, pinned, archived, version, created_at, updated_at) VALUES (?, ?, ?, 0, 1, ?, ?)',
    )
    .run(input.title, input.body, input.pinned ? 1 : 0, input.now, input.now);
  return Number(info.lastInsertRowid);
}

export function getNoteById(db: Db, id: number): NoteRow | undefined {
  return db.prepare(`SELECT ${NOTE_COLS} FROM notes WHERE id = ?`).get(id) as
    | NoteRow
    | undefined;
}

export interface NotePatch {
  title?: string;
  body?: string;
  pinned?: boolean;
  archived?: boolean;
}

/** 乐观锁更新：仅当 version 与未删除状态都匹配时才写。返回受影响行数（0 = 冲突或不存在）。 */
export function updateNoteWithVersion(
  db: Db,
  id: number,
  patch: NotePatch,
  expectedVersion: number,
  now: number,
): number {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.title !== undefined) {
    sets.push('title = ?');
    args.push(patch.title);
  }
  if (patch.body !== undefined) {
    sets.push('body = ?');
    args.push(patch.body);
  }
  if (patch.pinned !== undefined) {
    sets.push('pinned = ?');
    args.push(patch.pinned ? 1 : 0);
  }
  if (patch.archived !== undefined) {
    sets.push('archived = ?');
    args.push(patch.archived ? 1 : 0);
  }
  sets.push('version = version + 1', 'updated_at = ?');
  args.push(now, id, expectedVersion);
  const info = db
    .prepare(
      `UPDATE notes SET ${sets.join(', ')} WHERE id = ? AND version = ? AND deleted_at IS NULL`,
    )
    .run(...(args as never[]));
  return Number(info.changes);
}

export function softDeleteNote(db: Db, id: number, now: number): number {
  const info = db
    .prepare('UPDATE notes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(now, id);
  return Number(info.changes);
}

export function restoreNote(db: Db, id: number, now: number): number {
  const info = db
    .prepare('UPDATE notes SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL')
    .run(now, id);
  return Number(info.changes);
}

export function purgeNote(db: Db, id: number): number {
  const info = db.prepare('DELETE FROM notes WHERE id = ? AND deleted_at IS NOT NULL').run(id);
  return Number(info.changes);
}

export interface ListNotesOptions {
  cursor: { pinned: number; updatedAt: number; id: number } | null;
  limit: number;
  tagId?: number;
  archived?: boolean;
  pinnedOnly?: boolean;
}

/** 主列表：未删除，按 (pinned DESC, updated_at DESC, id DESC) 游标分页（与 idx_notes_list 对齐）。 */
export function listNotes(db: Db, opts: ListNotesOptions): NoteRow[] {
  const where: string[] = ['n.deleted_at IS NULL'];
  const args: unknown[] = [];
  if (opts.archived !== undefined) {
    where.push('n.archived = ?');
    args.push(opts.archived ? 1 : 0);
  }
  if (opts.pinnedOnly === true) where.push('n.pinned = 1');
  if (opts.tagId !== undefined) {
    where.push('EXISTS (SELECT 1 FROM note_tags nt WHERE nt.note_id = n.id AND nt.tag_id = ?)');
    args.push(opts.tagId);
  }
  if (opts.cursor !== null) {
    const c = opts.cursor;
    where.push(
      '(n.pinned < ? OR (n.pinned = ? AND n.updated_at < ?) OR (n.pinned = ? AND n.updated_at = ? AND n.id < ?))',
    );
    args.push(c.pinned, c.pinned, c.updatedAt, c.pinned, c.updatedAt, c.id);
  }
  const sql = `SELECT n.id, n.title, n.body, n.pinned, n.archived, n.version, n.created_at, n.updated_at, n.deleted_at FROM notes n WHERE ${where.join(' AND ')} ORDER BY n.pinned DESC, n.updated_at DESC, n.id DESC LIMIT ?`;
  args.push(opts.limit);
  return db.prepare(sql).all(...(args as never[])) as unknown as NoteRow[];
}

export function listTrash(
  db: Db,
  cursor: { deletedAt: number; id: number } | null,
  limit: number,
): NoteRow[] {
  const args: unknown[] = [];
  let sql = `SELECT ${NOTE_COLS} FROM notes WHERE deleted_at IS NOT NULL`;
  if (cursor !== null) {
    sql += ' AND (deleted_at < ? OR (deleted_at = ? AND id < ?))';
    args.push(cursor.deletedAt, cursor.deletedAt, cursor.id);
  }
  sql += ' ORDER BY deleted_at DESC, id DESC LIMIT ?';
  args.push(limit);
  return db.prepare(sql).all(...(args as never[])) as unknown as NoteRow[];
}

/** FTS5 搜索（trigram，q 规范化后的 MATCH 表达式由服务层构造并转义）。 */
export interface SearchRow extends NoteRow {
  rank: number;
  snippet: string;
}

export function searchFts(
  db: Db,
  matchExpr: string,
  cursor: { rank: number; id: number } | null,
  limit: number,
  /** 短词（<3 字）在 trigram 下无 token，由服务层转成 LIKE 模式在此做行内过滤（标题或正文）。 */
  extraLikePatterns: string[] = [],
): SearchRow[] {
  const args: unknown[] = [matchExpr];
  let sql = `
    SELECT n.id, n.title, n.body, n.pinned, n.archived, n.version, n.created_at, n.updated_at, n.deleted_at,
           notes_fts.rank AS rank,
           snippet(notes_fts, 1, '<mark>', '</mark>', '…', 16) AS snippet
    FROM notes_fts
    JOIN notes n ON n.id = notes_fts.rowid
    WHERE notes_fts MATCH ? AND n.deleted_at IS NULL`;
  for (const pattern of extraLikePatterns) {
    sql += " AND (n.title LIKE ? ESCAPE '\\' OR n.body LIKE ? ESCAPE '\\')";
    args.push(pattern, pattern);
  }
  if (cursor !== null) {
    sql += ' AND (notes_fts.rank > ? OR (notes_fts.rank = ? AND n.id < ?))';
    args.push(cursor.rank, cursor.rank, cursor.id);
  }
  sql += ' ORDER BY notes_fts.rank ASC, n.id DESC LIMIT ?';
  args.push(limit);
  return db.prepare(sql).all(...(args as never[])) as unknown as SearchRow[];
}

/** 全短词多关键词回退：每个词都以 (标题 OR 正文) LIKE 形式 AND 连接。 */
export function searchLikeMulti(
  db: Db,
  patterns: string[],
  cursor: { pinned: number; updatedAt: number; id: number } | null,
  limit: number,
): NoteRow[] {
  const args: unknown[] = [];
  let sql = `SELECT ${NOTE_COLS} FROM notes WHERE deleted_at IS NULL`;
  for (const pattern of patterns) {
    sql += " AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')";
    args.push(pattern, pattern);
  }
  if (cursor !== null) {
    sql +=
      ' AND (pinned < ? OR (pinned = ? AND updated_at < ?) OR (pinned = ? AND updated_at = ? AND id < ?))';
    args.push(cursor.pinned, cursor.pinned, cursor.updatedAt, cursor.pinned, cursor.updatedAt, cursor.id);
  }
  sql += ' ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ?';
  args.push(limit);
  return db.prepare(sql).all(...(args as never[])) as unknown as NoteRow[];
}

/** 短词回退（架构 D5）：标题 LIKE 参数化查询，排序与主列表一致（无 rank）。 */
export function searchTitleLike(
  db: Db,
  likePattern: string,
  cursor: { pinned: number; updatedAt: number; id: number } | null,
  limit: number,
): NoteRow[] {
  const args: unknown[] = [likePattern];
  let sql = `SELECT ${NOTE_COLS} FROM notes WHERE deleted_at IS NULL AND title LIKE ? ESCAPE '\\'`;
  if (cursor !== null) {
    sql +=
      ' AND (pinned < ? OR (pinned = ? AND updated_at < ?) OR (pinned = ? AND updated_at = ? AND id < ?))';
    args.push(cursor.pinned, cursor.pinned, cursor.updatedAt, cursor.pinned, cursor.updatedAt, cursor.id);
  }
  sql += ' ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ?';
  args.push(limit);
  return db.prepare(sql).all(...(args as never[])) as unknown as NoteRow[];
}
