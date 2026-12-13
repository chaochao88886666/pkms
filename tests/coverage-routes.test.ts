/**
 * 阶段 11 覆盖补强（路由层）：针对 routes.ts 基线未覆盖的参数分支——
 * 列表过滤参数组合、搜索游标 kind 分发、id 参数非法、回收站/标签/数据端点错误路径。
 * 真实 HTTP → 临时库（系统 tmp 新建目录），与 e2e 同构。
 */
import { rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { buildRouter } from '../src/api/routes.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { createHttpApp } from '../src/server/http.js';
import { AuditService } from '../src/services/auditService.js';
import { DataService } from '../src/services/dataService.js';
import { NotesService } from '../src/services/notesService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { SearchService } from '../src/services/searchService.js';
import { TagsService } from '../src/services/tagsService.js';
import { CSRF_HEADER } from '../src/shared/constants.js';
import { encodeCursor } from '../src/shared/cursor.js';

let server: Server;
let db: Db;
let base = '';
let dir: string;
let noteId: number;
let tagId: number;

const H = { 'content-type': 'application/json', [CSRF_HEADER]: '1' };

interface Resp {
  status: number;
  body: { error?: { code: string }; items?: unknown[]; id?: number; nextCursor?: string | null; token?: string; name?: string };
}

async function call(method: string, path: string, body?: unknown): Promise<Resp> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: H,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Resp['body'] };
}

