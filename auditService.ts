/** 审计查询服务（只读）。 */
import type { Db } from '../db/connection.js';
import { listAudit } from '../db/auditRepo.js';
import { encodeCursor, type AuditCursor } from '../shared/cursor.js';
import type { Page } from './notesService.js';

export interface AuditDto {
  id: number;
  ts: number;
  action: string;
  entityType: string;
  entityId: number | null;
  meta: Record<string, unknown> | null;
}

export class AuditService {
  constructor(private readonly db: Db) {}

  list(opts: { cursor: AuditCursor | null; limit: number }): Page<AuditDto> {
    const rows = listAudit(
      this.db,
      opts.cursor === null ? null : { ts: opts.cursor.ts, id: opts.cursor.id },
      opts.limit + 1,
    );
    const hasMore = rows.length > opts.limit;
    const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;
    const items: AuditDto[] = pageRows.map((r) => ({
      id: r.id,
      ts: r.ts,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      meta: r.meta === null ? null : (JSON.parse(r.meta) as Record<string, unknown>),
    }));
    const last = pageRows[pageRows.length - 1];
    return {
      items,
      nextCursor:
        hasMore && last !== undefined
          ? encodeCursor({ kind: 'audit', ts: last.ts, id: last.id })
          : null,
    };
  }
}
