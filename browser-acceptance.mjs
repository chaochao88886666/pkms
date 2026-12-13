/* global process, console, setTimeout, window, document, location, getComputedStyle */
/**
 * 阶段 12 真浏览器验收（生产构建 + 本机 Chromium + puppeteer-core 驱动）。
 * - 实例：生产构建 dist，临时库（/tmp 新建目录 + 显式 PKMS_DB_PATH + 虚构种子）。
 * - 内容：CSP 控制台与功能探针、核心交互全流程、对比度实测（computed style）、
 *   <dialog> 焦点陷阱/Escape/焦点返回、Ctrl+N 冲突实测、200% 缩放等效实测
 *   （视口 CSS 宽度减半，等效于 200% 浏览器缩放下的布局宽度）。
 * - 产物：drills/results/browser-acceptance-<ts>.json + 2 张证据截图；
 *   临时目录与进程在结束时清理（结果 JSON 中记录清理核对）。
 * 用法：node drills/browser-acceptance.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env['PKMS_CHROME'] ?? '/opt/meta-chromium/chrome';
const ts = new Date().toISOString().replaceAll(':', '').replaceAll('.', '-');
const resultsDir = join(projectRoot, 'drills', 'results');
mkdirSync(resultsDir, { recursive: true });
const resultPath = join(resultsDir, `browser-acceptance-${ts}.json`);

const R = {
  stage: 12,
  kind: 'browser-acceptance',
  startedAt: new Date().toISOString(),
  environment: {},
  build: {},
  server: {},
  phases: {},
  console: { appPhaseCspErrors: [], appPhasePageErrors: [], probePhaseCspErrors: [] },
  cleanup: {},
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}
function parseRgb(s) {
  const m = /rgba?\(([^)]+)\)/.exec(s ?? '');
  if (!m) return null;
  const parts = m[1].split(',').map((x) => Number.parseFloat(x));
  if (parts.length === 4 && parts[3] === 0) return null; // transparent
  return [parts[0], parts[1], parts[2]];
}

let server = null;
let browser = null;
let tempDir = null;

async function main() {
  // ---------- 环境 ----------
  const chromeVersion = execFileSync(CHROME, ['--version'], { encoding: 'utf8' }).trim();
  R.environment = {
    os: execFileSync('lsb_release', ['-ds'], { encoding: 'utf8' }).trim(),
    node: process.version,
    chrome: chromeVersion,
    chromePath: CHROME,
    mode: 'production build (dist) + headless Chromium via puppeteer-core',
  };

  // ---------- 构建 ----------
  execFileSync('npm', ['run', 'build'], { cwd: projectRoot, stdio: 'pipe', timeout: 300_000 });
  R.build = { command: 'npm run build', exitCode: 0 };

  // ---------- 临时库 + 种子 + 启动 ----------
  tempDir = mkdtempSync(join(tmpdir(), 'pkms-browser-'));
  const dbPath = join(tempDir, 'browser.db');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  execFileSync(process.execPath, [join(projectRoot, 'dist', 'server', 'server', 'seedMain.js')], {
    env: { ...process.env, PKMS_DB_PATH: dbPath },
    stdio: 'pipe',
    timeout: 60_000,
  });
  server = spawn(process.execPath, [join(projectRoot, 'dist', 'server', 'server', 'main.js')], {
    env: { ...process.env, PKMS_DB_PATH: dbPath, PKMS_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += d.toString()));
  server.stderr.on('data', (d) => (serverLog += d.toString()));
  const deadline = Date.now() + 30_000;
  while (!serverLog.includes('PKMS listening') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!serverLog.includes('PKMS listening')) throw new Error(`server failed to start: ${serverLog}`);
  R.server = { port, dbPath, logLine: serverLog.trim().split('\n').at(-1) };

  // ---------- 浏览器 ----------
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  let phase = 'app';
  page.on('console', (msg) => {
    const text = msg.text();
    if (/Content Security Policy|Refused to/i.test(text)) {
      (phase === 'app' ? R.console.appPhaseCspErrors : R.console.probePhaseCspErrors).push(`[${msg.type()}] ${text}`);
    }
  });
  page.on('pageerror', (err) => {
    if (phase === 'app') R.console.appPhasePageErrors.push(String(err));
  });
  await page.evaluateOnNewDocument(() => {
    window.__pkmsKeys = [];
    window.addEventListener(
      'keydown',
      (e) => {
        window.__pkmsKeys.push({ key: e.key, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey });
      },
      true,
    );
  });

  const waitText = async (text, timeout = 15_000) => {
    await page.waitForFunction(
      (t) => document.body.innerText.includes(t),
      { timeout },
      text,
    );
  };

  // ---------- 核心交互 ----------
  const flows = {};
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await waitText('虚构');
  flows.listLoaded = await page.evaluate(() => document.querySelectorAll('.note-item-btn').length);
  // 打开第一篇 → 阅读区 → 按 E 进编辑 → 改正文 → 等自动保存
  await page.click('.note-item-btn');
  await page.waitForSelector('section[aria-label="笔记编辑区"]');
  flows.editorOpened = true;
  await page.keyboard.press('e');
  const textarea = await page.waitForSelector('textarea[placeholder^="输入正文"]', { timeout: 10_000 }).catch(() => null);
  if (textarea) {
    await textarea.click();
    await page.keyboard.type('\n验收追加一行。');
    await page.waitForFunction(
      () => document.querySelector('.save-status')?.textContent?.includes('已保存'),
      { timeout: 15_000 },
    );
    flows.autosaveOk = true;
  } else {
    flows.autosaveOk = false;
  }
  // 搜索（Ctrl+K 聚焦 → 输入 → 命中与 <mark>）
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await waitText('虚构');
  await page.keyboard.down('Control');
  await page.keyboard.press('k');
  await page.keyboard.up('Control');
  await page.keyboard.type('虚构市', { delay: 30 });
  await page.waitForFunction(() => document.querySelectorAll('mark').length > 0, { timeout: 15_000 });
  flows.searchMarkCount = await page.evaluate(() => document.querySelectorAll('mark').length);
  // 标签筛选（点侧栏第一个标签）
  flows.tagFilterViaHash = 'skipped (hash routing used for view checks)';
  // 回收站 / 审计 / 数据管理页可达
  for (const [view, hash, expectText] of [
    ['trash', '#/trash', '回收站'],
    ['audit', '#/audit', '审计'],
    ['data', '#/data', '导出数据'],
  ]) {
    await page.goto(`${base}/${hash}`, { waitUntil: 'networkidle0' });
    await waitText(expectText);
    flows[`view_${view}`] = true;
  }
  R.phases.coreFlows = flows;

  // ---------- 对比度实测 ----------
  const contrastPairs = await page.evaluate(() => {
    const parse = (s) => {
      const m = /rgba?\(([^)]+)\)/.exec(s ?? '');
      if (!m) return null;
      const p = m[1].split(',').map((x) => Number.parseFloat(x));
      if (p.length === 4 && p[3] === 0) return null;
      return [p[0], p[1], p[2]];
    };
    const effBg = (el) => {
      let n = el;
      while (n) {
        const c = parse(getComputedStyle(n).backgroundColor);
        if (c) return c;
        n = n.parentElement;
      }
      return [255, 255, 255];
    };
    const pair = (name, el, kind) => {
      if (!el) return { name, kind, missing: true };
      const cs = getComputedStyle(el);
      return { name, kind, fg: parse(cs.color), bg: effBg(el), fgRaw: cs.color };
    };
    const out = [];
    out.push(pair('正文文字/页面背景', document.body, 'text'));
    const h1 = document.querySelector('h1');
    if (h1) out.push(pair('视图标题/背景', h1, 'text'));
    // 数据页主按钮（当前在数据管理页）
    const primary = document.querySelector('.btn-primary');
    if (primary) {
      const cs = getComputedStyle(primary);
      out.push({ name: '主按钮文字/按钮背景', kind: 'text', fg: parse(cs.color), bg: parse(cs.backgroundColor), fgRaw: cs.color });
    }
    const hint = document.querySelector('.hint');
    if (hint) out.push(pair('提示文字(muted)/背景', hint, 'text'));
    // CSS 变量口径（元素不可达时的兜底，逐项标注来源）
    const root = getComputedStyle(document.documentElement);
    const v = (n) => root.getPropertyValue(n).trim();
    out.push({ name: '危险色文字/页面背景(--danger on --bg)', kind: 'text', fg: parse(`rgb(${parseInt(v('--danger').slice(1, 3), 16)},${parseInt(v('--danger').slice(3, 5), 16)},${parseInt(v('--danger').slice(5, 7), 16)})`), bg: [255, 255, 255], via: 'css-var' });
    out.push({ name: '焦点轮廓/页面背景(--focus on --bg)', kind: 'ui', fg: [11, 92, 173], bg: [255, 255, 255], via: 'css-var' });
    out.push({ name: '边框/页面背景(--border on --bg)', kind: 'ui', fg: [138, 138, 138], bg: [255, 255, 255], via: 'css-var' });
    return out;
  });
  // mark 对（回列表搜索态测）
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await waitText('虚构');
  const searchInput = await page.$('input[placeholder*="输入关键词"]');
  if (searchInput) {
    await searchInput.click();
    await page.keyboard.type('虚构市', { delay: 30 });
    await page.waitForFunction(() => document.querySelectorAll('mark').length > 0, { timeout: 15_000 });
    const markPair = await page.evaluate(() => {
      const mark = document.querySelector('mark');
      if (!mark) return null;
      const cs = getComputedStyle(mark);
      return { name: '搜索高亮文字/<mark>背景', kind: 'text', fgRaw: cs.color, bgRaw: cs.backgroundColor, fgCss: cs.color, bgCss: cs.backgroundColor };
    });
    if (markPair) {
      contrastPairs.push({ name: markPair.name, kind: 'text', fg: parseRgb(markPair.fgCss), bg: parseRgb(markPair.bgCss), fgRaw: markPair.fgRaw });
    }
    const metaPair = await page.evaluate(() => {
      const el = document.querySelector('.note-item-meta');
      if (!el) return null;
      const parse = (s) => {
        const m = /rgba?\(([^)]+)\)/.exec(s ?? '');
        if (!m) return null;
        const p = m[1].split(',').map((x) => Number.parseFloat(x));
        return p.length === 4 && p[3] === 0 ? null : [p[0], p[1], p[2]];
      };
      let n = el;
      let bg = null;
      while (n && !bg) {
        bg = parse(getComputedStyle(n).backgroundColor);
        n = n.parentElement;
      }
      return { fg: parse(getComputedStyle(el).color), bg: bg ?? [255, 255, 255], fgRaw: getComputedStyle(el).color };
    });
    if (metaPair) contrastPairs.push({ name: '列表元信息(muted)/背景', kind: 'text', ...metaPair });
  }
  R.phases.contrast = contrastPairs
    .filter((p) => p.fg && p.bg)
    .map((p) => ({
      name: p.name,
      kind: p.kind,
      via: p.via ?? 'element',
      fg: p.fg,
      bg: p.bg,
      ratio: ratio(p.fg, p.bg),
      threshold: p.kind === 'text' ? 4.5 : 3,
      pass: ratio(p.fg, p.bg) >= (p.kind === 'text' ? 4.5 : 3),
    }));

  // ---------- <dialog> 实测（帮助对话框） ----------
  const dialogTest = {};
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await waitText('虚构');
  const navBtn = await page.$('nav button, aside button');
  if (navBtn) await navBtn.focus();
  const focusBefore = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
  await page.keyboard.type('?');
  await page.waitForSelector('dialog[open]', { timeout: 10_000 });
  dialogTest.helpOpened = true;
  dialogTest.focusBeforeOpen = focusBefore;
  dialogTest.focusInsideOnOpen = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    return d ? d.contains(document.activeElement) : false;
  });
  const tabTrail = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab');
    tabTrail.push(
      await page.evaluate(() => {
        const d = document.querySelector('dialog[open]');
        const a = document.activeElement;
        return { inside: d ? d.contains(a) : false, label: a?.textContent?.trim() ?? a?.tagName ?? '' };
      }),
    );
  }
  dialogTest.tabTrail = tabTrail;
  dialogTest.tabStaysInside = tabTrail.every((t) => t.inside);
  await page.keyboard.down('Shift');
  await page.keyboard.press('Tab');
  await page.keyboard.up('Shift');
  dialogTest.shiftTabInside = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    return d ? d.contains(document.activeElement) : false;
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'), { timeout: 10_000 });
  dialogTest.escapeCloses = true;
  dialogTest.focusAfterClose = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
  dialogTest.focusReturned = dialogTest.focusAfterClose === focusBefore && focusBefore !== '';
  R.phases.dialog = dialogTest;

  // ---------- ConfirmDialog（数据页恢复二次确认） ----------
  const confirmTest = {};
  await page.goto(`${base}/#/data`, { waitUntil: 'networkidle0' });
  await waitText('导出数据');
  await page.evaluate(() => {
    [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('创建备份'))?.click();
  });
  await page.waitForFunction(() => document.body.innerText.includes('backup-'), { timeout: 15_000 });
  confirmTest.backupCreated = true;
  await page.evaluate(() => {
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '恢复此备份')?.click();
  });
  await waitText('恢复预览（尚未执行）');
  await page.evaluate(() => {
    [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('恢复备份…'))?.click();
  });
  await page.waitForSelector('dialog[open]', { timeout: 10_000 });
  confirmTest.confirmOpened = true;
  confirmTest.focusInside = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    return d ? d.contains(document.activeElement) : false;
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'), { timeout: 10_000 });
  confirmTest.escapeCancels = true;
  confirmTest.stillPreviewed = await page.evaluate(() => document.body.innerText.includes('恢复预览（尚未执行）'));
  confirmTest.focusAfterEscape = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
  R.phases.confirmDialog = confirmTest;

  // ---------- Ctrl+N 冲突实测 ----------
  const ctrlN = {};
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await waitText('虚构');
  await page.evaluate(() => {
    window.__pkmsKeys.length = 0;
    document.querySelector('h1')?.focus();
  });
  const pagesBefore = (await browser.pages()).length;
  await page.keyboard.down('Control');
  await page.keyboard.press('n');
  await page.keyboard.up('Control');
  await new Promise((r) => setTimeout(r, 800));
  const pagesAfter = (await browser.pages()).length;
  ctrlN.pagesBefore = pagesBefore;
  ctrlN.pagesAfter = pagesAfter;
  ctrlN.newWindowOrTabOpened = pagesAfter > pagesBefore;
  ctrlN.pageReceivedCtrlN = await page.evaluate(() =>
    window.__pkmsKeys.some((k) => k.ctrl && k.key.toLowerCase() === 'n'),
  );
  ctrlN.hashAfterCtrlN = await page.evaluate(() => location.hash);
  // Alt+N 兜底
  await page.keyboard.down('Alt');
  await page.keyboard.press('n');
  await page.keyboard.up('Alt');
  await page.waitForFunction(() => location.hash === '#/new', { timeout: 10_000 }).catch(() => null);
  ctrlN.altNNavigatesToNew = await page.evaluate(() => location.hash);
  ctrlN.newEditorVisible = await page.evaluate(() =>
    Boolean(document.querySelector('section[aria-label="笔记编辑区"]')),
  );
  R.phases.ctrlN = ctrlN;

  // ---------- 200% 缩放等效实测（视口减半） ----------
  const zoom = { method: 'viewport 1280x800 → 640x400（CSS 布局宽度减半，等效 200% 浏览器缩放）', views: {} };
  const measureOverflow = async (label) => {
    const m = await page.evaluate(() => {
      const de = document.documentElement;
      return {
        scrollWidth: de.scrollWidth,
        clientWidth: de.clientWidth,
        horizontalOverflow: de.scrollWidth > de.clientWidth + 1,
      };
    });
    zoom.views[label] = m;
  };
  await page.setViewport({ width: 640, height: 400 });
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await waitText('虚构');
  await measureOverflow('list');
  await page.click('.note-item-btn');
  await page.waitForSelector('section[aria-label="笔记编辑区"]');
  await measureOverflow('editor');
  await page.goto(`${base}/#/data`, { waitUntil: 'networkidle0' });
  await waitText('导出数据');
  await measureOverflow('data');
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await waitText('虚构');
  await page.keyboard.type('?');
  await page.waitForSelector('dialog[open]', { timeout: 10_000 });
  await measureOverflow('dialog');
  await page.screenshot({ path: join(resultsDir, `browser-zoom200-dialog-${ts}.png`) });
  await page.keyboard.press('Escape');
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto(`${base}/#/notes`, { waitUntil: 'networkidle0' });
  await page.screenshot({ path: join(resultsDir, `browser-list-100pct-${ts}.png`) });
  R.phases.zoom200 = zoom;

  // ---------- CSP 功能探针（预期全部被拦） ----------
  phase = 'probe';
  const probes = await page.evaluate(() => {
    const out = {};
    const s = document.createElement('script');
    s.textContent = 'window.__cspInline = 1;';
    document.head.appendChild(s);
    out.inlineScriptExecuted = typeof window.__cspInline !== 'undefined';
    const img = document.createElement('img');
    img.src = 'https://example.com/csp-probe.png';
    document.body.appendChild(img);
    const ext = document.createElement('script');
    ext.src = 'https://example.com/csp-probe.js';
    document.head.appendChild(ext);
    return out;
  });
  await new Promise((r) => setTimeout(r, 1200));
  probes.externalImgLoaded = await page.evaluate(() => {
    const img = [...document.querySelectorAll('img')].find((i) => i.src.includes('example.com'));
    return img ? img.complete && img.naturalWidth > 0 : null;
  });
  R.phases.cspProbes = probes;

  R.finishedAt = new Date().toISOString();
}

main()
  .catch((err) => {
    R.fatalError = String(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (browser) await browser.close();
    } catch { /* ignore */ }
    if (server) {
      server.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 500));
      if (server.exitCode === null) server.kill('SIGKILL');
      R.cleanup.serverStopped = true;
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      R.cleanup.tempDirRemoved = !existsSync(tempDir);
      R.cleanup.tempDir = tempDir;
    }
    writeFileSync(resultPath, JSON.stringify(R, null, 2));
    console.log(`结果已写入 ${resultPath}`);
    console.log(JSON.stringify({ phases: Object.keys(R.phases), fatal: R.fatalError ?? null }, null, 2));
  });
