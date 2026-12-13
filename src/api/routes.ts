/**
 * 路由装配：把校验 schema、服务层与统一错误模型接成真实端点（docs/03 §3.2）。
 * 本层只做：解析路径/查询参数 → 调 schema 校验 → 调服务 → 组装响应。
 */
import { Router, type RouteResult } from './router.js';
import {
  parseImportApply,
  parseNoteCreate,
  parseNoteUpdate,
  parsePruneApply,
  parseRestoreApply,
  parseRestorePreview,
  parseSearchQuery,
  parseTagCreate,
  parseTagIds,
  parseTagUpdate,
  requireConfirm,
} from './schemas.js';
import { AppError } from '../shared/errors.js';
import { ImportFileRef } from '../shared/importFile.js';
import { decodeCursor, parseLimit } from '../shared/cursor.js';
import { parseIdParam } from '../shared/validate.js';
import { parseExportDocument } from '../services/dataFormat.js';
import type { DataService } from '../services/dataService.js';
import type { NotesService } from '../services/notesService.js';
import type { TagsService } from '../services/tagsService.js';
import type { SearchService } from '../services/searchService.js';
import type { AuditService } from '../services/auditService.js';

export interface AppDeps {
  notes: NotesService;
  tags: TagsService;
  search: SearchService;
  audit: AuditService;
  data: DataService;
  health: () => Record<string, unknown>;
}

function ok(body: unknown, status = 200): RouteResult {
  return { status, body };
}

function peekCursorKind(raw: string | null): string | null {
  if (raw === null || raw === '') return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { kind?: unknown };
    return typeof parsed.kind === 'string' ? parsed.kind : null;
  } catch {
    throw new AppError('VALIDATION_ERROR', '游标不合法', { field: 'cursor' });
  }
}

