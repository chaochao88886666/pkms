/**
 * 阶段 16：F-03 决策 C「流式解析」边界测试。
 * 覆盖任务书 ①–⑧ 与小文档兼容性：
 * ① 20,000 篇（docs/02 画像上限）导出→导入往返成功且计数/校验和一致（AC-F8）；
 * ② >1MB 合法文档经 HTTP 预览/提交成功（旧行为：HTTP 层 413）；
 * ③ 流中途损坏（截断）的 JSON → 400 VALIDATION_ERROR，而非 500；
 * ④ 单条正文超限 → 预览阶段 400；
 * ⑤ preview 后篡改文档（重算校验和）→ apply 409 CONFLICT；
 * ⑥ 令牌重放 → 410 PREVIEW_EXPIRED；
 * ⑦ 20,001 篇超过新条数上限 → 400；
 * ⑧ 20k 导入峰值堆内存观测（不随文档大小线性膨胀）；
 * 兼容：小文档经文件通道与内存通道的预览摘要一致。
 * 全部数据为虚构生成；数据库与文档文件均落在登记临时目录内。
 */
import { createReadStream, createWriteStream, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from './temp-registry.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations.js';
import { readSnapshot, type Snapshot, type SnapshotNote, type SnapshotTag } from '../src/db/dataRepo.js';
import { DataService } from '../src/services/dataService.js';
import { buildExportDocument } from '../src/services/dataFormat.js';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { NotesService } from '../src/services/notesService.js';
import { TagsService } from '../src/services/tagsService.js';
import { SearchService } from '../src/services/searchService.js';
import { AuditService } from '../src/services/auditService.js';
import { buildRouter } from '../src/api/routes.js';
import { createHttpApp } from '../src/server/http.js';
import { AppError } from '../src/shared/errors.js';
import { canonicalStringify, sha256Hex } from '../src/shared/canonical.js';
import { createHash } from 'node:crypto';

let dir: string;
let db: Db;
let data: DataService;
let clock: number;

beforeEach(() => {
  dir = makeTempDir('pkms-stage16-');
  clock = 1_700_000_000_000;
  const dbPath = join(dir, 'main.db');
  db = openDatabase({ path: dbPath });
  runMigrations(db, { dbPath });
  data = new DataService(db, {
    backupsDir: join(dir, 'backups'),
    tokens: new PreviewTokens(() => clock, 600_000),
    now: () => clock,
  });
});

afterEach(() => {
  db.close();
  // 20k 用例单目录占用可达 ~80MB（文档+包装文件+库），/tmp 为 512MB tmpfs：
  // 逐用例即时回收本目录（登记制清理在文件收尾会以 force 再次扫过，无副作用）。
  rmSync(dir, { recursive: true, force: true });
});

async function codeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
  return 'NO_THROW';
}

/** 确定性虚构笔记生成（按下标纯函数，可重复生成同一内容）。 */
function genNote(i: number, bodyLen: number, tagCount: number): SnapshotNote {
  const body = `虚构正文 ${i} `.padEnd(bodyLen, '知');
  return {
    id: i + 1,
    title: `虚构笔记 ${i}`,
    body,
    pinned: i % 20 === 0,
    archived: i % 10 === 0,
    version: 1,
    createdAt: 1_600_000_000_000 + i,
    updatedAt: 1_600_000_000_000 + i,
    deletedAt: i % 25 === 0 ? 1_600_000_100_000 + i : null,
    tagIds: tagCount > 0 ? [(i % tagCount) + 1] : [],
  };
}

function genTags(tagCount: number): SnapshotTag[] {
  return Array.from({ length: tagCount }, (_, i) => ({
    id: i + 1,
    name: `虚构标签 ${i}`,
    color: null,
    createdAt: 1_600_000_000_000 + i,
    updatedAt: 1_600_000_000_000 + i,
  }));
}

/**
 * 流式写出一个合法导出文档文件（不在内存中保留整棵对象树）：
 * 两遍生成——第一遍算 canonical 校验和，第二遍落盘。返回 { path, checksum, bytes }。
 */
