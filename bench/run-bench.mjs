/**
 * 性能基线测量（阶段 10）：对 20,000 篇虚构笔记库的真实 HTTP 服务压测。
 * 预先声明的目标（测量前写定，见 docs/06）：
 *   列表/深分页 p95 ≤ 50ms；FTS 搜索 p95 ≤ 100ms；短词回退 p95 ≤ 300ms；
 *   读取 p95 ≤ 20ms；新建/更新 p95 ≤ 50ms；全量导出 ≤ 5000ms；全程错误率 0。
 * 方法：每套件先热身 20 次（不计），再按声明次数测量；报告 p50/p95/p99/mean/max，
 * 另记每套件首次请求延迟为「冷样本」（服务刚启动、OS 页缓存已被数据生成预热，
 * 不是真冷盘读数，报告中如实标注）。
 * 用法：node bench/run-bench.mjs [--keep]   结果写入 bench/results/bench-<ts>.json
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePerfDb, PERF_SPEC } from './gen-perf-db.mjs';

const PORT = 8977;
const BASE = `http://127.0.0.1:${PORT}`;
const HEADERS = { 'content-type': 'application/json', 'x-pkms-request': '1' };

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function summarize(samples, errors) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: samples.length,
    errors,
    coldMs: samples.length > 0 ? Math.round(samples[0] * 10) / 10 : null,
    p50: Math.round(pct(sorted, 50) * 10) / 10,
    p95: Math.round(pct(sorted, 95) * 10) / 10,
    p99: Math.round(pct(sorted, 99) * 10) / 10,
    mean: Math.round((samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length)) * 10) / 10,
    max: Math.round((sorted[sorted.length - 1] ?? 0) * 10) / 10,
  };
}

async function timed(fn) {
  const t0 = performance.now();
  const res = await fn();
  return { ms: performance.now() - t0, res };
}

async function runSuite(name, iterations, fn, warmup = 20) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples = [];
  let errors = 0;
  for (let i = 0; i < iterations; i++) {
    try {
      const { ms, res } = await timed(() => fn(i));
      if (res !== undefined && res.status >= 400) errors++;
      samples.push(ms);
    } catch {
      errors++;
    }
  }
  const out = summarize(samples, errors);
  console.log(`${name.padEnd(28)} n=${out.n} err=${out.errors} p50=${out.p50} p95=${out.p95} p99=${out.p99} max=${out.max}`);
  return out;
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, body: await res.json() };
}

async function main() {
  const workdir = join(tmpdir(), `pkms-bench-${Date.now()}`);
  mkdirSync(workdir, { recursive: true });
  const dbPath = join(workdir, 'perf.db');
  console.log(`生成性能库：${dbPath}`);
  const genT0 = performance.now();
  const gen = generatePerfDb(dbPath);
  console.log(`生成耗时 ${Math.round(performance.now() - genT0)}ms，计数`, gen.counts, 'dbstat', gen.sizes);

  const env = {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    sqlite: null,
    spec: PERF_SPEC,
    dbBytes: statSync(dbPath).size,
    counts: gen.counts,
    dbstat: gen.sizes,
  };

  const child = spawn('node', ['dist/server/server/main.js'], {
    env: {
      ...process.env,
      PKMS_DB_PATH: dbPath,
      PKMS_PORT: String(PORT),
      // 基线测的是应用逻辑本身：显式调高限流阈值（默认值行为由安全测试单独验证，见 docs/06）
      PKMS_RATE_MUTATION_LIMIT: '1000000',
      PKMS_RATE_TOTAL_LIMIT: '1000000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  child.stdout.on('data', (d) => (bootLog += d));
  child.stderr.on('data', (d) => (bootLog += d));
  try {
    // 等待健康
    for (let i = 0; i < 50; i++) {
      try {
        const h = await getJson('/api/v1/health');
        if (h.status === 200) {
          env.sqlite = h.body.sqliteVersion ?? null;
          break;
        }
      } catch {
        /* 还没起来 */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const rssStart = Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${child.pid}/status`, 'utf8'))?.[1] ?? 0);

    const results = {};
    results.listFirstPage = await runSuite('list-first-page', 200, () => getJson('/api/v1/notes?limit=50'));
    results.listTagFilter = await runSuite('list-tag-filter', 100, () => getJson('/api/v1/notes?limit=50&tagId=3'));

    // 深分页：先走到第 40 页与第 100 页的游标（limit=100）
    let cursor = null;
    const pageLat = [];
    for (let p = 0; p < 40; p++) {
      const { ms, res } = await timed(() => getJson(`/api/v1/notes?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      pageLat.push(ms);
      cursor = res.body.nextCursor;
    }
    results.listDeepWalk40 = summarize(pageLat, 0);
    console.log(`list-deep-walk-40            p95=${results.listDeepWalk40.p95} max=${results.listDeepWalk40.max}`);
    let cursor100 = cursor;
    for (let p = 40; p < 99 && cursor100; p++) {
      const r = await getJson(`/api/v1/notes?limit=100&cursor=${encodeURIComponent(cursor100)}`);
      cursor100 = r.body.nextCursor;
    }
    results.listPage100 = await runSuite('list-page-100', 50, () =>
      getJson(`/api/v1/notes?limit=100&cursor=${encodeURIComponent(cursor100)}`),
    );

    const search = (q, extra = '') => getJson(`/api/v1/search?q=${encodeURIComponent(q)}&limit=50${extra}`);
    results.searchCommon = await runSuite('search-common', 100, () => search('知识管理'));
    results.searchRare = await runSuite('search-rare', 100, () => search('稀有词元麒麟'));
    results.searchNone = await runSuite('search-none', 100, () => search('不存在的词组xyz'));
    results.searchShort = await runSuite('search-short-like', 100, () => search('知识'));
    results.searchMid = await runSuite('search-mid', 100, () => search('季度复盘'));
    results.searchSpecial = await runSuite('search-special-chars', 20, () => search('"知识" OR (管理) * ^'));
    results.searchLong = await runSuite('search-long-query', 50, () => search('知识管理'.repeat(25)));

    // 搜索深分页（常见词走满 10 页）
    let sCursor = null;
    const sLat = [];
    for (let p = 0; p < 10; p++) {
      const { ms, res } = await timed(() =>
        getJson(`/api/v1/search?q=${encodeURIComponent('知识管理')}&limit=50${sCursor ? `&cursor=${encodeURIComponent(sCursor)}` : ''}`),
      );
      sLat.push(ms);
      sCursor = res.body.nextCursor;
      if (!sCursor) break;
    }
    results.searchDeepWalk10 = summarize(sLat, 0);
    console.log(`search-deep-walk-10          p95=${results.searchDeepWalk10.p95} max=${results.searchDeepWalk10.max}`);

    // 读取套件只用存活笔记 id（软删除笔记按设计返回 404，不计入性能错误）
    const aliveIds = [];
    {
      let c = null;
      while (aliveIds.length < 200) {
        const r = await getJson(`/api/v1/notes?limit=100${c ? `&cursor=${encodeURIComponent(c)}` : ''}`);
        for (const item of r.body.items) aliveIds.push(item.id);
        c = r.body.nextCursor;
        if (!c) break;
      }
    }
    results.getNote = await runSuite('get-note', 200, (i) => getJson(`/api/v1/notes/${aliveIds[i % aliveIds.length]}`));

    results.createNote = await runSuite('create-note', 100, async (i) => {
      const res = await fetch(`${BASE}/api/v1/notes`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ title: `压测新建 ${i}`, body: '压测正文，包含知识管理字样。' }),
      });
      await res.json();
      return { status: res.status };
    });

    // PATCH：固定一篇压测笔记，循环 GET 版本 → PATCH
    const created = await (await fetch(`${BASE}/api/v1/notes`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ title: '压测更新目标', body: 'v0' }) })).json();
    results.patchNote = await runSuite('patch-note', 100, async () => {
      const cur = await getJson(`/api/v1/notes/${created.id}`);
      const res = await fetch(`${BASE}/api/v1/notes/${created.id}`, {
        method: 'PATCH',
        headers: HEADERS,
        body: JSON.stringify({ body: `v${cur.body.version}`, version: cur.body.version }),
      });
      await res.json();
      return { status: res.status };
    });

    results.exportAll = await runSuite(
      'export-20k',
      5,
      async () => {
        const res = await fetch(`${BASE}/api/v1/export`, { method: 'POST', headers: HEADERS, body: '{}' });
        const body = await res.json();
        return { status: res.status, notes: body.counts?.notes };
      },
      1,
    );

    // 并发：10 并发 × 30 次混合搜索/列表
    const concSamples = [];
    let concErrors = 0;
    const worker = async (w) => {
      for (let i = 0; i < 30; i++) {
        const q = ['知识管理', '季度复盘', '稀有词元麒麟'][w % 3];
        try {
          const { ms, res } = await timed(() => (i % 2 === 0 ? search(q) : getJson('/api/v1/notes?limit=50')));
          if (res.status >= 400) concErrors++;
          concSamples.push(ms);
        } catch {
          concErrors++;
        }
      }
    };
    const concT0 = performance.now();
    await Promise.all(Array.from({ length: 10 }, (_, w) => worker(w)));
    const concWall = performance.now() - concT0;
    results.concurrent10 = { ...summarize(concSamples, concErrors), wallMs: Math.round(concWall), throughputPerSec: Math.round((300 / concWall) * 1000) };
    console.log(`concurrent-10x30             n=300 err=${concErrors} p95=${results.concurrent10.p95} throughput=${results.concurrent10.throughputPerSec}/s`);

    const rssEnd = Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${child.pid}/status`, 'utf8'))?.[1] ?? 0);
    const walPath = `${dbPath}-wal`;
    const out = {
      at: new Date().toISOString(),
      env,
      rssStartKB: rssStart,
      rssEndKB: rssEnd,
      dbBytesAfter: statSync(dbPath).size,
      walBytesAfter: existsSync(walPath) ? statSync(walPath).size : 0,
      results,
    };
    mkdirSync('bench/results', { recursive: true });
    const file = `bench/results/bench-${Date.now()}.json`;
    writeFileSync(file, JSON.stringify(out, null, 2));
    console.log(`结果已写入 ${file}；服务端 RSS ${rssStart}KB → ${rssEnd}KB`);
  } finally {
    child.kill('SIGTERM');
    if (!process.argv.includes('--keep')) rmSync(workdir, { recursive: true, force: true });
    else console.log(`保留压测目录：${workdir}（boot: ${bootLog.slice(0, 200)}）`);
  }
}

await main();
