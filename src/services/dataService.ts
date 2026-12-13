/**
 * 数据服务：导出 / 导入（两阶段）/ 备份 / 恢复（两阶段）。
 * 安全边界（docs/03 D6、docs/05 页面 F）：
 * - 预览零副作用：只读计算计划并签发令牌；令牌同时绑定内容摘要与「计划指纹」
 *   （基于提交前一刻的库状态重算比对，防 TOCTOU：预览后库或内容变化 → 409 拒绝）；
 * - 导入/恢复在单个事务内执行，失败整体回滚；恢复前先对当前库做安全备份；
 * - 备份文件只允许出现在备份目录内，名称来自目录清单（路径穿越在构造上不可能）；
 * - 备份写入走临时文件 + 原子改名；恢复读备份时先整文件哈希、再经临时副本打开，
 *   哈希与打开内容严格一致；
 * - 审计只记动作与计数/文件名，绝不记正文或令牌。
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { insertAudit } from '../db/auditRepo.js';
import { openReadOnly, tx, type Db } from '../db/connection.js';
import {
  deleteAllLinksForNote,
  insertLink,
  insertNoteWithId,
  insertTagWithId,
  overwriteNote,
  readSnapshot,
  replaceAllData,
  tagNamesForNote,
  type Snapshot,
  type SnapshotNote,
} from '../db/dataRepo.js';
import { currentVersion } from '../db/migrations.js';
import { getNoteById } from '../db/notesRepo.js';
import { getTagByName } from '../db/tagsRepo.js';
import { contentHashOf } from '../shared/canonical.js';
import { AppError } from '../shared/errors.js';
import {
  buildExportDocument,
  scanDocumentValue,
  scanExportDocument,
  type ExportDocument,
  type ImportScanResult,
  type ImportScanSink,
} from './dataFormat.js';
import { JsonScanner, parseRawJson } from './jsonStream.js';
import type { PreviewTokens } from './previewTokens.js';

/** 把一个文件以 UTF-8 文本块流的形式逐块产出（StringDecoder 处理跨块多字节字符）。 */
export async function* fileTextChunks(path: string): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  for await (const chunk of createReadStream(path)) {
    const text = decoder.write(chunk as Buffer);
    if (text.length > 0) yield text;
  }
  const tail = decoder.end();
  if (tail.length > 0) yield tail;
}

export interface ImportSummary {
  notesTotal: number;
  tagsTotal: number;
  add: number;
  overwrite: number;
  skip: number;
  tagsAdd: number;
  tagsReuse: number;
  titles: string[];
}

interface ImportPlan {
  summary: ImportSummary;
  fingerprint: string;
  tagIdMap: Map<number, number>;
  tagsToCreate: { file: Snapshot['tags'][number]; assignedId: number | null }[];
  add: SnapshotNote[];
  overwrite: { file: SnapshotNote; existingVersion: number }[];
}

export interface BackupInfo {
  name: string;
  sizeBytes: number;
  createdAt: number;
}

export interface BackupCreated extends BackupInfo {
  sha256: string;
  notes: number;
  tags: number;
}

const BACKUP_NAME_RE = /^(backup|pre-restore|pre-migration)-[\w.-]+\.db$/;

/**
 * 备份保留上限（阶段 13，依据 docs/09 §9.5 建议值）：仅约束手动备份与恢复前
 * 安全备份；迁移前备份由迁移运行器自带保留 3 份，不纳入本策略、永不被清理。
 * 超限部分只能经 previewPruneBackups → applyPruneBackups 两阶段确认后删除，
 * 不存在静默/定时/后台自动删除路径。
 */
export const BACKUP_RETENTION: Readonly<Record<'backup' | 'pre-restore', number>> = {
  backup: 10,
  'pre-restore': 5,
};

