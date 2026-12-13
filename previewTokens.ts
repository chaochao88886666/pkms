/**
 * 两阶段预览令牌（docs/03 D6）：导入/恢复等破坏性操作必须先 preview 拿令牌、
 * 再 apply 提交。安全边界：
 * - 令牌 = 32 字节安全随机数，仅在 preview 响应中出现一次；
 * - 服务端只存令牌的 SHA-256 摘要（内存 Map），不存令牌原文、不写日志；
 * - 绑定操作类型 + 内容摘要 + 目标（如备份文件名）；任一不符即拒绝；
 * - 10 分钟过期、一次性消费（校验通过即删除，重放必失败）；
 * - 过期条目在每次 issue/consume 时顺带清理（sweep），存储规模有界。
 */
import { randomBytes } from 'node:crypto';
import { AppError } from '../shared/errors.js';
import { sha256Hex } from '../shared/canonical.js';

export type PreviewOp = 'import' | 'restore' | 'prune-backups';

interface PreviewRecord {
  op: PreviewOp;
  contentHash: string;
  target: string | null;
  expiresAt: number;
}

export const PREVIEW_TTL_MS = 600_000; // 10 分钟（D6）

export class PreviewTokens {
  private readonly store = new Map<string, PreviewRecord>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = PREVIEW_TTL_MS,
  ) {}

  private sweep(): void {
    const t = this.now();
    for (const [key, rec] of this.store) {
      if (rec.expiresAt <= t) this.store.delete(key);
    }
  }

  /** 当前未过期令牌数（测试/观测用）。 */
  get size(): number {
    this.sweep();
    return this.store.size;
  }

  issue(op: PreviewOp, contentHash: string, target: string | null): { token: string; expiresAt: number } {
    this.sweep();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + this.ttlMs;
    this.store.set(sha256Hex(token), { op, contentHash, target, expiresAt });
    return { token, expiresAt };
  }

  /**
   * 校验并消费令牌：缺失 → 428；不存在/过期/已用/类型或目标不符 → 410；
   * 内容摘要不符 → 409（内容在预览后发生变化）。校验通过即删除（一次性，
   * 即使后续执行失败也不能重放，需重新预览）。
   */
  consume(token: string | null | undefined, op: PreviewOp, contentHash: string, target: string | null): void {
    if (token === undefined || token === null || token === '') {
      throw new AppError('PREVIEW_REQUIRED', '该操作必须先预览确认');
    }
    this.sweep();
    const key = sha256Hex(token);
    const rec = this.store.get(key);
    if (rec === undefined) {
      throw new AppError('PREVIEW_EXPIRED', '预览已过期或令牌无效，请重新预览');
    }
    if (rec.op !== op || rec.target !== target) {
      throw new AppError('PREVIEW_EXPIRED', '预览令牌与当前操作不匹配，请重新预览');
    }
    if (rec.contentHash !== contentHash) {
      throw new AppError('CONFLICT', '内容与预览时不一致，请重新预览确认');
    }
    this.store.delete(key);
  }
}
