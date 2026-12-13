/**
 * 阶段 15 发布审查回归：导入校验器（dataFormat）与系统其余层（创建 API /
 * DB CHECK 约束 / docs/05 空标题设计）的一致性。
 * 三个用例在修复前均失败（见 docs/15 §15.4 F-01/F-02）：
 * 1) 空标题笔记是设计允许的状态（创建 API min=0、DB CHECK 无下限、编辑器显示「（无标题）」），
 *    但导入校验要求标题长度 ≥1，导致自家导出无法再导入（AC-F8 往返断裂）。
 * 2) 标签 color 在导入校验中只查长度，非法格式（如 'red'）能过预览、
 *    在 apply 阶段撞 DB CHECK（GLOB #RRGGBB）抛原始约束错误 → 500，而非 400。
 * 3) 笔记 updatedAt < createdAt 能过导入校验，apply 阶段撞 DB CHECK
 *    (updated_at >= created_at) 同样变 500。
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import type { Snapshot } from '../src/db/dataRepo.js';
import { DataService } from '../src/services/dataService.js';
import { buildExportDocument, parseExportDocument } from '../src/services/dataFormat.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { NotesService } from '../src/services/notesService.js';
import { AppError } from '../src/shared/errors.js';

let dir: string;
let db: Db;
let data: DataService;
let notes: NotesService;
let clock: number;

beforeEach(() => {
  dir = makeTempDir('pkms-stage15-');
  clock = 1_700_000_000_000;
  const dbPath = join(dir, 'main.db');
  db = openDatabase({ path: dbPath });
  runMigrations(db, { dbPath });
  data = new DataService(db, {
    backupsDir: join(dir, 'backups'),
    tokens: new PreviewTokens(() => clock, 600_000),
    now: () => clock,
  });
  notes = new NotesService(db, () => (clock += 1000));
});

afterEach(() => {
  db.close();
});

describe('阶段15：导入校验与系统约束一致性', () => {
  it('空标题笔记可经导出→导入校验往返（AC-F8）', () => {
    notes.create({ title: '', body: '无标题正文' });
    notes.create({ title: '有标题', body: '正文' });
    const doc = data.exportDocument();
    expect(() => parseExportDocument(doc)).not.toThrow();
    const parsed = parseExportDocument(JSON.parse(JSON.stringify(doc)) as unknown);
    expect(parsed.notes).toHaveLength(2);
    expect(parsed.notes.map((n) => n.title)).toContain('');
  });

  it('标签 color 非 #RRGGBB 时导入校验以 VALIDATION_ERROR 拒绝（不留给 DB CHECK 变 500）', () => {
    const snapshot: Snapshot = {
      tags: [{ id: 1, name: '颜色标签', color: 'red', createdAt: 1000, updatedAt: 1000 }],
      notes: [],
    };
    const doc = buildExportDocument(snapshot, 2000);
    let caught: unknown;
    try {
      parseExportDocument(doc);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('VALIDATION_ERROR');
  });

  it('笔记 updatedAt 早于 createdAt 时导入校验以 VALIDATION_ERROR 拒绝', () => {
    const snapshot: Snapshot = {
      tags: [],
      notes: [
        {
          id: 1,
          title: '时间倒挂',
          body: '正文',
          pinned: false,
          archived: false,
          version: 1,
          createdAt: 5000,
          updatedAt: 4000,
          deletedAt: null,
          tagIds: [],
        },
      ],
    };
    const doc = buildExportDocument(snapshot, 6000);
    let caught: unknown;
    try {
      parseExportDocument(doc);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('VALIDATION_ERROR');
  });
});
