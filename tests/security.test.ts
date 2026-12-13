/**
 * 安全边界负向测试（阶段 10）：真实 HTTP 服务 + 恶意/畸形输入。
 * 覆盖：Host/Origin/CSRF、内容类型、超大体、畸形 JSON、静态路径穿越、
 * 安全响应头、错误信息不泄露、限流（含窗口恢复与正常请求不误伤）、令牌重放（HTTP 层）。
 */
import { writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { buildRouter } from '../src/api/routes.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { AuditService } from '../src/services/auditService.js';
import { DataService } from '../src/services/dataService.js';
import { NotesService } from '../src/services/notesService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { SearchService } from '../src/services/searchService.js';
import { TagsService } from '../src/services/tagsService.js';
import { createHttpApp } from '../src/server/http.js';
import { RateLimiter } from '../src/server/rateLimit.js';
import type { Server } from 'node:http';

let db: Db;
let server: Server;
let base: string;
let dir: string;
const CSRF = { 'content-type': 'application/json', 'x-pkms-request': '1' };

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** 绕过 fetch 的 URL 规范化/默认头行为，发原始请求（测 Host 缺失、路径穿越等）。 */
function rawRequest(opts: { method?: string; path: string; headers?: Record<string, string>; body?: string; setHost?: boolean }): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: Number(url.port),
        path: opts.path,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
        setHost: opts.setHost ?? true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

beforeAll(async () => {
  dir = makeTempDir('pkms-sec-');
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>probe</title>');
  db = openDatabase({ path: join(dir, 'app.db') });
  runMigrations(db, { dbPath: join(dir, 'app.db') });
  const router = buildRouter({
    notes: new NotesService(db),
    tags: new TagsService(db),
    search: new SearchService(db),
    audit: new AuditService(db),
    data: new DataService(db, { backupsDir: join(dir, 'backups'), tokens: new PreviewTokens() }),
    health: () => ({ status: 'ok' }),
  });
  server = createHttpApp({ router, webDir: dir });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('无端口');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

describe('Host / Origin / CSRF 边界', () => {
  it('恶意 Host → 403；缺失 Host → Node 层 400 拒绝', async () => {
    const evil = await rawRequest({ path: '/api/v1/health', headers: { host: 'evil.example.com' } });
    expect(evil.status).toBe(403);
    // 缺失 Host：Node HTTP 层在到达应用前就以 400 拒绝（HTTP/1.1 规范），同样进不了应用
    const missing = await rawRequest({ path: '/api/v1/health', setHost: false });
    expect(missing.status).toBe(400);
    const okRes = await rawRequest({ path: '/api/v1/health', headers: { host: 'localhost' } });
    expect(okRes.status).toBe(200);
  });

  it('写请求缺 CSRF 头 → 403；错误 Origin → 403；同源 Origin 放行', async () => {
    const noCsrf = await fetch(`${base}/api/v1/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', body: 'x' }),
    });
    expect(noCsrf.status).toBe(403);
    const badOrigin = await fetch(`${base}/api/v1/notes`, {
      method: 'POST',
      headers: { ...CSRF, origin: 'http://evil.example.com' },
      body: JSON.stringify({ title: 'x', body: 'x' }),
    });
    expect(badOrigin.status).toBe(403);
    const goodOrigin = await fetch(`${base}/api/v1/notes`, {
      method: 'POST',
      headers: { ...CSRF, origin: 'http://127.0.0.1' },
      body: JSON.stringify({ title: '合法新建', body: '内容' }),
    });
    expect(goodOrigin.status).toBe(201);
  });

  it('写请求 content-type 非 JSON → 415', async () => {
    const res = await fetch(`${base}/api/v1/notes`, {
      method: 'POST',
      headers: { 'x-pkms-request': '1', 'content-type': 'text/plain' },
      body: 'title=x',
    });
    expect(res.status).toBe(415);
  });
});

describe('畸形输入与信息泄露', () => {
  it('畸形 JSON → 400；超大请求体 → 413', async () => {
    const bad = await fetch(`${base}/api/v1/notes`, { method: 'POST', headers: CSRF, body: '{not json' });
    expect(bad.status).toBe(400);
    const huge = await fetch(`${base}/api/v1/notes`, {
      method: 'POST',
      headers: CSRF,
      body: JSON.stringify({ title: 'x', body: 'a'.repeat(1_100_000) }),
    });
    expect(huge.status).toBe(413);
  });

  it('错误响应不含堆栈、SQL、绝对路径或内部细节', async () => {
    const responses = [
      await (await fetch(`${base}/api/v1/notes/999999`)).text(),
      await (await fetch(`${base}/api/v1/notes`, { method: 'POST', headers: CSRF, body: '{bad' })).text(),
      await (await fetch(`${base}/api/v1/search?q=${encodeURIComponent('x'.repeat(500))}`)).text(),
      await rawRequest({ path: '/api/v1/health', headers: { host: 'evil.example.com' } }).then((r) => r.text),
    ];
    for (const text of responses) {
      expect(text).not.toMatch(/stack|SELECT |INSERT INTO|\/tmp\/|node_modules|at Object|sqlite/i);
      const parsed = JSON.parse(text) as { error: { code: string; message: string } };
      expect(parsed.error.code).toBeTruthy();
      expect(parsed.error.message.length).toBeGreaterThan(0);
    }
  });

  it('静态路径穿越被拒（原始路径与编码变体）', async () => {
    const a = await rawRequest({ path: '/../package.json' });
    expect([403, 404]).toContain(a.status);
    expect(a.text).not.toContain('"name": "pkms"');
    const b = await rawRequest({ path: '/%2e%2e/package.json' });
    expect([403, 404]).toContain(b.status);
    const c = await rawRequest({ path: '/assets/../../src/server/main.ts' });
    expect([403, 404]).toContain(c.status);
    expect(c.text).not.toContain('PKMS listening');
  });
});

describe('安全响应头', () => {
  it('API、静态与错误响应都带安全头，且无 x-powered-by', async () => {
    const apiRes = await fetch(`${base}/api/v1/health`);
    const staticRes = await fetch(`${base}/`);
    const errRes = await fetch(`${base}/api/v1/notes/999999`);
    for (const res of [apiRes, staticRes, errRes]) {
      expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('x-powered-by')).toBeNull();
      expect(res.headers.get('x-request-id')).toBeTruthy();
    }
  });
});

describe('限流', () => {
  it('写请求超限 → 429 + Retry-After；读请求不受写桶影响；窗口后恢复', async () => {
    let t = 5_000_000;
    const limiter = new RateLimiter({ windowMs: 60_000, mutationLimit: 3, totalLimit: 1000, now: () => t });
    const limited = createHttpApp({
      router: buildRouter({
        notes: new NotesService(db),
        tags: new TagsService(db),
        search: new SearchService(db),
        audit: new AuditService(db),
        data: new DataService(db, { backupsDir: join(dir, 'backups'), tokens: new PreviewTokens() }),
        health: () => ({ status: 'ok' }),
      }),
      webDir: dir,
      rateLimiter: limiter,
    });
    await new Promise<void>((resolve) => limited.listen(0, '127.0.0.1', resolve));
    const addr = limited.address();
    if (addr === null || typeof addr === 'string') throw new Error('无端口');
    const lbase = `http://127.0.0.1:${addr.port}`;
    try {
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${lbase}/api/v1/notes`, {
          method: 'POST',
          headers: CSRF,
          body: JSON.stringify({ title: `限流内 ${i}`, body: '内容' }),
        });
        expect(res.status).toBe(201);
      }
      const over = await fetch(`${lbase}/api/v1/notes`, {
        method: 'POST',
        headers: CSRF,
        body: JSON.stringify({ title: '超限', body: '内容' }),
      });
      expect(over.status).toBe(429);
      expect(over.headers.get('retry-after')).toBeTruthy();
      const body = (await over.json()) as { error: { code: string } };
      expect(body.error.code).toBe('RATE_LIMITED');
      // 读请求仍可用（未超总桶）
      const read = await fetch(`${lbase}/api/v1/notes`);
      expect(read.status).toBe(200);
      // health 不计入限流
      const health = await fetch(`${lbase}/api/v1/health`);
      expect(health.status).toBe(200);
      // 窗口滚动后恢复
      t += 61_000;
      const after = await fetch(`${lbase}/api/v1/notes`, {
        method: 'POST',
        headers: CSRF,
        body: JSON.stringify({ title: '窗口后恢复', body: '内容' }),
      });
      expect(after.status).toBe(201);
    } finally {
      await new Promise<void>((resolve) => limited.close(() => resolve()));
    }
  });

  it('默认阈值下正常节奏（30 次混合请求）不被误伤', async () => {
    for (let i = 0; i < 15; i++) {
      const read = await fetch(`${base}/api/v1/notes?limit=5`);
      expect(read.status).toBe(200);
      const write = await fetch(`${base}/api/v1/notes`, {
        method: 'POST',
        headers: CSRF,
        body: JSON.stringify({ title: `正常节奏 ${i}`, body: '内容' }),
      });
      expect(write.status).toBe(201);
    }
  });
});

describe('两阶段令牌（HTTP 层重放）', () => {
  it('导入令牌提交一次后重放 → 410', async () => {
    const exportRes = await fetch(`${base}/api/v1/export`, { method: 'POST', headers: CSRF, body: '{}' });
    const doc = (await exportRes.json()) as unknown;
    const previewRes = await fetch(`${base}/api/v1/import/preview`, {
      method: 'POST',
      headers: CSRF,
      body: JSON.stringify(doc),
    });
    const preview = (await previewRes.json()) as { token: string };
    const apply = (): Promise<Response> =>
      fetch(`${base}/api/v1/import/apply`, {
        method: 'POST',
        headers: CSRF,
        body: JSON.stringify({ token: preview.token, document: doc }),
      });
    expect((await apply()).status).toBe(200);
    expect((await apply()).status).toBe(410);
  });
});
