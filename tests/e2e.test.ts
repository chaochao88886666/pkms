import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { buildRouter } from '../src/api/routes.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { AuditService } from '../src/services/auditService.js';
import { DataService } from '../src/services/dataService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { NotesService } from '../src/services/notesService.js';
import { SearchService } from '../src/services/searchService.js';
import { TagsService } from '../src/services/tagsService.js';
import { CSRF_HEADER } from '../src/shared/constants.js';
import { createHttpApp } from '../src/server/http.js';
import type { Server } from 'node:http';

/** 端到端：真实 HTTP → 路由 → 服务 → 临时 SQLite 文件库。 */

let server: Server;
let db: Db;
let base = '';

const H = { 'content-type': 'application/json', [CSRF_HEADER]: '1' };

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: never }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: H,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as never };
}

beforeAll(async () => {
  const dir = makeTempDir('pkms-e2e-');
  db = openDatabase({ path: join(dir, 'e2e.db') });
  runMigrations(db, { dbPath: join(dir, 'e2e.db') });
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
  if (addr === null || typeof addr === 'string') throw new Error('no addr');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

describe('端到端主流程', () => {
  let noteId = 0;

  it('建笔记（201）→ 列表可见 → 搜索命中', async () => {
    const created = await call('POST', '/api/v1/notes', {
      title: '端到端笔记',
      body: '这是一篇用于端到端验证的虚构笔记，包含全文检索目标词。',
      tagNames: ['端到端标签'],
    });
    expect(created.status).toBe(201);
    noteId = (created.body as { id: number }).id;
    expect(noteId).toBeGreaterThan(0);

    const list = await call('GET', '/api/v1/notes');
    expect((list.body as { items: unknown[] }).items.length).toBe(1);

    const found = await call('GET', '/api/v1/search?q=' + encodeURIComponent('全文检索'));
    expect((found.body as { items: unknown[] }).items.length).toBe(1);
  });

  it('校验失败 → 400 统一错误；未知字段被拒', async () => {
    const bad = await call('POST', '/api/v1/notes', { title: 'x'.repeat(201), body: 'b' });
    expect(bad.status).toBe(400);
    expect((bad.body as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    const unknown = await call('POST', '/api/v1/notes', { title: 'a', body: 'b', hack: 1 });
    expect(unknown.status).toBe(400);
  });

  it('乐观锁冲突 → 409', async () => {
    const first = await call('PATCH', `/api/v1/notes/${noteId}`, { version: 1, body: '改版一' });
    expect(first.status).toBe(200);
    const stale = await call('PATCH', `/api/v1/notes/${noteId}`, { version: 1, body: '改版二' });
    expect(stale.status).toBe(409);
    expect((stale.body as { error: { code: string } }).error.code).toBe('CONFLICT');
  });

  it('删除→回收站→恢复→再删→彻底删除需 confirm', async () => {
    expect((await call('DELETE', `/api/v1/notes/${noteId}`)).status).toBe(200);
    expect((await call('GET', `/api/v1/notes/${noteId}`)).status).toBe(404);
    const trash = await call('GET', '/api/v1/trash');
    expect((trash.body as { items: unknown[] }).items.length).toBe(1);
    expect((await call('POST', `/api/v1/trash/${noteId}/restore`)).status).toBe(200);
    expect((await call('DELETE', `/api/v1/notes/${noteId}`)).status).toBe(200);
    const noConfirm = await call('DELETE', `/api/v1/trash/${noteId}`, {});
    expect(noConfirm.status).toBe(428);
    expect((await call('DELETE', `/api/v1/trash/${noteId}`, { confirm: true })).status).toBe(200);
    expect((await call('GET', '/api/v1/trash')).body).toMatchObject({ items: [] });
  });

  it('审计端点可读且不含正文', async () => {
    const audit = await call('GET', '/api/v1/audit');
    expect(audit.status).toBe(200);
    const items = (audit.body as { items: { action: string }[] }).items;
    expect(items.some((i) => i.action === 'note.create')).toBe(true);
    expect(JSON.stringify(audit.body)).not.toContain('端到端验证的虚构笔记');
  });

  it('篡改游标 → 400', async () => {
    const res = await call('GET', '/api/v1/notes?cursor=zzz!!!');
    expect(res.status).toBe(400);
  });
});

describe('数据库故障 → 统一安全错误', () => {
  it('连接关闭后请求返回 500 INTERNAL 且不泄露内部信息', async () => {
    const dir = makeTempDir('pkms-fault-');
    const db2 = openDatabase({ path: join(dir, 'f.db') });
    runMigrations(db2, { dbPath: join(dir, 'f.db') });
    const router = buildRouter({
      notes: new NotesService(db2),
      tags: new TagsService(db2),
      search: new SearchService(db2),
      audit: new AuditService(db2),
      data: new DataService(db2, { backupsDir: join(dir, 'backups'), tokens: new PreviewTokens() }),
      health: () => ({ status: 'ok' }),
    });
    const srv = createHttpApp({ router, webDir: dir });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (addr === null || typeof addr === 'string') throw new Error('no addr');
    db2.close();
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/notes`);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('INTERNAL');
    expect(text).not.toMatch(/\.db|SQLITE|sqlite|SELECT|prepare|\/tmp\//);
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
});
