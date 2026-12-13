/**
 * 端点入参 schema（API 层校验，架构分层规则 3）。
 * 本阶段先落笔记/标签的校验 schema 并以测试锁定行为；
 * 对应路由在阶段 7 接入数据层后启用。
 */
import { LIMITS } from '../shared/constants.js';
import {
  isRecord,
  optBool,
  optInt,
  optString,
  rejectUnknownKeys,
  reqString,
  reqStringArray,
  type UnknownRecord,
} from '../shared/validate.js';
import { AppError } from '../shared/errors.js';

export interface NoteCreateInput {
  title: string;
  body: string;
  pinned?: boolean;
  tagNames?: string[];
}

export interface NoteUpdateInput {
  title?: string;
  body?: string;
  pinned?: boolean;
  archived?: boolean;
  /** 乐观锁期望版本（架构 D2），更新必填由路由层结合场景校验 */
  version: number;
}

export interface TagCreateInput {
  name: string;
  color?: string;
}

function asRecord(value: unknown, where: string): UnknownRecord {
  if (!isRecord(value)) {
    throw new AppError('VALIDATION_ERROR', `${where} 必须是对象`, { field: where });
  }
  return value;
}

export function parseNoteCreate(value: unknown): NoteCreateInput {
  const obj = asRecord(value, 'body');
  rejectUnknownKeys(obj, ['title', 'body', 'pinned', 'tagNames'], 'body');
  const input: NoteCreateInput = {
    title: reqString(obj, 'title', { max: LIMITS.titleMax }),
    body: reqString(obj, 'body', { max: LIMITS.noteBodyMax, trim: false }),
  };
  const pinned = optBool(obj, 'pinned');
  if (pinned !== undefined) input.pinned = pinned;
  if (obj['tagNames'] !== undefined) {
    input.tagNames = reqStringArray(obj, 'tagNames', {
      maxItems: LIMITS.tagsPerNoteMax,
      itemMax: LIMITS.tagNameMax,
    });
  }
  return input;
}

export function parseNoteUpdate(value: unknown): NoteUpdateInput {
  const obj = asRecord(value, 'body');
  rejectUnknownKeys(obj, ['title', 'body', 'pinned', 'archived', 'version'], 'body');
  const version = optInt(obj, 'version', { min: 1 });
  if (version === undefined) {
    throw new AppError('VALIDATION_ERROR', '参数 version 不合法：更新笔记必须提供版本号', {
      field: 'version',
    });
  }
  const input: NoteUpdateInput = { version };
  const title = optString(obj, 'title', { max: LIMITS.titleMax });
  if (title !== undefined) input.title = title;
  const body = optString(obj, 'body', { max: LIMITS.noteBodyMax, trim: false });
  if (body !== undefined) input.body = body;
  const pinned = optBool(obj, 'pinned');
  if (pinned !== undefined) input.pinned = pinned;
  const archived = optBool(obj, 'archived');
  if (archived !== undefined) input.archived = archived;
  return input;
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function parseTagCreate(value: unknown): TagCreateInput {
  const obj = asRecord(value, 'body');
  rejectUnknownKeys(obj, ['name', 'color'], 'body');
  const input: TagCreateInput = {
    name: reqString(obj, 'name', { min: 1, max: LIMITS.tagNameMax }),
  };
  const color = optString(obj, 'color', { max: 7 });
  if (color !== undefined) {
    if (!COLOR_RE.test(color)) {
      throw new AppError('VALIDATION_ERROR', '参数 color 不合法：必须是 #RRGGBB 格式', {
        field: 'color',
      });
    }
    input.color = color;
  }
  return input;
}

export interface TagUpdateInput {
  name?: string;
  color?: string | null;
}

export function parseTagUpdate(value: unknown): TagUpdateInput {
  const obj = asRecord(value, 'body');
  rejectUnknownKeys(obj, ['name', 'color'], 'body');
  const input: TagUpdateInput = {};
  const name = optString(obj, 'name', { max: LIMITS.tagNameMax });
  if (name !== undefined) {
    if (name.trim().length < 1) {
      throw new AppError('VALIDATION_ERROR', '参数 name 不合法：不能为空', { field: 'name' });
    }
    input.name = name.trim();
  }
  if (obj['color'] === null) {
    input.color = null;
  } else {
    const color = optString(obj, 'color', { max: 7 });
    if (color !== undefined) {
      if (!COLOR_RE.test(color)) {
        throw new AppError('VALIDATION_ERROR', '参数 color 不合法：必须是 #RRGGBB 格式', {
          field: 'color',
        });
      }
      input.color = color;
    }
  }
  return input;
}

/** PUT /notes/:id/tags 入参：{ tagIds: number[] }，元素必须为正整数，去重在服务层。 */
export function parseTagIds(value: unknown): number[] {
  const obj = asRecord(value, 'body');
  rejectUnknownKeys(obj, ['tagIds'], 'body');
  const raw = obj['tagIds'];
  if (!Array.isArray(raw)) {
    throw new AppError('VALIDATION_ERROR', '参数 tagIds 不合法：必须是数组', { field: 'tagIds' });
  }
  if (raw.length > LIMITS.tagsPerNoteMax) {
    throw new AppError('VALIDATION_ERROR', `参数 tagIds 不合法：最多 ${LIMITS.tagsPerNoteMax} 项`, {
      field: 'tagIds',
    });
  }
  return raw.map((v, i) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      throw new AppError('VALIDATION_ERROR', `参数 tagIds[${i}] 不合法：必须是正整数`, {
        field: 'tagIds',
      });
    }
    return v;
  });
}

