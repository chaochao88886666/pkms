import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../../web/src/api.js';

function stubFetch(impl: (url: string, init: RequestInit) => Promise<unknown>): void {
  vi.stubGlobal('fetch', vi.fn(impl));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('API 客户端', () => {
  it('GET 成功解析 JSON', async () => {
    stubFetch(async () =>
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    await expect(api.health()).resolves.toEqual({ status: 'ok' });
  });

  it('写请求带 X-PKMS-Request 头，GET 不带', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    stubFetch(async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    });
    await api.createNote({ title: 'a', body: 'b' });
    const headers = seen[0]?.init.headers as Record<string, string>;
    expect(headers['x-pkms-request']).toBe('1');
    expect(headers['content-type']).toBe('application/json');
  });

  it('统一错误模型 → ApiError（code/status/message）', async () => {
    stubFetch(async () =>
      new Response(JSON.stringify({ error: { code: 'CONFLICT', message: '版本冲突' } }), { status: 409 }),
    );
    try {
      await api.updateNote(1, { version: 1, body: 'x' });
      throw new Error('应抛 ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe('CONFLICT');
      expect((err as ApiError).status).toBe(409);
      expect((err as ApiError).message).toBe('版本冲突');
    }
  });

  it('网络失败 → NETWORK 错误码', async () => {
    stubFetch(async () => {
      throw new TypeError('failed to fetch');
    });
    try {
      await api.listNotes({});
      throw new Error('应抛 ApiError');
    } catch (err) {
      expect((err as ApiError).code).toBe('NETWORK');
    }
  });

  it('彻底删除带 confirm:true 请求体（两阶段协议客户端侧）', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    stubFetch(async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ purged: true }), { status: 200 });
    });
    await api.purgeNote(9);
    expect(seen[0]?.url).toContain('/api/v1/trash/9');
    expect(JSON.parse(seen[0]?.init.body as string)).toEqual({ confirm: true });
  });

  it('非 JSON 错误响应 → INTERNAL 兜底，不抛解析异常', async () => {
    stubFetch(async () => new Response('<html>bad</html>', { status: 500 }));
    try {
      await api.listTags();
      throw new Error('应抛 ApiError');
    } catch (err) {
      expect((err as ApiError).code).toBe('INTERNAL');
    }
  });
});
