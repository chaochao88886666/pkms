/**
 * 阶段 11 覆盖补强（分支收尾）：dataRepo 标志位组合、dataFormat 带正确
 * checksum 的结构性畸形（隔离目标分支，而非被 checksum 提前拒绝）。
 */
import { describe, expect, it } from 'vitest';
import { openDatabase, tx, type Db } from '../src/db/connection.js';
import {
  deleteAllLinksForNote,
  insertLink,
  insertNoteWithId,
  insertTagWithId,
  overwriteNote,
  readSnapshot,
  replaceAllData,
  tagNamesForNote,
  type SnapshotNote,
} from '../src/db/dataRepo.js';
import { runMigrations } from '../src/db/migrations.js';
import { DataService } from '../src/services/dataService.js';
import { exportContentOf, parseExportDocument, type ExportDocument } from '../src/services/dataFormat.js';
import { NotesService } from '../src/services/notesService.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { contentHashOf } from '../src/shared/canonical.js';
import { AppError } from '../src/shared/errors.js';

function memDb(): Db {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, { dbPath: ':memory:' });
  return db;
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
  throw new Error('expected throw');
}

const baseNote: SnapshotNote = {
  id: 1,
  title: '甲',
  body: 'b',
  pinned: false,
  archived: false,
  version: 1,
  createdAt: 100,
  updatedAt: 200,
  deletedAt: null,
  tagIds: [],
};

describe('dataRepo 标志位组合', () => {
  it('insertNoteWithId / overwriteNote 的 pinned/archived/deletedAt 全组合', () => {
    const db = memDb();
    insertTagWithId(db, { id: 1, name: 'T', color: null, createdAt: 1, updatedAt: 1 });
    const combos: SnapshotNote[] = [
      { ...baseNote, id: 1, pinned: true, archived: false, deletedAt: null },
      { ...baseNote, id: 2, pinned: false, archived: true, deletedAt: null },
      { ...baseNote, id: 3, pinned: true, archived: true, deletedAt: 999 },
      { ...baseNote, id: 4, pinned: false, archived: false, deletedAt: 888 },
    ];
    for (const n of combos) insertNoteWithId(db, n);
    insertLink(db, 1, 1, 100);
    let snap = readSnapshot(db);
    expect(snap.notes.length).toBe(4);
    expect(snap.notes.find((n) => n.id === 3)?.deletedAt).toBe(999);
    expect(tagNamesForNote(db, 1)).toEqual(['T']);
    expect(tagNamesForNote(db, 2)).toEqual([]);
    // overwrite 翻转标志位
    overwriteNote(db, { ...baseNote, id: 1, pinned: false, archived: true, deletedAt: 777 }, 5);
    snap = readSnapshot(db);
    const flipped = snap.notes.find((n) => n.id === 1);
    expect(flipped).toMatchObject({ pinned: false, archived: true, deletedAt: 777, version: 5 });
    deleteAllLinksForNote(db, 1);
    expect(tagNamesForNote(db, 1)).toEqual([]);
    // replaceAllData 到空快照与非空快照
    tx(db, () => replaceAllData(db, { tags: [], notes: [] }, 100));
    expect(readSnapshot(db).notes).toEqual([]);
    tx(db, () =>
      replaceAllData(
        db,
        {
          tags: [{ id: 5, name: 'NT', color: '#010203', createdAt: 1, updatedAt: 2 }],
          notes: [{ ...baseNote, id: 9, tagIds: [5] }],
        },
        100,
      ),
    );
    snap = readSnapshot(db);
    expect(snap.tags[0]?.color).toBe('#010203');
    expect(snap.notes[0]?.tagIds).toEqual([5]);
    db.close();
  });

  it('insertLink 悬空引用 → 外键错误（不静默）', () => {
    const db = memDb();
    insertNoteWithId(db, baseNote);
    expect(() => insertLink(db, 1, 999, 100)).toThrow();
    db.close();
  });
});

describe('dataFormat 结构性畸形（checksum 正确，隔离目标分支）', () => {
  function validRaw(): Record<string, unknown> {
    const db = memDb();
    const notes = new NotesService(db, () => 13000);
    notes.create({ title: '甲', body: 'b', tagNames: ['TagOne'] });
    const svc = new DataService(db, {
      backupsDir: '/tmp/pkms-unused-backups',
      tokens: new PreviewTokens(() => 13000),
      now: () => 13000,
    });
    const doc = JSON.parse(JSON.stringify(svc.exportDocument())) as Record<string, unknown>;
    db.close();
    return doc;
  }

  function withChecksum(d: Record<string, unknown>): Record<string, unknown> {
    d['checksum'] = contentHashOf(exportContentOf(d as unknown as ExportDocument));
    const counts = d['counts'] as Record<string, unknown>;
    counts['notes'] = (d['notes'] as unknown[]).length;
    counts['tags'] = (d['tags'] as unknown[]).length;
    return d;
  }

  it('重复笔记 id / 标签名大小写重复 / 悬空引用（checksum 已重算）', () => {
    const dupNote = validRaw();
    const ns = dupNote['notes'] as Record<string, unknown>[];
    ns.push({ ...(ns[0] as Record<string, unknown>) });
    expect(code(() => parseExportDocument(withChecksum(dupNote)))).toBe('VALIDATION_ERROR');

    const dupTag = validRaw();
    const ts = dupTag['tags'] as Record<string, unknown>[];
    ts.push({ ...(ts[0] as Record<string, unknown>), id: 77, name: 'tagone' });
    expect(code(() => parseExportDocument(withChecksum(dupTag)))).toBe('VALIDATION_ERROR');

    const dangling = validRaw();
    const dn = dangling['notes'] as Record<string, unknown>[];
    (dn[0] as Record<string, unknown>)['tagIds'] = [4242];
    expect(code(() => parseExportDocument(withChecksum(dangling)))).toBe('VALIDATION_ERROR');
  });

  it('字段类型畸形：pinned 非布尔 / color 非法 / exportedAt 非法 / tagIds 含字符串', () => {
    const badPinned = validRaw();
    ((badPinned['notes'] as Record<string, unknown>[])[0] as Record<string, unknown>)['pinned'] = 'yes';
    expect(code(() => parseExportDocument(withChecksum(badPinned)))).toBe('VALIDATION_ERROR');

    const badColor = validRaw();
    // 注：导入解析对 color 只验「null 或 ≤50 字符的字符串」（格式校验在 API schema 层），
    // 故此处用非字符串类型命中类型分支
    ((badColor['tags'] as Record<string, unknown>[])[0] as Record<string, unknown>)['color'] = 123;
    expect(code(() => parseExportDocument(withChecksum(badColor)))).toBe('VALIDATION_ERROR');

    const badExportedAt = validRaw();
    badExportedAt['exportedAt'] = -5;
    expect(code(() => parseExportDocument(withChecksum(badExportedAt)))).toBe('VALIDATION_ERROR');

    const badTagIds = validRaw();
    ((badTagIds['notes'] as Record<string, unknown>[])[0] as Record<string, unknown>)['tagIds'] = ['1'];
    expect(code(() => parseExportDocument(withChecksum(badTagIds)))).toBe('VALIDATION_ERROR');

    const unknownNoteKey = validRaw();
    ((unknownNoteKey['notes'] as Record<string, unknown>[])[0] as Record<string, unknown>)['hack'] = 1;
    expect(code(() => parseExportDocument(withChecksum(unknownNoteKey)))).toBe('VALIDATION_ERROR');
  });
});