export interface PrunePlan {
  /** 将被删除的备份（按种类分组判定超限部分）。 */
  delete: BackupInfo[];
  /** 将保留的受管备份（手动 + pre-restore）。 */
  keep: BackupInfo[];
  freedBytes: number;
  /** 不受本策略管理的备份数（pre-migration，永不删除）。 */
  unmanaged: number;
}

function sameNameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a.map((s) => s.toLowerCase()));
  return b.every((s) => set.has(s.toLowerCase()));
}

/** 文件通道用的轻量计划：只保留分类结果（id 集合/版本映射），不驻留笔记对象。 */
interface LightImportPlan {
  summary: ImportSummary;
  fingerprint: string;
  tagIdMap: Map<number, number>;
  tagsToCreate: ImportPlan['tagsToCreate'];
  addIds: Set<number>;
  overwriteVersions: Map<number, number>;
}

/**
 * 导入计划增量构建器（阶段 16）：逐条喂入笔记、逐条分类（新增/覆盖/跳过），
 * 指纹与摘要的计算口径与阶段 9 的整表 computeImportPlan 逐字一致。
 * retainNotes=false 时不保留笔记对象（文件通道流式计划），内存占用只随
 * 条数（id/版本等数值）增长，不随正文大小增长。
 */
class ImportPlanBuilder {
  private readonly tagIdMap = new Map<number, number>();
  private readonly tagsToCreate: ImportPlan['tagsToCreate'] = [];
  private tagsReuse = 0;
  private readonly tagNameByFileId: Map<number, string>;
  private readonly addIds = new Set<number>();
  private readonly overwriteVersions = new Map<number, number>();
  private readonly addOrder: number[] = [];
  private readonly overwriteOrder: { id: number; v: number }[] = [];
  private readonly addNotes: SnapshotNote[] = [];
  private readonly overwriteNotes: { file: SnapshotNote; existingVersion: number }[] = [];
  private readonly addTitles: string[] = [];
  private readonly overwriteTitles: string[] = [];
  private skip = 0;

  constructor(
    private readonly db: Db,
    private readonly tags: Snapshot['tags'],
    private readonly retainNotes: boolean,
  ) {
    const usedTagIds = new Set<number>(
      (db.prepare('SELECT id FROM tags').all() as unknown as { id: number }[]).map((r) => r.id),
    );
    for (const fileTag of tags) {
      const existing = getTagByName(db, fileTag.name);
      if (existing !== undefined) {
        this.tagIdMap.set(fileTag.id, existing.id);
        this.tagsReuse++;
      } else if (!usedTagIds.has(fileTag.id)) {
        this.tagIdMap.set(fileTag.id, fileTag.id);
        usedTagIds.add(fileTag.id);
        this.tagsToCreate.push({ file: fileTag, assignedId: fileTag.id });
      } else {
        // 文件 id 被无关标签占用 → 提交时以自增 id 新建（映射在此确定，保证指纹稳定）
        this.tagsToCreate.push({ file: fileTag, assignedId: null });
      }
    }
    this.tagNameByFileId = new Map(tags.map((t) => [t.id, t.name]));
  }

  addNote(fileNote: SnapshotNote): void {
    const existing = getNoteById(this.db, fileNote.id);
    if (existing === undefined) {
      this.addIds.add(fileNote.id);
      this.addOrder.push(fileNote.id);
      if (this.addTitles.length < 10) this.addTitles.push(fileNote.title);
      if (this.retainNotes) this.addNotes.push(fileNote);
      return;
    }
    const existingTagNames = tagNamesForNote(this.db, fileNote.id);
    const fileTagNames = fileNote.tagIds.map((id) => this.tagNameByFileId.get(id) as string);
    const identical =
      existing.title === fileNote.title &&
      existing.body === fileNote.body &&
      (existing.pinned === 1) === fileNote.pinned &&
      (existing.archived === 1) === fileNote.archived &&
      existing.deleted_at === fileNote.deletedAt &&
      sameNameSet(existingTagNames, fileTagNames);
    if (identical) {
      this.skip++;
      return;
    }
    this.overwriteVersions.set(fileNote.id, existing.version);
    this.overwriteOrder.push({ id: fileNote.id, v: existing.version });
    if (this.overwriteTitles.length < 10) this.overwriteTitles.push(fileNote.title);
    if (this.retainNotes) this.overwriteNotes.push({ file: fileNote, existingVersion: existing.version });
  }

