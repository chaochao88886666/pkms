/**
 * 阶段 11 故障演练 2：数据库损坏（只对本阶段新建的临时副本注入）。
 * 覆盖：启动完整性检查、查询/写入失败、损坏备份被拒、从完好备份恢复、
 * 恢复失败路径；断言系统不自动覆盖可恢复副本、不把损坏库误报正常。
 */
import { copyFileSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { integrityCheck, openDatabase, openReadOnly, type Db } from '../src/db/connection.js';
import { readSnapshot } from '../src/db/dataRepo.js';
import { DataService } from '../src/services/dataService.js';
import { NotesService } from '../src/services/notesService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { AppError } from '../src/shared/errors.js';
import { cleanupDir, evidence, fileSha256, makeFaultDir, openTempDb } from './fault-helpers.js';

let dir: string;
let db: Db;
let backupsDir: string;
let data: DataService;
let notes: NotesService;
let clock: number;

beforeEach(() => {
  dir = makeFaultDir('corrupt');
  const opened = openTempDb(dir);
  db = opened.db;
  backupsDir = join(dir, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  clock = 1_700_000_200_000;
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

/** 对指定文件做字节级损坏（只允许作用于临时目录内文件）。 */
function corruptBytes(path: string, offset: number, bytes: number): void {
  const buf = readFileSync(path);
  for (let i = offset; i < Math.min(offset + bytes, buf.length); i++) buf[i] = 0xff;
  writeFileSync(path, buf);
}

/** 损坏库的健康判定：打开抛错、或 integrity 非 ok、或快照读取抛错——绝不允许报正常。 */
function expectNotHealthy(path: string): void {
  let copy: Db | null = null;
  try {
    copy = openDatabase({ path });
  } catch {
    return; // 打开期即失败关闭（实测文件头损坏在 WAL pragma 处抛错）
  }
  let integrity: string | null;
  try {
    integrity = integrityCheck(copy);
  } catch {
    integrity = null;
  }
  if (integrity === 'ok') {
    // integrity 误报 ok 时，快照读取必须抛错才算未被误报
    expect(() => readSnapshot(copy as Db)).toThrow();
  } else {
    expect(integrity).not.toBe('ok');
  }
  copy.close();
}

describe('主库副本损坏（独立副本，不碰原库）', () => {
  it('文件头损坏 → 不被误报正常、检查过程不改写文件字节', () => {
    const src = join(dir, 'main.db');
    const copyPath = join(dir, 'copy-header.db');
    db.close();
    copyFileSync(src, copyPath);
    corruptBytes(copyPath, 0, 100);
    const hashAfterCorrupt = fileSha256(copyPath);
    expectNotHealthy(copyPath);
    // 启动检查只读判定：损坏文件未被自动修复/覆盖
    expect(fileSha256(copyPath)).toBe(hashAfterCorrupt);
    // 重新打开原库验证完好（后续测试在 beforeEach 重建连接）
    db = openDatabase({ path: src });
    expect(evidence(db).integrity).toBe('ok');
  });

  it('文件截断 → 不被误报正常（integrity 非 ok 或打开/读取抛错）', () => {
    const src = join(dir, 'main.db');
    const copyPath = join(dir, 'copy-truncated.db');
    db.close();
    copyFileSync(src, copyPath);
    const size = statSync(copyPath).size;
    truncateSync(copyPath, Math.floor(size / 2));
    expectNotHealthy(copyPath);
    db = openDatabase({ path: src });
    expect(evidence(db).notes).toBe(2);
  });
});

describe('损坏备份的处理', () => {
  it('备份中段字节损坏 → previewRestore 拒绝（VALIDATION_ERROR），当前库与备份原件均不变', () => {
    const created = data.createBackup();
    const backupPath = join(backupsDir, created.name);
    const before = evidence(db);
    corruptBytes(backupPath, 4096, 512);
    const corruptedHash = fileSha256(backupPath);
    let err: unknown;
    try {
      data.previewRestore(created.name);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('VALIDATION_ERROR');
    // 没有自动覆盖/修复损坏备份，当前库零变化
    expect(fileSha256(backupPath)).toBe(corruptedHash);
    expect(evidence(db).hash).toBe(before.hash);
  });

  it('非 PKMS 数据库冒充备份（无迁移账本）→ previewRestore 拒绝，当前库不变', () => {
    const fakePath = join(backupsDir, 'backup-20990101-000000-abcd-v0.db');
    const fake = new DatabaseSync(fakePath);
    fake.exec('CREATE TABLE dummy (x INTEGER)');
    fake.close();
    const before = evidence(db);
    let err: unknown;
    try {
      data.previewRestore('backup-20990101-000000-abcd-v0.db');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('VALIDATION_ERROR');
    expect(evidence(db).hash).toBe(before.hash);
  });

  it('备份文件是纯文本 → previewRestore 拒绝（VALIDATION_ERROR）', () => {
    const fakePath = join(backupsDir, 'backup-20990102-000000-abcd-v1.db');
    writeFileSync(fakePath, 'this is not a sqlite database at all');
    let err: unknown;
    try {
      data.previewRestore('backup-20990102-000000-abcd-v1.db');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('VALIDATION_ERROR');
  });
});

describe('从完好备份恢复（文档恢复路径）', () => {
  it('主库损坏后用备份文件整文件替换 → 重开后 integrity/fk/FTS 全 ok 且计数与备份时一致', () => {
    const created = data.createBackup();
    const backupPath = join(backupsDir, created.name);
    const atBackup = evidence(db);
    // 备份后继续写入，再“损坏”主库（模拟事故现场）
    notes.create({ title: '虚构丙', body: '备份后新增，应随恢复消失' });
    expect(evidence(db).notes).toBe(atBackup.notes + 1);
    const mainPath = join(dir, 'main.db');
    db.close();
    corruptBytes(mainPath, 0, 100);
    // 文档恢复：以备份文件替换主库文件（人工恢复动作，非系统自动覆盖）
    copyFileSync(backupPath, mainPath);
    db = openDatabase({ path: mainPath });
    const restored = evidence(db);
    expect(restored.integrity).toBe('ok');
    expect(restored.fkViolations).toBe(0);
    expect(restored.ftsIntegrity).toBe('ok');
    expect(restored.ftsRows).toBe(restored.notes);
    expect(restored.hash).toBe(atBackup.hash);
    expect(restored.version).toBe(atBackup.version);
  });

  it('只读打开损坏文件 → openReadOnly 读取即抛错，不产生任何写副作用', () => {
    const copyPath = join(dir, 'copy-ro.db');
    const src = join(dir, 'main.db');
    db.close();
    copyFileSync(src, copyPath);
    corruptBytes(copyPath, 0, 100);
    const hash = fileSha256(copyPath);
    const ro = openReadOnly(copyPath);
    expect(() => readSnapshot(ro)).toThrow();
    ro.close();
    expect(fileSha256(copyPath)).toBe(hash);
    db = openDatabase({ path: src });
  });
});
