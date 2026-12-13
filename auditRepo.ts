/**
 * 审计仓储。只记元数据（docs/03 §3.6）：action、实体、计数类 meta；
 * 禁止写入标题/正文/标签名原文——由服务层的 meta 白名单保证，本层再做长度兜底。
 */
import type { Db } from './connection.js';

export type AuditAction =
  | 'note.create'
  | 'note.update'
  | 'note.soft_delete'
  | 'note.restore'
  | 'note.purge'
  | 'tag.create'
  | 'tag.update'
  | 'tag.delete'
  | 'data.export'
  | 'data.import'
  | 'data.backup'
  | 'data.restore'
  | 'data.backup-prune';

export interface AuditRow {
  id: number;
  ts: number;
  action: string;
  entity_type: string;
  entity_id: number | null;
  meta: string | null;
}

export function insertAudit(
  db: Db,
  input: {
    action: AuditAction;
    entityType: 'note' | 'tag' | 'data';
    entityId?: number;
    meta?: Record<string, number | string>;
    now: number;
  },
): void {
  const metaJson = input.meta === undefined ? null : JSON.stringify(input.meta);
  db.prepare('INSERT INTO audit_log(ts, action, entity_type, entity_id, meta) VALUES (?, ?, ?, ?, ?)').run(
    input.now,
    input.action,
    input.entityType,
    input.entityId ?? null,
    metaJson,
  );
}

export function listAudit(
  db: Db,
  cursor: { ts: number; id: number } | null,
  limit: number,
): AuditRow[] {
  const args: unknown[] = [];
  let sql = 'SELECT id, ts, action, entity_type, entity_id, meta FROM audit_log';
  if (cursor !== null) {
    sql += ' WHERE (ts < ? OR (ts = ? AND id < ?))';
    args.push(cursor.ts, cursor.ts, cursor.id);
  }
  sql += ' ORDER BY ts DESC, id DESC LIMIT ?';
  args.push(limit);
  return db.prepare(sql).all(...(args as never[])) as unknown as AuditRow[];
}
