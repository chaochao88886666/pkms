/**
 * API 客户端：与阶段 6/7 后端的真实契约对齐。
 * - 所有写请求带 X-PKMS-Request 头（服务端 CSRF 防线）；
 * - 统一错误模型 {error:{code,message,details?}} → ApiError；
 * - fetch 失败/超时（5 秒）→ code NETWORK，前端据此走草稿箱与重试（docs/05 §5.5）。
 */

export interface TagDto {
  id: number;
  name: string;
  color: string | null;
  createdAt: number;
  updatedAt: number;
  noteCount?: number;
}

export interface NoteDto {
  id: number;
  title: string;
  body: string;
  pinned: boolean;
  archived: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  tags: TagDto[];
}

export interface SearchHitDto extends NoteDto {
  snippet: string;
}

export interface AuditDto {
  id: number;
  ts: number;
  action: string;
  entityType: string;
  entityId: number | null;
  meta: Record<string, unknown> | null;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface SearchPage extends Page<SearchHitDto> {
  mode: 'fts' | 'title';
}

export interface ExportTagDto {
  id: number;
  name: string;
  color: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExportNoteDto {
  id: number;
  title: string;
  body: string;
  pinned: boolean;
  archived: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  tagIds: number[];
}

export interface ExportDocumentDto {
  format: string;
  version: number;
  exportedAt: number;
  counts: { notes: number; tags: number };
  checksum: string;
  tags: ExportTagDto[];
  notes: ExportNoteDto[];
}

export interface ImportSummaryDto {
  notesTotal: number;
  tagsTotal: number;
  add: number;
  overwrite: number;
  skip: number;
  tagsAdd: number;
  tagsReuse: number;
  titles: string[];
}

export interface BackupInfoDto {
  name: string;
  sizeBytes: number;
  createdAt: number;
}

export interface BackupCreatedDto extends BackupInfoDto {
  sha256: string;
  notes: number;
  tags: number;
}

export interface PrunePlanDto {
  delete: BackupInfoDto[];
  keep: BackupInfoDto[];
  freedBytes: number;
  unmanaged: number;
}

export interface RestoreSummaryDto {
  backup: { name: string; notes: number; tags: number; schemaVersion: number };
  current: { notes: number; tags: number };
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const TIMEOUT_MS = 5000;

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    const init: RequestInit = {
      method,
      signal: controller.signal,
      headers: {
        ...(method !== 'GET' ? { 'x-pkms-request': '1' } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, 'NETWORK', '无法连接本地服务，请确认 PKMS 正在运行');
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errObj = (parsed as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(
      res.status,
      errObj?.code ?? 'INTERNAL',
      errObj?.message ?? '服务返回异常，请稍后重试',
      errObj?.details,
    );
  }
  return parsed as T;
}

export interface ListNotesParams {
  cursor?: string | null | undefined;
  limit?: number | undefined;
  tagId?: number | undefined;
  archived?: boolean | undefined;
  pinnedOnly?: boolean | undefined;
}

function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    parts.push(`${k}=${encodeURIComponent(String(v))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

export const api = {
  health: (): Promise<{ status: string }> => request('GET', '/api/v1/health'),

  listNotes: (p: ListNotesParams): Promise<Page<NoteDto>> =>
    // 后端参数契约：tagId=<id>、archived=1、pinned=1（见 src/api/routes.ts）
    request(
      'GET',
      `/api/v1/notes${qs({
        cursor: p.cursor,
        limit: p.limit,
        tagId: p.tagId,
        archived: p.archived === true ? '1' : undefined,
        pinned: p.pinnedOnly === true ? '1' : undefined,
      })}`,
    ),
  getNote: (id: number): Promise<NoteDto> => request('GET', `/api/v1/notes/${id}`),
  createNote: (input: { title: string; body: string; tagNames?: string[] }): Promise<NoteDto> =>
    request('POST', '/api/v1/notes', input),
  updateNote: (
    id: number,
    patch: { version: number; title?: string; body?: string; pinned?: boolean; archived?: boolean },
  ): Promise<NoteDto> => request('PATCH', `/api/v1/notes/${id}`, patch),
  deleteNote: (id: number): Promise<{ deleted: boolean }> => request('DELETE', `/api/v1/notes/${id}`),
  setNoteTags: (id: number, tagIds: number[]): Promise<NoteDto> =>
    request('PUT', `/api/v1/notes/${id}/tags`, { tagIds }),

  listTrash: (cursor?: string | null, limit?: number): Promise<Page<NoteDto>> =>
    request('GET', `/api/v1/trash${qs({ cursor, limit })}`),
  restoreNote: (id: number): Promise<NoteDto> => request('POST', `/api/v1/trash/${id}/restore`),
  purgeNote: (id: number): Promise<{ purged: boolean }> =>
    request('DELETE', `/api/v1/trash/${id}`, { confirm: true }),

  // 后端契约：GET /api/v1/tags 返回 { items: TagDto[] }（见 src/api/routes.ts），此处解包为数组
  listTags: async (): Promise<TagDto[]> =>
    (await request<{ items: TagDto[] }>('GET', '/api/v1/tags')).items,
  createTag: (name: string): Promise<TagDto> => request('POST', '/api/v1/tags', { name }),
  updateTag: (id: number, name: string): Promise<TagDto> => request('PATCH', `/api/v1/tags/${id}`, { name }),
  deleteTag: (id: number): Promise<{ deleted: boolean }> => request('DELETE', `/api/v1/tags/${id}`),

  search: (q: string, cursor?: string | null, limit?: number): Promise<SearchPage> =>
    request('GET', `/api/v1/search${qs({ q, cursor, limit })}`),

  listAudit: (cursor?: string | null, limit?: number): Promise<Page<AuditDto>> =>
    request('GET', `/api/v1/audit${qs({ cursor, limit })}`),

  exportData: (): Promise<ExportDocumentDto> => request('POST', '/api/v1/export'),
  importPreview: (doc: ExportDocumentDto): Promise<{ token: string; expiresAt: number; summary: ImportSummaryDto }> =>
    request('POST', '/api/v1/import/preview', doc),
  importApply: (
    token: string,
    doc: ExportDocumentDto,
  ): Promise<{ added: number; overwritten: number; skipped: number }> =>
    request('POST', '/api/v1/import/apply', { token, document: doc }),
  createBackup: (): Promise<BackupCreatedDto> => request('POST', '/api/v1/backup'),
  listBackups: (): Promise<BackupInfoDto[]> => request('GET', '/api/v1/backups'),
  prunePreview: (): Promise<{ token: string; expiresAt: number; plan: PrunePlanDto }> =>
    request('POST', '/api/v1/backups/prune/preview', {}),
  pruneApply: (token: string): Promise<{ deleted: string[]; freedBytes: number }> =>
    request('POST', '/api/v1/backups/prune/apply', { token }),
  restorePreview: (name: string): Promise<{ token: string; expiresAt: number; summary: RestoreSummaryDto }> =>
    request('POST', '/api/v1/restore/preview', { name }),
  restoreApply: (
    token: string,
    name: string,
  ): Promise<{ restoredNotes: number; restoredTags: number; safetyBackup: string }> =>
    request('POST', '/api/v1/restore/apply', { token, name }),
};
