/**
 * 长稳测试（阶段 10）：对临时库 + 本地服务做连续负载（默认 60 分钟）。
 * 负载模型（固定节奏，每周期约 2 秒）：列表首页 → 游标第二页 → 常见词搜索 →
 * 短词搜索 → 随机读取 → 新建一篇 → 更新该篇；每 5 分钟一次备份、每 10 分钟一次导出。
 * 使用默认限流阈值（验证正常持续负载不被误伤）。
 * 每 30 秒采样：服务端 RSS、DB/WAL 大小、累计请求/错误/状态码分布、延迟分位数，
 * 并把进度写入 bench/results/soak-progress.json（中断时也有部分结果）。
 * 结束（或被要求停止）后做：integrity_check、foreign_key_check、FTS integrity-check、
 * notes 与 FTS 行数一致性核对，结果写入 bench/results/soak-<ts>.json。
 * 用法：node bench/soak.mjs [分钟数]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../dist/server/db/connection.js';
import { runMigrations } from '../dist/server/db/migrations.js';
import { mulberry32 } from './gen-perf-db.mjs';

const MINUTES = Number(process.argv[2] ?? 60);
const PORT = 8979;
const BASE = `http://127.0.0.1:${PORT}`;
const HEADERS = { 'content-type': 'application/json', 'x-pkms-request': '1' };
const startedAt = new Date().toISOString();
const t0 = Date.now();

function seedSmallDb(dbPath) {
  const rand = mulberry32(42);
  const db = openDatabase({ path: dbPath });
  runMigrations(db, { dbPath });
  db.exec('BEGIN IMMEDIATE');
  const ins = db.prepare('INSERT INTO notes(title, body, pinned, archived, version, created_at, updated_at, deleted_at) VALUES (?, ?, 0, 0, 1, ?, ?, NULL)');
  for (let i = 0; i < 2000; i++) {
    const ts = 1_700_000_000_000 + i * 1000;
    ins.run(`长稳虚构笔记 ${i}`, `长稳测试正文 ${i}，包含知识管理与季度复盘字样。${'填充内容。'.repeat(1 + Math.floor(rand() * 5))}`, ts, ts);
  }
  db.exec('COMMIT');
  db.close();
}

const workdir = join(tmpdir(), `pkms-soak-${Date.now()}`);
mkdirSync(workdir, { recursive: true });
const dbPath = join(workdir, 'soak.db');
seedSmallDb(dbPath);

const child = spawn('node', ['dist/server/server/main.js'], {
  env: { ...process.env, PKMS_DB_PATH: dbPath, PKMS_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childAlive = true;
child.on('exit', () => (childAlive = false));

const latencies = [];
const byStatus = {};
let totalRequests = 0;
let totalErrors = 0;
let cycles = 0;
let backups = 0;
let exports = 0;
let lastCreatedId = null;
let lastVersion = 1;

async function req(label, fn) {
  const s = performance.now();
  totalRequests++;
  try {
    const res = await fn();
    byStatus[res.status] = (byStatus[res.status] ?? 0) + 1;
    if (res.status >= 400) totalErrors++;
    latencies.push(performance.now() - s);
    return res;
  } catch {
    totalErrors++;
    byStatus['network'] = (byStatus['network'] ?? 0) + 1;
    latencies.push(performance.now() - s);
    return null;
  }
}

const getJson = async (path) => {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, body: await res.json().catch(() => null) };
};

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function readRssKB() {
  try {
    return Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${child.pid}/status`, 'utf8'))?.[1] ?? 0);
  } catch {
    return -1;
  }
}

function sample() {
  const rssKB = readRssKB();
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    elapsedSec: Math.round((Date.now() - t0) / 1000),
    childAlive,
    rssKB,
    dbBytes: existsSync(dbPath) ? statSync(dbPath).size : 0,
    walBytes: existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0,
    cycles,
    totalRequests,
    totalErrors,
    errorRate: totalRequests === 0 ? 0 : totalErrors / totalRequests,
    byStatus,
    p50: Math.round(pct(sorted, 50) * 10) / 10,
    p95: Math.round(pct(sorted, 95) * 10) / 10,
    p99: Math.round(pct(sorted, 99) * 10) / 10,
    backups,
    exports,
  };
}

async function main() {
  // 等待启动
  for (let i = 0; i < 50; i++) {
    try {
      const h = await getJson('/api/v1/health');
      if (h.status === 200) break;
    } catch { /* 继续等 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const aliveIds = [];
  {
    const r = await getJson('/api/v1/notes?limit=100');
    for (const item of r.body.items) aliveIds.push(item.id);
  }

  const endAt = t0 + MINUTES * 60_000;
  let lastSample = 0;
  let lastBackup = 0;
  let lastExport = 0;
  const samples = [];
  console.log(`长稳开始：${startedAt}，计划 ${MINUTES} 分钟，库 ${dbPath}`);
  while (Date.now() < endAt && childAlive) {
    const cycleStart = Date.now();
    cycles++;
    const page1 = await req('list', () => getJson('/api/v1/notes?limit=50'));
    if (page1?.body?.nextCursor) {
      await req('list-p2', () => getJson(`/api/v1/notes?limit=50&cursor=${encodeURIComponent(page1.body.nextCursor)}`));
    }
    await req('search', () => getJson(`/api/v1/search?q=${encodeURIComponent('知识管理')}&limit=20`));
    await req('search-short', () => getJson(`/api/v1/search?q=${encodeURIComponent('知识')}&limit=20`));
    const rid = aliveIds[Math.floor(Math.random() * aliveIds.length)];
    await req('get', () => getJson(`/api/v1/notes/${rid}`));
    await req('create', async () => {
      const res = await fetch(`${BASE}/api/v1/notes`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ title: `长稳写入 ${cycles}`, body: '长稳周期写入的虚构笔记。' }),
      });
      const body = await res.json().catch(() => null);
      if (body?.id) {
        lastCreatedId = body.id;
        lastVersion = body.version;
      }
      return { status: res.status };
    });
    if (lastCreatedId !== null) {
      const target = lastCreatedId;
      const ver = lastVersion;
      await req('patch', async () => {
        const res = await fetch(`${BASE}/api/v1/notes/${target}`, {
          method: 'PATCH',
          headers: HEADERS,
          body: JSON.stringify({ body: `长稳更新 ${cycles}`, version: ver }),
        });
        const body = await res.json().catch(() => null);
        if (body?.version) lastVersion = body.version;
        return { status: res.status };
      });
    }
    if (Date.now() - lastBackup >= 300_000) {
      lastBackup = Date.now();
      const r = await req('backup', async () => {
        const res = await fetch(`${BASE}/api/v1/backup`, { method: 'POST', headers: HEADERS, body: '{}' });
        await res.json().catch(() => null);
        return { status: res.status };
      });
      if (r?.status === 201) backups++;
    }
    if (Date.now() - lastExport >= 600_000) {
      lastExport = Date.now();
      const r = await req('export', async () => {
        const res = await fetch(`${BASE}/api/v1/export`, { method: 'POST', headers: HEADERS, body: '{}' });
        await res.json().catch(() => null);
        return { status: res.status };
      });
      if (r?.status === 200) exports++;
    }
    if (Date.now() - lastSample >= 30_000) {
      lastSample = Date.now();
      const s = sample();
      samples.push(s);
      mkdirSync('bench/results', { recursive: true });
      writeFileSync('bench/results/soak-progress.json', JSON.stringify({ startedAt, plannedMinutes: MINUTES, samples }, null, 2));
      console.log(`[${s.elapsedSec}s] cycles=${s.cycles} req=${s.totalRequests} err=${s.totalErrors} rss=${s.rssKB}KB p95=${s.p95}ms`);
    }
    const spent = Date.now() - cycleStart;
    if (spent < 2000) await new Promise((r) => setTimeout(r, 2000 - spent));
  }

  const finalSample = sample();
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1500));

  // 结束后一致性检查（服务已停，直连库文件）
  const db = openDatabase({ path: dbPath });
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  const ftsIntegrity = (() => {
    try {
      db.exec("INSERT INTO notes_fts(notes_fts) VALUES('integrity-check')");
      return 'ok';
    } catch (err) {
      return `failed: ${err instanceof Error ? err.message : 'unknown'}`;
    }
  })();
  const noteCount = db.prepare('SELECT COUNT(*) AS c FROM notes').get().c;
  const ftsCount = db.prepare('SELECT COUNT(*) AS c FROM notes_fts').get().c;
  db.close();

  const summary = {
    startedAt,
    endedAt: new Date().toISOString(),
    plannedMinutes: MINUTES,
    actualSeconds: Math.round((Date.now() - t0) / 1000),
    childAliveAtEnd: childAlive,
    final: finalSample,
    integrity,
    foreignKeyViolations: fk.length,
    ftsIntegrity,
    noteCount,
    ftsCount,
    countsConsistent: noteCount === ftsCount,
    samples,
  };
  mkdirSync('bench/results', { recursive: true });
  const file = `bench/results/soak-${Date.now()}.json`;
  writeFileSync(file, JSON.stringify(summary, null, 2));
  console.log(`长稳结束：${file}`);
  console.log(JSON.stringify({ actualSeconds: summary.actualSeconds, totalRequests: finalSample.totalRequests, totalErrors: finalSample.totalErrors, integrity, fk: fk.length, ftsIntegrity, countsConsistent: summary.countsConsistent }, null, 2));
}

await main();
