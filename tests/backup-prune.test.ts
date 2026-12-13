/**
 * 阶段 13 备份保留策略：两阶段清理（预览→确认→执行）的服务级与 HTTP 级测试。
 * 全部虚构备份（手工落盘的同名文件 + 真实 createBackup 产物）；断言以目录清单、
 * 文件存在性与审计记录为准。红线验证：无令牌/过期/重放/预览后漂移一律不删任何文件；
 * pre-migration 备份永不纳入清理。
 */
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { listAudit } from '../src/db/auditRepo.js';
import { BACKUP_RETENTION, DataService } from '../src/services/dataService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { NotesService } from '../src/services/notesService.js';
import { TagsService } from '../src/services/tagsService.js';
import { SearchService } from '../src/services/searchService.js';
import { AuditService } from '../src/services/auditService.js';
import { buildRouter } from '../src/api/routes.js';
import { createHttpApp } from '../src/server/http.js';
import { AppError } from '../src/shared/errors.js';

let dir: string;
let backupsDir: string;
let db: Db;
let data: DataService;
let clock: number;
let tokens: PreviewTokens;

const BASE_MTIME = 1_700_000_000_000;

beforeEach(() => {
  dir = makeTempDir('pkms-prune-');
  backupsDir = join(dir, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  clock = BASE_MTIME;
  tokens = new PreviewTokens(() => clock, 600_000);
  db = openDatabase({ path: join(dir, 'main.db') });
  runMigrations(db, { dbPath: join(dir, 'main.db') });
  data = new DataService(db, { backupsDir, tokens, now: () => clock });
});

afterEach(() => {
  db.close();
});

/** 落盘一份虚构备份并设定确定 mtime（序号越大越新）。 */
function plantBackup(name: string, seq: number, size = 100): void {
  const p = join(backupsDir, name);
  writeFileSync(p, Buffer.alloc(size, 1));
  const t = new Date(BASE_MTIME + seq * 60_000);
  utimesSync(p, t, t);
}

function plantSet(kind: 'backup' | 'pre-restore' | 'pre-migration', count: number): string[] {
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    const name = `${kind}-20231114-2213${String(i).padStart(2, '0')}-${(0xa000 + i).toString(16)}-v1.db`;
    plantBackup(name, i);
    names.push(name);
  }
  return names; // 返回顺序由旧到新
}

function listing(): string[] {
  return readdirSync(backupsDir).sort();
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as AppError).code;
  }
  throw new Error('应抛 AppError');
}

describe('保留计划计算', () => {
  it('未超限：delete 为空、keep 为全部受管备份', () => {
    plantSet('backup', 3);
    const { plan } = data.previewPruneBackups();
    expect(plan.delete).toEqual([]);
    expect(plan.keep).toHaveLength(3);
    expect(plan.freedBytes).toBe(0);
    expect(plan.unmanaged).toBe(0);
  });

  it('手动备份超限：恰删最旧的超限部分，保留最近 10 份', () => {
    const names = plantSet('backup', BACKUP_RETENTION.backup + 2);
    const { plan } = data.previewPruneBackups();
    expect(plan.delete.map((b) => b.name)).toEqual([names[1], names[0]]); // 降序清单中最旧两份
    expect(plan.keep).toHaveLength(BACKUP_RETENTION.backup);
    expect(plan.freedBytes).toBe(200);
  });

  it('pre-restore 独立计数：超限 5 份只删其最旧者，不影响手动备份', () => {
    const pre = plantSet('pre-restore', BACKUP_RETENTION['pre-restore'] + 1);
    plantSet('backup', 2);
    const { plan } = data.previewPruneBackups();
    expect(plan.delete.map((b) => b.name)).toEqual([pre[0]]);
    expect(plan.keep).toHaveLength(BACKUP_RETENTION['pre-restore'] + 2);
  });

  it('pre-migration 永不纳入清理：计入 unmanaged，数量再多也不删', () => {
    plantSet('pre-migration', 6);
    const { plan } = data.previewPruneBackups();
    expect(plan.unmanaged).toBe(6);
    expect(plan.delete).toEqual([]);
    expect(plan.keep).toEqual([]);
  });
});

