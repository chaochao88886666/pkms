import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { readSnapshot } from '../src/db/dataRepo.js';
import { listAudit } from '../src/db/auditRepo.js';
import { DataService, type BackupInfo, type ImportSummary } from '../src/services/dataService.js';
import { buildExportDocument, parseExportDocument, type ExportDocument } from '../src/services/dataFormat.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { NotesService } from '../src/services/notesService.js';
import { SearchService } from '../src/services/searchService.js';
import { TagsService } from '../src/services/tagsService.js';
import { AuditService } from '../src/services/auditService.js';
import { buildRouter } from '../src/api/routes.js';
import { createHttpApp } from '../src/server/http.js';
import { AppError } from '../src/shared/errors.js';
import { contentHashOf } from '../src/shared/canonical.js';

let dir: string;
let db: Db;
let data: DataService;
let notes: NotesService;
let clock: number;
let tokens: PreviewTokens;

function makeService(dbPath: string): { service: DataService; database: Db } {
  const database = openDatabase({ path: dbPath });
  runMigrations(database, { dbPath });
  const service = new DataService(database, {
    backupsDir: join(dir, 'backups'),
    tokens,
    now: () => clock,
  });
  return { service, database };
}

beforeEach(() => {
  dir = makeTempDir('pkms-data-');
  clock = 1_700_000_000_000;
  tokens = new PreviewTokens(() => clock, 600_000);
  const made = makeService(join(dir, 'main.db'));
  db = made.database;
  data = made.service;
  notes = new NotesService(db, () => (clock += 1000));
});

afterEach(() => {
  db.close();
});

function seedContent(): void {
  notes.create({ title: '虚构笔记甲', body: '包含全文检索目标词的内容甲。', tagNames: ['甲标签'] });
  const b = notes.create({ title: '虚构笔记乙', body: '内容乙', tagNames: ['甲标签', '乙标签'] });
  notes.softDelete(b.id);
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as AppError).code;
  }
  throw new Error('应抛 AppError');
}

describe('导出→导入往返', () => {
  it('导出文档经校验后导入空库：笔记/标签/关联/回收站状态完整还原', () => {
    seedContent();
    const doc = parseExportDocument(JSON.parse(JSON.stringify(data.exportDocument())));
    const { service: target, database: targetDb } = makeService(join(dir, 'target.db'));
    try {
      const preview = target.previewImport(doc);
      expect(preview.summary).toMatchObject({ add: 2, overwrite: 0, skip: 0, tagsAdd: 2 });
      const result = target.applyImport(preview.token, doc);
      expect(result).toEqual({ added: 2, overwritten: 0, skipped: 0 });
      const snap = readSnapshot(targetDb);
      expect(snap.notes.length).toBe(2);
      expect(snap.notes.filter((n) => n.deletedAt !== null).length).toBe(1);
      expect(snap.notes[0]?.tagIds.length).toBe(1);
      const found = new SearchService(targetDb).search({ q: '全文检索', limit: 10, ftsCursor: null, listCursor: null });
      expect(found.items.length).toBe(1);
    } finally {
      targetDb.close();
    }
  });

  it('同库导入相同文档 → 全部跳过，内容不变', () => {
    seedContent();
    const doc = parseExportDocument(JSON.parse(JSON.stringify(data.exportDocument())));
    const preview = data.previewImport(doc);
    expect(preview.summary).toMatchObject({ add: 0, overwrite: 0, skip: 2 });
    expect(data.applyImport(preview.token, doc)).toEqual({ added: 0, overwritten: 0, skipped: 2 });
  });

  it('内容不同的同 id 笔记 → 覆盖且 version+1', () => {
    seedContent();
    const doc = data.exportDocument();
    const rebuilt = buildExportDocument(
      {
        tags: doc.tags,
        notes: doc.notes.map((n) => (n.title === '虚构笔记甲' ? { ...n, body: '被修改的正文' } : n)),
      },
      clock,
    );
    const preview = data.previewImport(rebuilt);
    expect(preview.summary).toMatchObject({ add: 0, overwrite: 1, skip: 1 });
    data.applyImport(preview.token, rebuilt);
    const snap = readSnapshot(db);
    const target = snap.notes.find((n) => n.title === '虚构笔记甲');
    expect(target?.body).toBe('被修改的正文');
    expect(target?.version).toBe(2);
  });
});

