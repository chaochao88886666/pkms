/**
 * 阶段 12：进程入口 main.ts 子进程级冒烟套件。
 * 每例在 /tmp 新建专用临时目录，显式 PKMS_DB_PATH 指向临时库，启动生产构建
 * 产物（dist/server/server/main.js）；除 HTTP/进程行为外，必须断言实际打开
 * 的数据库路径就是该临时路径（启动日志回显 + 文件落盘双重证据），无法确认
 * 即失败关闭。绝不连接/修改项目种子库 data/pkms.db（用例前后指纹比对）。
 * 子进程执行不计入 vitest 进程内覆盖率（main.ts 在覆盖率报告中仍为 0%，
 * 其行为由本套件在进程级验证，见 docs/08）。
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { makeTempDir as registryTempDir } from './temp-registry.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const mainJs = join(projectRoot, 'dist', 'server', 'server', 'main.js');
const seedDbPath = join(projectRoot, 'data', 'pkms.db');

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

function makeTempDir(): string {
  const dir = registryTempDir('pkms-proc-');
  tempDirs.push(dir);
  return dir;
}

function fingerprint(path: string): string | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  return `${st.size}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

let seedFingerprintBefore: string | null = null;

interface Running {
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
}

function startServer(env: Record<string, string>): Running {
  const child = spawn(process.execPath, [mainJs], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let buf = '';
  child.stdout?.on('data', (d: Buffer) => (buf += d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => (buf += d.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, output: () => buf, exited };
}

async function waitFor(pred: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待超时：${what}`);
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close();
        reject(new Error('no port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function blockPort(port: number): Promise<ReturnType<typeof createServer>> {
  const srv = createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve());
  });
  return srv;
}

async function stopServer(r: Running): Promise<number | null> {
  if (r.child.exitCode === null && r.child.signalCode === null) {
    r.child.kill('SIGTERM');
  }
  return Promise.race([r.exited, new Promise<null>((res) => setTimeout(() => res(null), 8000))]);
}

beforeAll(() => {
  seedFingerprintBefore = fingerprint(seedDbPath);
  execFileSync('npm', ['run', 'build:server'], { cwd: projectRoot, stdio: 'pipe', timeout: 180_000 });
  expect(existsSync(mainJs)).toBe(true);
}, 200_000);

afterEach(async () => {
  while (children.length > 0) {
    const c = children.pop();
    if (c && c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir)).toBe(false);
    }
  }
});

afterAll(() => {
  // 项目种子库未被本套件触碰（存在性与内容指纹不变）
  expect(fingerprint(seedDbPath)).toBe(seedFingerprintBefore);
});

describe('main.ts 子进程冒烟（临时库 + 显式 PKMS_DB_PATH）', () => {
  it('正常启动：监听日志回显临时库路径、库文件落盘、health/首页可用、SIGTERM 退出码 0', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'smoke.db');
    const port = await freePort();
    const r = startServer({ PKMS_DB_PATH: dbPath, PKMS_PORT: String(port) });
    await waitFor(() => r.output().includes('PKMS listening'), 20_000, 'listening 日志');
    // 路径断言 1：启动日志回显的数据库路径与显式传入的临时路径逐字一致
    expect(r.output()).toContain(`（数据库：${dbPath}）`);
    // 路径断言 2：库文件确实创建在临时目录内
    expect(existsSync(dbPath)).toBe(true);
    const health = (await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()) as {
      status: string;
      port: number;
    };
    expect(health.status).toBe('ok');
    expect(health.port).toBe(port);
    const home = await fetch(`http://127.0.0.1:${port}/`);
    expect(home.status).toBe(200);
    expect((await home.text()).toLowerCase()).toContain('<html');
    const code = await stopServer(r);
    expect(code).toBe(0);
    expect(r.output()).toContain('收到 SIGTERM');
  }, 60_000);

  it('exact 模式端口被占用 → 退出码 1 且明确报错，不顺延', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'smoke.db');
    const port = await freePort();
    const blocker = await blockPort(port);
    try {
      const r = startServer({ PKMS_DB_PATH: dbPath, PKMS_PORT: String(port) });
      const code = await Promise.race([
        r.exited,
        new Promise<null>((res) => setTimeout(() => res(null), 20_000)),
      ]);
      expect(code).toBe(1);
      expect(r.output()).toContain(`端口 ${port} 已被占用`);
      expect(r.output()).not.toContain('PKMS listening');
    } finally {
      await new Promise<void>((res) => blocker.close(() => res()));
    }
  }, 60_000);

  it('PKMS_PORT 非法值 → 退出码 1 且报配置错误', async () => {
    const dir = makeTempDir();
    const r = startServer({ PKMS_DB_PATH: join(dir, 'smoke.db'), PKMS_PORT: 'abc' });
    const code = await Promise.race([
      r.exited,
      new Promise<null>((res) => setTimeout(() => res(null), 20_000)),
    ]);
    expect(code).toBe(1);
    expect(r.output()).toContain('PKMS_PORT 不合法');
  }, 60_000);

  it('scan 模式默认端口被占用 → 顺延并在日志明示，最终端口与 health 一致', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'smoke.db');
    let blocker: ReturnType<typeof createServer> | null = null;
    try {
      blocker = await blockPort(8765);
    } catch {
      blocker = null; // 8765 已被环境占用，同样满足「默认端口不可用」前提
    }
    try {
      const env = { ...process.env, PKMS_DB_PATH: dbPath };
      delete env['PKMS_PORT'];
      const child = spawn(process.execPath, [mainJs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      let buf = '';
      child.stdout?.on('data', (d: Buffer) => (buf += d.toString('utf8')));
      child.stderr?.on('data', (d: Buffer) => (buf += d.toString('utf8')));
      const exited = new Promise<number | null>((res) => child.once('exit', (c) => res(c)));
      const r: Running = { child, output: () => buf, exited };
      await waitFor(() => buf.includes('PKMS listening'), 20_000, 'listening 日志');
      expect(buf).toContain('已顺延到');
      const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
      expect(m).not.toBeNull();
      const port = Number(m?.[1]);
      expect(port).toBeGreaterThan(8765);
      expect(buf).toContain(`（数据库：${dbPath}）`);
      const health = (await (await fetch(`http://127.0.0.1:${port}/api/v1/health`)).json()) as { port: number };
      expect(health.port).toBe(port);
      expect(await stopServer(r)).toBe(0);
    } finally {
      if (blocker) await new Promise<void>((res) => blocker?.close(() => res()));
    }
  }, 60_000);

  it('数据库文件损坏 → 启动失败退出码非 0、不监听、损坏文件字节不被改写', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'corrupt.db');
    writeFileSync(dbPath, Buffer.alloc(4096, 0xab));
    const before = fingerprint(dbPath);
    const port = await freePort();
    const r = startServer({ PKMS_DB_PATH: dbPath, PKMS_PORT: String(port) });
    const code = await Promise.race([
      r.exited,
      new Promise<null>((res) => setTimeout(() => res(null), 20_000)),
    ]);
    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    expect(r.output()).toContain('PKMS 启动失败');
    expect(r.output()).not.toContain('PKMS listening');
    expect(fingerprint(dbPath)).toBe(before);
  }, 60_000);
});