describe('两阶段执行与防误删', () => {
  it('预览零副作用：预览后目录清单不变', () => {
    plantSet('backup', BACKUP_RETENTION.backup + 1);
    const before = listing();
    data.previewPruneBackups();
    expect(listing()).toEqual(before);
  });

  it('确认执行：只删计划内文件，保留其余，并记审计', () => {
    const names = plantSet('backup', BACKUP_RETENTION.backup + 2);
    const preview = data.previewPruneBackups();
    const result = data.applyPruneBackups(preview.token);
    expect(result.deleted).toEqual([names[1], names[0]]);
    expect(result.freedBytes).toBe(200);
    for (const n of result.deleted) expect(existsSync(join(backupsDir, n))).toBe(false);
    expect(listing()).toHaveLength(BACKUP_RETENTION.backup);
    const audits = listAudit(db, null, 100).filter((a) => a.action === 'data.backup-prune');
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0]?.meta)).toContain(names[0]);
  });

  it('无令牌 → PREVIEW_REQUIRED，不删任何文件', () => {
    plantSet('backup', BACKUP_RETENTION.backup + 1);
    const before = listing();
    expect(code(() => data.applyPruneBackups(undefined))).toBe('PREVIEW_REQUIRED');
    expect(listing()).toEqual(before);
  });

  it('令牌过期 → PREVIEW_EXPIRED，不删任何文件', () => {
    plantSet('backup', BACKUP_RETENTION.backup + 1);
    const preview = data.previewPruneBackups();
    clock += 600_001;
    const before = listing();
    expect(code(() => data.applyPruneBackups(preview.token))).toBe('PREVIEW_EXPIRED');
    expect(listing()).toEqual(before);
  });

  it('令牌重放 → 第二次 PREVIEW_EXPIRED', () => {
    plantSet('backup', BACKUP_RETENTION.backup + 1);
    const preview = data.previewPruneBackups();
    data.applyPruneBackups(preview.token);
    expect(code(() => data.applyPruneBackups(preview.token))).toBe('PREVIEW_EXPIRED');
  });

  it('其他操作的令牌不能用于清理（操作类型绑定）', () => {
    plantSet('backup', BACKUP_RETENTION.backup + 1);
    const backup = data.createBackup();
    const restorePreview = data.previewRestore(backup.name);
    expect(code(() => data.applyPruneBackups(restorePreview.token))).toBe('PREVIEW_EXPIRED');
  });

  it('预览后新增备份 → 409 且不删任何文件（防 TOCTOU）', () => {
    plantSet('backup', BACKUP_RETENTION.backup + 1);
    const preview = data.previewPruneBackups();
    plantBackup('backup-20231114-221400-ffff-v1.db', 99);
    const before = listing();
    expect(code(() => data.applyPruneBackups(preview.token))).toBe('CONFLICT');
    expect(listing()).toEqual(before);
  });

  it('预览后有备份被外部删除 → 409 且其余文件不被误删', () => {
    const names = plantSet('backup', BACKUP_RETENTION.backup + 2);
    const preview = data.previewPruneBackups();
    rmSync(join(backupsDir, names[5] as string)); // 删掉一份「将保留」的备份
    expect(code(() => data.applyPruneBackups(preview.token))).toBe('CONFLICT');
    // 计划删除的两份仍在（整批拒绝，零删除）
    expect(existsSync(join(backupsDir, names[0] as string))).toBe(true);
    expect(existsSync(join(backupsDir, names[1] as string))).toBe(true);
  });

  it('真实 createBackup 产物同样受策略管理（混合虚构与真实产物）', () => {
    plantSet('backup', BACKUP_RETENTION.backup);
    const created = data.createBackup();
    const { plan } = data.previewPruneBackups();
    expect(plan.delete).toHaveLength(1);
    expect(plan.keep.map((b) => b.name)).toContain(created.name);
  });
});

describe('HTTP 端到端', () => {
  it('prune/preview → apply 全流程；无令牌 apply 返回 428', async () => {
    plantSet('backup', BACKUP_RETENTION.backup + 1);
    const router = buildRouter({
      notes: new NotesService(db),
      tags: new TagsService(db),
      search: new SearchService(db),
      audit: new AuditService(db),
      data,
      health: () => ({ status: 'ok' }),
    });
    const server = createHttpApp({ router, webDir: dir });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('无端口');
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { 'content-type': 'application/json', 'x-pkms-request': '1' };
    try {
      const noToken = await fetch(`${base}/api/v1/backups/prune/apply`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      expect(noToken.status).toBe(428);

      const previewRes = await fetch(`${base}/api/v1/backups/prune/preview`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as { token: string; plan: { delete: { name: string }[] } };
      expect(preview.plan.delete).toHaveLength(1);

      const applyRes = await fetch(`${base}/api/v1/backups/prune/apply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ token: preview.token }),
      });
      expect(applyRes.status).toBe(200);
      const applied = (await applyRes.json()) as { deleted: string[] };
      expect(applied.deleted).toEqual(preview.plan.delete.map((b) => b.name));
      expect(listing()).toHaveLength(BACKUP_RETENTION.backup);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
