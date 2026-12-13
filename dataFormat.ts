/**
 * 导出文档格式（版本化、可校验）：pkms-export v1。
 * 解析器严格校验：格式/版本、条目上限、字段类型与长度、ID 唯一、
 * 标签名唯一（大小写不敏感）、引用完整性、计数一致、内容校验和。
 * 任一不符 → VALIDATION_ERROR，details.errors 给出前若干条具体原因（不含正文内容）。
 *
 * 两条解析通道共享同一套单条校验器（validateTagItem / validateNoteItem）：
 * - 内存通道 parseExportDocument：小文档与既有调用方（语义与阶段 9–15 一致）；
 * - 流式通道 scanExportDocument（阶段 16，F-03 决策 C）：请求体先落盘，
 *   再逐条扫描校验，校验和以 canonical 分段增量计算；笔记条目不整表驻留，
 *   解析期内存由单条上限与标签段（条数有界）封顶，不随文档总大小膨胀。
 */
import { createHash, type Hash } from 'node:crypto';
import { LIMITS } from '../shared/constants.js';
import { canonicalStringify, contentHashOf } from '../shared/canonical.js';
import { AppError } from '../shared/errors.js';
import { JsonScanner, malformedJson, parseRawJson } from './jsonStream.js';
import type { Snapshot, SnapshotNote, SnapshotTag } from '../db/dataRepo.js';

export const EXPORT_FORMAT = 'pkms-export';
export const EXPORT_VERSION = 1;
/**
 * 导入条数上限（阶段 16 定稿）：笔记 20,000 篇——覆盖 docs/02 主画像上限；
 * 标签 2,000（自 500 上调：20k 规模库的标签集留足余量；标签段是流式解析中
 * 唯一整段驻留的部分，2,000 条 canonical 文本约 0.3MB 级，仍严格有界）。
 */
export const IMPORT_NOTES_MAX = 20_000;
export const IMPORT_TAGS_MAX = 2_000;
/** 导入文档兜底字节上限（与 shared LIMITS.importBodyBytes 同值）：落盘流式接收时执行，防磁盘滥用。 */
export const IMPORT_BYTES_MAX = LIMITS.importBodyBytes;
/** 流式扫描时单个条目的原始文本上限（字符）：正文上限 100,000 字的最坏 JSON 转义约 60 万字符，留足余量。 */
export const IMPORT_ELEMENT_MAX_CHARS = 1_048_576;
/** 根级标量字段（counts 等）的原始文本上限（字符）。 */
const SCALAR_RAW_MAX = 8192;

export interface ExportDocument {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exportedAt: number;
  counts: { notes: number; tags: number };
  checksum: string;
  tags: SnapshotTag[];
  notes: SnapshotNote[];
}

/** 校验和覆盖的内容（不含 exportedAt/checksum 本身）。 */
export function exportContentOf(doc: { tags: SnapshotTag[]; notes: SnapshotNote[] }): { tags: SnapshotTag[]; notes: SnapshotNote[] } {
  return { tags: doc.tags, notes: doc.notes };
}

