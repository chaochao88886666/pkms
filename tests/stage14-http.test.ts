/**
 * 阶段 14 长尾分支补强（HTTP 层）：针对阶段 13 覆盖率报告中 src/server/http.ts
 * 未覆盖的行为分支——无 Host 头（HTTP/1.0 直达应用层）、写请求无 Content-Type、
 * 空请求体、HEAD 语义（API 与静态）、静态目录请求、未知扩展名 MIME 兜底，
 * 以及路由器异常映射（非 Error 抛出 → 500 不泄漏、RATE_LIMITED 无 details 时
 * Retry-After 默认 60、路由结果 body 为 undefined → JSON null）。
 * 全部走真实 HTTP 请求；存根路由器仅用于构造真实路由无法产生的异常形态。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { Router } from '../src/api/router.js';
import { AppError } from '../src/shared/errors.js';
import { CSRF_HEADER } from '../src/shared/constants.js';
import { createHttpApp } from '../src/server/http.js';

interface Running {
  server: Server;
  base: string;
  port: number;
}

async function start(router: Router, webDir: string): Promise<Running> {
  const server = createHttpApp({ router, webDir });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no addr');
  return { server, base: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

function rawHttp(
  port: number,
  opts: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path: opts.path, method: opts.method, headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** 以原始 socket 发送请求行（用于构造 fetch/http 客户端无法产生的请求形态）。 */
function rawSocket(port: number, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => sock.write(raw));
    const chunks: Buffer[] = [];
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
    setTimeout(() => {
      sock.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    }, 3000).unref();
  });
}

let webDir = '';
let main: Running;
let undefinedBodyApp: Running;
let nonErrorApp: Running;
let rateLimitedApp: Running;

beforeAll(async () => {
  webDir = makeTempDir('pkms-web14-');
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>PKMS</title>ok');
  writeFileSync(join(webDir, 'data.bin'), Buffer.from([1, 2, 3]));
  mkdirSync(join(webDir, 'assets'));

  const router = new Router();
  router.add('GET', '/api/v1/health', () => ({ status: 200, body: { status: 'ok' } }));
  router.add('POST', '/api/v1/echo', (ctx) => ({ status: 200, body: { got: ctx.body ?? null } }));
  main = await start(router, webDir);

  const undefRouter = new Router();
  undefRouter.dispatch = () => Promise.resolve({ status: 200, body: undefined });
  undefinedBodyApp = await start(undefRouter, webDir);

  const throwRouter = new Router();
  throwRouter.dispatch = () => {
    // 故意抛出非 Error 值：验证错误映射收敛为 500 且不泄漏原文
    throw 'plain string failure';
  };
  nonErrorApp = await start(throwRouter, webDir);

  const rlRouter = new Router();
  rlRouter.dispatch = () => {
    throw new AppError('RATE_LIMITED', '请求过于频繁，请稍后再试');
  };
  rateLimitedApp = await start(rlRouter, webDir);
});

afterAll(async () => {
  for (const app of [main, undefinedBodyApp, nonErrorApp, rateLimitedApp]) {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
  }
});

describe('HTTP 层守卫与解析边界（阶段 14）', () => {
  it('HTTP/1.0 无 Host 头直达应用层 → 403 FORBIDDEN', async () => {
    const raw = await rawSocket(main.port, 'GET /api/v1/health HTTP/1.0\r\n\r\n');
    expect(raw).toMatch(/^HTTP\/1\.1 403/);
    expect(raw).toContain('FORBIDDEN');
    expect(raw).toContain('缺少 Host 头');
  });

  it('写请求无 Content-Type 头（仅 CSRF 头）→ 不被 415 拒绝，body 正常解析', async () => {
    const res = await rawHttp(main.port, {
      method: 'POST',
      path: '/api/v1/echo',
      headers: { [CSRF_HEADER]: '1' },
      body: JSON.stringify({ a: 7 }),
    });
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { got: { a: number } }).got.a).toBe(7);
  });

  it('写请求 Content-Type 大小写混合且带参数 → 视为 JSON 放行', async () => {
    const res = await rawHttp(main.port, {
      method: 'POST',
      path: '/api/v1/echo',
      headers: { [CSRF_HEADER]: '1', 'content-type': 'Application/JSON; charset=UTF-8' },
      body: JSON.stringify({ b: 2 }),
    });
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { got: { b: number } }).got.b).toBe(2);
  });

  it('写请求空 body → 路由收到 undefined（回显 null），不报 JSON 解析错', async () => {
    const res = await rawHttp(main.port, {
      method: 'POST',
      path: '/api/v1/echo',
      headers: { [CSRF_HEADER]: '1', 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { got: unknown }).got).toBeNull();
  });

  it('HEAD /api/v1/health → 405（路由器方法严格匹配；HEAD 在读体阶段直接放行至分发）', async () => {
    const res = await rawHttp(main.port, { method: 'HEAD', path: '/api/v1/health' });
    expect(res.status).toBe(405);
    expect(res.body).toBe('');
  });

  it('HEAD 静态首页 → 200、带 content-type 且无响应体', async () => {
    const res = await rawHttp(main.port, { method: 'HEAD', path: '/' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toBe('');
  });

  it('GET 静态目录 → 404 NOT_FOUND', async () => {
    const res = await fetch(`${main.base}/assets`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('GET 未知扩展名文件 → application/octet-stream 兜底', async () => {
    const res = await fetch(`${main.base}/data.bin`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
  });
});

describe('HTTP 层错误映射边界（阶段 14）', () => {
  it('路由结果 body 为 undefined → 响应体为 JSON null', async () => {
    const res = await fetch(`${undefinedBodyApp.base}/api/v1/anything`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('null');
  });

  it('路由器抛出非 Error 值 → 500 INTERNAL，响应不泄漏原文，日志记 unknown', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(`${nonErrorApp.base}/api/v1/anything`);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toContain('INTERNAL');
      expect(text).not.toContain('plain string failure');
      const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toContain('INTERNAL');
      expect(logged).toContain('unknown');
      expect(logged).not.toContain('plain string failure');
    } finally {
      spy.mockRestore();
    }
  });

  it('RATE_LIMITED 无 retryAfterSec details → Retry-After 默认 60', async () => {
    const res = await fetch(`${rateLimitedApp.base}/api/v1/anything`);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
  });
});
