/**
 * 确定性 JSON 序列化 + SHA-256（导入/恢复两阶段协议的内容摘要绑定）。
 * 对象键递归排序，数组保序；同一逻辑内容在任何键序下得到同一摘要，
 * 使「预览后内容变化」可被可靠检出（docs/03 D6）。
 */
import { createHash } from 'node:crypto';

export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`);
    return `{${parts.join(',')}}`;
  }
  // undefined/function/symbol 不应出现在数据文档中；序列化为空占位以保持确定性
  return 'null';
}

export function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

export function contentHashOf(value: unknown): string {
  return sha256Hex(canonicalStringify(value));
}