export function buildExportDocument(snapshot: Snapshot, exportedAt: number): ExportDocument {
  const content = exportContentOf(snapshot);
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt,
    counts: { notes: snapshot.notes.length, tags: snapshot.tags.length },
    checksum: contentHashOf(content),
    tags: snapshot.tags,
    notes: snapshot.notes,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

const DOC_KEYS = new Set(['format', 'version', 'exportedAt', 'counts', 'checksum', 'tags', 'notes']);
const TAG_KEYS = new Set(['id', 'name', 'color', 'createdAt', 'updatedAt']);
const NOTE_KEYS = new Set(['id', 'title', 'body', 'pinned', 'archived', 'version', 'createdAt', 'updatedAt', 'deletedAt', 'tagIds']);

// ---------- 共享单条校验器（内存/流式两通道共用，语义唯一来源） ----------

/** 错误收集器：最多保留前 10 条具体原因（与阶段 9 起的 details.errors 口径一致）。 */
export interface ValidationCollector {
  errors: string[];
  fail: (msg: string) => void;
}

export function newValidationCollector(): ValidationCollector {
  const errors: string[] = [];
  return {
    errors,
    fail: (msg: string): void => {
      if (errors.length < 10) errors.push(msg);
    },
  };
}

export interface TagItemContext {
  ids: Set<number>;
  names: Set<string>;
}

/**
 * 校验单个标签条目并构造 SnapshotTag；条目不是对象时返回 null。
 * 构造/跳过条件与阶段 9–15 的整表解析逐字一致（错误已存在时的宽松构造
 * 只影响报错文档的内部中间态——有任何错误最终都会整单拒绝）。
 */
export function validateTagItem(raw: unknown, i: number, ctx: TagItemContext, c: ValidationCollector): SnapshotTag | null {
  if (!isRecord(raw)) {
    c.fail(`tags[${i}] 不是对象`);
    return null;
  }
  for (const k of Object.keys(raw)) if (!TAG_KEYS.has(k)) c.fail(`tags[${i}] 未知字段：${k}`);
  const { id, name, color, createdAt, updatedAt } = raw;
  if (!isPosInt(id)) c.fail(`tags[${i}].id 必须为正整数`);
  else if (ctx.ids.has(id)) c.fail(`标签 id 重复：${id}`);
  else ctx.ids.add(id);
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > LIMITS.tagNameMax) {
    c.fail(`tags[${i}].name 长度须为 1–${LIMITS.tagNameMax}`);
  } else if (ctx.names.has(name.toLowerCase())) {
    c.fail(`标签名重复：${name}`);
  } else {
    ctx.names.add(name.toLowerCase());
  }
  // 与 DB CHECK（tags.color GLOB '#RRGGBB'）及 API schema（COLOR_RE）对齐：
  // 非法格式在此拒绝，避免 apply 阶段撞约束变成 500（阶段 15 F-02）。
  if (!(color === null || (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)))) {
    c.fail(`tags[${i}].color 必须为 #RRGGBB 或 null`);
  }
  if (!isNonNegInt(createdAt) || !isNonNegInt(updatedAt)) c.fail(`tags[${i}] 时间戳不合法`);
  if (c.errors.length === 0 || (isPosInt(id) && typeof name === 'string')) {
    return {
      id: isPosInt(id) ? id : 0,
      name: typeof name === 'string' ? name : '',
      color: color === null || typeof color === 'string' ? color : null,
      createdAt: isNonNegInt(createdAt) ? createdAt : 0,
      updatedAt: isNonNegInt(updatedAt) ? updatedAt : 0,
    };
  }
  return null;
}

export interface NoteItemContext {
  /** 文档内标签 id 集合（引用完整性校验依据）。 */
  tagIds: Set<number>;
  /** false 时跳过引用存在性检查（流式扫描中标签段尚未出现，引用改由扫描收尾统一复核）。 */
  checkRefs: boolean;
}

