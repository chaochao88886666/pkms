/**
 * 阶段 12 分支补强：dataFormat.parseExportDocument 的剩余校验分支。
 * 定位依据：阶段 11 覆盖率报告（branches 78.47%，未覆盖集中在根节点形态、
 * 条目上限、标签/笔记字段级校验、cond-expr 兜底与 counts/checksum 分支）。
 * 结构性错误在 checksum 校验前抛出，故畸形用例可用格式合法的假 checksum；
 * 需要走到内容校验的用例用 contentHashOf 重算真实 checksum。
 */
import { describe, expect, it } from 'vitest';
import {
  buildExportDocument,
  exportContentOf,
  parseExportDocument,
  type ExportDocument,
} from '../src/services/dataFormat.js';
import { contentHashOf } from '../src/shared/canonical.js';
import { AppError } from '../src/shared/errors.js';
import type { Snapshot } from '../src/db/dataRepo.js';

const snapshot: Snapshot = {
  tags: [{ id: 1, name: '甲', color: null, createdAt: 100, updatedAt: 200 }],
  notes: [
    {
      id: 1, title: '虚构甲', body: '正文', pinned: false, archived: false,
      version: 1, createdAt: 100, updatedAt: 200, deletedAt: null, tagIds: [1],
    },
  ],
};

function validDoc(): Record<string, unknown> {
  return { ...buildExportDocument(snapshot, 123456) } as unknown as Record<string, unknown>;
}

function withRealChecksum(doc: Record<string, unknown>): Record<string, unknown> {
  const content = exportContentOf(doc as unknown as ExportDocument);
  return { ...doc, checksum: contentHashOf(content) };
}

function errorsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof AppError) {
      const errs = (err.details as { errors?: string[] } | undefined)?.errors;
      return errs ?? [];
    }
    throw err;
  }
  throw new Error('expected AppError');
}

describe('parseExportDocument 根节点与文档级校验', () => {
  it('根节点非对象（null/数组/字符串/数字）→ 专门错误', () => {
    for (const bad of [null, [], 'text', 42]) {
      expect(errorsOf(() => parseExportDocument(bad))).toEqual(['根节点必须是对象']);
    }
  });

  it('文档级多错误同报：未知字段+format+version+exportedAt+checksum+非数组 tags/notes', () => {
    const errs = errorsOf(() =>
      parseExportDocument({
        format: 'other', version: 99, exportedAt: -1, checksum: 'zz',
        counts: { notes: 0, tags: 0 }, tags: {}, notes: 'x', bogus: 1,
      }),
    );
    expect(errs).toContain('未知字段：bogus');
    expect(errs).toContain('format 必须为 pkms-export');
    expect(errs.some((e) => e.includes('不支持的导出版本'))).toBe(true);
    expect(errs).toContain('exportedAt 必须为非负整数');
    expect(errs).toContain('checksum 缺失或格式不正确');
    expect(errs).toContain('tags 必须是数组');
    expect(errs).toContain('notes 必须是数组');
  });

  it('错误收集上限 10 条：超过后不再追加', () => {
    const doc: Record<string, unknown> = { ...validDoc() };
    for (let i = 0; i < 15; i++) doc[`extra${i}`] = i;
    doc['format'] = 'wrong';
    const errs = errorsOf(() => parseExportDocument(doc));
    expect(errs.length).toBe(10);
  });

  it('counts 缺失/类型不对/与实际条目数不一致 → 拒绝', () => {
    const noCounts = validDoc();
    delete noCounts['counts'];
    expect(errorsOf(() => parseExportDocument(withRealChecksum(noCounts)))).toContain('counts 与实际条目数不一致');
    const wrongCounts = { ...validDoc(), counts: { notes: 99, tags: 1 } };
    expect(errorsOf(() => parseExportDocument(wrongCounts))).toContain('counts 与实际条目数不一致');
  });

  it('内容被篡改（checksum 与内容不一致）→ 拒绝并明示', () => {
    const doc = validDoc();
    const notes = doc['notes'] as Record<string, unknown>[];
    notes[0] = { ...notes[0], title: '被改过的标题' };
    expect(errorsOf(() => parseExportDocument(doc))).toContain(
      'checksum 与内容不一致，文件可能已损坏或被篡改',
    );
  });

  it('标签条目超过上限 2000 / 笔记条目超过上限 20000 → 拒绝', () => {
    // 阈值数字随阶段 16 F-03 决策 C 更新（原为 500 / 5000，用户拍板流式解析后
    // 定稿为 2000 / 20000，见 docs/16）；超限拒绝的行为与文案不变。
    const manyTags = Array.from({ length: 2001 }, (_, i) => ({
      id: i + 1, name: `标签${i}`, color: null, createdAt: 0, updatedAt: 0,
    }));
    const docT = { ...validDoc(), tags: manyTags, counts: { notes: 1, tags: 2001 } };
    expect(errorsOf(() => parseExportDocument(docT)).some((e) => e.includes('标签条目超过上限'))).toBe(true);
    const manyNotes = Array.from({ length: 20001 }, (_, i) => ({
      id: i + 1, title: 't', body: '', pinned: false, archived: false, version: 1,
      createdAt: 0, updatedAt: 0, deletedAt: null, tagIds: [],
    }));
    const docN = { ...validDoc(), notes: manyNotes, counts: { notes: 20001, tags: 1 } };
    expect(errorsOf(() => parseExportDocument(docN)).some((e) => e.includes('笔记条目超过上限'))).toBe(true);
  });
});

