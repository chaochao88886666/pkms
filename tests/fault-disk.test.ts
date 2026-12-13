/**
 * 阶段 11 故障演练 1：磁盘写入失败 / 空间耗尽（受控注入，禁止真实填满磁盘）。
 * 注入手段：
 *  - SQLITE_FULL：对临时库设置 PRAGMA max_page_count 配额（真实驱动级“磁盘满”错误）；
 *  - fs 写入失败：备份目录改为只读 / 被普通文件占用（真实 fs 错误）。
 * 全部数据库位于每次新建的临时目录，路径经 fault-helpers 断言。
 */
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tx, type Db } from '../src/db/connection.js';
import { DataService } from '../src/services/dataService.js';
import { exportContentOf, parseExportDocument, type ExportDocument } from '../src/services/dataFormat.js';
import { contentHashOf } from '../src/shared/canonical.js';
import { NotesService } from '../src/services/notesService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { AppError, toAppError } from '../src/shared/errors.js';
import { assertTempPath, cleanupDir, evidence, fileSha256, makeFaultDir, openTempDb } from './fault-helpers.js';

let dir: string;
let db: Db;
let backupsDir: string;
let data: DataService;
let notes: NotesService;
let clock: number;

beforeEach(() => {
  dir = makeFaultDir('disk');
  const opened = openTempDb(dir);
  db = opened.db;
  backupsDir = join(dir, 'backups');
  clock = 1_700_000_100_000;
  data = new DataService(db, { backupsDir, tokens: new PreviewTokens(() => clock), now: () => clock });
  notes = new NotesService(db, () => (clock += 1000));
  notes.create({ title: '虚构甲', body: '正文甲', tagNames: ['甲标签'] });
});

afterEach(() => {
  try {
    db.close();
  } catch {
    // 已关闭时忽略
  }
  cleanupDir(dir);
});

function leftovers(): string[] {
  if (!existsSync(backupsDir)) return [];
  return readdirSync(backupsDir).filter((f) => f.startsWith('.tmp-') || f.startsWith('.read-'));
}

