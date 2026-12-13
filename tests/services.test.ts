import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { listAudit } from '../src/db/auditRepo.js';
import { NotesService } from '../src/services/notesService.js';
import { TagsService } from '../src/services/tagsService.js';
import { AppError } from '../src/shared/errors.js';

let db: Db;
let clock = 1_700_000_000_000;
const now = (): number => (clock += 1000);
let notes: NotesService;
let tags: TagsService;

beforeEach(() => {
  db = openDatabase({ path: ':memory:' });
  runMigrations(db, { dbPath: ':memory:' });
  notes = new NotesService(db, now);
  tags = new TagsService(db, now);
});
afterEach(() => db.close());

describe('笔记 CRUD 与约束', () => {
  it('创建→读取：字段与标签关联正确', () => {
    const created = notes.create({ title: '虚构标题', body: '虚构正文', tagNames: ['甲标签', '乙标签'] });
    expect(created.id).toBeGreaterThan(0);
    expect(created.version).toBe(1);
    expect(created.tags.map((t) => t.name).sort()).toEqual(['乙标签', '甲标签']);
    const fetched = notes.getById(created.id);
    expect(fetched.title).toBe('虚构标题');
  });

  it('同名标签复用而非重复创建（大小写不敏感）', () => {
    notes.create({ title: 'a', body: 'b', tagNames: ['Example'] });
    notes.create({ title: 'c', body: 'd', tagNames: ['example'] });
    expect(tags.list().filter((t) => t.name.toLowerCase() === 'example').length).toBe(1);
  });

  it('乐观锁：旧版本更新 → 409 CONFLICT 且内容不变', () => {
    const created = notes.create({ title: 'v1', body: 'one' });
    const updated = notes.update(created.id, { version: 1, body: 'two' });
    expect(updated.version).toBe(2);
    try {
      notes.update(created.id, { version: 1, body: 'three' });
      throw new Error('应抛 CONFLICT');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('CONFLICT');
    }
    expect(notes.getById(created.id).body).toBe('two');
  });

  it('不存在的笔记 → 404', () => {
    expect(() => notes.getById(9999)).toThrow(AppError);
    try {
      notes.getById(9999);
    } catch (err) {
      expect((err as AppError).code).toBe('NOT_FOUND');
    }
  });

  it('软删除→回收站→恢复：恢复后内容与标签逐字段一致（AC-F3）', () => {
    const created = notes.create({ title: '待删', body: '正文内容', tagNames: ['保留标签'] });
    notes.softDelete(created.id);
    expect(() => notes.getById(created.id)).toThrow(AppError);
    const trash = notes.listTrash({ cursor: null, limit: 10 });
    expect(trash.items.map((i) => i.id)).toContain(created.id);
    const restored = notes.restore(created.id);
    expect(restored.title).toBe('待删');
    expect(restored.body).toBe('正文内容');
    expect(restored.tags.map((t) => t.name)).toEqual(['保留标签']);
    expect(restored.deletedAt).toBeNull();
  });

  it('彻底删除后处处不可见，审计留有 purge 记录（AC-F4）', () => {
    const created = notes.create({ title: 'x', body: 'y' });
    notes.softDelete(created.id);
    notes.purge(created.id);
    expect(() => notes.getById(created.id, { includeDeleted: true })).toThrow(AppError);
    expect(notes.listTrash({ cursor: null, limit: 10 }).items).toEqual([]);
    const audit = listAudit(db, null, 50);
    expect(audit.some((a) => a.action === 'note.purge' && a.entity_id === created.id)).toBe(true);
  });

  it('审计 meta 只含计数，不含正文/标题原文', () => {
    const created = notes.create({ title: '秘密标题XYZ', body: '秘密正文ABC' });
    const audit = listAudit(db, null, 50);
    const entry = audit.find((a) => a.action === 'note.create' && a.entity_id === created.id);
    expect(entry).toBeDefined();
    expect(entry?.meta ?? '').not.toContain('秘密');
    expect(JSON.parse(entry?.meta ?? '{}')).toMatchObject({ title_len: 7, body_len: 7 });
  });
});

describe('标签管理', () => {
  it('重名创建 → 409；重命名撞名 → 409', () => {
    tags.create({ name: '读书' });
    expect(() => tags.create({ name: '读书' })).toThrow(AppError);
    const other = tags.create({ name: '园艺' });
    try {
      tags.update(other.id, { name: '读书' });
      throw new Error('应抛 CONFLICT');
    } catch (err) {
      expect((err as AppError).code).toBe('CONFLICT');
    }
  });

  it('删除标签：关联被级联移除，笔记保留（AC-F5）', () => {
    const tag = tags.create({ name: '待删标签' });
    const note = notes.create({ title: 'n', body: 'b' });
    notes.setTags(note.id, [tag.id]);
    expect(notes.getById(note.id).tags.length).toBe(1);
    tags.remove(tag.id);
    expect(notes.getById(note.id).tags).toEqual([]);
    expect(tags.list()).toEqual([]);
  });

  it('setTags 引用不存在的标签 → 400 且原关联不变（事务回滚）', () => {
    const tag = tags.create({ name: '好标签' });
    const note = notes.create({ title: 'n', body: 'b' });
    notes.setTags(note.id, [tag.id]);
    try {
      notes.setTags(note.id, [tag.id, 99999]);
      throw new Error('应抛 VALIDATION_ERROR');
    } catch (err) {
      expect((err as AppError).code).toBe('VALIDATION_ERROR');
    }
    expect(notes.getById(note.id).tags.map((t) => t.id)).toEqual([tag.id]);
  });
});
