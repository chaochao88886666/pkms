/**
 * 游标编解码（架构 D2）。游标 = base64url(JSON)，内含 kind 标记防止跨接口误用；
 * 解码做严格结构校验，非法/篡改游标一律 VALIDATION_ERROR，不进入 SQL。
 */
import { AppError } from './errors.js';

export interface ListCursor {
  kind: 'list';
  pinned: number;
  updatedAt: number;
  id: number;
}

export interface TrashCursor {
  kind: 'trash';
  deletedAt: number;
  id: number;
}

export interface AuditCursor {
  kind: 'audit';
  ts: number;
  id: number;
}

export interface SearchCursor {
  kind: 'search';
  rank: number;
  id: number;
}

export type AnyCursor = ListCursor | TrashCursor | AuditCursor | SearchCursor;

export function encodeCursor(cursor: AnyCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function invalid(): never {
  throw new AppError('VALIDATION_ERROR', '游标不合法', { field: 'cursor' });
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function decodeCursor<K extends AnyCursor['kind']>(
  raw: string | null,
  kind: K,
): Extract<AnyCursor, { kind: K }> | null {
  if (raw === null || raw === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    invalid();
  }
  if (typeof parsed !== 'object' || parsed === null) invalid();
  const obj = parsed as Record<string, unknown>;
  if (obj['kind'] !== kind) invalid();
  switch (kind) {
    case 'list':
      if (!isNum(obj['pinned']) || !isNum(obj['updatedAt']) || !isNum(obj['id'])) invalid();
      break;
    case 'trash':
      if (!isNum(obj['deletedAt']) || !isNum(obj['id'])) invalid();
      break;
    case 'audit':
      if (!isNum(obj['ts']) || !isNum(obj['id'])) invalid();
      break;
    case 'search':
      if (!isNum(obj['rank']) || !isNum(obj['id'])) invalid();
      break;
    default:
      invalid();
  }
  return obj as unknown as Extract<AnyCursor, { kind: K }>;
}

/** 分页参数：limit 夹紧到 [1, pageSizeMax]，非法值报错。 */
export function parseLimit(query: URLSearchParams): number {
  const raw = query.get('limit');
  if (raw === null) return 50;
  if (!/^\d+$/.test(raw)) {
    throw new AppError('VALIDATION_ERROR', '参数 limit 不合法：必须是正整数', { field: 'limit' });
  }
  return Math.min(Math.max(Number(raw), 1), 100);
}
