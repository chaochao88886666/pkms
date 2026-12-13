/**
 * HTTP 层（架构分层第 ① 层）：监听、请求管线、安全边界、静态托管。
 * 管线顺序：请求 id → Host 白名单 → （写请求）同源/CSRF/类型检查 →
 * 请求体限长与 JSON 解析 → 路由分发 → 统一错误映射。
 * 安全边界落实情况（docs/03 §3.7）：Host 白名单 ✅、Origin 同源 ✅（写请求）、
 * 自定义头 ✅（写请求）、请求体上限 ✅、安全响应头 ✅；
 * 限流（server/rateLimit.ts）与慢连接超时于阶段 10 补齐（此前注释所称「基础版」实为未实现，
 * 阶段 10 复核发现并在此更正）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createWriteStream } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ALLOWED_HOSTS, BIND_HOST, CSRF_HEADER, LIMITS } from '../shared/constants.js';
import { ImportFileRef } from '../shared/importFile.js';
import { AppError, toAppError } from '../shared/errors.js';
import { Router } from '../api/router.js';
import { RateLimiter } from './rateLimit.js';

/** 走「落盘 + 流式解析」通道的端点（阶段 16）：请求体上限为 LIMITS.importBodyBytes。 */
const IMPORT_STREAM_PATHS = new Set(['/api/v1/import/preview', '/api/v1/import/apply']);

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export interface HttpAppOptions {
  router: Router;
  /** 前端构建产物目录（dist/web）；不存在时静态请求返回 404。 */
  webDir: string;
  /** 限流器（阶段 10）；不传则用默认阈值。测试可注入小阈值/假时钟。 */
  rateLimiter?: RateLimiter;
}

export function createHttpApp(opts: HttpAppOptions): Server {
  let counter = 0;
  const limiter = opts.rateLimiter ?? new RateLimiter();
  const server = createServer((req, res) => {
    const requestId = `req-${++counter}`;
    handle(req, res, opts, requestId, limiter).catch((err: unknown) => {
      const appErr = toAppError(err);
      sendError(res, appErr, requestId);
    });
  });
  // 慢连接防护（阶段 10）：请求头 10 秒、整请求 30 秒、keep-alive 5 秒
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  opts: HttpAppOptions,
  requestId: string,
  limiter: RateLimiter,
): Promise<void> {
  try {
    checkHost(req);
    const url = new URL(req.url ?? '/', `http://${BIND_HOST}`);
    const path = url.pathname;
    if (path.startsWith('/api/')) {
      limiter.check({ method: req.method ?? 'GET', path });
      let spoolPath: string | null = null;
      try {
        let body: unknown;
        if (IMPORT_STREAM_PATHS.has(path) && (req.method ?? '').toUpperCase() === 'POST') {
          // 导入端点：先做与内存通道相同的写请求守卫，再把请求体流式落盘，
          // 路由经文件通道逐条解析；内存占用不随文档大小增长。
          checkMutationGuards(req);
          spoolPath = await spoolRequestBody(req);
          body = new ImportFileRef(spoolPath);
        } else {
          body = await readJsonBody(req);
        }
        const result = await opts.router.dispatch({
          method: req.method ?? 'GET',
          path,
          query: url.searchParams,
          body,
        });
        sendJson(res, result.status, result.body, requestId);
      } finally {
        if (spoolPath !== null) {
          await rm(spoolPath, { force: true }).catch(() => undefined);
        }
      }
      return;
    }
    await serveStatic(req, res, opts.webDir, path, requestId);
  } catch (err) {
    const appErr = toAppError(err);
    if (appErr.code === 'INTERNAL') {
      console.error(`[${requestId}] INTERNAL`, err instanceof Error ? err.message : 'unknown');
    }
    sendError(res, appErr, requestId);
  }
}

function checkHost(req: IncomingMessage): void {
  const host = req.headers.host;
  if (host === undefined) throw new AppError('FORBIDDEN', '缺少 Host 头');
  const hostname = host.split(':')[0] ?? '';
  if (!ALLOWED_HOSTS.has(hostname.toLowerCase())) {
    throw new AppError('FORBIDDEN', 'Host 不被允许');
  }
}

/** 写请求的同源与 CSRF 检查（在读 body 前执行 GET/HEAD 以外的方法）。 */
function checkMutationGuards(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost: string;
    try {
      originHost = new URL(origin).hostname;
    } catch {
      throw new AppError('FORBIDDEN', 'Origin 不合法');
    }
    if (!ALLOWED_HOSTS.has(originHost.toLowerCase())) {
      throw new AppError('FORBIDDEN', '跨源请求被拒绝');
    }
  }
  if (req.headers[CSRF_HEADER] !== '1') {
    throw new AppError('FORBIDDEN', '缺少必需的请求头');
  }
  const contentType = req.headers['content-type'];
  if (contentType !== undefined && !contentType.toLowerCase().startsWith('application/json')) {
    throw new AppError('UNSUPPORTED_MEDIA_TYPE', '请求体必须是 JSON');
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (MUTATION_METHODS.has(method)) checkMutationGuards(req);
  if (method === 'GET' || method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > LIMITS.bodyBytes) {
      throw new AppError('PAYLOAD_TOO_LARGE', `请求体超过 ${LIMITS.bodyBytes} 字节上限`);
    }
    chunks.push(buf);
  }
  if (total === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppError('VALIDATION_ERROR', '请求体不是合法 JSON');
  }
}

/**
 * 把请求体流式写到系统临时目录的随机名文件（0600），返回路径。
 * 字节数超过 LIMITS.importBodyBytes → 删除半成品并抛 413；
 * 读流/写盘中途失败同样清理后上抛。调用方负责最终删除。
 */
async function spoolRequestBody(req: IncomingMessage): Promise<string> {
  const path = join(tmpdir(), `pkms-import-${randomBytes(8).toString('hex')}.json`);
  const out = createWriteStream(path, { mode: 0o600 });
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > LIMITS.importBodyBytes) {
        throw new AppError('PAYLOAD_TOO_LARGE', `导入文档超过 ${LIMITS.importBodyBytes} 字节上限`);
      }
      if (!out.write(buf)) await once(out, 'drain');
    }
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    out.destroy();
    await rm(path, { force: true }).catch(() => undefined);
    throw err;
  }
  return path;
}

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  webDir: string,
  path: string,
  requestId: string,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') throw new AppError('METHOD_NOT_ALLOWED');
  const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
  const filePath = normalize(join(webDir, rel));
  if (!filePath.startsWith(normalize(webDir))) {
    throw new AppError('FORBIDDEN', '路径不被允许');
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new AppError('NOT_FOUND');
    const data = await readFile(filePath);
    const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': type, 'x-request-id': requestId });
    res.end(method === 'HEAD' ? undefined : data);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('NOT_FOUND');
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): void {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'x-request-id': requestId,
    ...extraHeaders,
  });
  res.end(text);
}

function sendError(res: ServerResponse, err: AppError, requestId: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const extra: Record<string, string> = {};
  if (err.code === 'RATE_LIMITED') {
    const sec = err.details?.['retryAfterSec'];
    extra['retry-after'] = String(typeof sec === 'number' ? sec : 60);
  }
  sendJson(res, err.httpStatus, err.toBody(), requestId, extra);
}

export { BIND_HOST };
