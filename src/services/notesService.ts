/**
 * 笔记服务（业务层）：事务编排、404/409 语义、审计写入。
 * 写操作 = 一个事务（架构分层规则 4）。
 */
import { tx, type Db } from '../db/connection.js';
import { insertAudit } from '../db/auditRepo.js';
import {
  getNoteById,
  insertNote,
  listNotes,
  listTrash,
  purgeNote,
  restoreNote,
  softDeleteNote,
  updateNoteWithVersion,
  type NotePatch,
} from '../db/notesRepo.js';
import {
  getTagById,
  getTagByName,
  insertTag,
  linkNoteTag,
  replaceNoteTags,
  tagsForNote,
  tagsForNotes,
} from '../db/tagsRepo.js';
import { AppError } from '../shared/errors.js';
import { noteToDto, type NoteDto } from './dto.js';
import type { ListCursor, TrashCursor } from '../shared/cursor.js';

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export class NotesService {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: { title: string; body: string; pinned?: boolean; tagNames?: string[] }): NoteDto {
    const now = this.now();
    const id = tx(this.db, () => {
      const noteId = insertNote(this.db, {
        title: input.title,
        body: input.body,
        pinned: input.pinned ?? false,
        now,
      });
      let tagCount = 0;
      if (input.tagNames !== undefined) {
        for (const name of input.tagNames) {
          const existing = getTagByName(this.db, name);
          const tagId = existing?.id ?? insertTag(this.db, { name, now });
          linkNoteTag(this.db, noteId, tagId, now);
          tagCount++;
        }
      }
      insertAudit(this.db, {
        action: 'note.create',
        entityType: 'note',
        entityId: noteId,
        meta: { title_len: input.title.length, body_len: input.body.length, tag_count: tagCount },
        now,
      });
      return noteId;
    });
    return this.getById(id);
  }

  getById(id: number, opts: { includeDeleted?: boolean } = {}): NoteDto {
    const row = getNoteById(this.db, id);
    if (row === undefined || (row.deleted_at !== null && opts.includeDeleted !== true)) {
      throw new AppError('NOT_FOUND', '笔记不存在');
    }
    return noteToDto(row, tagsForNote(this.db, id));
  }

  update(id: number, patch: NotePatch & { version: number }): NoteDto {
    const now = this.now();
    const changed = tx(this.db, () => {
      const n = updateNoteWithVersion(this.db, id, patch, patch.version, now);
      if (n === 1) {
        insertAudit(this.db, {
          action: 'note.update',
          entityType: 'note',
          entityId: id,
          meta: {
            title_len: patch.title?.length ?? -1,
            body_len: patch.body?.length ?? -1,
          },
          now,
        });
      }
      return n;
    });
    if (changed === 0) {
      const row = getNoteById(this.db, id);
      if (row === undefined || row.deleted_at !== null) throw new AppError('NOT_FOUND', '笔记不存在');
      throw new AppError('CONFLICT', '该笔记已被其他窗口修改，请刷新后重试', {
        serverVersion: row.version,
      });
    }
    return this.getById(id);
  }

  softDelete(id: number): void {
    const now = this.now();
    const changed = tx(this.db, () => {
      const n = softDeleteNote(this.db, id, now);
      if (n === 1) {
        insertAudit(this.db, { action: 'note.soft_delete', entityType: 'note', entityId: id, now });
      }
      return n;
    });
    if (changed === 0) throw new AppError('NOT_FOUND', '笔记不存在');
  }

  restore(id: number): NoteDto {
    const now = this.now();
    const changed = tx(this.db, () => {
      const n = restoreNote(this.db, id, now);
      if (n === 1) {
        insertAudit(this.db, { action: 'note.restore', entityType: 'note', entityId: id, now });
      }
      return n;
    });
    if (changed === 0) throw new AppError('NOT_FOUND', '回收站中没有该笔记');
    return this.getById(id);
  }

  purge(id: number): void {
    const now = this.now();
    const changed = tx(this.db, () => {
      const n = purgeNote(this.db, id);
      if (n === 1) {
        insertAudit(this.db, { action: 'note.purge', entityType: 'note', entityId: id, now });
      }
      return n;
    });
    if (changed === 0) throw new AppError('NOT_FOUND', '回收站中没有该笔记');
  }

  list(opts: {
    cursor: ListCursor | null;
    limit: number;
    tagId?: number;
    archived?: boolean;
    pinnedOnly?: boolean;
  }): Page<NoteDto> {
    const rows = listNotes(this.db, {
      cursor:
        opts.cursor === null
          ? null
          : { pinned: opts.cursor.pinned, updatedAt: opts.cursor.updatedAt, id: opts.cursor.id },
      limit: opts.limit + 1,
      ...(opts.tagId !== undefined ? { tagId: opts.tagId } : {}),
      ...(opts.archived !== undefined ? { archived: opts.archived } : {}),
      ...(opts.pinnedOnly !== undefined ? { pinnedOnly: opts.pinnedOnly } : {}),
    });
    const hasMore = rows.length > opts.limit;
    const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;
    const tagMap = tagsForNotes(
      this.db,
      pageRows.map((r) => r.id),
    );
    const items = pageRows.map((r) => noteToDto(r, tagMap.get(r.id) ?? []));
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && last !== undefined
        ? Buffer.from(
            JSON.stringify({ kind: 'list', pinned: last.pinned, updatedAt: last.updated_at, id: last.id }),
            'utf8',
          ).toString('base64url')
        : null;
    return { items, nextCursor };
  }

  listTrash(opts: { cursor: TrashCursor | null; limit: number }): Page<NoteDto> {
    const rows = listTrash(
      this.db,
      opts.cursor === null ? null : { deletedAt: opts.cursor.deletedAt, id: opts.cursor.id },
      opts.limit + 1,
    );
    const hasMore = rows.length > opts.limit;
    const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;
    const tagMap = tagsForNotes(
      this.db,
      pageRows.map((r) => r.id),
    );
    const items = pageRows.map((r) => noteToDto(r, tagMap.get(r.id) ?? []));
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && last !== undefined && last.deleted_at !== null
        ? Buffer.from(
            JSON.stringify({ kind: 'trash', deletedAt: last.deleted_at, id: last.id }),
            'utf8',
          ).toString('base64url')
        : null;
    return { items, nextCursor };
  }

  /** 全量设置一篇笔记的标签集合（PUT 语义），事务内完成并校验标签存在性。 */
  setTags(noteId: number, tagIds: number[]): NoteDto {
    const now = this.now();
    tx(this.db, () => {
      const note = getNoteById(this.db, noteId);
      if (note === undefined || note.deleted_at !== null) {
        throw new AppError('NOT_FOUND', '笔记不存在');
      }
      for (const tagId of tagIds) {
        if (getTagById(this.db, tagId) === undefined) {
          throw new AppError('VALIDATION_ERROR', `标签 ${tagId} 不存在`, { field: 'tagIds' });
        }
      }
      replaceNoteTags(this.db, noteId, [...new Set(tagIds)], now);
      insertAudit(this.db, {
        action: 'note.update',
        entityType: 'note',
        entityId: noteId,
        meta: { tag_count: tagIds.length },
        now,
      });
    });
    return this.getById(noteId);
  }
}