  private buildSummaryAndFingerprint(): { summary: ImportSummary; fingerprint: string } {
    const fingerprint = contentHashOf({
      add: this.addOrder,
      overwrite: this.overwriteOrder,
      skip: this.skip,
      tagMap: [...this.tagIdMap.entries()].sort((a, b) => a[0] - b[0]),
      tagsNew: this.tagsToCreate.map((t) => ({ name: t.file.name, assignedId: t.assignedId })),
    });
    const titles = [...this.addTitles, ...this.overwriteTitles].slice(0, 10);
    return {
      fingerprint,
      summary: {
        notesTotal: this.addOrder.length + this.overwriteOrder.length + this.skip,
        tagsTotal: this.tags.length,
        add: this.addOrder.length,
        overwrite: this.overwriteOrder.length,
        skip: this.skip,
        tagsAdd: this.tagsToCreate.length,
        tagsReuse: this.tagsReuse,
        titles,
      },
    };
  }

  finishLight(): LightImportPlan {
    const { summary, fingerprint } = this.buildSummaryAndFingerprint();
    return {
      summary,
      fingerprint,
      tagIdMap: this.tagIdMap,
      tagsToCreate: this.tagsToCreate,
      addIds: this.addIds,
      overwriteVersions: this.overwriteVersions,
    };
  }

  finishFull(): ImportPlan {
    const { summary, fingerprint } = this.buildSummaryAndFingerprint();
    return {
      summary,
      fingerprint,
      tagIdMap: this.tagIdMap,
      tagsToCreate: this.tagsToCreate,
      add: this.addNotes,
      overwrite: this.overwriteNotes,
    };
  }
}

