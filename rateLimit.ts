/**
 * 基础限流（阶段 10 落实 docs/03 架构图中 HTTP 层「限流」职责，此前未实现）。
 * 威胁模型定位：本机单用户应用，请求只来自 127.0.0.1，按来源 IP 分桶没有意义，
 * 故采用全局固定窗口计数——防的是本机失控脚本/误操作把服务打满，而非多租户公平。
 * 两桶：写请求（POST/PUT/PATCH/DELETE）与 API 总请求；/api/v1/health 不计（便于探活）。
 * 超限 → 429 RATE_LIMITED，响应带 Retry-After（秒）。
 * 阈值远高于正常使用（编辑自动保存约 ≤75 次/分钟），正常用户不会被误伤；有测试锁定。
 */
import { AppError } from '../shared/errors.js';

export interface RateLimitOptions {
  windowMs?: number;
  /** 窗口内写请求上限 */
  mutationLimit?: number;
  /** 窗口内 API 总请求上限 */
  totalLimit?: number;
  now?: () => number;
}

export const RATE_DEFAULTS = {
  windowMs: 60_000,
  mutationLimit: 300,
  totalLimit: 1500,
} as const;

export class RateLimiter {
  private windowStart = 0;
  private mutations = 0;
  private total = 0;
  private readonly windowMs: number;
  private readonly mutationLimit: number;
  private readonly totalLimit: number;
  private readonly now: () => number;

  constructor(opts: RateLimitOptions = {}) {
    this.windowMs = opts.windowMs ?? RATE_DEFAULTS.windowMs;
    this.mutationLimit = opts.mutationLimit ?? RATE_DEFAULTS.mutationLimit;
    this.totalLimit = opts.totalLimit ?? RATE_DEFAULTS.totalLimit;
    this.now = opts.now ?? Date.now;
  }

  /** 在处理请求前调用；超限抛 RATE_LIMITED（details.retryAfterSec）。 */
  check(input: { method: string; path: string }): void {
    if (input.path === '/api/v1/health') return;
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.mutations = 0;
      this.total = 0;
    }
    this.total++;
    const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(input.method.toUpperCase());
    if (isMutation) this.mutations++;
    const retryAfterSec = Math.max(1, Math.ceil((this.windowStart + this.windowMs - t) / 1000));
    if (this.total > this.totalLimit || (isMutation && this.mutations > this.mutationLimit)) {
      throw new AppError('RATE_LIMITED', '请求过于频繁，请稍后再试', { retryAfterSec });
    }
  }
}
