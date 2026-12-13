/**
 * 手写参数校验器（架构 D3：零运行时依赖）。
 * 原则：默认拒绝——未知字段、类型不符、超限一律抛 VALIDATION_ERROR，
 * 未经校验的数据不得进入业务层。
 */
import { AppError } from './errors.js';

export type UnknownRecord = Record<string, unknown>;

function fail(field: string, reason: string): never {
  throw new AppError('VALIDATION_ERROR', `参数 ${field} 不合法：${reason}`, { field, reason });
}

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 断言对象没有未知字段。 */
export function rejectUnknownKeys(obj: UnknownRecord, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(`${where}.${key}`, '未知字段');
    }
  }
}

export function reqString(
  obj: UnknownRecord,
  key: string,
  opts: { min?: number; max: number; trim?: boolean },
): string {
  const value = obj[key];
  if (typeof value !== 'string') fail(key, '必须是字符串');
  const out = opts.trim === false ? value : value.trim();
  const min = opts.min ?? 0;
  if (out.length < min) fail(key, `长度不能少于 ${min}`);
  if (out.length > opts.max) fail(key, `长度不能超过 ${opts.max}`);
  return out;
}

export function optString(
  obj: UnknownRecord,
  key: string,
  opts: { max: number; trim?: boolean },
): string | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  return reqString(obj, key, opts);
}

export function reqInt(
  obj: UnknownRecord,
  key: string,
  opts: { min?: number; max?: number },
): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) fail(key, '必须是整数');
  if (opts.min !== undefined && value < opts.min) fail(key, `不能小于 ${opts.min}`);
  if (opts.max !== undefined && value > opts.max) fail(key, `不能大于 ${opts.max}`);
  return value;
}

export function optInt(
  obj: UnknownRecord,
  key: string,
  opts: { min?: number; max?: number },
): number | undefined {
  if (obj[key] === undefined || obj[key] === null) return undefined;
  return reqInt(obj, key, opts);
}

export function optBool(obj: UnknownRecord, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') fail(key, '必须是布尔值');
  return value;
}

/** 校验正整数 id（路径参数用）。 */
export function parseIdParam(raw: string, name = 'id'): number {
  if (!/^[1-9]\d*$/.test(raw)) fail(name, '必须是正整数');
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) fail(name, '超出范围');
  return n;
}

/** 校验字符串数组（元素逐个校验长度与类型）。 */
export function reqStringArray(
  obj: UnknownRecord,
  key: string,
  opts: { maxItems: number; itemMax: number },
): string[] {
  const value = obj[key];
  if (!Array.isArray(value)) fail(key, '必须是数组');
  if (value.length > opts.maxItems) fail(key, `最多 ${opts.maxItems} 项`);
  return value.map((item, i) => {
    if (typeof item !== 'string') fail(`${key}[${i}]`, '必须是字符串');
    const trimmed = item.trim();
    if (trimmed.length > opts.itemMax) fail(`${key}[${i}]`, `长度不能超过 ${opts.itemMax}`);
    return trimmed;
  });
}