beforeAll(async () => {
  dir = makeTempDir('pkms-routes-');
  const dbPath = join(dir, 'routes.db');
  db = openDatabase({ path: dbPath });
  runMigrations(db, { dbPath });
  const router = buildRouter({
    notes: new NotesService(db),
    tags: new TagsService(db),
    search: new SearchService(db),
    audit: new AuditService(db),
    data: new DataService(db, { backupsDir: join(dir, 'backups'), tokens: new PreviewTokens() }),
    health: () => ({ status: 'ok' }),
  });
  server = createHttpApp({ router, webDir: join(dir, 'no-web') });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  const created = await call('POST', '/api/v1/notes', { title: '路由笔记', body: '知识管理与卡片', tagNames: ['路由标签'] });
  noteId = created.body.id as number;
  const tags = await call('GET', '/api/v1/tags');
  tagId = (tags.body.items as { id: number }[])[0]?.id as number;
  await call('POST', '/api/v1/notes', { title: '归档笔记', body: 'b' });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('列表参数分支', () => {
  it('tagId/archived/pinned 组合与非法值', async () => {
    expect((await call('GET', `/api/v1/notes?tagId=${tagId}`)).status).toBe(200);
    expect((await call('GET', '/api/v1/notes?tagId=abc')).status).toBe(400);
    expect((await call('GET', '/api/v1/notes?tagId=0')).status).toBe(400);
    expect((await call('GET', '/api/v1/notes?archived=1')).status).toBe(200);
    expect((await call('GET', '/api/v1/notes?archived=0')).status).toBe(200);
    expect((await call('GET', '/api/v1/notes?archived=yes')).status).toBe(200);
    expect((await call('GET', '/api/v1/notes?pinned=1')).status).toBe(200);
    expect((await call('GET', '/api/v1/notes?pinned=0')).status).toBe(200);
    expect((await call('GET', '/api/v1/notes?cursor=garbage')).status).toBe(400);
    expect((await call('GET', '/api/v1/notes?limit=abc')).status).toBe(400);
  });

  it('id 参数非法与不存在', async () => {
    expect((await call('GET', '/api/v1/notes/abc')).status).toBe(400);
    expect((await call('GET', '/api/v1/notes/99999')).status).toBe(404);
    expect((await call('PATCH', '/api/v1/notes/abc', { version: 1 })).status).toBe(400);
    expect((await call('DELETE', '/api/v1/notes/99999')).status).toBe(404);
    expect((await call('PUT', '/api/v1/notes/abc/tags', { tagIds: [] })).status).toBe(400);
  });

  it('PUT 笔记标签：设置与清空', async () => {
    const set = await call('PUT', `/api/v1/notes/${noteId}/tags`, { tagIds: [tagId] });
    expect(set.status).toBe(200);
    const clear = await call('PUT', `/api/v1/notes/${noteId}/tags`, { tagIds: [] });
    expect(clear.status).toBe(200);
    expect((await call('PUT', `/api/v1/notes/${noteId}/tags`, { tagIds: [99999] })).status).toBe(400);
  });
});

describe('回收站与标签端点分支', () => {
  it('restore/purge 的不存在与确认分支', async () => {
    expect((await call('POST', '/api/v1/trash/99999/restore')).status).toBe(404);
    expect((await call('DELETE', '/api/v1/trash/99999', {})).status).toBe(428);
    expect((await call('DELETE', '/api/v1/trash/99999', { confirm: true })).status).toBe(404);
    expect((await call('GET', '/api/v1/trash?limit=5')).status).toBe(200);
    expect((await call('GET', '/api/v1/trash?cursor=garbage')).status).toBe(400);
  });

  it('标签 PATCH/DELETE 不存在与非法', async () => {
    expect((await call('PATCH', '/api/v1/tags/99999', { name: 'x' })).status).toBe(404);
    expect((await call('PATCH', '/api/v1/tags/abc', { name: 'x' })).status).toBe(400);
    expect((await call('DELETE', '/api/v1/tags/99999')).status).toBe(404);
    const created = await call('POST', '/api/v1/tags', { name: '待删标签' });
    expect(created.status).toBe(201);
    expect((await call('DELETE', `/api/v1/tags/${created.body.id}`)).status).toBe(200);
  });
});

describe('搜索游标 kind 分发与审计', () => {
  it('search/list/未知 kind 游标与非法游标', async () => {
    const q = encodeURIComponent('知识管理');
    const first = await call('GET', `/api/v1/search?q=${q}&limit=1`);
    expect(first.status).toBe(200);
    const searchCursor = encodeCursor({ kind: 'search', rank: -1, id: noteId });
    expect((await call('GET', `/api/v1/search?q=${q}&cursor=${searchCursor}`)).status).toBe(200);
    const listCursor = encodeCursor({ kind: 'list', pinned: 0, updatedAt: 9999999999999, id: 99999 });
    expect((await call('GET', `/api/v1/search?q=${q}&cursor=${listCursor}`)).status).toBe(200);
    const trashCursor = encodeCursor({ kind: 'trash', deletedAt: 1, id: 1 });
    expect((await call('GET', `/api/v1/search?q=${q}&cursor=${trashCursor}`)).status).toBe(400);
    expect((await call('GET', `/api/v1/search?q=${q}&cursor=%%%`)).status).toBe(400);
    expect((await call('GET', '/api/v1/search')).status).toBe(400);
  });

  it('审计列表与非法游标', async () => {
    expect((await call('GET', '/api/v1/audit?limit=2')).status).toBe(200);
    expect((await call('GET', '/api/v1/audit?cursor=garbage')).status).toBe(400);
  });
});

describe('数据端点错误分支（HTTP 层）', () => {
  it('import preview 畸形文档 400；apply 无令牌 428；restore 未知备份 404', async () => {
    expect((await call('POST', '/api/v1/import/preview', { format: 'nope' })).status).toBe(400);
    const exported = await call('POST', '/api/v1/export');
    expect(exported.status).toBe(200);
    const noToken = await call('POST', '/api/v1/import/apply', { document: exported.body });
    expect(noToken.status).toBe(428);
    const unknown = await call('POST', '/api/v1/restore/preview', { name: 'backup-20990101-000000-abcd-v1.db' });
    expect(unknown.status).toBe(404);
    const badName = await call('POST', '/api/v1/restore/preview', { name: '../evil.db' });
    expect(badName.status).toBe(400);
    const backups = await call('GET', '/api/v1/backups');
    expect(backups.status).toBe(200);
    const made = await call('POST', '/api/v1/backup');
    expect(made.status).toBe(201);
    const preview = await call('POST', '/api/v1/restore/preview', { name: made.body.name });
    expect(preview.status).toBe(200);
    const applied = await call('POST', '/api/v1/restore/apply', { token: preview.body.token, name: made.body.name });
    expect(applied.status).toBe(200);
  });
});
