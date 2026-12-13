import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { generateSeed, SeedNotEmptyError } from '../src/db/seed.js';
import { NotesService } from '../src/services/notesService.js';
import { SearchService } from '../src/services/searchService.js';
import { decodeCursor } from '../src/shared/cursor.js';
import { AppError } from '../src/shared/errors.js';

let db: Db;
let notes: NotesService;
let search: SearchService;
let clock = 1_700_000_000_000;

beforeEach(() => {
  db = openDatabase({ path: ':memory:' });
  runMigrations(db, { dbPath: ':memory:' });
  notes = new NotesService(db, () => (clock += 60_000));
  search = new SearchService(db);
});
afterEach(() => db.close());

describe('种子生成器', () => {
  it('生成 30 篇/8 标签，含置顶、归档、回收站演示数据', () => {
    const res = generateSeed(db, { seed: 42, baseTime: 1_700_000_000_000 });
    expect(res.notes).toBe(30);
    expect(res.tags).toBe(8);
    expect(res.links).toBeGreaterThanOrEqual(30);
    const all = notes.list({ cursor: null, limit: 100 });
    expect(all.items.length).toBe(28); // 2 篇在回收站
    expect(notes.listTrash({ cursor: null, limit: 10 }).items.length).toBe(2);
    expect(all.items.some((n) => n.pinned)).toBe(true);
    expect(all.items.some((n) => n.archived)).toBe(true);
  });

  it('重复运行被拒绝（非空库护栏）', () => {
    generateSeed(db, { seed: 42 });
    expect(() => generateSeed(db, { seed: 42 })).toThrow(SeedNotEmptyError);
  });

  it('确定性：两个新库同种子生成相同标题序列', () => {
    const db2 = openDatabase({ path: ':memory:' });
    try {
      runMigrations(db2, { dbPath: ':memory:' });
      generateSeed(db, { seed: 7, baseTime: 1_700_000_000_000 });
      generateSeed(db2, { seed: 7, baseTime: 1_700_000_000_000 });
      const titles1 = new NotesService(db).list({ cursor: null, limit: 100 }).items.map((n) => n.title);
      const titles2 = new NotesService(db2).list({ cursor: null, limit: 100 }).items.map((n) => n.title);
      expect(titles1).toEqual(titles2);
    } finally {
      db2.close();
    }
  });
});

describe('全文搜索', () => {
  beforeEach(() => {
    notes.create({ title: '园艺入门', body: '虚构市的园艺与烹饪试验，记录全文检索的命中情况。' });
    notes.create({ title: '读书卡片', body: '整理读书笔记，讨论全文检索与卡片盒方法。' });
    notes.create({ title: '无关笔记', body: '今天去虚构山丘徒步，天气很好。' });
  });

  it('FTS 命中正文关键词且带高亮片段', () => {
    const res = search.search({ q: '全文检索', limit: 10, ftsCursor: null, listCursor: null });
    expect(res.mode).toBe('fts');
    expect(res.items.length).toBe(2);
    expect(res.items[0]?.snippet).toContain('<mark>');
  });

  it('多关键词 AND 语义', () => {
    const res = search.search({ q: '全文检索 卡片', limit: 10, ftsCursor: null, listCursor: null });
    expect(res.items.map((i) => i.title)).toEqual(['读书卡片']);
  });

  it('FTS 语法注入尝试被安全处理（不报错、不全量返回）', () => {
    const res = search.search({ q: '" OR "全文检索', limit: 10, ftsCursor: null, listCursor: null });
    expect(res.items.length).toBeLessThan(3);
    const res2 = search.search({ q: '全文检索*', limit: 10, ftsCursor: null, listCursor: null });
    expect(Array.isArray(res2.items)).toBe(true);
  });

  it('已删除记录不出现在搜索结果中', () => {
    const target = notes.create({ title: '待删搜索目标', body: '包含独特词汇紫苏叶的内容。' });
    notes.softDelete(target.id);
    const res = search.search({ q: '紫苏叶的', limit: 10, ftsCursor: null, listCursor: null });
    expect(res.items.map((i) => i.id)).not.toContain(target.id);
  });

  it('短词（<3 字）走标题回退', () => {
    const res = search.search({ q: '园艺', limit: 10, ftsCursor: null, listCursor: null });
    expect(res.mode).toBe('title');
    expect(res.items.map((i) => i.title)).toEqual(['园艺入门']);
  });

  it('空结果：items 为空且 nextCursor 为 null', () => {
    const res = search.search({ q: '不存在的词汇组合', limit: 10, ftsCursor: null, listCursor: null });
    expect(res.items).toEqual([]);
    expect(res.nextCursor).toBeNull();
  });
});

describe('游标分页', () => {
  it('12 篇 × 每页 5：无重复、无遗漏、顺序稳定', () => {
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) {
      ids.push(notes.create({ title: `分页 ${i}`, body: 'x' }).id);
    }
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const decoded: ReturnType<typeof decodeCursor<'list'>> =
        cursor === null ? null : decodeCursor(cursor, 'list');
      const res = notes.list({ cursor: decoded, limit: 5 });
      seen.push(...res.items.map((n) => n.id));
      cursor = res.nextCursor;
      if (page < 2) expect(cursor).not.toBeNull();
    }
    expect(cursor).toBeNull();
    expect(seen.length).toBe(12);
    expect(new Set(seen).size).toBe(12);
    // 排序稳定：updated_at 递减即创建逆序
    expect(seen).toEqual([...ids].reverse());
  });

  it('非法/篡改游标被拒绝', () => {
    expect(() => decodeCursor('!!!not-a-cursor!!!', 'list')).toThrow(AppError);
    const forged = Buffer.from(JSON.stringify({ kind: 'list', pinned: 'x', updatedAt: 1, id: 2 })).toString('base64url');
    expect(() => decodeCursor(forged, 'list')).toThrow(AppError);
    const wrongKind = Buffer.from(JSON.stringify({ kind: 'audit', ts: 1, id: 2 })).toString('base64url');
    expect(() => decodeCursor(wrongKind, 'list')).toThrow(AppError);
  });

  it('翻页期间新增笔记不导致重复（游标稳定性）', () => {
    for (let i = 0; i < 6; i++) notes.create({ title: `稳定 ${i}`, body: 'x' });
    const page1 = notes.list({ cursor: null, limit: 4 });
    notes.create({ title: '新插入', body: 'x' }); // 排在最前，不应挤进后续页
    const cursor1 = page1.nextCursor;
    if (cursor1 === null) throw new Error('应有下一页');
    const page2 = notes.list({ cursor: decodeCursor(cursor1, 'list'), limit: 4 });
    const ids1 = new Set(page1.items.map((n) => n.id));
    for (const item of page2.items) expect(ids1.has(item.id)).toBe(false);
    expect(page2.items.length).toBe(2);
  });
});