export class DataService {
  constructor(
    private readonly db: Db,
    private readonly opts: { backupsDir: string; tokens: PreviewTokens; now?: () => number },
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  // ---------- 导出 ----------

  exportDocument(): ExportDocument {
    return buildExportDocument(readSnapshot(this.db), this.now());
  }

  // ---------- 导入 ----------

  private computeImportPlan(doc: ExportDocument): ImportPlan {
    const builder = new ImportPlanBuilder(this.db, doc.tags, true);
    for (const note of doc.notes) builder.addNote(note);
    return builder.finishFull();
  }

  previewImport(doc: ExportDocument): { token: string; expiresAt: number; summary: ImportSummary } {
    const plan = this.computeImportPlan(doc);
    const binding = contentHashOf({ doc: doc.checksum, plan: plan.fingerprint });
    const { token, expiresAt } = this.opts.tokens.issue('import', binding, null);
    return { token, expiresAt, summary: plan.summary };
  }

  applyImport(token: string | undefined, doc: ExportDocument): { added: number; overwritten: number; skipped: number } {
    const plan = this.computeImportPlan(doc);
    const binding = contentHashOf({ doc: doc.checksum, plan: plan.fingerprint });
    this.opts.tokens.consume(token, 'import', binding, null);
    const now = this.now();
    return tx(this.db, () => {
      // 标签：先建新标签并确定最终 id 映射
      const finalTagId = new Map(plan.tagIdMap);
      for (const tc of plan.tagsToCreate) {
        if (tc.assignedId !== null) {
          insertTagWithId(this.db, { ...tc.file, id: tc.assignedId });
          finalTagId.set(tc.file.id, tc.assignedId);
        } else {
          const info = this.db
            .prepare('INSERT INTO tags(name, color, created_at, updated_at) VALUES (?, ?, ?, ?)')
            .run(tc.file.name, tc.file.color, tc.file.createdAt, tc.file.updatedAt);
          finalTagId.set(tc.file.id, Number(info.lastInsertRowid));
        }
      }
      for (const fileNote of plan.add) {
        insertNoteWithId(this.db, fileNote);
        for (const tid of fileNote.tagIds) insertLink(this.db, fileNote.id, finalTagId.get(tid) as number, now);
      }
      for (const { file, existingVersion } of plan.overwrite) {
        overwriteNote(this.db, file, existingVersion + 1);
        deleteAllLinksForNote(this.db, file.id);
        for (const tid of file.tagIds) insertLink(this.db, file.id, finalTagId.get(tid) as number, now);
      }
      const result = {
        added: plan.add.length,
        overwritten: plan.overwrite.length,
        skipped: plan.summary.skip,
      };
      insertAudit(this.db, {
        action: 'data.import',
        entityType: 'data',
        meta: { ...result },
        now,
      });
      return result;
    });
  }

  // ---------- 导入（文件通道，阶段 16 流式解析） ----------

  /** 预览（文件通道）：校验扫描 + 计划扫描两遍，笔记逐条处理不整表驻留。 */
  async previewImportFile(path: string): Promise<{ token: string; expiresAt: number; summary: ImportSummary }> {
    const scan = await scanExportDocument(fileTextChunks(path));
    const builder = new ImportPlanBuilder(this.db, scan.tags, false);
    await scanExportDocument(fileTextChunks(path), { onNote: (note) => builder.addNote(note) });
    const plan = builder.finishLight();
    const binding = contentHashOf({ doc: scan.checksum, plan: plan.fingerprint });
    const { token, expiresAt } = this.opts.tokens.issue('import', binding, null);
    return { token, expiresAt, summary: plan.summary };
  }

  /**
   * 提交（文件通道）：三遍扫描——① 校验文档并取令牌；② 重算计划、按
   * 「文档校验和 + 计划指纹」绑定消费令牌（与预览同一绑定：篡改 → 409、
   * 重放/过期 → 410、缺失 → 428）；③ 单个事务内逐条写入（手动
   * BEGIN IMMEDIATE…COMMIT 以跨越异步扫描，失败整体 ROLLBACK，
   * 原子性与内存通道一致）。令牌在写入前消费，与内存通道同一语义
   * （消费后执行失败不可重放，须重新预览）。
   */
  async applyImportFile(path: string): Promise<{ added: number; overwritten: number; skipped: number }> {
    const first = await this.scanApplyFile(path, {});
    const builder = new ImportPlanBuilder(this.db, first.tags, false);
    await this.scanApplyFile(path, { onNote: (note) => builder.addNote(note) });
    const plan = builder.finishLight();
    const binding = contentHashOf({ doc: first.checksum, plan: plan.fingerprint });
    this.opts.tokens.consume(first.token, 'import', binding, null);
    const now = this.now();
    const result = { added: plan.addIds.size, overwritten: plan.overwriteVersions.size, skipped: plan.summary.skip };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const finalTagId = new Map(plan.tagIdMap);
      for (const tc of plan.tagsToCreate) {
        if (tc.assignedId !== null) {
          insertTagWithId(this.db, { ...tc.file, id: tc.assignedId });
          finalTagId.set(tc.file.id, tc.assignedId);
        } else {
          const info = this.db
            .prepare('INSERT INTO tags(name, color, created_at, updated_at) VALUES (?, ?, ?, ?)')
            .run(tc.file.name, tc.file.color, tc.file.createdAt, tc.file.updatedAt);
          finalTagId.set(tc.file.id, Number(info.lastInsertRowid));
        }
      }
      await this.scanApplyFile(path, {
        onNote: (fileNote) => {
          if (plan.addIds.has(fileNote.id)) {
            insertNoteWithId(this.db, fileNote);
            for (const tid of fileNote.tagIds) insertLink(this.db, fileNote.id, finalTagId.get(tid) as number, now);
          } else if (plan.overwriteVersions.has(fileNote.id)) {
            overwriteNote(this.db, fileNote, (plan.overwriteVersions.get(fileNote.id) as number) + 1);
            deleteAllLinksForNote(this.db, fileNote.id);
            for (const tid of fileNote.tagIds) insertLink(this.db, fileNote.id, finalTagId.get(tid) as number, now);
          }
        },
      });
      insertAudit(this.db, { action: 'data.import', entityType: 'data', meta: { ...result }, now });
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 已回滚或连接异常时忽略二次错误，保留原始异常
      }
      throw err;
    }
    return result;
  }

  /** 扫描 {token, document} 包装文件：成员顺序任意；未知成员 → VALIDATION_ERROR（与 parseImportApply 口径一致）。 */
  private async scanApplyFile(
    path: string,
    sink: ImportScanSink,
  ): Promise<{ token: string | undefined; checksum: string; tags: Snapshot['tags'] }> {
    const scanner = new JsonScanner(fileTextChunks(path));
    await scanner.expect('{');
    let token: string | undefined;
    let doc: ImportScanResult | null = null;
    let firstMember = true;
    for (;;) {
      if (await scanner.tryTake('}')) break;
      if (!firstMember) await scanner.expect(',');
      firstMember = false;
      const key = await scanner.readKey();
      await scanner.expect(':');
      if (key === 'token') {
        const value = parseRawJson(await scanner.readRawValue(8192));
        if (typeof value !== 'string') throw new AppError('VALIDATION_ERROR', 'token 必须为字符串');
        token = value;
      } else if (key === 'document') {
        doc = await scanDocumentValue(scanner, sink);
      } else {
        throw new AppError('VALIDATION_ERROR', `未知字段：${key}`);
      }
    }
    await scanner.skipWs();
    if ((await scanner.peek()) !== null) {
      throw new AppError('VALIDATION_ERROR', '导入文档不是合法 JSON 或结构不完整');
    }
    if (doc === null) throw new AppError('VALIDATION_ERROR', '缺少 document 字段');
    return { token, checksum: doc.checksum, tags: doc.tags };
  }

  // ---------- 备份 ----------

  private backupName(kind: 'backup' | 'pre-restore'): string {
    const d = new Date(this.now());
    const pad = (n: number): string => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    // 随机后缀防同秒重名覆盖
    return `${kind}-${stamp}-${randomBytes(2).toString('hex')}-v${currentVersion(this.db)}.db`;
  }

  /** VACUUM INTO 临时文件后原子改名；返回备份元信息。 */
  private writeBackupFile(kind: 'backup' | 'pre-restore'): BackupCreated {
    mkdirSync(this.opts.backupsDir, { recursive: true, mode: 0o700 });
    const name = this.backupName(kind);
    const finalPath = join(this.opts.backupsDir, name);
    const tmpPath = join(this.opts.backupsDir, `.tmp-${randomBytes(6).toString('hex')}.db`);
    try {
      // VACUUM INTO 不接受绑定参数；路径由服务端生成（目录+随机名），单引号转义后拼字面量
      this.db.exec(`VACUUM INTO '${tmpPath.replaceAll("'", "''")}'`);
      renameSync(tmpPath, finalPath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // 忽略清理失败
      }
      throw err;
    }
    const bytes = readFileSync(finalPath);
    const snapshot = readSnapshot(this.db);
    return {
      name,
      sizeBytes: bytes.length,
      createdAt: Math.round(statSync(finalPath).mtimeMs),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      notes: snapshot.notes.length,
      tags: snapshot.tags.length,
    };
  }

  createBackup(): BackupCreated {
    const created = this.writeBackupFile('backup');
    insertAudit(this.db, {
      action: 'data.backup',
      entityType: 'data',
      meta: { name: created.name, notes: created.notes, tags: created.tags },
      now: this.now(),
    });
    return created;
  }

  listBackups(): BackupInfo[] {
    if (!existsSync(this.opts.backupsDir)) return [];
    const out: BackupInfo[] = [];
    for (const entry of readdirSync(this.opts.backupsDir)) {
      if (!BACKUP_NAME_RE.test(entry)) continue;
      const st = statSync(join(this.opts.backupsDir, entry));
      out.push({ name: entry, sizeBytes: st.size, createdAt: Math.round(st.mtimeMs) });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 名称必须逐字命中备份目录清单——路径穿越在构造上不可能。 */
  private resolveBackupPath(name: string): string {
    if (typeof name !== 'string' || basename(name) !== name || !BACKUP_NAME_RE.test(name)) {
      throw new AppError('VALIDATION_ERROR', '备份名称不合法');
    }
    const known = this.listBackups().some((b) => b.name === name);
    if (!known) throw new AppError('NOT_FOUND', '备份不存在');
    return join(this.opts.backupsDir, name);
  }

  /**
   * 读取备份文件：先对原始字节算哈希，再把字节写入临时副本并只读打开，
   * 保证「哈希所指内容」与「实际读取内容」严格一致；返回快照与模式版本。
   */
  private readBackup(path: string): { fileHash: string; snapshot: Snapshot; schemaVersion: number } {
    const bytes = readFileSync(path);
    const fileHash = createHash('sha256').update(bytes).digest('hex');
    mkdirSync(this.opts.backupsDir, { recursive: true, mode: 0o700 });
    const tmpPath = join(this.opts.backupsDir, `.read-${randomBytes(6).toString('hex')}.db`);
    writeFileSync(tmpPath, bytes, { mode: 0o600 });
    let ro: ReturnType<typeof openReadOnly> | null = null;
    try {
      ro = openReadOnly(tmpPath);
      const integrity = ro.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (integrity.integrity_check !== 'ok') {
        throw new AppError('VALIDATION_ERROR', '备份文件完整性检查未通过');
      }
      let schemaVersion = 0;
      try {
        schemaVersion = currentVersion(ro);
      } catch {
        throw new AppError('VALIDATION_ERROR', '备份文件不是有效的 PKMS 数据库');
      }
      return { fileHash, snapshot: readSnapshot(ro), schemaVersion };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('VALIDATION_ERROR', '备份文件无法读取或格式不正确');
    } finally {
      ro?.close();
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // 忽略
      }
    }
  }

  // ---------- 备份保留清理（两阶段，阶段 13） ----------

  /** 按种类分组、组内以 (createdAt, name) 降序判定保留/删除；同毫秒并列以名字降序保证确定性。 */
  private computePrunePlan(): PrunePlan {
    const all = this.listBackups();
    const managed: BackupInfo[] = [];
    let unmanaged = 0;
    for (const b of all) {
      if (b.name.startsWith('pre-migration-')) unmanaged++;
      else managed.push(b);
    }
    const sorted = [...managed].sort(
      (a, b) => b.createdAt - a.createdAt || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0),
    );
    const keep: BackupInfo[] = [];
    const del: BackupInfo[] = [];
    const seen: Record<string, number> = { backup: 0, 'pre-restore': 0 };
    for (const b of sorted) {
      const kind = b.name.startsWith('pre-restore-') ? 'pre-restore' : 'backup';
      seen[kind] = (seen[kind] ?? 0) + 1;
      if ((seen[kind] as number) <= (BACKUP_RETENTION[kind] as number)) keep.push(b);
      else del.push(b);
    }
    return { delete: del, keep, freedBytes: del.reduce((s, b) => s + b.sizeBytes, 0), unmanaged };
  }

  private pruneBinding(plan: PrunePlan): string {
    return contentHashOf({
      delete: plan.delete.map((b) => b.name),
      keep: plan.keep.map((b) => b.name),
      unmanaged: plan.unmanaged,
    });
  }

  /** 预览零副作用：只读计算将清理/保留清单并签发绑定该清单指纹的令牌。 */
  previewPruneBackups(): { token: string; expiresAt: number; plan: PrunePlan } {
    const plan = this.computePrunePlan();
    const { token, expiresAt } = this.opts.tokens.issue('prune-backups', this.pruneBinding(plan), null);
    return { token, expiresAt, plan };
  }

  /**
   * 执行清理：先重算当前计划并与令牌绑定比对——预览后备份集合有任何变化
   * （新增/删除/恢复产生新 pre-restore）→ 409 拒绝且不删任何文件；
   * 全部目标复核仍在目录清单内后才逐个删除，最后记审计（只记名与计数）。
   */
  applyPruneBackups(token: string | undefined): { deleted: string[]; freedBytes: number } {
    const plan = this.computePrunePlan();
    this.opts.tokens.consume(token, 'prune-backups', this.pruneBinding(plan), null);
    const paths = plan.delete.map((b) => this.resolveBackupPath(b.name)); // 先全量复核，任一缺失即整批拒绝
    for (const p of paths) rmSync(p, { force: true });
    insertAudit(this.db, {
      action: 'data.backup-prune',
      entityType: 'data',
      meta: { deletedCount: plan.delete.length, names: plan.delete.map((b) => b.name).join(','), freedBytes: plan.freedBytes },
      now: this.now(),
    });
    return { deleted: plan.delete.map((b) => b.name), freedBytes: plan.freedBytes };
  }

  // ---------- 恢复 ----------

  previewRestore(name: string): {
    token: string;
    expiresAt: number;
    summary: {
      backup: { name: string; notes: number; tags: number; schemaVersion: number };
      current: { notes: number; tags: number };
    };
  } {
    const path = this.resolveBackupPath(name);
    const { fileHash, snapshot, schemaVersion } = this.readBackup(path);
    if (schemaVersion !== currentVersion(this.db)) {
      throw new AppError(
        'VALIDATION_ERROR',
        `备份的数据库版本（v${schemaVersion}）与当前版本（v${currentVersion(this.db)}）不一致，无法恢复`,
      );
    }
    const current = readSnapshot(this.db);
    const binding = contentHashOf({ file: fileHash, current: contentHashOf(current) });
    const { token, expiresAt } = this.opts.tokens.issue('restore', binding, name);
    return {
      token,
      expiresAt,
      summary: {
        backup: { name, notes: snapshot.notes.length, tags: snapshot.tags.length, schemaVersion },
        current: { notes: current.notes.length, tags: current.tags.length },
      },
    };
  }

  applyRestore(token: string | undefined, name: string): { restoredNotes: number; restoredTags: number; safetyBackup: string } {
    const path = this.resolveBackupPath(name);
    const { fileHash, snapshot, schemaVersion } = this.readBackup(path);
    if (schemaVersion !== currentVersion(this.db)) {
      throw new AppError('VALIDATION_ERROR', '备份的数据库版本与当前版本不一致，无法恢复');
    }
    const current = readSnapshot(this.db);
    const binding = contentHashOf({ file: fileHash, current: contentHashOf(current) });
    this.opts.tokens.consume(token, 'restore', binding, name);
    // 恢复前安全备份：当前库先落一份 pre-restore 备份，任何后续失败都可人工回滚
    const safety = this.writeBackupFile('pre-restore');
    const now = this.now();
    tx(this.db, () => {
      replaceAllData(this.db, snapshot, now);
      insertAudit(this.db, {
        action: 'data.restore',
        entityType: 'data',
        meta: { from: name, safetyBackup: safety.name, notes: snapshot.notes.length, tags: snapshot.tags.length },
        now,
      });
    });
    return { restoredNotes: snapshot.notes.length, restoredTags: snapshot.tags.length, safetyBackup: safety.name };
  }
}
