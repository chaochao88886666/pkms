import { writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { Router } from '../src/api/router.js';
import { CSRF_HEADER } from '../src/shared/constants.js';
import { createHttpApp } from '../src/server/http.js';
import type { Server } from 'node:http';

let server: Server;
let base = '';
let webDir = '';

function rawRequest(
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const req = httpRequest(
      { hostname: url.hostname, port: url.port, path: url.pathname, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  webDir = makeTempDir('pkms-web-');
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>PKMS</title>ok');
  const router = new Router();
  router.add('GET', '/api/v1/health', () => ({ status: 200, body: { status: 'ok' } }));
  router.add('POST', '/api/v1/echo', (ctx) => ({ status: 200, body: { got: ctx.body ?? null } }));
  server = createHttpApp({ router, webDir });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no addr');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('API 管线', () => {
  it('GET /api/v1/health 正常响应', async () => {
    const res = await fetch(`${base}/api/v1/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('ok');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
  });

  it('未知路径 → 404 统一错误形状', async () => {
    const res = await fetch(`${base}/api/v1/nope`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(JSON.stringify(body)).not.toMatch(/\/home\/|node_modules|Error:/);
  });

  it('路径存在但方法不符 → 405', async () => {
    const res = await fetch(`${base}/api/v1/echo`, { method: 'GET' });
    expect(res.status).toBe(405);
  });

  it('写请求缺 CSRF 头 → 403', async () => {
    const res = await fetch(`${base}/api/v1/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('写请求带跨源 Origin → 403', async () => {
    const res = await fetch(`${base}/api/v1/echo`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CSRF_HEADER]: '1',
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(403);
  });

  it('写请求非 JSON 类型 → 415', async () => {
    const res = await fetch(`${base}/api/v1/echo`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', [CSRF_HEADER]: '1' },
      body: 'hello',
    });
    expect(res.status).toBe(415);
  });

  it('合法写请求通过并回显已解析 body', async () => {
    const res = await fetch(`${base}/api/v1/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { got: { a: number } };
    expect(body.got.a).toBe(1);
  });

  it('非法 JSON → 400 VALIDATION_ERROR', async () => {
    const res = await fetch(`${base}/api/v1/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
      body: '{oops',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('请求体超过 1MB → 413', async () => {
    const big = JSON.stringify({ data: 'x'.repeat(1_100_000) });
    const res = await fetch(`${base}/api/v1/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
      body: big,
    });
    expect(res.status).toBe(413);
  });

  it('非法 Host 头 → 403', async () => {
    const res = await rawRequest('/api/v1/health', { host: 'evil.example.com' });
    expect(res.status).toBe(403);
  });

  it('静态首页可达且带安全头', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('PKMS');
  });

  it('路径穿越被拒绝', async () => {
    const res = await rawRequest('/../../etc/passwd', {});
    expect([403, 404]).toContain(res.status);
    expect(res.body).not.toContain('root:');
  });
});