/** 校验单个笔记条目并构造 SnapshotNote；条目不是对象时返回 null。 */
export function validateNoteItem(raw: unknown, i: number, ctx: NoteItemContext, c: ValidationCollector): SnapshotNote | null {
  if (!isRecord(raw)) {
    c.fail(`notes[${i}] 不是对象`);
    return null;
  }
  const n = raw;
  for (const k of Object.keys(n)) if (!NOTE_KEYS.has(k)) c.fail(`notes[${i}] 未知字段：${k}`);
  // id 唯一性由调用方以 noteIds 集合维护（此处只做类型检查，避免双份状态）
  if (!isPosInt(n['id'])) c.fail(`notes[${i}].id 必须为正整数`);
  // 标题可为空：创建 API（reqString min=0）、DB CHECK（仅上限）与 docs/05
  // 空标题设计（编辑器显示「（无标题）」）一致；此处曾要求 ≥1，导致自家导出
  // 含空标题笔记时无法再导入（阶段 15 F-01，AC-F8 往返断裂）。
  if (typeof n['title'] !== 'string' || (n['title'] as string).length > LIMITS.titleMax) {
    c.fail(`notes[${i}].title 长度须为 0–${LIMITS.titleMax}`);
  }
  if (typeof n['body'] !== 'string' || (n['body'] as string).length > LIMITS.noteBodyMax) {
    c.fail(`notes[${i}].body 超过长度上限`);
  }
  if (typeof n['pinned'] !== 'boolean' || typeof n['archived'] !== 'boolean') c.fail(`notes[${i}] pinned/archived 必须为布尔`);
  if (!isPosInt(n['version'])) c.fail(`notes[${i}].version 必须为正整数`);
  if (!isNonNegInt(n['createdAt']) || !isNonNegInt(n['updatedAt'])) c.fail(`notes[${i}] 时间戳不合法`);
  // 与 DB CHECK (updated_at >= created_at) 对齐，避免 apply 阶段撞约束变 500（阶段 15 F-02）。
  if (isNonNegInt(n['createdAt']) && isNonNegInt(n['updatedAt']) && n['updatedAt'] < n['createdAt']) {
    c.fail(`notes[${i}] updatedAt 不能早于 createdAt`);
  }
  if (!(n['deletedAt'] === null || isNonNegInt(n['deletedAt']))) c.fail(`notes[${i}].deletedAt 不合法`);
  if (!Array.isArray(n['tagIds'])) {
    c.fail(`notes[${i}].tagIds 必须是数组`);
  } else {
    const ids = n['tagIds'] as unknown[];
    if (ids.length > LIMITS.tagsPerNoteMax) c.fail(`notes[${i}] 标签数超过上限`);
    const seen = new Set<number>();
    for (const tid of ids) {
      if (!isPosInt(tid)) c.fail(`notes[${i}].tagIds 含非法 id`);
      else if (seen.has(tid)) c.fail(`notes[${i}].tagIds 重复：${tid}`);
      else if (ctx.checkRefs && !ctx.tagIds.has(tid)) c.fail(`notes[${i}] 引用了文档中不存在的标签 id：${tid}`);
      else seen.add(tid);
    }
  }
  return {
    id: isPosInt(n['id']) ? n['id'] : 0,
    title: typeof n['title'] === 'string' ? n['title'] : '',
    body: typeof n['body'] === 'string' ? n['body'] : '',
    pinned: n['pinned'] === true,
    archived: n['archived'] === true,
    version: isPosInt(n['version']) ? n['version'] : 1,
    createdAt: isNonNegInt(n['createdAt']) ? n['createdAt'] : 0,
    updatedAt: isNonNegInt(n['updatedAt']) ? n['updatedAt'] : 0,
    deletedAt: n['deletedAt'] === null ? null : isNonNegInt(n['deletedAt']) ? n['deletedAt'] : null,
    tagIds: Array.isArray(n['tagIds']) ? (n['tagIds'] as number[]) : [],
  };
}

// ---------- 内存通道（小文档；语义与阶段 9–15 一致） ----------

export function parseExportDocument(input: unknown): ExportDocument {
  const c = newValidationCollector();
  const { errors, fail } = c;

  if (!isRecord(input)) {
    throw new AppError('VALIDATION_ERROR', '导入内容不是有效的导出文档', { errors: ['根节点必须是对象'] });
  }
  for (const k of Object.keys(input)) {
    if (!DOC_KEYS.has(k)) fail(`未知字段：${k}`);
  }
  if (input['format'] !== EXPORT_FORMAT) fail('format 必须为 pkms-export');
  if (input['version'] !== EXPORT_VERSION) fail(`不支持的导出版本：${String(input['version'])}`);
  if (!isNonNegInt(input['exportedAt'])) fail('exportedAt 必须为非负整数');
  if (typeof input['checksum'] !== 'string' || !/^[0-9a-f]{64}$/.test(input['checksum'])) {
    fail('checksum 缺失或格式不正确');
  }
  const rawTags = input['tags'];
  const rawNotes = input['notes'];
  if (!Array.isArray(rawTags)) fail('tags 必须是数组');
  if (!Array.isArray(rawNotes)) fail('notes 必须是数组');
  if (errors.length > 0) {
    throw new AppError('VALIDATION_ERROR', '导入文档校验失败', { errors });
  }

  const tagsArr = rawTags as unknown[];
  const notesArr = rawNotes as unknown[];
  if (tagsArr.length > IMPORT_TAGS_MAX) fail(`标签条目超过上限 ${IMPORT_TAGS_MAX}`);
  if (notesArr.length > IMPORT_NOTES_MAX) fail(`笔记条目超过上限 ${IMPORT_NOTES_MAX}`);

  const tags: SnapshotTag[] = [];
  const tagCtx: TagItemContext = { ids: new Set<number>(), names: new Set<string>() };
  tagsArr.forEach((raw, i) => {
    const tag = validateTagItem(raw, i, tagCtx, c);
    if (tag !== null) tags.push(tag);
  });

  const notes: SnapshotNote[] = [];
  const noteIds = new Set<number>();
  const noteCtx: NoteItemContext = { tagIds: tagCtx.ids, checkRefs: true };
  notesArr.forEach((raw, i) => {
    if (isRecord(raw) && isPosInt(raw['id'])) {
      if (noteIds.has(raw['id'])) fail(`笔记 id 重复：${raw['id']}`);
      else noteIds.add(raw['id']);
    }
    const note = validateNoteItem(raw, i, noteCtx, c);
    if (note !== null) notes.push(note);
  });

  const counts = input['counts'];
  if (!isRecord(counts) || counts['notes'] !== notesArr.length || counts['tags'] !== tagsArr.length) {
    fail('counts 与实际条目数不一致');
  }
  if (errors.length > 0) {
    throw new AppError('VALIDATION_ERROR', '导入文档校验失败', { errors });
  }

  const doc: ExportDocument = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: input['exportedAt'] as number,
    counts: { notes: notesArr.length, tags: tagsArr.length },
    checksum: input['checksum'] as string,
    tags,
    notes,
  };
  if (contentHashOf(exportContentOf(doc)) !== doc.checksum) {
    throw new AppError('VALIDATION_ERROR', '导入文档校验失败', { errors: ['checksum 与内容不一致，文件可能已损坏或被篡改'] });
  }
  return doc;
}