async function writeExportFile(
  name: string,
  noteCount: number,
  bodyLen: number,
  tagCount: number,
): Promise<{ path: string; checksum: string; bytes: number }> {
  const tags = genTags(tagCount);
  const hash = createHash('sha256');
  hash.update('{"notes":[');
  for (let i = 0; i < noteCount; i++) {
    if (i > 0) hash.update(',');
    hash.update(canonicalStringify(genNote(i, bodyLen, tagCount)));
  }
  hash.update('],"tags":[');
  hash.update(tags.map((t) => canonicalStringify(t)).join(','));
  hash.update(']}');
  const checksum = hash.digest('hex');

  const path = join(dir, name);
  const out = createWriteStream(path, { encoding: 'utf8' });
  const write = (s: string): Promise<void> =>
    new Promise((resolve, reject) => {
      out.write(s, (err) => (err ? reject(err) : resolve()));
    });
  await write(
    `{"format":"pkms-export","version":1,"exportedAt":1700000000000,"counts":{"notes":${noteCount},"tags":${tagCount}},"checksum":"${checksum}","tags":${JSON.stringify(tags)},"notes":[`,
  );
  for (let i = 0; i < noteCount; i++) {
    if (i > 0) await write(',');
    await write(JSON.stringify(genNote(i, bodyLen, tagCount)));
  }
  await write(']}');
  await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  return { path, checksum, bytes: statSync(path).size };
}

/** 把 {token, document} 包装文件流式写出：前缀 + 文档文件字节 + 后缀。 */
async function writeApplyFile(name: string, token: string, docPath: string): Promise<string> {
  const path = join(dir, name);
  const out = createWriteStream(path);
  out.write(`{"token":${JSON.stringify(token)},"document":`);
  await pipeline(createReadStream(docPath), out, { end: false });
  out.end('}');
  await new Promise<void>((resolve, reject) => {
    out.on('finish', () => resolve());
    out.on('error', reject);
  });
  return path;
}

