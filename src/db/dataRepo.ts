/**
 * 数据层快照仓储（导入/导出/备份/恢复专用）：全量读取（含回收站）、
 * 按显式 ID 写入、全量替换。全部参数化 SQL；事务边界由服务层编排。
 * FTS 索引由 notes 的同步触发器自动维护，导入/替换无需手工处理。
 */
import type { Db } from './connection.js';

export interface SnapshotTag {
  id: number;
  name: string;
  color: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SnapshotNote {
  id: number;
  title: string;
  body: string;
  pinned: boolean;
  archived: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  tagIds: number[];
}

export interface Snapshot {
  tags: SnapshotTag[];
  notes: SnapshotNote[];
}

interface TagRowFull {
  id: number;
  name: string;
  color: string | null;
  created_at: number;
  updated_at: number;
}

interface NoteRowFull {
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

/** 全量快照（含软删除笔记），按 id 升序，导出/恢复共用。 */
export function readSnapshot(db: Db): Snapshot {
  const tags = db.prepare('SELECT id, name, color, created_at, updated_at FROM tags ORDER BY id').all() as unknown as TagRowFull[];
  const notes = db
    .prepare(
      'SELECT id, title, body, pinned, archived, version, created_at, updated_at, deleted_at FROM notes ORDER BY id',
    )
    .all() as unknown as NoteRowFull[];
  const links = db.prepare('SELECT note_id, tag_id FROM note_tags ORDER BY note_id, tag_id').all() as unknown as {
    note_id: number;
    tag_id: number;
  }[];
  const byNote = new Map<number, number[]>();
  for (const link of links) {
    const arr = byNote.get(link.note_id) ?? [];
    arr.push(link.tag_id);
    byNote.set(link.note_id, arr);
  }
  return {
    tags: tags.map((t) => ({ id: t.id, name: t.name, color: t.color, createdAt: t.created_at, updatedAt: t.updated_at })),
    notes: notes.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      pinned: n.pinned === 1,
      archived: n.archived === 1,
      version: n.version,
      createdAt: n.created_at,
      updatedAt: n.updated_at,
      deletedAt: n.deleted_at,
      tagIds: byNote.get(n.id) ?? [],
    })),
  };
}

/** 按显式 ID 插入标签（恢复/导入新增用）。 */
export function insertTagWithId(db: Db, tag: SnapshotTag): void {
  db.prepare('INSERT INTO tags(id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
    tag.id,
    tag.name,
    tag.color,
    tag.createdAt,
    tag.updatedAt,
  );
}

/** 按显式 ID 插入笔记（不含标签关联）。 */
export function insertNoteWithId(db: Db, note: SnapshotNote): void {
  db.prepare(
    `INSERT INTO notes(id, title, body, pinned, archived, version, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    note.id,
    note.title,
    note.body,
    note.pinned ? 1 : 0,
    note.archived ? 1 : 0,
    note.version,
    note.createdAt,
    note.updatedAt,
    note.deletedAt,
  );
}

/** 覆盖已有笔记的内容字段（导入覆盖分支）；version 由调用方给出。 */
export function overwriteNote(db: Db, note: SnapshotNote, version: number): void {
  db.prepare(
    `UPDATE notes SET title = ?, body = ?, pinned = ?, archived = ?, version = ?, updated_at = ?, deleted_at = ?
     WHERE id = ?`,
  ).run(
    note.title,
    note.body,
    note.pinned ? 1 : 0,
    note.archived ? 1 : 0,
    version,
    note.updatedAt,
    note.deletedAt,
    note.id,
  );
}

export function deleteAllLinksForNote(db: Db, noteId: number): void {
  db.prepare('DELETE FROM note_tags WHERE note_id = ?').run(noteId);
}

export function insertLink(db: Db, noteId: number, tagId: number, createdAt: number): void {
  // 严格 INSERT（不用 OR IGNORE）：悬空引用必须以外键错误暴露并触发事务回滚，
  // 绝不静默丢关联（导入路径的引用已在文档校验阶段保证完整）。
  // note_tags.created_at 为 NOT NULL（阶段 4 schema），由调用方传入时间戳。
  db.prepare('INSERT INTO note_tags(note_id, tag_id, created_at) VALUES (?, ?, ?)').run(noteId, tagId, createdAt);
}

/** 全量替换笔记/标签/关联（恢复执行；调用方须在事务内并已做恢复前备份）。审计表不在此列——账本保留。 */
export function replaceAllData(db: Db, snapshot: Snapshot, linkCreatedAt: number): void {
  db.prepare('DELETE FROM note_tags').run();
  db.prepare('DELETE FROM notes').run();
  db.prepare('DELETE FROM tags').run();
  for (const tag of snapshot.tags) insertTagWithId(db, tag);
  for (const note of snapshot.notes) {
    insertNoteWithId(db, note);
    for (const tagId of note.tagIds) insertLink(db, note.id, tagId, linkCreatedAt);
  }
}

/** 读取某笔记当前的标签名集合（导入同一性比较用）。 */
export function tagNamesForNote(db: Db, noteId: number): string[] {
  const rows = db
    .prepare(
      'SELECT t.name FROM note_tags nt JOIN tags t ON t.id = nt.tag_id WHERE nt.note_id = ? ORDER BY t.name',
    )
    .all(noteId) as unknown as { name: string }[];
  return rows.map((r) => r.name);
}