/** 导入提交体：{ token?, document }。token 缺失不在此抛错——由令牌服务统一给 428。 */
export function parseImportApply(body: unknown): { token: string | undefined; document: unknown } {
  const obj = asRecord(body, 'body');
  rejectUnknownKeys(obj, ['token', 'document'], 'body');
  const token = obj['token'];
  if (token !== undefined && typeof token !== 'string') {
    throw new AppError('VALIDATION_ERROR', 'token 必须为字符串');
  }
  if (!('document' in obj)) {
    throw new AppError('VALIDATION_ERROR', '缺少 document 字段');
  }
  return { token: token as string | undefined, document: obj['document'] };
}

/** 恢复预览体：{ name }。 */
export function parseRestorePreview(body: unknown): { name: string } {
  const obj = asRecord(body, 'body');
  rejectUnknownKeys(obj, ['name'], 'body');
  return { name: reqString(obj, 'name', { min: 1, max: 200 }) };
}

/** 恢复提交体：{ token?, name }。 */
export function parseRestoreApply(body: unknown): { token: string | undefined; name: string } {
  const obj = asRecord(body, 'body');
  rejectUnknownKeys(obj, ['token', 'name'], 'body');
  const token = obj['token'];
  if (token !== undefined && typeof token !== 'string') {
    throw new AppError('VALIDATION_ERROR', 'token 必须为字符串');
  }
  return { token: token as string | undefined, name: reqString(obj, 'name', { min: 1, max: 200 }) };
}

/** 备份清理提交体：{ token? }（预览在独立端点、无请求体）。 */
export function parsePruneApply(body: unknown): { token: string | undefined } {
  const obj = asRecord(body, 'body');
  rejectUnknownKeys(obj, ['token'], 'body');
  const token = obj['token'];
  if (token !== undefined && typeof token !== 'string') {
    throw new AppError('VALIDATION_ERROR', 'token 必须为字符串');
  }
  return { token: token as string | undefined };
}

/** 破坏性操作确认字段：{ confirm: true }，缺失 → PREVIEW_REQUIRED（AC-F10）。 */
export function requireConfirm(value: unknown): void {
  const obj = asRecord(value, 'body');
  rejectUnknownKeys(obj, ['confirm'], 'body');
  if (obj['confirm'] !== true) {
    throw new AppError('PREVIEW_REQUIRED', '该操作需要显式确认（confirm: true）');
  }
}

/** 搜索查询参数校验：q 必填且限长；limit 夹紧到 [1, pageSizeMax]。 */
export function parseSearchQuery(query: URLSearchParams): { q: string; limit: number } {
  const q = query.get('q');
  if (q === null || q.trim().length === 0) {
    throw new AppError('VALIDATION_ERROR', '参数 q 不合法：不能为空', { field: 'q' });
  }
  if (q.length > LIMITS.searchQueryMax) {
    throw new AppError('VALIDATION_ERROR', `参数 q 不合法：长度不能超过 ${LIMITS.searchQueryMax}`, {
      field: 'q',
    });
  }
  let limit: number = LIMITS.pageSizeDefault;
  const rawLimit = query.get('limit');
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new AppError('VALIDATION_ERROR', '参数 limit 不合法：必须是正整数', { field: 'limit' });
    }
    limit = Math.min(Math.max(Number(rawLimit), 1), LIMITS.pageSizeMax);
  }
  return { q: q.trim(), limit };
}
