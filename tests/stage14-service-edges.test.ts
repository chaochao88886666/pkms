/**
 * 阶段 14 长尾分支补强（服务层/路由边缘）：针对阶段 13 覆盖率报告中
 * notesService 与 routes 的未覆盖行为分支——
 * · 更新已软删笔记（版本不匹配）应报 NOT_FOUND 而非 CONFLICT（两者恢复路径不同）；
 * · 更新审计 meta 在只改标题/只改正文时缺省字段记 -1；
 * · 搜索游标为合法 JSON 但 kind 非字符串时被严格拒绝（VALIDATION_ERROR），不被静默接受。
 * 全部使用内存库虚构数据与真实路由分发。
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { listAudit } from '../src/db/auditRepo.js';
import { runMigrations } from '../src/db/migrations.js';
import { buildRouter } from '../src/api/routes.js';
import { NotesService } from '../src/services/notesService.js';
import { SearchService } from '../src/services/searchService.js';
import { TagsService } from '../src/services/tagsService.js';
import { AuditService } from '../src/services/auditService.js';
import { DataService } from '../src/services/dataService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { decodeCursor } from '../src/shared/cursor.js';
import { AppError } from '../src/shared/errors.js';

let db: Db;
let clock = 1_700_000_000_000;
const now = (): number => (clock += 1000);
let notes: NotesService;

beforeEach(() => {
  db = openDatabase({ path: ':memory:' });
  runMigrations(db, { dbPath: ':memory:' });
  notes = new NotesService(db, now);
});

afterEach(() => db.close());

describe('notesService 更新边缘（阶段 14）', () => {
  it('更新已软删笔记（版本不匹配）→ NOT_FOUND 而非 CONFLICT', () => {
    const created = notes.create({ title: '将被删除', body: '正文' });
    notes.softDelete(created.id);
    let caught: unknown;
    try {
      notes.update(created.id, { version: 999, title: '改名' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('NOT_FOUND');
  });

  it('更新不存在的笔记 → NOT_FOUND', () => {
    let caught: unknown;
    try {
      notes.update(424242, { version: 1, title: '不存在' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('NOT_FOUND');
  });

  it('审计 meta：只改标题时 body_len 记 -1；只改正文时 title_len 记 -1', () => {
    const created = notes.create({ title: '原标题', body: '原正文' });
    notes.update(created.id, { version: 1, title: '新标题' });
    notes.update(created.id, { version: 2, body: '新正文内容' });
    const updates = listAudit(db, null, 50).filter(
      (a) => a.action === 'note.update' && a.entity_id === created.id,
    );
    expect(updates.length).toBe(2);
    const metas = updates.map((a) => JSON.parse(a.meta ?? '{}') as Record<string, number>);
    expect(metas).toContainEqual({ title_len: 3, body_len: -1 });
    expect(metas).toContainEqual({ title_len: -1, body_len: 5 });
  });
});

describe('分页与部分更新组合（阶段 14）', () => {
  it('短词标题 LIKE 搜索翻页：游标续查无重无漏', () => {
    for (const t of ['卡片甲', '卡片乙', '卡片丙']) {
      notes.create({ title: t, body: '虚构正文' });
    }
    const search = new SearchService(db);
    const page1 = search.search({ q: '卡片', limit: 2, ftsCursor: null, listCursor: null });
    expect(page1.mode).toBe('title');
    expect(page1.items.length).toBe(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = search.search({
      q: '卡片',
      limit: 2,
      ftsCursor: null,
      listCursor: decodeCursor(page1.nextCursor, 'list'),
    });
    expect(page2.items.length).toBe(1);
    const ids = [...page1.items, ...page2.items].map((i) => i.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('回收站翻页：游标续查无重无漏', () => {
    const ids: number[] = [];
    for (const t of ['待删一', '待删二', '待删三']) {
      const n = notes.create({ title: t, body: 'x' });
      notes.softDelete(n.id);
      ids.push(n.id);
    }
    const page1 = notes.listTrash({ cursor: null, limit: 2 });
    expect(page1.items.length).toBe(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = notes.listTrash({
      cursor: decodeCursor(page1.nextCursor, 'trash'),
      limit: 2,
    });
    expect(page2.items.length).toBe(1);
    const seen = [...page1.items, ...page2.items].map((i) => i.id).sort();
    expect(seen).toEqual([...ids].sort());
  });

  it('部分更新：只改置顶 / 只改归档分别生效且版本递增', () => {
    const created = notes.create({ title: '原样', body: '正文' });
    const pinned = notes.update(created.id, { version: 1, pinned: true });
    expect(pinned.pinned).toBe(true);
    expect(pinned.archived).toBe(false);
    expect(pinned.title).toBe('原样');
    const archived = notes.update(created.id, { version: 2, archived: true });
    expect(archived.archived).toBe(true);
    expect(archived.pinned).toBe(true);
    expect(archived.version).toBe(3);
  });
});

describe('搜索游标 kind 边缘（阶段 14）', () => {
  it('游标是合法 JSON 但 kind 非字符串 → VALIDATION_ERROR 拒绝（不静默接受）', async () => {
    notes.create({ title: '知识管理入门', body: '关于知识管理的虚构正文' });
    const dir = makeTempDir('pkms-s14-edges-');
    const router = buildRouter({
      notes,
      tags: new TagsService(db, now),
      search: new SearchService(db),
      audit: new AuditService(db),
      data: new DataService(db, { backupsDir: join(dir, 'backups'), tokens: new PreviewTokens() }),
      health: () => ({ status: 'ok' }),
    });
    const weirdCursor = Buffer.from(JSON.stringify({ kind: 123 }), 'utf8').toString('base64url');
    let caught: unknown;
    try {
      await router.dispatch({
        method: 'GET',
        path: '/api/v1/search',
        query: new URLSearchParams({ q: '知识管理', cursor: weirdCursor }),
        body: undefined,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('VALIDATION_ERROR');
    expect((caught as AppError).details).toMatchObject({ field: 'cursor' });
  });
});