// ---------- 流式通道（阶段 16：大文档；笔记逐条扫描不整表驻留） ----------

export interface ImportScanResult {
  exportedAt: number;
  checksum: string;
  counts: { notes: number; tags: number };
  /** 标签整段驻留（条数上限 2,000，内存有界）；笔记不驻留，只经 sink 逐条交付。 */
  tags: SnapshotTag[];
}

export interface ImportScanSink {
  onNote?: (note: SnapshotNote, index: number) => void | Promise<void>;
}

/**
 * 在已就位的扫描器上解析一个导出文档值（当前位置须在文档对象的起始处）。
 * 校验语义与 parseExportDocument 完全一致（同一套单条校验器 + 同一校验和
 * 算法）：canonical 校验和按 {"notes":[…],"tags":[…]} 的键序分段增量计算——
 * 笔记段逐条喂入哈希，标签段的 canonical 文本（有界）暂存后于收尾拼入，
 * 因此文档内 tags/notes 两种成员顺序都可处理。
 * 笔记先于标签出现时，引用存在性检查延后到扫描收尾统一复核（延后集合
 * 只存笔记下标与标签 id 数组，规模由条数上限×单篇标签上限封顶）。
 */
export async function scanDocumentValue(scanner: JsonScanner, sink: ImportScanSink = {}): Promise<ImportScanResult> {
  const c = newValidationCollector();
  const { errors, fail } = c;

  await scanner.expect('{');
  let format: unknown;
  let version: unknown;
  let exportedAt: unknown;
  let checksum: unknown;
  let countsRaw: unknown;
  let tagsSeen = false;
  let notesSeen = false;

  const tags: SnapshotTag[] = [];
  const tagCtx: TagItemContext = { ids: new Set<number>(), names: new Set<string>() };
  const noteIds = new Set<number>();
  let tagsCount = 0;
  let notesCount = 0;
  let tagsCanon = '';
  let tagsCanonCount = 0;
  const deferredRefs: { index: number; tagIds: number[] }[] = [];

  const hash: Hash = createHash('sha256');
  hash.update('{"notes":[');
  let hashedNotes = 0;

  let first = true;
  for (;;) {
    if (await scanner.tryTake('}')) break;
    if (!first) await scanner.expect(',');
    first = false;
    const key = await scanner.readKey();
    await scanner.expect(':');
    if (!DOC_KEYS.has(key)) {
      fail(`未知字段：${key}`);
      await scanner.readRawValue(IMPORT_ELEMENT_MAX_CHARS);
      continue;
    }
    switch (key) {
      case 'format':
        format = parseRawJson(await scanner.readRawValue(SCALAR_RAW_MAX));
        break;
      case 'version':
        version = parseRawJson(await scanner.readRawValue(SCALAR_RAW_MAX));
        break;
      case 'exportedAt':
        exportedAt = parseRawJson(await scanner.readRawValue(SCALAR_RAW_MAX));
        break;
      case 'checksum':
        checksum = parseRawJson(await scanner.readRawValue(SCALAR_RAW_MAX));
        break;
      case 'counts':
        countsRaw = parseRawJson(await scanner.readRawValue(SCALAR_RAW_MAX));
        break;
      case 'tags': {
        if (tagsSeen) throw new AppError('VALIDATION_ERROR', '导入文档校验失败', { errors: ['tags 字段重复'] });
        tagsSeen = true;
        await scanner.expect('[');
        if (!(await scanner.tryTake(']'))) {
          for (;;) {
            const el = parseRawJson(await scanner.readRawValue(IMPORT_ELEMENT_MAX_CHARS));
            const idx = tagsCount;
            tagsCount += 1;
            if (tagsCount > IMPORT_TAGS_MAX) fail(`标签条目超过上限 ${IMPORT_TAGS_MAX}`);
            const tag = validateTagItem(el, idx, tagCtx, c);
            if (tag !== null) {
              tags.push(tag);
              tagsCanon += (tagsCanonCount > 0 ? ',' : '') + canonicalStringify(tag);
              tagsCanonCount += 1;
            }
            if (await scanner.tryTake(']')) break;
            await scanner.expect(',');
          }
        }
        break;
      }
      case 'notes': {
        if (notesSeen) throw new AppError('VALIDATION_ERROR', '导入文档校验失败', { errors: ['notes 字段重复'] });
        notesSeen = true;
        await scanner.expect('[');
        if (!(await scanner.tryTake(']'))) {
          for (;;) {
            const el = parseRawJson(await scanner.readRawValue(IMPORT_ELEMENT_MAX_CHARS));
            const idx = notesCount;
            notesCount += 1;
            if (notesCount > IMPORT_NOTES_MAX) fail(`笔记条目超过上限 ${IMPORT_NOTES_MAX}`);
            if (isRecord(el) && isPosInt(el['id'])) {
              if (noteIds.has(el['id'])) fail(`笔记 id 重复：${el['id']}`);
              else noteIds.add(el['id']);
            }
            const note = validateNoteItem(el, idx, { tagIds: tagCtx.ids, checkRefs: tagsSeen }, c);
            if (note !== null) {
              hash.update((hashedNotes > 0 ? ',' : '') + canonicalStringify(note));
              hashedNotes += 1;
              if (!tagsSeen) deferredRefs.push({ index: idx, tagIds: note.tagIds });
              await sink.onNote?.(note, idx);
            }
            if (await scanner.tryTake(']')) break;
            await scanner.expect(',');
          }
        }
        break;
      }
    }
  }

  if (!tagsSeen) fail('tags 必须是数组');
  if (!notesSeen) fail('notes 必须是数组');
  if (format !== EXPORT_FORMAT) fail('format 必须为 pkms-export');
  if (version !== EXPORT_VERSION) fail(`不支持的导出版本：${String(version)}`);
  if (!isNonNegInt(exportedAt)) fail('exportedAt 必须为非负整数');
  if (typeof checksum !== 'string' || !/^[0-9a-f]{64}$/.test(checksum)) {
    fail('checksum 缺失或格式不正确');
  }
  for (const ref of deferredRefs) {
    for (const tid of ref.tagIds) {
      if (!tagCtx.ids.has(tid)) fail(`notes[${ref.index}] 引用了文档中不存在的标签 id：${tid}`);
    }
  }
  if (!isRecord(countsRaw) || countsRaw['notes'] !== notesCount || countsRaw['tags'] !== tagsCount) {
    fail('counts 与实际条目数不一致');
  }
  if (errors.length > 0) {
    throw new AppError('VALIDATION_ERROR', '导入文档校验失败', { errors });
  }

  hash.update(`],"tags":[${tagsCanon}]}`);
  if (hash.digest('hex') !== checksum) {
    throw new AppError('VALIDATION_ERROR', '导入文档校验失败', {
      errors: ['checksum 与内容不一致，文件可能已损坏或被篡改'],
    });
  }
  return {
    exportedAt: exportedAt as number,
    checksum: checksum as string,
    counts: { notes: notesCount, tags: tagsCount },
    tags,
  };
}

/** 解析一个完整的导出文档文本流（文档之后不允许有其他内容）。 */
export async function scanExportDocument(
  source: AsyncIterable<string>,
  sink: ImportScanSink = {},
): Promise<ImportScanResult> {
  const scanner = new JsonScanner(source);
  const result = await scanDocumentValue(scanner, sink);
  await scanner.skipWs();
  if ((await scanner.peek()) !== null) throw malformedJson();
  return result;
}
