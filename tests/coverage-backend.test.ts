/**
 * 阶段 11 覆盖补强（后端）：针对基线未覆盖分支逐项补测——
 * probe、dbErrors、cursor、canonical、schemas 全解析器、validate、
 * tagsService 错误分支、searchService 混合词/游标分支、notesRepo 过滤组合、
 * auditService 分页、dataFormat 畸形文档、seed 边界。
 * 全部使用内存库或临时目录虚构数据。
 */
import { describe, expect, it } from 'vitest';
import {
  parseImportApply,
  parseNoteCreate,
  parseNoteUpdate,
  parseRestoreApply,
  parseRestorePreview,
  parseSearchQuery,
  parseTagCreate,
  parseTagIds,
  parseTagUpdate,
  requireConfirm,
} from '../src/api/schemas.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { isCheckViolation, isForeignKeyViolation, isUniqueViolation } from '../src/db/dbErrors.js';
import { probeCapabilities } from '../src/db/probe.js';
import { generateSeed } from '../src/db/seed.js';
import { runMigrations } from '../src/db/migrations.js';
import { getNoteById, insertNote, listNotes, listTrash, purgeNote, restoreNote, softDeleteNote, updateNoteWithVersion } from '../src/db/notesRepo.js';
import { AuditService } from '../src/services/auditService.js';
import { parseExportDocument } from '../src/services/dataFormat.js';
import { NotesService } from '../src/services/notesService.js';
import { SearchService } from '../src/services/searchService.js';
import { TagsService } from '../src/services/tagsService.js';
import { canonicalStringify, contentHashOf } from '../src/shared/canonical.js';
import { decodeCursor, encodeCursor, parseLimit } from '../src/shared/cursor.js';
import { AppError } from '../src/shared/errors.js';

function memDb(): Db {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, { dbPath: ':memory:' });
  return db;
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
  throw new Error('expected throw');
}

describe('probe 与 dbErrors', () => {
  it('probeCapabilities：sqlite/fts5/wal 全可用', () => {
    const caps = probeCapabilities();
    expect(caps.ok).toBe(true);
    expect(caps.fts5).toBe(true);
    expect(caps.sqliteVersion).toMatch(/^3\./);
  });

  it('dbErrors 三个判定函数的正反分支（含 needle 与非 Error 输入）', () => {
    const uniq = new Error('UNIQUE constraint failed: tags.name');
    expect(isUniqueViolation(uniq)).toBe(true);
    expect(isUniqueViolation(uniq, 'tags.name')).toBe(true);
    expect(isUniqueViolation(uniq, 'notes.title')).toBe(false);
    expect(isUniqueViolation(new Error('other'))).toBe(false);
    expect(isUniqueViolation('not-an-error')).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isForeignKeyViolation(new Error('FOREIGN KEY constraint failed'))).toBe(true);
    expect(isForeignKeyViolation(new Error('other'))).toBe(false);
    expect(isForeignKeyViolation(42)).toBe(false);
    expect(isCheckViolation(new Error('CHECK constraint failed: x'))).toBe(true);
    expect(isCheckViolation(new Error('other'))).toBe(false);
    expect(isCheckViolation(undefined)).toBe(false);
  });
});

