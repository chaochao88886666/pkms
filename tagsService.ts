/** 标签服务：唯一名冲突 → 409；删除标签级联移除关联（外键 CASCADE），笔记本身保留。 */
import { tx, type Db } from '../db/connection.js';
import { insertAudit } from '../db/auditRepo.js';
import { isUniqueViolation } from '../db/dbErrors.js';
import { deleteTag, getTagById, insertTag, listTags, updateTag } from '../db/tagsRepo.js';
import { AppError } from '../shared/errors.js';
import { tagToDto, type TagDto } from './dto.js';

export class TagsService {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: { name: string; color?: string }): TagDto {
    const now = this.now();
    try {
      const id = tx(this.db, () => {
        const tagId = insertTag(this.db, {
          name: input.name,
          ...(input.color !== undefined ? { color: input.color } : {}),
          now,
        });
        insertAudit(this.db, { action: 'tag.create', entityType: 'tag', entityId: tagId, now });
        return tagId;
      });
      const row = getTagById(this.db, id);
      if (row === undefined) throw new AppError('INTERNAL');
      return tagToDto(row, 0);
    } catch (err) {
      if (isUniqueViolation(err, 'tags.name')) {
        throw new AppError('CONFLICT', '标签名已存在');
      }
      throw err;
    }
  }

  list(): TagDto[] {
    return listTags(this.db).map((r) => tagToDto(r, r.note_count));
  }

  update(id: number, patch: { name?: string; color?: string | null }): TagDto {
    const now = this.now();
    try {
      const changed = tx(this.db, () => {
        const n = updateTag(this.db, id, patch, now);
        if (n === 1) {
          insertAudit(this.db, { action: 'tag.update', entityType: 'tag', entityId: id, now });
        }
        return n;
      });
      if (changed === 0) throw new AppError('NOT_FOUND', '标签不存在');
    } catch (err) {
      if (isUniqueViolation(err, 'tags.name')) {
        throw new AppError('CONFLICT', '标签名已存在');
      }
      throw err;
    }
    const row = getTagById(this.db, id);
    if (row === undefined) throw new AppError('NOT_FOUND', '标签不存在');
    return tagToDto(row);
  }

  remove(id: number): void {
    const now = this.now();
    const changed = tx(this.db, () => {
      const n = deleteTag(this.db, id);
      if (n === 1) {
        insertAudit(this.db, { action: 'tag.delete', entityType: 'tag', entityId: id, now });
      }
      return n;
    });
    if (changed === 0) throw new AppError('NOT_FOUND', '标签不存在');
  }
}