describe('parseExportDocument 标签级校验分支', () => {
  function docWithTags(tags: unknown[]): Record<string, unknown> {
    return { ...validDoc(), tags, counts: { notes: 1, tags: tags.length } };
  }

  it('标签条目非对象 → 拒绝', () => {
    expect(errorsOf(() => parseExportDocument(docWithTags(['oops'])))).toContain('tags[0] 不是对象');
  });

  it('标签未知字段 / id 重复 / id 非正整数', () => {
    const base = { id: 1, name: '甲', color: null, createdAt: 0, updatedAt: 0 };
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, extra: 1 }]))))
      .toContain('tags[0] 未知字段：extra');
    expect(errorsOf(() => parseExportDocument(docWithTags([base, { ...base, name: '乙' }]))))
      .toContain('标签 id 重复：1');
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, id: 0 }]))))
      .toContain('tags[0].id 必须为正整数');
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, id: 1.5 }]))))
      .toContain('tags[0].id 必须为正整数');
  });

  it('标签名：空 / 超长 / 大小写不敏感重复', () => {
    const base = { id: 1, name: '甲', color: null, createdAt: 0, updatedAt: 0 };
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, name: '  ' }]))))
      .toContain('tags[0].name 长度须为 1–50');
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, name: 'x'.repeat(51) }]))))
      .toContain('tags[0].name 长度须为 1–50');
    expect(errorsOf(() => parseExportDocument(docWithTags([
      { ...base, name: 'AbC' }, { ...base, id: 2, name: 'aBc' },
    ])))).toContain('标签名重复：aBc');
  });

  it('标签 color 非 #RRGGBB/类型不对、时间戳非法 → 拒绝（且合法条目仍被收集后整体拒绝）', () => {
    // 阶段 15 F-02 修正：color 校验与 DB CHECK/API schema 对齐为 #RRGGBB 格式，
    // 错误文案随之变更；拒绝行为本身不变（'c'×51 与数字 7 仍被拒）。
    const base = { id: 1, name: '甲', color: null, createdAt: 0, updatedAt: 0 };
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, color: 'c'.repeat(51) }]))))
      .toContain('tags[0].color 必须为 #RRGGBB 或 null');
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, color: 7 }]))))
      .toContain('tags[0].color 必须为 #RRGGBB 或 null');
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, createdAt: -1 }]))))
      .toContain('tags[0] 时间戳不合法');
    expect(errorsOf(() => parseExportDocument(docWithTags([{ ...base, updatedAt: 1.2 }]))))
      .toContain('tags[0] 时间戳不合法');
  });

  it('前一标签出错不影响后续合法标签的收集（错误同报、整体拒绝）', () => {
    const errs = errorsOf(() =>
      parseExportDocument(docWithTags([
        { id: 1, name: '甲', color: 7, createdAt: 0, updatedAt: 0 },
        { id: 2, name: '乙', color: null, createdAt: 0, updatedAt: 0 },
        { id: 3, name: '乙', color: null, createdAt: 0, updatedAt: 0 },
      ])),
    );
    expect(errs).toContain('tags[0].color 必须为 #RRGGBB 或 null');
    expect(errs).toContain('标签名重复：乙');
  });
});