describe('cursor 编解码与 parseLimit', () => {
  it('四种 kind 往返一致；null/空串 → null', () => {
    expect(decodeCursor(null, 'list')).toBeNull();
    expect(decodeCursor('', 'list')).toBeNull();
    const list = { kind: 'list', pinned: 1, updatedAt: 5, id: 9 } as const;
    expect(decodeCursor(encodeCursor(list), 'list')).toEqual(list);
    const trash = { kind: 'trash', deletedAt: 7, id: 2 } as const;
    expect(decodeCursor(encodeCursor(trash), 'trash')).toEqual(trash);
    const audit = { kind: 'audit', ts: 3, id: 4 } as const;
    expect(decodeCursor(encodeCursor(audit), 'audit')).toEqual(audit);
    const search = { kind: 'search', rank: -1.5, id: 8 } as const;
    expect(decodeCursor(encodeCursor(search), 'search')).toEqual(search);
  });

  it('非法游标全部分支 → VALIDATION_ERROR', () => {
    expect(code(() => decodeCursor('!!!not-base64-json!!!', 'list'))).toBe('VALIDATION_ERROR');
    const notObject = Buffer.from(JSON.stringify(42)).toString('base64url');
    expect(code(() => decodeCursor(notObject, 'list'))).toBe('VALIDATION_ERROR');
    const wrongKind = encodeCursor({ kind: 'trash', deletedAt: 1, id: 1 });
    expect(code(() => decodeCursor(wrongKind, 'list'))).toBe('VALIDATION_ERROR');
    const missingField = Buffer.from(JSON.stringify({ kind: 'list', pinned: 1, id: 2 })).toString('base64url');
    expect(code(() => decodeCursor(missingField, 'list'))).toBe('VALIDATION_ERROR');
    const badTrash = Buffer.from(JSON.stringify({ kind: 'trash', deletedAt: 'x', id: 1 })).toString('base64url');
    expect(code(() => decodeCursor(badTrash, 'trash'))).toBe('VALIDATION_ERROR');
    const badAudit = Buffer.from(JSON.stringify({ kind: 'audit', ts: 1 })).toString('base64url');
    expect(code(() => decodeCursor(badAudit, 'audit'))).toBe('VALIDATION_ERROR');
    const badSearch = Buffer.from(JSON.stringify({ kind: 'search', rank: 1 })).toString('base64url');
    expect(code(() => decodeCursor(badSearch, 'search'))).toBe('VALIDATION_ERROR');
  });

  it('parseLimit：缺省 50、夹紧 [1,100]、非法报错', () => {
    expect(parseLimit(new URLSearchParams(''))).toBe(50);
    expect(parseLimit(new URLSearchParams('limit=0'))).toBe(1);
    expect(parseLimit(new URLSearchParams('limit=250'))).toBe(100);
    expect(parseLimit(new URLSearchParams('limit=30'))).toBe(30);
    expect(code(() => parseLimit(new URLSearchParams('limit=1.5')))).toBe('VALIDATION_ERROR');
    expect(code(() => parseLimit(new URLSearchParams('limit=-3')))).toBe('VALIDATION_ERROR');
  });
});

describe('canonical 确定性序列化', () => {
  it('键序无关、嵌套/数组/特殊值分支', () => {
    expect(contentHashOf({ b: 1, a: { d: [1, 2], c: 'x' } })).toBe(
      contentHashOf({ a: { c: 'x', d: [1, 2] }, b: 1 }),
    );
    expect(canonicalStringify(undefined)).toBe('null');
    expect(canonicalStringify(null)).toBe('null');
    expect(canonicalStringify([true, 'a', 1.5])).toBe('[true,"a",1.5]');
    expect(canonicalStringify({})).toBe('{}');
  });
});

