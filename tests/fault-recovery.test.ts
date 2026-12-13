/**
 * 阶段 11 故障演练 4+5：恢复与重试 / 并发与清理。
 * - 重复恢复/导入不产生重复记录、不重复消费令牌；
 * - 双预览令牌竞态：先提交者生效，后提交者因绑定失效被 409 拒绝（令牌不被误消费）；
 * - WAL 下写事务未提交时第二连接读到旧快照；回滚后两边计数一致；
 * - 两连接顺序迁移幂等；错误路径后备份目录无临时残留，临时目录可完全清理。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, tx, type Db } from '../src/db/connection.js';
import { listAudit } from '../src/db/auditRepo.js';
import { MIGRATIONS, runMigrations, type Migration } from '../src/db/migrations.js';
import { DataService } from '../src/services/dataService.js';
import { NotesService } from '../src/services/notesService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { AppError } from '../src/shared/errors.js';
import { cleanupDir, evidence, makeFaultDir, openTempDb } from './fault-helpers.js';

let dir: string;
let db: Db;
let dbPath: string;
let backupsDir: string;
let data: DataService;
let notes: NotesService;
let clock: number;

beforeEach(() => {
  dir = makeFaultDir('recovery');
  const opened = openTempDb(dir);
  db = opened.db;
  dbPath = opened.path;
  backupsDir = join(dir, 'backups');
  clock = 1_700_000_400_000;
  data = new DataService(db, { backupsDir, tokens: new PreviewTokens(() => clock), now: () => clock });
  notes = new NotesService(db, () => (clock += 1000));
  notes.create({ title: '虚构甲', body: '正文甲', tagNames: ['甲标签'] });
  notes.create({ title: '虚构乙', body: '正文乙' });
});

afterEach(() => {
  try {
    db.close();
  } catch {
    // 忽略
  }
  cleanupDir(dir);
});

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
  throw new Error('expected throw');
}

describe('恢复与重试', () => {
  it('恢复幂等：同令牌重放 410；重新预览再恢复 → 计数/哈希与首次恢复完全一致', () => {
    const created = data.createBackup();
    const atBackup = evidence(db);
    notes.create({ title: '虚构丙', body: '备份后新增' });
    notes.softDelete(1);
    const p1 = data.previewRestore(created.name);
    const r1 = data.applyRestore(p1.token, created.name);
    expect(r1.restoredNotes).toBe(atBackup.notes);
    const afterFirst = evidence(db);
    expect(afterFirst.hash).toBe(atBackup.hash);
    // 同令牌重放 → 410，不重复执行
    expect(code(() => data.applyRestore(p1.token, created.name))).toBe('PREVIEW_EXPIRED');
    expect(evidence(db).hash).toBe(atBackup.hash);
    // 再次变更后重新预览恢复 → 结果与首次一致（全量替换语义，无累积重复）
    notes.create({ title: '虚构丁', body: '再次新增' });
    const p2 = data.previewRestore(created.name);
    data.applyRestore(p2.token, created.name);
    const afterSecond = evidence(db);
    expect(afterSecond.notes).toBe(atBackup.notes);
    expect(afterSecond.tags).toBe(atBackup.tags);
    expect(afterSecond.links).toBe(atBackup.links);
    expect(afterSecond.integrity).toBe('ok');
    expect(afterSecond.ftsRows).toBe(afterSecond.notes);
    // 每次恢复都留有安全备份（pre-restore），可供人工回滚
    const names = data.listBackups().map((b) => b.name);
    expect(names.filter((n) => n.startsWith('pre-restore-')).length).toBe(2);
    // 审计保留且记录了两次恢复（恢复不擦除审计账本）
    const audits = listAudit(db, null, 100);
    expect(audits.filter((a) => a.action === 'data.restore').length).toBe(2);
  });

  it('导入幂等：同一文档二次导入（新令牌）全部 skip，计数不变', () => {
    const doc = data.exportDocument();
    const p1 = data.previewImport(doc);
    const r1 = data.applyImport(p1.token, doc);
    expect(r1.skipped).toBe(doc.notes.length);
    const before = evidence(db);
    const p2 = data.previewImport(doc);
    const r2 = data.applyImport(p2.token, doc);
    expect(r2).toEqual({ added: 0, overwritten: 0, skipped: doc.notes.length });
    expect(evidence(db).hash).toBe(before.hash);
  });

  it('恢复产生漂移后旧预览令牌失效（409）：预览后库变化 → apply 被拒且数据不变', () => {
    const created = data.createBackup();
    const p = data.previewRestore(created.name);
    notes.create({ title: '虚构戊', body: '预览后新增，使绑定失效' });
    const before = evidence(db);
    expect(code(() => data.applyRestore(p.token, created.name))).toBe('CONFLICT');
    expect(evidence(db).hash).toBe(before.hash);
  });
});

describe('并发与清理', () => {
  it('双预览竞态：先提交的恢复生效，后提交者 409（绑定已变），最终状态恰为备份状态', () => {
    const created = data.createBackup();
    const atBackup = evidence(db);
    notes.create({ title: '虚构己', body: '竞态前新增' });
    const pa = data.previewRestore(created.name);
    const pb = data.previewRestore(created.name);
    data.applyRestore(pa.token, created.name);
    expect(code(() => data.applyRestore(pb.token, created.name))).toBe('CONFLICT');
    const ev = evidence(db);
    expect(ev.hash).toBe(atBackup.hash);
    expect(ev.notes).toBe(atBackup.notes);
  });

  it('WAL 并发读：写事务未提交时第二连接读到旧快照；回滚后两边一致', () => {
    const before = evidence(db);
    const other = openDatabase({ path: dbPath });
    let seenByOther = -1;
    try {
      tx(db, () => {
        db.prepare(
          'INSERT INTO notes(title, body, pinned, archived, version, created_at, updated_at) VALUES (?, ?, 0, 0, 1, ?, ?)',
        ).run('虚构未提交', '不应被第二连接看到', clock, clock);
        seenByOther = (other.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number }).c;
        throw new Error('注入回滚');
      });
    } catch {
      // 预期注入异常
    }
    // 事务未提交期间，第二连接读到的是旧快照（WAL 隔离）
    expect(seenByOther).toBe(before.notes);
    const otherCount = other.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number };
    expect(otherCount.c).toBe(before.notes);
    expect(evidence(db).hash).toBe(before.hash);
    other.close();
  });

  it('第二连接重复运行迁移 → 零待应用（幂等），版本与计数不变', () => {
    const before = evidence(db);
    const other = openDatabase({ path: dbPath });
    const res = runMigrations(other, { dbPath });
    expect(res.applied).toEqual([]);
    expect(res.currentVersion).toBe(1);
    other.close();
    expect(evidence(db).hash).toBe(before.hash);
  });

  it('第二连接抢先完成 v2 后，第一连接再运行 → 识别已应用、不重复执行', () => {
    const v2: Migration = {
      version: 2,
      name: 'conc-flag',
      sql: 'CREATE TABLE conc_flags (id INTEGER PRIMARY KEY);',
    };
    const other = openDatabase({ path: dbPath });
    const r1 = runMigrations(other, { dbPath }, [...MIGRATIONS, v2]);
    expect(r1.applied).toEqual([2]);
    other.close();
    const r2 = runMigrations(db, { dbPath }, [...MIGRATIONS, v2]);
    expect(r2.applied).toEqual([]);
    expect(r2.currentVersion).toBe(2);
    const ev = evidence(db);
    expect(ev.version).toBe(2);
    expect(ev.integrity).toBe('ok');
  });

  it('错误路径后备份目录无临时残留（.tmp-/.read- 均为 0）', () => {
    const created = data.createBackup();
    // 制造两次失败：不存在的备份名、漂移令牌
    expect(code(() => data.previewRestore('backup-20990101-000000-abcd-v1.db'))).toBe('NOT_FOUND');
    const p = data.previewRestore(created.name);
    notes.create({ title: '虚构庚', body: '制造漂移' });
    expect(code(() => data.applyRestore(p.token, created.name))).toBe('CONFLICT');
    const leftovers = readdirSync(backupsDir).filter((f) => f.startsWith('.tmp-') || f.startsWith('.read-'));
    expect(leftovers).toEqual([]);
    expect(existsSync(backupsDir)).toBe(true);
  });
});
