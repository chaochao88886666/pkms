/**
 * 阶段 11 覆盖补强（web api 客户端）：真实 api 对象 + stub fetch，
 * 覆盖全部方法的 URL 构造分支与 request() 的错误映射分支。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../../web/src/api.js';

const seen: string[] = [];

function stubOk(payload: unknown = { ok: true }): void {
  seen.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      seen.push(url);
      return new Response(JSON.stringify(payload), { status: 200 });
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api 方法 URL 构造', () => {
  it('listNotes 参数组合（全参/空参/archived=false 分支）', async () => {
    stubOk({ items: [], nextCursor: null });
    await api.listNotes({});
    expect(seen[0]).toBe('/api/v1/notes');
    await api.listNotes({ cursor: 'abc', limit: 10, tagId: 3, archived: true, pinnedOnly: true });
    expect(seen[1]).toBe('/api/v1/notes?cursor=abc&limit=10&tagId=3&archived=1&pinned=1');
    await api.listNotes({ archived: false, pinnedOnly: false, cursor: null });
    expect(seen[2]).toBe('/api/v1/notes');
  });

  it('笔记/回收站/标签各方法路径', async () => {
    stubOk({});
    await api.getNote(5);
    await api.updateNote(5, { version: 2 });
    await api.deleteNote(5);
    await api.setNoteTags(5, [1, 2]);
    await api.listTrash();
    await api.listTrash('cur', 5);
    await api.restoreNote(5);
    await api.purgeNote(5);
    await api.listTags();
    await api.createTag('甲');
    await api.updateTag(2, '乙');
    await api.deleteTag(2);
    expect(seen).toEqual([
      '/api/v1/notes/5',
      '/api/v1/notes/5',
      '/api/v1/notes/5',
      '/api/v1/notes/5/tags',
      '/api/v1/trash',
      '/api/v1/trash?cursor=cur&limit=5',
      '/api/v1/trash/5/restore',
      '/api/v1/trash/5',
      '/api/v1/tags',
      '/api/v1/tags',
      '/api/v1/tags/2',
      '/api/v1/tags/2',
    ]);
  });

  it('搜索/审计/数据方法路径', async () => {
    stubOk({});
    await api.search('知识 管理');
    await api.search('知识', 'cur', 7);
    await api.listAudit();
    await api.listAudit('c', 9);
    await api.exportData();
    await api.importPreview({} as never);
    await api.importApply('tok', {} as never);
    await api.createBackup();
    await api.listBackups();
    await api.restorePreview('b.db');
    await api.restoreApply('tok', 'b.db');
    expect(seen[0]).toBe(`/api/v1/search?q=${encodeURIComponent('知识 管理')}`);
    expect(seen[1]).toBe(`/api/v1/search?q=${encodeURIComponent('知识')}&cursor=cur&limit=7`);
    expect(seen[2]).toBe('/api/v1/audit');
    expect(seen[3]).toBe('/api/v1/audit?cursor=c&limit=9');
    expect(seen.slice(4)).toEqual([
      '/api/v1/export',
      '/api/v1/import/preview',
      '/api/v1/import/apply',
      '/api/v1/backup',
      '/api/v1/backups',
      '/api/v1/restore/preview',
      '/api/v1/restore/apply',
    ]);
  });
});

describe('listTags 响应解包（阶段 12 浏览器验收发现的真实缺陷回归）', () => {
  it('后端返回 { items } 时解包为 TagDto 数组', async () => {
    const tag = { id: 1, name: '示例标签', color: null, noteCount: 2, createdAt: 1, updatedAt: 1 };
    stubOk({ items: [tag] });
    const tags = await api.listTags();
    expect(Array.isArray(tags)).toBe(true);
    expect(tags).toEqual([tag]);
  });
});

describe('request 错误映射分支', () => {
  it('非 JSON 错误体 → INTERNAL 默认文案', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    try {
      await api.health();
      throw new Error('应抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe('INTERNAL');
      expect((err as ApiError).message).toContain('服务返回异常');
    }
  });

  it('错误体无 error 字段 → INTERNAL；空响应体成功 → null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ x: 1 }), { status: 400 })));
    await expect(api.health()).rejects.toMatchObject({ code: 'INTERNAL', status: 400 });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })));
    await expect(api.health()).resolves.toBeNull();
  });

  it('错误体带 details → 透传到 ApiError.details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: '参数不合法', details: { field: 'title' } } }), { status: 400 }),
      ),
    );
    try {
      await api.createNote({ title: '', body: '' });
      throw new Error('应抛错');
    } catch (err) {
      expect((err as ApiError).details).toEqual({ field: 'title' });
    }
  });
});