export function buildRouter(deps: AppDeps): Router {
  const router = new Router();
  const { notes, tags, search, audit } = deps;

  router.add('GET', '/api/v1/health', () => ok(deps.health()));

  // ---- 笔记 ----
  router.add('POST', '/api/v1/notes', (ctx) => ok(notes.create(parseNoteCreate(ctx.body)), 201));

  router.add('GET', '/api/v1/notes', (ctx) => {
    const limit = parseLimit(ctx.query);
    const cursor = decodeCursor(ctx.query.get('cursor'), 'list');
    const tagRaw = ctx.query.get('tagId');
    let tagId: number | undefined;
    if (tagRaw !== null) tagId = parseIdParam(tagRaw, 'tagId');
    const archivedRaw = ctx.query.get('archived');
    const pinnedRaw = ctx.query.get('pinned');
    return ok(
      notes.list({
        cursor,
        limit,
        ...(tagId !== undefined ? { tagId } : {}),
        ...(archivedRaw === '1' ? { archived: true } : archivedRaw === '0' ? { archived: false } : {}),
        ...(pinnedRaw === '1' ? { pinnedOnly: true } : {}),
      }),
    );
  });

  router.add('GET', '/api/v1/notes/:id', (ctx) =>
    ok(notes.getById(parseIdParam(ctx.params['id'] ?? ''))),
  );

  router.add('PATCH', '/api/v1/notes/:id', (ctx) => {
    const input = parseNoteUpdate(ctx.body);
    return ok(notes.update(parseIdParam(ctx.params['id'] ?? ''), input));
  });

  router.add('DELETE', '/api/v1/notes/:id', (ctx) => {
    notes.softDelete(parseIdParam(ctx.params['id'] ?? ''));
    return ok({ deleted: true });
  });

  router.add('PUT', '/api/v1/notes/:id/tags', (ctx) =>
    ok(notes.setTags(parseIdParam(ctx.params['id'] ?? ''), parseTagIds(ctx.body))),
  );

  // ---- 回收站 ----
  router.add('GET', '/api/v1/trash', (ctx) =>
    ok(notes.listTrash({ cursor: decodeCursor(ctx.query.get('cursor'), 'trash'), limit: parseLimit(ctx.query) })),
  );

  router.add('POST', '/api/v1/trash/:id/restore', (ctx) =>
    ok(notes.restore(parseIdParam(ctx.params['id'] ?? ''))),
  );

  router.add('DELETE', '/api/v1/trash/:id', (ctx) => {
    requireConfirm(ctx.body);
    notes.purge(parseIdParam(ctx.params['id'] ?? ''));
    return ok({ purged: true });
  });

  // ---- 标签 ----
  router.add('POST', '/api/v1/tags', (ctx) => ok(tags.create(parseTagCreate(ctx.body)), 201));
  router.add('GET', '/api/v1/tags', () => ok({ items: tags.list() }));
  router.add('PATCH', '/api/v1/tags/:id', (ctx) =>
    ok(tags.update(parseIdParam(ctx.params['id'] ?? ''), parseTagUpdate(ctx.body))),
  );
  router.add('DELETE', '/api/v1/tags/:id', (ctx) => {
    tags.remove(parseIdParam(ctx.params['id'] ?? ''));
    return ok({ deleted: true });
  });

  // ---- 搜索 ----
  router.add('GET', '/api/v1/search', (ctx) => {
    const { q, limit } = parseSearchQuery(ctx.query);
    const rawCursor = ctx.query.get('cursor');
    const kind = peekCursorKind(rawCursor);
    const ftsCursor = kind === 'search' ? decodeCursor(rawCursor, 'search') : null;
    const listCursor = kind === 'list' ? decodeCursor(rawCursor, 'list') : null;
    if (rawCursor !== null && rawCursor !== '' && ftsCursor === null && listCursor === null) {
      throw new AppError('VALIDATION_ERROR', '游标不合法', { field: 'cursor' });
    }
    return ok(search.search({ q, limit, ftsCursor, listCursor }));
  });

  // ---- 审计 ----
  router.add('GET', '/api/v1/audit', (ctx) =>
    ok(audit.list({ cursor: decodeCursor(ctx.query.get('cursor'), 'audit'), limit: parseLimit(ctx.query) })),
  );

  // ---- 数据：导出 / 导入（两阶段）/ 备份 / 恢复（两阶段） ----
  const { data } = deps;
  router.add('POST', '/api/v1/export', () => ok(data.exportDocument()));
  router.add('POST', '/api/v1/import/preview', async (ctx) => {
    // HTTP 通道下 body 为落盘引用 → 走流式文件通道；直接分发（测试/内部调用）
    // 仍可传文档对象 → 走内存通道，两者校验与计划语义一致。
    if (ctx.body instanceof ImportFileRef) return ok(await data.previewImportFile(ctx.body.path));
    return ok(data.previewImport(parseExportDocument(ctx.body)));
  });
  router.add('POST', '/api/v1/import/apply', async (ctx) => {
    if (ctx.body instanceof ImportFileRef) return ok(await data.applyImportFile(ctx.body.path));
    const { token, document } = parseImportApply(ctx.body);
    return ok(data.applyImport(token, parseExportDocument(document)));
  });
  router.add('POST', '/api/v1/backup', () => ok(data.createBackup(), 201));
  router.add('GET', '/api/v1/backups', () => ok(data.listBackups()));
  router.add('POST', '/api/v1/restore/preview', (ctx) =>
    ok(data.previewRestore(parseRestorePreview(ctx.body).name)),
  );
  router.add('POST', '/api/v1/restore/apply', (ctx) => {
    const { token, name } = parseRestoreApply(ctx.body);
    return ok(data.applyRestore(token, name));
  });
  router.add('POST', '/api/v1/backups/prune/preview', () => ok(data.previewPruneBackups()));
  router.add('POST', '/api/v1/backups/prune/apply', (ctx) => {
    const { token } = parsePruneApply(ctx.body);
    return ok(data.applyPruneBackups(token));
  });

  return router;
}