describe('阶段16：F-03 流式解析导入', () => {
  it(
    '① 20,000 篇往返成功且计数/校验和一致（AC-F8 画像规模）',
    async () => {
      const { path, checksum, bytes } = await writeExportFile('big.json', 20_000, 1000, 40);
      expect(bytes).toBeGreaterThan(20 * 1024 * 1024); // 文档远大于旧 1MB 上限
      const preview = await data.previewImportFile(path);
      expect(preview.summary.notesTotal).toBe(20_000);
      expect(preview.summary.tagsTotal).toBe(40);
      expect(preview.summary.add).toBe(20_000);
      const applyPath = await writeApplyFile('big-apply.json', preview.token, path);
      const result = await data.applyImportFile(applyPath);
      expect(result).toEqual({ added: 20_000, overwritten: 0, skipped: 0 });
      const snap = readSnapshot(db);
      expect(snap.notes).toHaveLength(20_000);
      expect(snap.tags).toHaveLength(40);
      expect(snap.notes.reduce((s, n) => s + n.tagIds.length, 0)).toBe(20_000);
      expect(sha256Hex(canonicalStringify({ tags: snap.tags, notes: snap.notes }))).toBe(checksum);
    },
    180_000,
  );

  it(
    '② >1MB 合法文档经 HTTP 预览/提交成功（旧行为 413）',
    async () => {
      const snapshot: Snapshot = {
        tags: genTags(3),
        notes: Array.from({ length: 300 }, (_, i) => genNote(i, 5000, 3)),
      };
      const doc = buildExportDocument(snapshot, 1_700_000_000_000);
      const text = JSON.stringify(doc);
      expect(text.length).toBeGreaterThan(1_048_576);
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
        const previewRes = await fetch(`${base}/api/v1/import/preview`, { method: 'POST', headers, body: text });
        expect(previewRes.status).toBe(200);
        const preview = (await previewRes.json()) as { token: string };
        const applyRes = await fetch(`${base}/api/v1/import/apply`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ token: preview.token, document: doc }),
        });
        expect(applyRes.status).toBe(200);
        expect(readSnapshot(db).notes).toHaveLength(300);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    60_000,
  );

  it('③ 流中途损坏（截断）的 JSON → 400 VALIDATION_ERROR 而非 500', async () => {
    const { path } = await writeExportFile('trunc-src.json', 100, 500, 2);
    const text = readFileSync(path, 'utf8');
    const badPath = join(dir, 'trunc.json');
    writeFileSync(badPath, text.slice(0, Math.floor(text.length * 0.55)));
    expect(await codeAsync(() => data.previewImportFile(badPath))).toBe('VALIDATION_ERROR');
  });

  it('④ 单条正文超限 → 预览阶段 400', async () => {
    const snapshot: Snapshot = {
      tags: [],
      notes: [{ ...genNote(0, 10, 0), body: 'x'.repeat(100_001), tagIds: [] }],
    };
    const doc = buildExportDocument(snapshot, 1_700_000_000_000);
    const path = join(dir, 'oversize.json');
    writeFileSync(path, JSON.stringify(doc));
    expect(await codeAsync(() => data.previewImportFile(path))).toBe('VALIDATION_ERROR');
  });

  it('⑤ preview 后篡改文档（重算校验和）→ apply 409 CONFLICT', async () => {
    const snapshot: Snapshot = { tags: genTags(1), notes: [genNote(0, 100, 1)] };
    const docA = buildExportDocument(snapshot, 1_700_000_000_000);
    const pathA = join(dir, 'a.json');
    writeFileSync(pathA, JSON.stringify(docA));
    const preview = await data.previewImportFile(pathA);
    const tampered: Snapshot = {
      tags: snapshot.tags,
      notes: [{ ...snapshot.notes[0]!, title: '被篡改的标题' }],
    };
    const docB = buildExportDocument(tampered, 1_700_000_000_000);
    const pathB = join(dir, 'b.json');
    writeFileSync(pathB, JSON.stringify(docB));
    const applyPath = await writeApplyFile('b-apply.json', preview.token, pathB);
    expect(await codeAsync(() => data.applyImportFile(applyPath))).toBe('CONFLICT');
    expect(readSnapshot(db).notes).toHaveLength(0);
  });

  it('⑥ 令牌重放 → 410 PREVIEW_EXPIRED', async () => {
    const snapshot: Snapshot = { tags: [], notes: [genNote(0, 100, 0)] };
    const doc = buildExportDocument(snapshot, 1_700_000_000_000);
    const path = join(dir, 'replay.json');
    writeFileSync(path, JSON.stringify(doc));
    const preview = await data.previewImportFile(path);
    const applyPath = await writeApplyFile('replay-apply.json', preview.token, path);
    await data.applyImportFile(applyPath);
    expect(await codeAsync(() => data.applyImportFile(applyPath))).toBe('PREVIEW_EXPIRED');
  });

  it(
    '⑦ 20,001 篇超过新条数上限 → 400',
    async () => {
      const { path } = await writeExportFile('over.json', 20_001, 10, 0);
      expect(await codeAsync(() => data.previewImportFile(path))).toBe('VALIDATION_ERROR');
    },
    120_000,
  );

  it(
    '⑧ 20k 导入峰值堆内存观测（采样记录，断言不随文档大小线性膨胀）',
    async () => {
      const { path, bytes } = await writeExportFile('mem.json', 20_000, 1000, 40);
      const baseHeap = process.memoryUsage().heapUsed;
      let peak = baseHeap;
      const timer = setInterval(() => {
        const h = process.memoryUsage().heapUsed;
        if (h > peak) peak = h;
      }, 2);
      try {
        const preview = await data.previewImportFile(path);
        const applyPath = await writeApplyFile('mem-apply.json', preview.token, path);
        await data.applyImportFile(applyPath);
      } finally {
        clearInterval(timer);
      }
      const deltaMb = (peak - baseHeap) / 1_048_576;
      console.log(
        `[stage16-mem] docBytes=${bytes} baseHeapMB=${(baseHeap / 1_048_576).toFixed(1)} peakDeltaMB=${deltaMb.toFixed(1)}`,
      );
      // 流式口径：峰值增量应远小于「整文档对象树 + 规范化副本」的旧内存通道量级；
      // 上限取文档字节数的 3 倍（旧通道实测量级在 5 倍以上），且给出绝对宽松界 96MB。
      expect(peak - baseHeap).toBeLessThan(Math.min(bytes * 3, 96 * 1_048_576));
    },
    180_000,
  );

  it('兼容：小文档文件通道与内存通道预览摘要一致', async () => {
    const snapshot: Snapshot = { tags: genTags(2), notes: [genNote(0, 100, 2), genNote(1, 200, 2)] };
    const doc = buildExportDocument(snapshot, 1_700_000_000_000);
    const path = join(dir, 'small.json');
    writeFileSync(path, JSON.stringify(doc));
    const viaFile = await data.previewImportFile(path);
    const viaMemory = data.previewImport(doc);
    expect(viaFile.summary).toEqual(viaMemory.summary);
  });
});
