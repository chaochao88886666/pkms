import { describe, expect, it } from 'vitest';
import { AppError, ERROR_HTTP_STATUS, toAppError } from '../src/shared/errors.js';

describe('统一错误模型', () => {
  it('错误码到 HTTP 状态的映射稳定', () => {
    expect(ERROR_HTTP_STATUS.VALIDATION_ERROR).toBe(400);
    expect(ERROR_HTTP_STATUS.NOT_FOUND).toBe(404);
    expect(ERROR_HTTP_STATUS.CONFLICT).toBe(409);
    expect(ERROR_HTTP_STATUS.PREVIEW_REQUIRED).toBe(428);
    expect(ERROR_HTTP_STATUS.PAYLOAD_TOO_LARGE).toBe(413);
  });
  it('toBody 形状固定且不含堆栈', () => {
    const err = new AppError('NOT_FOUND');
    const body = err.toBody();
    expect(body.error.code).toBe('NOT_FOUND');
    expect(typeof body.error.message).toBe('string');
    expect(JSON.stringify(body)).not.toMatch(/stack|\/home\/|node_modules/);
  });
  it('未知异常收敛为 INTERNAL 且不透传原始信息', () => {
    const secret = new Error('boom at /home/example/secret.ts: DB password leaked');
    const wrapped = toAppError(secret);
    expect(wrapped.code).toBe('INTERNAL');
    expect(wrapped.message).not.toContain('secret');
    expect(wrapped.message).not.toContain('password');
    expect(JSON.stringify(wrapped.toBody())).not.toContain('/home/');
  });
  it('AppError 原样透传', () => {
    const err = new AppError('CONFLICT');
    expect(toAppError(err)).toBe(err);
  });
});