describe('schemas 解析器分支', () => {
  it('parseNoteCreate：可选字段组合与各类非法', () => {
    expect(parseNoteCreate({ title: 't', body: 'b' })).toEqual({ title: 't', body: 'b' });
    expect(parseNoteCreate({ title: 't', body: 'b', pinned: true, tagNames: ['甲'] })).toEqual({
      title: 't',
      body: 'b',
      pinned: true,
      tagNames: ['甲'],
    });
    expect(code(() => parseNoteCreate(null))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteCreate({ title: 't' }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteCreate({ title: 't', body: 'b', extra: 1 }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteCreate({ title: 't', body: 'b', pinned: 'yes' }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteCreate({ title: 't', body: 'b', tagNames: '甲' }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteCreate({ title: 'x'.repeat(201), body: 'b' }))).toBe('VALIDATION_ERROR');
  });

  it('parseNoteUpdate：version 必填与各可选字段', () => {
    expect(parseNoteUpdate({ version: 2 })).toEqual({ version: 2 });
    expect(parseNoteUpdate({ version: 2, title: '新', pinned: false, archived: true, body: '正' })).toEqual({
      version: 2,
      title: '新',
      body: '正',
      pinned: false,
      archived: true,
    });
    expect(code(() => parseNoteUpdate({ title: 'x' }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteUpdate({ version: 0 }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteUpdate({ version: 1.5 }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseNoteUpdate({ version: '2' }))).toBe('VALIDATION_ERROR');
  });

  it('parseTagCreate / parseTagUpdate：颜色格式与 null 清除分支', () => {
    expect(parseTagCreate({ name: '甲' })).toEqual({ name: '甲' });
    expect(parseTagCreate({ name: '甲', color: '#A1b2C3' })).toEqual({ name: '甲', color: '#A1b2C3' });
    expect(code(() => parseTagCreate({ name: '甲', color: 'red' }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseTagCreate({ name: '' }))).toBe('VALIDATION_ERROR');
    expect(parseTagUpdate({})).toEqual({});
    expect(parseTagUpdate({ name: ' 乙 ' })).toEqual({ name: '乙' });
    expect(parseTagUpdate({ color: null })).toEqual({ color: null });
    expect(parseTagUpdate({ color: '#000000' })).toEqual({ color: '#000000' });
    expect(code(() => parseTagUpdate({ name: '   ' }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseTagUpdate({ color: '#12345' }))).toBe('VALIDATION_ERROR');
  });

  it('parseTagIds / parseImportApply / parseRestore* / requireConfirm / parseSearchQuery', () => {
    expect(parseTagIds({ tagIds: [1, 2] })).toEqual([1, 2]);
    expect(code(() => parseTagIds({ tagIds: 'x' }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseTagIds({ tagIds: [0] }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseTagIds({ tagIds: [1.5] }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseTagIds({ tagIds: Array(21).fill(1) }))).toBe('VALIDATION_ERROR');

    expect(parseImportApply({ document: { a: 1 } })).toEqual({ token: undefined, document: { a: 1 } });
    expect(parseImportApply({ token: 't', document: {} }).token).toBe('t');
    expect(code(() => parseImportApply({ token: 5, document: {} }))).toBe('VALIDATION_ERROR');
    expect(code(() => parseImportApply({ token: 't' }))).toBe('VALIDATION_ERROR');

    expect(parseRestorePreview({ name: 'b.db' })).toEqual({ name: 'b.db' });
    expect(code(() => parseRestorePreview({ name: '' }))).toBe('VALIDATION_ERROR');
    expect(parseRestoreApply({ name: 'b.db' })).toEqual({ token: undefined, name: 'b.db' });
    expect(code(() => parseRestoreApply({ token: 3, name: 'b.db' }))).toBe('VALIDATION_ERROR');

    expect(() => requireConfirm({ confirm: true })).not.toThrow();
    expect(code(() => requireConfirm({}))).toBe('PREVIEW_REQUIRED');
    expect(code(() => requireConfirm({ confirm: false }))).toBe('PREVIEW_REQUIRED');
    expect(code(() => requireConfirm({ confirm: true, extra: 1 }))).toBe('VALIDATION_ERROR');

    expect(parseSearchQuery(new URLSearchParams('q= 知识 '))).toEqual({ q: '知识', limit: 50 });
    expect(parseSearchQuery(new URLSearchParams('q=知识&limit=0'))).toEqual({ q: '知识', limit: 1 });
    expect(parseSearchQuery(new URLSearchParams('q=知识&limit=999'))).toEqual({ q: '知识', limit: 100 });
    expect(code(() => parseSearchQuery(new URLSearchParams('')))).toBe('VALIDATION_ERROR');
    expect(code(() => parseSearchQuery(new URLSearchParams('q=  ')))).toBe('VALIDATION_ERROR');
    expect(code(() => parseSearchQuery(new URLSearchParams('q=x&limit=abc')))).toBe('VALIDATION_ERROR');
    expect(code(() => parseSearchQuery(new URLSearchParams(`q=${'x'.repeat(201)}`)))).toBe('VALIDATION_ERROR');
  });
});

describe('tagsService 错误分支', () => {
  it('重名 409（大小写不敏感）、改名冲突、不存在 404、无色/有色', () => {
    const db = memDb();
    const tags = new TagsService(db, () => 1000);
    const a = tags.create({ name: 'Alpha' });
    expect(a.color).toBeNull();
    const b = tags.create({ name: 'beta', color: '#112233' });
    expect(b.color).toBe('#112233');
    expect(code(() => tags.create({ name: 'ALPHA' }))).toBe('CONFLICT');
    expect(code(() => tags.update(b.id, { name: 'alpha' }))).toBe('CONFLICT');
    expect(code(() => tags.update(999, { name: 'x' }))).toBe('NOT_FOUND');
    expect(code(() => tags.remove(999))).toBe('NOT_FOUND');
    const renamed = tags.update(b.id, { color: null });
    expect(renamed.color).toBeNull();
    tags.remove(a.id);
    expect(tags.list().map((t) => t.name)).toEqual(['beta']);
    db.close();
  });
});

describe('notesRepo 与 searchService 分支组合', () => {
  it('listNotes 过滤组合（pinned/archived/tag/已删）与回收站流转', () => {
    const db = memDb();
    const notes = new NotesService(db, () => 5000);
    const n1 = notes.create({ title: '甲', body: 'b', pinned: true, tagNames: ['T1'] });
    const n2 = notes.create({ title: '乙', body: 'b' });
    db.prepare('UPDATE notes SET archived = 1 WHERE id = ?').run(n2.id);
    notes.create({ title: '丙', body: 'b' });
    const tagId = (db.prepare('SELECT id FROM tags WHERE name=?').get('T1') as { id: number }).id;
    expect(listNotes(db, { cursor: null, limit: 10 }).length).toBe(3);
    expect(listNotes(db, { cursor: null, limit: 10, pinnedOnly: true }).map((r) => r.id)).toEqual([n1.id]);
    expect(listNotes(db, { cursor: null, limit: 10, archived: true }).map((r) => r.id)).toEqual([n2.id]);
    expect(listNotes(db, { cursor: null, limit: 10, tagId }).map((r) => r.id)).toEqual([n1.id]);
    expect(listNotes(db, { cursor: null, limit: 10, tagId, pinnedOnly: true }).length).toBe(1);
    softDeleteNote(db, n1.id, 6000);
    expect(listNotes(db, { cursor: null, limit: 10 }).length).toBe(2);
    expect(listTrash(db, null, 10).map((r) => r.id)).toEqual([n1.id]);
    expect(restoreNote(db, n1.id, 7000)).toBe(1);
    expect(restoreNote(db, n1.id, 7000)).toBe(0);
    softDeleteNote(db, n1.id, 8000);
    expect(purgeNote(db, n1.id)).toBe(1);
    expect(purgeNote(db, n1.id)).toBe(0);
    expect(getNoteById(db, n1.id)).toBeUndefined();
    db.close();
  });

  it('updateNoteWithVersion：版本不符返回 0、部分字段更新', () => {
    const db = memDb();
    const id = insertNote(db, { title: '旧', body: '旧正文', pinned: false, now: 100 });
    expect(updateNoteWithVersion(db, id, { title: '新' }, 99, 200)).toBe(0);
    expect(updateNoteWithVersion(db, id, { title: '新', pinned: true }, 1, 200)).toBe(1);
    const row = getNoteById(db, id);
    expect(row?.title).toBe('新');
    expect(row?.pinned).toBe(1);
    expect(row?.version).toBe(2);
    db.close();
  });

  it('searchService：长短混合词、多短词、游标续页、空结果', () => {
    const db = memDb();
    const notes = new NotesService(db, () => 9000);
    for (let i = 0; i < 4; i++) {
      notes.create({ title: `知识管理 笔记${i}`, body: `关于知识管理与卡片方法的虚构内容 ${i}` });
    }
    notes.create({ title: '无关', body: '别的内容' });
    const search = new SearchService(db);
    const mixed = search.search({ q: '知识管理 卡片', limit: 10, ftsCursor: null, listCursor: null });
    expect(mixed.items.length).toBe(4);
    const multiShort = search.search({ q: '知识 管理', limit: 10, ftsCursor: null, listCursor: null });
    expect(multiShort.items.length).toBe(4);
    const page1 = search.search({ q: '知识管理', limit: 2, ftsCursor: null, listCursor: null });
    expect(page1.items.length).toBe(2);
    expect(page1.nextCursor).not.toBeNull();
    const decoded = decodeCursor(page1.nextCursor, 'search');
    const page2 = search.search({ q: '知识管理', limit: 2, ftsCursor: decoded, listCursor: null });
    expect(page2.items.length).toBe(2);
    const ids = new Set([...page1.items, ...page2.items].map((n) => n.id));
    expect(ids.size).toBe(4);
    const none = search.search({ q: '不存在的词元组合', limit: 10, ftsCursor: null, listCursor: null });
    expect(none.items).toEqual([]);
    expect(none.nextCursor).toBeNull();
    db.close();
  });
});

describe('auditService 与 seed 边界', () => {
  it('auditService 分页：游标续页与空列表', () => {
    const db = memDb();
    const notes = new NotesService(db, () => 11000);
    for (let i = 0; i < 3; i++) notes.create({ title: `审计 ${i}`, body: 'b' });
    const audit = new AuditService(db);
    const page1 = audit.list({ cursor: null, limit: 2 });
    expect(page1.items.length).toBe(2);
    expect(page1.nextCursor).not.toBeNull();
    const decoded = decodeCursor(page1.nextCursor, 'audit');
    const page2 = audit.list({ cursor: decoded, limit: 2 });
    expect(page2.items.length).toBeGreaterThanOrEqual(1);
    const allIds = new Set([...page1.items, ...page2.items].map((a) => a.id));
    expect(allIds.size).toBe(page1.items.length + page2.items.length);
    db.close();
    const empty = new AuditService(memDb());
    expect(empty.list({ cursor: null, limit: 10 }).items).toEqual([]);
  });

  it('generateSeed：确定性（同种子同计数）与空库生成', () => {
    const db1 = memDb();
    const r1 = generateSeed(db1, { seed: 42, baseTime: 1000 });
    expect(r1.notes).toBe(30);
    expect(r1.tags).toBe(8);
    const db2 = memDb();
    const r2 = generateSeed(db2, { seed: 42, baseTime: 1000 });
    expect(r2.notes).toBe(30);
    const t1 = listNotes(db1, { cursor: null, limit: 100 }).map((n) => n.title);
    const t2 = listNotes(db2, { cursor: null, limit: 100 }).map((n) => n.title);
    expect(t1).toEqual(t2);
    db1.close();
    db2.close();
  });
});

describe('dataFormat 畸形文档分支', () => {
  function validDoc(): Record<string, unknown> {
    const db = memDb();
    const notes = new NotesService(db, () => 13000);
    notes.create({ title: '甲', body: 'b', tagNames: ['T'] });
    const { DataService } = requireSvc();
    void DataService;
    const svc = new (requireSvc().DataService)(db, {
      backupsDir: '/tmp/pkms-unused-backups',
      tokens: new (requireSvc().PreviewTokens)(() => 13000),
      now: () => 13000,
    });
    const doc = svc.exportDocument();
    db.close();
    return JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  }

  it('格式/版本/未知字段/计数/校验和/重复 id/悬空引用逐项拒绝', () => {
    const base = validDoc();
    const variant = (mutate: (d: Record<string, unknown>) => void): unknown => {
      const d = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
      mutate(d);
      return d;
    };
    expect(code(() => parseExportDocument(variant((d) => { d['format'] = 'other'; })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(variant((d) => { d['version'] = 2; })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(variant((d) => { d['extra'] = 1; })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(variant((d) => { d['checksum'] = 'deadbeef'; })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(variant((d) => { (d['counts'] as Record<string, unknown>)['notes'] = 99; })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(variant((d) => {
      const ns = d['notes'] as Record<string, unknown>[];
      ns.push({ ...ns[0] });
    })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(variant((d) => {
      const ns = d['notes'] as Record<string, unknown>[];
      (ns[0] as Record<string, unknown>)['tagIds'] = [9999];
    })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument('not-an-object'))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(null))).toBe('VALIDATION_ERROR');
    expect(parseExportDocument(base).notes.length).toBe(1);
  });
});

// 动态取服务类（避免顶层导入环噪音，直接静态导入亦可——此处用静态导入的别名）
import { DataService } from '../src/services/dataService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
function requireSvc(): { DataService: typeof DataService; PreviewTokens: typeof PreviewTokens } {
  return { DataService, PreviewTokens };
}
