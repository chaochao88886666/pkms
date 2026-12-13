/** 标签与笔记-标签关联仓储（全部参数化 SQL）。 */
import type { Db } from './connection.js';

export interface TagRow {
  id: number;
  name: string;
  color: string | null;
  created_at: number;
  updated_at: number;
}

export interface TagWithCount extends TagRow {
  note_count: number;
}

export function insertTag(db: Db, input: { name: string; color?: string; now: number }): number {
  const info = db
    .prepare('INSERT INTO tags(name, color, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(input.name, input.color ?? null, input.now, input.now);
  return Number(info.lastInsertRowid);
}

export function getTagById(db: Db, id: number): TagRow | undefined {
  return db.prepare('SELECT id, name, color, created_at, updated_at FROM tags WHERE id = ?').get(id) as
    | TagRow
    | undefined;
}

export function getTagByName(db: Db, name: string): TagRow | undefined {
  return db
    .prepare('SELECT id, name, color, created_at, updated_at FROM tags WHERE name = ? COLLATE NOCASE')
    .get(name) as TagRow | undefined;
}

export function listTags(db: Db): TagWithCount[] {
  return db
    .prepare(
      `SELECT t.id, t.name, t.color, t.created_at, t.updated_at,
              (SELECT COUNT(*) FROM note_tags nt JOIN notes n ON n.id = nt.note_id WHERE nt.tag_id = t.id AND n.deleted_at IS NULL) AS note_count
       FROM tags t ORDER BY t.name COLLATE NOCASE ASC, t.id ASC`,
    )
    .all() as unknown as TagWithCount[];
}

export function updateTag(
  db: Db,
  id: number,
  patch: { name?: string; color?: string | null },
  now: number,
): number {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push('name = ?');
    args.push(patch.name);
  }
  if (patch.color !== undefined) {
    sets.push('color = ?');
    args.push(patch.color);
  }
  sets.push('updated_at = ?');
  args.push(now, id);
  const info = db.prepare(`UPDATE tags SET ${sets.join(', ')} WHERE id = ?`).run(...(args as never[]));
  return Number(info.changes);
}

export function deleteTag(db: Db, id: number): number {
  const info = db.prepare('DELETE FROM tags WHERE id = ?').run(id);
  return Number(info.changes);
}

export function tagsForNote(db: Db, noteId: number): TagRow[] {
  return db
    .prepare(
      `SELECT t.id, t.name, t.color, t.created_at, t.updated_at
       FROM tags t JOIN note_tags nt ON nt.tag_id = t.id
       WHERE nt.note_id = ? ORDER BY t.name COLLATE NOCASE ASC, t.id ASC`,
    )
    .all(noteId) as unknown as TagRow[];
}

/** 批量取多篇笔记的标签（列表页避免 N+1）。 */
export function tagsForNotes(db: Db, noteIds: number[]): Map<number, TagRow[]> {
  const out = new Map<number, TagRow[]>();
  if (noteIds.length === 0) return out;
  const placeholders = noteIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT nt.note_id AS note_id, t.id, t.name, t.color, t.created_at, t.updated_at
       FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
       WHERE nt.note_id IN (${placeholders})
       ORDER BY t.name COLLATE NOCASE ASC, t.id ASC`,
    )
    .all(...(noteIds as never[])) as unknown as (TagRow & { note_id: number })[];
  for (const row of rows) {
    const list = out.get(row.note_id) ?? [];
    list.push(row);
    out.set(row.note_id, list);
  }
  return out;
}

export function linkNoteTag(db: Db, noteId: number, tagId: number, now: number): void {
  db.prepare('INSERT OR IGNORE INTO note_tags(note_id, tag_id, created_at) VALUES (?, ?, ?)').run(
    noteId,
    tagId,
    now,
  );
}

export function replaceNoteTags(db: Db, noteId: number, tagIds: number[], now: number): void {
  db.prepare('DELETE FROM note_tags WHERE note_id = ?').run(noteId);
  const stmt = db.prepare('INSERT INTO note_tags(note_id, tag_id, created_at) VALUES (?, ?, ?)');
  for (const tagId of tagIds) stmt.run(noteId, tagId, now);
}