describe('磁盘满（SQLITE_FULL 配额注入）', () => {
  it('写入被拒后事务一致：无半写、快照哈希不变、解除配额后可重试成功', () => {
    const before = evidence(db);
    const pages = db.prepare('PRAGMA page_count').get() as { page_count: number };
    db.exec(`PRAGMA max_page_count = ${pages.page_count}`);
    let thrown: unknown;
    try {
      // 大正文必然需要新页 → 真实 SQLITE_FULL
      notes.create({ title: '虚构乙', body: '满'.repeat(60_000) });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('full');
    const after = evidence(db);
    expect(after.hash).toBe(before.hash);
    expect(after.notes).toBe(before.notes);
    expect(after.integrity).toBe('ok');
    expect(after.fkViolations).toBe(0);
    expect(after.ftsIntegrity).toBe('ok');
    // 故障修复（解除配额）后按原操作重试成功
    db.exec('PRAGMA max_page_count = 1073741823');
    notes.create({ title: '虚构乙', body: '满'.repeat(60_000) });
    expect(evidence(db).notes).toBe(before.notes + 1);
  });

  it('导入 apply 中途磁盘满 → 整事务回滚，令牌已消费不可重放，重新预览后成功且不重复', () => {
    // 构造导入文档：在当前快照基础上追加一篇大正文新笔记（apply 时必然需要新页）
    const doc = data.exportDocument();
    const raw = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    const rawNotes = raw['notes'] as Record<string, unknown>[];
    const template = rawNotes[0] as Record<string, unknown>;
    rawNotes.push({
      ...template,
      id: 999,
      title: '虚构导入大篇',
      body: '导'.repeat(60_000),
      tagIds: [],
    });
    raw['counts'] = { notes: rawNotes.length, tags: (raw['tags'] as unknown[]).length };
    raw['checksum'] = contentHashOf(exportContentOf(raw as unknown as ExportDocument));
    const parsed = parseExportDocument(raw);
    const before = evidence(db);
    const preview = data.previewImport(parsed);
    const pages = db.prepare('PRAGMA page_count').get() as { page_count: number };
    db.exec(`PRAGMA max_page_count = ${pages.page_count}`);
    expect(() => data.applyImport(preview.token, parsed)).toThrow();
    // 回滚证据：快照与导入前逐字段一致
    expect(evidence(db).hash).toBe(before.hash);
    // 令牌在 apply 时已消费：同令牌重放 → 410（不重复执行）
    db.exec('PRAGMA max_page_count = 1073741823');
    let replayErr: unknown;
    try {
      data.applyImport(preview.token, parsed);
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).toBeInstanceOf(AppError);
    expect((replayErr as AppError).code).toBe('PREVIEW_EXPIRED');
    // 重新预览 + 提交成功，结果与计划一致、无重复记录
    const preview2 = data.previewImport(parsed);
    const result = data.applyImport(preview2.token, parsed);
    expect(result.added + result.overwritten + result.skipped).toBe(parsed.notes.length);
    const finalEv = evidence(db);
    expect(finalEv.integrity).toBe('ok');
    expect(finalEv.ftsRows).toBe(finalEv.notes);
  });
});

describe('备份/临时文件写入失败（fs 注入）', () => {
  it('备份目录路径被普通文件阻断（ENOTDIR）→ createBackup 失败：无假成功、无残留、原库完好，修复后备份成功', () => {
    // 注：测试进程以 root 运行时 chmod 只读对写入无效应，故用 ENOTDIR 做真实 fs 失败注入
    const okBackup = data.createBackup();
    expect(existsSync(join(backupsDir, okBackup.name))).toBe(true);
    const before = evidence(db);
    const blocker = join(dir, 'blocker');
    assertTempPath(dir, blocker);
    writeFileSync(blocker, 'occupied');
    const bad = new DataService(db, {
      backupsDir: join(blocker, 'backups'),
      tokens: new PreviewTokens(() => clock),
      now: () => clock,
    });
    expect(() => bad.createBackup()).toThrow();
    // 失败没有在正常目录产生新备份条目，临时文件已清理
    expect(data.listBackups().map((b) => b.name)).toEqual([okBackup.name]);
    expect(leftovers()).toEqual([]);
    expect(evidence(db).hash).toBe(before.hash);
    const retry = data.createBackup();
    expect(data.listBackups().length).toBe(2);
    expect(retry.sha256).toBe(fileSha256(join(backupsDir, retry.name)));
  });

  it('备份目录被普通文件占用 → createBackup 失败且原库可读可写', () => {
    const filePath = join(dir, 'not-a-dir');
    assertTempPath(dir, filePath);
    writeFileSync(filePath, 'occupied');
    const bad = new DataService(db, { backupsDir: filePath, tokens: new PreviewTokens(() => clock), now: () => clock });
    expect(() => bad.createBackup()).toThrow();
    const ev = evidence(db);
    expect(ev.integrity).toBe('ok');
    notes.create({ title: '虚构丁', body: '仍可写' });
    expect(evidence(db).notes).toBe(ev.notes + 1);
  });

  it('恢复预览时备份目录不可用（被普通文件占用）→ 报错且当前库不变；正常目录下预览成功', () => {
    const created = data.createBackup();
    const backupPath = join(backupsDir, created.name);
    const hashBefore = fileSha256(backupPath);
    const before = evidence(db);
    const fileDir = join(dir, 'backups-as-file');
    assertTempPath(dir, fileDir);
    writeFileSync(fileDir, 'occupied');
    const bad = new DataService(db, { backupsDir: fileDir, tokens: new PreviewTokens(() => clock), now: () => clock });
    expect(() => bad.previewRestore(created.name)).toThrow();
    // 原备份字节未被触碰，当前库证据不变，无临时残留
    expect(fileSha256(backupPath)).toBe(hashBefore);
    expect(leftovers()).toEqual([]);
    expect(evidence(db).hash).toBe(before.hash);
    const preview = data.previewRestore(created.name);
    expect(preview.summary.backup.notes).toBe(before.notes);
  });
});

describe('导出与事务的失败映射', () => {
  it('连接关闭后导出抛错，统一错误映射为 INTERNAL 且不泄露路径/SQL', () => {
    db.close();
    let thrown: unknown;
    try {
      data.exportDocument();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const mapped = toAppError(thrown);
    expect(mapped.code).toBe('INTERNAL');
    expect(mapped.message).not.toContain(dir);
    expect(mapped.message.toLowerCase()).not.toContain('sql');
  });

  it('tx 内显式抛错 → 全回滚（零部分写入）', () => {
    const before = evidence(db);
    expect(() =>
      tx(db, () => {
        // 裸 SQL 写入（服务层自带事务，不能在 tx 内再嵌套调用服务）
        db.prepare(
          'INSERT INTO notes(title, body, pinned, archived, version, created_at, updated_at) VALUES (?, ?, 0, 0, 1, ?, ?)',
        ).run('虚构戊', '应被回滚', clock, clock);
        throw new Error('注入故障');
      }),
    ).toThrow('注入故障');
    const after = evidence(db);
    expect(after.hash).toBe(before.hash);
    expect(after.ftsRows).toBe(after.notes);
  });
});