describe('两阶段协议在导入上的执行', () => {
  it('预览零副作用：数据与审计均不变化', () => {
    seedContent();
    const before = readSnapshot(db);
    const auditBefore = listAudit(db, null, 100).length;
    const doc = data.exportDocument();
    data.previewImport(doc);
    expect(readSnapshot(db)).toEqual(before);
    expect(listAudit(db, null, 100).length).toBe(auditBefore);
  });

  it('无令牌 → 428；伪造令牌 → 410；重放 → 410；过期 → 410', () => {
    seedContent();
    const doc = data.exportDocument();
    expect(code(() => data.applyImport(undefined, doc))).toBe('PREVIEW_REQUIRED');
    expect(code(() => data.applyImport('forged-token', doc))).toBe('PREVIEW_EXPIRED');
    const preview = data.previewImport(doc);
    data.applyImport(preview.token, doc);
    expect(code(() => data.applyImport(preview.token, doc))).toBe('PREVIEW_EXPIRED');
    const preview2 = data.previewImport(doc);
    clock += 600_001;
    expect(code(() => data.applyImport(preview2.token, doc))).toBe('PREVIEW_EXPIRED');
  });

  it('预览后内容变化（合法重算校验和的新文档）→ 409 且零写入', () => {
    seedContent();
    const doc = data.exportDocument();
    const preview = data.previewImport(doc);
    const tampered = buildExportDocument(
      { tags: doc.tags, notes: doc.notes.map((n) => ({ ...n, body: `${n.body}改` })) },
      clock,
    );
    const before = readSnapshot(db);
    expect(code(() => data.applyImport(preview.token, tampered))).toBe('CONFLICT');
    expect(readSnapshot(db)).toEqual(before);
  });

  it('预览后库状态变化（计划漂移）→ 409 防 TOCTOU', () => {
    seedContent();
    const doc = data.exportDocument();
    // 构造一个含新笔记的文档并预览
    const withNew = buildExportDocument(
      {
        tags: doc.tags,
        notes: [
          ...doc.notes,
          {
            id: 999,
            title: '计划外笔记',
            body: 'x',
            pinned: false,
            archived: false,
            version: 1,
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
            tagIds: [],
          },
        ],
      },
      clock,
    );
    const preview = data.previewImport(withNew);
    expect(preview.summary.add).toBe(1);
    // 预览后先手动插入同 id 笔记 → 计划从 add 变为 overwrite/skip
    db.prepare("INSERT INTO notes(id, title, body, created_at, updated_at) VALUES (999, '抢先插入', 'y', 1, 1)").run();
    expect(code(() => data.applyImport(preview.token, withNew))).toBe('CONFLICT');
  });
});

describe('导出文档校验（parseExportDocument）', () => {
  function baseDoc(): ExportDocument {
    seedContent();
    return data.exportDocument();
  }
  function asJson(doc: unknown): unknown {
    return JSON.parse(JSON.stringify(doc));
  }

  it('格式/版本错误被拒', () => {
    const doc = baseDoc();
    expect(code(() => parseExportDocument(asJson({ ...doc, format: 'other' })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(asJson({ ...doc, version: 2 })))).toBe('VALIDATION_ERROR');
  });

  it('checksum 篡改被拒', () => {
    const doc = baseDoc();
    const tampered = asJson({ ...doc, notes: doc.notes.map((n) => ({ ...n, body: '篡改' })) });
    expect(code(() => parseExportDocument(tampered))).toBe('VALIDATION_ERROR');
  });

  it('重复笔记 id / 重复标签名 / 悬空标签引用 / counts 不符被拒', () => {
    const doc = baseDoc();
    const dupNote = buildExportDocument({ tags: doc.tags, notes: [...doc.notes, doc.notes[0] as never] }, clock);
    expect(code(() => parseExportDocument(asJson(dupNote)))).toBe('VALIDATION_ERROR');
    const dangling = buildExportDocument(
      { tags: doc.tags, notes: doc.notes.map((n) => ({ ...n, tagIds: [424242] })) },
      clock,
    );
    expect(code(() => parseExportDocument(asJson(dangling)))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(asJson({ ...doc, counts: { notes: 99, tags: 0 } })))).toBe('VALIDATION_ERROR');
    expect(code(() => parseExportDocument(asJson({ ...doc, extra: 1 })))).toBe('VALIDATION_ERROR');
  });

  it('标题超长被拒；条目超上限被拒', () => {
    const doc = baseDoc();
    const longTitle = buildExportDocument(
      { tags: doc.tags, notes: doc.notes.map((n) => ({ ...n, title: 'x'.repeat(201) })) },
      clock,
    );
    expect(code(() => parseExportDocument(asJson(longTitle)))).toBe('VALIDATION_ERROR');
    // 条数阈值随阶段 16 F-03 决策 C 更新（原 5001 篇触发旧上限 5000；新上限 20000，用 20001 篇验证超限拒绝，见 docs/16）
    const manyNotes = Array.from({ length: 20001 }, (_, i) => ({
      id: i + 1,
      title: `t${i}`,
      body: '',
      pinned: false,
      archived: false,
      version: 1,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
      tagIds: [] as number[],
    }));
    const big = buildExportDocument({ tags: [], notes: manyNotes }, clock);
    expect(code(() => parseExportDocument(asJson(big)))).toBe('VALIDATION_ERROR');
  });
});