describe('parseExportDocument 笔记级校验分支', () => {
  function docWithNotes(notes: unknown[]): Record<string, unknown> {
    return { ...validDoc(), notes, counts: { notes: notes.length, tags: 1 } };
  }
  const baseNote = {
    id: 1, title: '虚构甲', body: '正文', pinned: false, archived: false,
    version: 1, createdAt: 100, updatedAt: 200, deletedAt: null, tagIds: [1],
  };

  it('笔记条目非对象 / 未知字段 / id 重复与非法', () => {
    expect(errorsOf(() => parseExportDocument(docWithNotes([42])))).toContain('notes[0] 不是对象');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, zzz: 1 }]))))
      .toContain('notes[0] 未知字段：zzz');
    expect(errorsOf(() => parseExportDocument(docWithNotes([baseNote, { ...baseNote, title: '另一篇' }]))))
      .toContain('笔记 id 重复：1');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, id: -3 }]))))
      .toContain('notes[0].id 必须为正整数');
  });

  it('标题超长、正文超长/非字符串 → 拒绝；空标题合法（阶段 15 F-01 修正后契约）', () => {
    // 阶段 15 F-01：空标题是创建 API/DB/docs/05 一致允许的状态，原断言锁定的
    // 「空标题拒绝」与 AC-F8 往返冲突，已按修正后契约改写；超长拒绝不变。
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, title: 't'.repeat(201) }]))))
      .toContain('notes[0].title 长度须为 0–200');
    const emptyTitleErrs = errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, title: '' }])));
    expect(emptyTitleErrs.some((e) => e.includes('title'))).toBe(false);
    const okDoc = withRealChecksum(docWithNotes([{ ...baseNote, title: '' }]));
    expect(parseExportDocument(okDoc).notes[0]?.title).toBe('');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, body: 'b'.repeat(100_001) }]))))
      .toContain('notes[0].body 超过长度上限');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, body: 5 }]))))
      .toContain('notes[0].body 超过长度上限');
  });

  it('pinned/archived 非布尔、version 非正整数、时间戳非法、deletedAt 非法 → 拒绝', () => {
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, pinned: 'yes' }]))))
      .toContain('notes[0] pinned/archived 必须为布尔');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, version: 0 }]))))
      .toContain('notes[0].version 必须为正整数');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, createdAt: -1 }]))))
      .toContain('notes[0] 时间戳不合法');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, deletedAt: 'x' }]))))
      .toContain('notes[0].deletedAt 不合法');
  });

  it('tagIds：非数组 / 超上限 / 含非法 id / 重复 / 悬空引用 → 拒绝', () => {
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, tagIds: 1 }]))))
      .toContain('notes[0].tagIds 必须是数组');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, tagIds: Array(21).fill(1) }]))))
      .toContain('notes[0] 标签数超过上限');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, tagIds: [0] }]))))
      .toContain('notes[0].tagIds 含非法 id');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, tagIds: [1, 1] }]))))
      .toContain('notes[0].tagIds 重复：1');
    expect(errorsOf(() => parseExportDocument(docWithNotes([{ ...baseNote, tagIds: [999] }]))))
      .toContain('notes[0] 引用了文档中不存在的标签 id：999');
  });

  it('合法变体：deletedAt 为整数、pinned/archived 为 true、空 tagIds → 通过且字段保真', () => {
    const doc = withRealChecksum({
      ...validDoc(),
      notes: [{ ...baseNote, pinned: true, archived: true, deletedAt: 300, tagIds: [] }],
    });
    const parsed = parseExportDocument(doc);
    expect(parsed.notes[0]?.deletedAt).toBe(300);
    expect(parsed.notes[0]?.pinned).toBe(true);
    expect(parsed.notes[0]?.archived).toBe(true);
    expect(parsed.notes[0]?.tagIds).toEqual([]);
  });
});
