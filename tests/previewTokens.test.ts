import { describe, expect, it } from 'vitest';
import { PreviewTokens } from '../src/services/previewTokens.js';
import { AppError } from '../src/shared/errors.js';

function code(fn: () => void): string {
  try {
    fn();
  } catch (err) {
    return (err as AppError).code;
  }
  throw new Error('应抛 AppError');
}

describe('预览令牌（D6）', () => {
  it('签发→消费成功；令牌为高熵随机串且每次不同', () => {
    const tokens = new PreviewTokens();
    const a = tokens.issue('import', 'hash-a', null);
    const b = tokens.issue('import', 'hash-a', null);
    expect(a.token).not.toBe(b.token);
    expect(a.token.length).toBeGreaterThanOrEqual(40);
    expect(a.expiresAt).toBeGreaterThan(Date.now());
    tokens.consume(a.token, 'import', 'hash-a', null);
  });

  it('服务端只存摘要：内部键不含令牌原文', () => {
    const tokens = new PreviewTokens();
    const { token } = tokens.issue('restore', 'h', 'backup-x.db');
    const store = (tokens as unknown as { store: Map<string, unknown> }).store;
    const keys = [...store.keys()];
    expect(keys.length).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[0]).not.toBe(token);
    // 记录中也不含令牌原文
    expect(JSON.stringify([...store.values()])).not.toContain(token);
  });

  it('缺失令牌 → 428 PREVIEW_REQUIRED', () => {
    const tokens = new PreviewTokens();
    expect(code(() => tokens.consume(undefined, 'import', 'h', null))).toBe('PREVIEW_REQUIRED');
    expect(code(() => tokens.consume('', 'import', 'h', null))).toBe('PREVIEW_REQUIRED');
  });

  it('未知令牌 → 410；消费后重放 → 410（一次性）', () => {
    const tokens = new PreviewTokens();
    expect(code(() => tokens.consume('nonexistent-token-value', 'import', 'h', null))).toBe('PREVIEW_EXPIRED');
    const { token } = tokens.issue('import', 'h', null);
    tokens.consume(token, 'import', 'h', null);
    expect(code(() => tokens.consume(token, 'import', 'h', null))).toBe('PREVIEW_EXPIRED');
  });

  it('过期 → 410，且过期条目被清理', () => {
    let t = 1_000_000;
    const tokens = new PreviewTokens(() => t, 60_000);
    const { token } = tokens.issue('import', 'h', null);
    expect(tokens.size).toBe(1);
    t += 60_001;
    expect(code(() => tokens.consume(token, 'import', 'h', null))).toBe('PREVIEW_EXPIRED');
    expect(tokens.size).toBe(0);
  });

  it('操作类型不匹配 → 410；目标不匹配 → 410', () => {
    const tokens = new PreviewTokens();
    const { token } = tokens.issue('restore', 'h', 'backup-a.db');
    expect(code(() => tokens.consume(token, 'import', 'h', null))).toBe('PREVIEW_EXPIRED');
    const second = tokens.issue('restore', 'h', 'backup-a.db');
    expect(code(() => tokens.consume(second.token, 'restore', 'h', 'backup-b.db'))).toBe('PREVIEW_EXPIRED');
  });

  it('内容摘要不匹配 → 409 CONFLICT（且令牌未被消耗，可在有效期内重试正确内容）', () => {
    const tokens = new PreviewTokens();
    const { token } = tokens.issue('import', 'hash-right', null);
    expect(code(() => tokens.consume(token, 'import', 'hash-wrong', null))).toBe('CONFLICT');
    // 摘要错误不消耗令牌：用正确摘要仍可消费
    tokens.consume(token, 'import', 'hash-right', null);
  });
});