describe('备份与恢复', () => {
  it('创建备份：文件落盘、哈希可验、清单可见、审计有记录', () => {
    seedContent();
    const created = data.createBackup();
    expect(created.name).toMatch(/^backup-.*-v1\.db$/);
    expect(existsSync(join(dir, 'backups', created.name))).toBe(true);
    const bytes = readFileSync(join(dir, 'backups', created.name));
    expect(bytes.length).toBe(created.sizeBytes);
    expect(data.listBackups().map((b) => b.name)).toContain(created.name);
    expect(listAudit(db, null, 100).some((a) => a.action === 'data.backup')).toBe(true);
    // 备份文件可独立打开且数据一致
    const { database: roDb } = makeService(join(dir, 'backups', created.name));
    expect(readSnapshot(roDb).notes.length).toBe(2);
    roDb.close();
  });

  it('恢复：回到备份时状态，恢复前安全备份生成，审计留痕', () => {
    seedContent();
    const backup = data.createBackup();
    // 备份后修改当前库
    notes.create({ title: '备份后新增', body: '不应在恢复后出现' });
    expect(readSnapshot(db).notes.length).toBe(3);
    const preview = data.previewRestore(backup.name);
    expect(preview.summary.backup.notes).toBe(2);
    expect(preview.summary.current.notes).toBe(3);
    const result = data.applyRestore(preview.token, backup.name);
    expect(result.restoredNotes).toBe(2);
    expect(result.safetyBackup).toMatch(/^pre-restore-.*\.db$/);
    const snap = readSnapshot(db);
    expect(snap.notes.length).toBe(2);
    expect(snap.notes.some((n) => n.title === '备份后新增')).toBe(false);
    expect(data.listBackups().map((b) => b.name)).toContain(result.safetyBackup);
    expect(listAudit(db, null, 100).some((a) => a.action === 'data.restore')).toBe(true);
  });

  it('恢复预览后备份文件被篡改 → 提交被拒（409），当前数据不变', () => {
    seedContent();
    const backup = data.createBackup();
    const preview = data.previewRestore(backup.name);
    writeFileSync(join(dir, 'backups', backup.name), Buffer.concat([readFileSync(join(dir, 'backups', backup.name)), Buffer.from('tamper')]));
    const before = readSnapshot(db);
    expect(code(() => data.applyRestore(preview.token, backup.name))).toBe('CONFLICT');
    expect(readSnapshot(db)).toEqual(before);
  });

  it('恢复目标不存在 → 404；路径穿越名 → 400', () => {
    expect(code(() => data.previewRestore('backup-20990101-000000-v1.db'))).toBe('NOT_FOUND');
    expect(code(() => data.previewRestore('../main.db'))).toBe('VALIDATION_ERROR');
    expect(code(() => data.previewRestore('backup-../../main.db'))).toBe('VALIDATION_ERROR');
  });

  it('损坏的备份文件在预览阶段被拒（400）', () => {
    mkdirSync(join(dir, 'backups'), { recursive: true });
    writeFileSync(join(dir, 'backups', 'backup-20990101-000000-v1.db'), 'this is not sqlite');
    expect(code(() => data.previewRestore('backup-20990101-000000-v1.db'))).toBe('VALIDATION_ERROR');
  });

  it('恢复执行失败时事务回滚：当前数据完好（备份内引用损坏场景）', () => {
    seedContent();
    const backup = data.createBackup();
    // 直接篡改备份库：删掉被引用的标签行，制造恢复时的外键失败
    const backupPath = join(dir, 'backups', backup.name);
    const vandal = openDatabase({ path: backupPath });
    vandal.exec('PRAGMA foreign_keys = OFF');
    vandal.prepare('DELETE FROM tags WHERE id = (SELECT tag_id FROM note_tags LIMIT 1)').run();
    vandal.close();
    const preview = data.previewRestore(backup.name);
    const before = readSnapshot(db);
    expect(() => data.applyRestore(preview.token, backup.name)).toThrow();
    expect(readSnapshot(db)).toEqual(before);
    // 安全备份仍在，可人工恢复
    expect(data.listBackups().some((b) => b.name.startsWith('pre-restore-'))).toBe(true);
  });

  it('跨 schema 版本备份在预览阶段被拒', () => {
    seedContent();
    const backup = data.createBackup();
    const backupPath = join(dir, 'backups', backup.name);
    const vandal = openDatabase({ path: backupPath });
    vandal
      .prepare("INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (99, 'future', 'x', 1)")
      .run();
    vandal.close();
    expect(code(() => data.previewRestore(backup.name))).toBe('VALIDATION_ERROR');
  });

  it('导入令牌不能用于恢复（操作类型绑定）', () => {
    seedContent();
    const backup = data.createBackup();
    const doc = data.exportDocument();
    const importPreview = data.previewImport(doc);
    expect(code(() => data.applyRestore(importPreview.token, backup.name))).toBe('PREVIEW_EXPIRED');
  });

  it('恢复绑定当前库状态：预览后当前库变化 → 409', () => {
    seedContent();
    const backup = data.createBackup();
    const preview = data.previewRestore(backup.name);
    notes.create({ title: '预览后新增', body: 'x' });
    expect(code(() => data.applyRestore(preview.token, backup.name))).toBe('CONFLICT');
  });

  it('HTTP 端到端：导出→预览→提交全流程与安全门（无 CSRF 头 403、无令牌 428）', async () => {
    seedContent();
    const router = buildRouter({
      notes,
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
      const exportRes = await fetch(`${base}/api/v1/export`, { method: 'POST', headers, body: '{}' });
      expect(exportRes.status).toBe(200);
      const docJson = (await exportRes.json()) as ExportDocument;
      expect(JSON.stringify(docJson)).not.toContain(dir); // 响应不泄露服务端绝对路径

      const noCsrf = await fetch(`${base}/api/v1/import/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(docJson),
      });
      expect(noCsrf.status).toBe(403);

      const previewRes = await fetch(`${base}/api/v1/import/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify(docJson),
      });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as { token: string; summary: ImportSummary };
      expect(preview.summary.skip).toBe(2);

      const noToken = await fetch(`${base}/api/v1/import/apply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ document: docJson }),
      });
      expect(noToken.status).toBe(428);

      const applyRes = await fetch(`${base}/api/v1/import/apply`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ token: preview.token, document: docJson }),
      });
      expect(applyRes.status).toBe(200);

      const backupRes = await fetch(`${base}/api/v1/backup`, { method: 'POST', headers, body: '{}' });
      expect(backupRes.status).toBe(201);
      const listRes = await fetch(`${base}/api/v1/backups`);
      const list = (await listRes.json()) as BackupInfo[];
      expect(list.length).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('摘要绑定细节：导出文档的内容摘要对键序不敏感', () => {
    seedContent();
    const doc = data.exportDocument();
    // 同内容、不同键序的文档对象：解析与校验和验证结果一致
    const reordered = {
      notes: doc.notes,
      tags: doc.tags,
      checksum: doc.checksum,
      counts: doc.counts,
      exportedAt: doc.exportedAt,
      version: doc.version,
      format: doc.format,
    };
    expect(parseExportDocument(reordered).checksum).toBe(doc.checksum);
    expect(contentHashOf({ a: 1, b: 2 })).toBe(contentHashOf({ b: 2, a: 1 }));
  });
});
