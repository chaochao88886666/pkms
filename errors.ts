/**
 * 统一错误模型（架构 D4）。
 * 响应格式：{ error: { code, message, details? } }。
 * message 面向用户，禁止包含堆栈、文件路径、SQL 原文或内部配置。
 */

export const ERROR_HTTP_STATUS = {
  VALIDATION_ERROR: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  PREVIEW_EXPIRED: 410,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  PREVIEW_REQUIRED: 428,
  RATE_LIMITED: 429,
  DB_INTEGRITY: 500,
  INTERNAL: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_HTTP_STATUS;

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

const DEFAULT_MESSAGES: Record<ErrorCode, string> = {
  VALIDATION_ERROR: '请求参数不合法',
  FORBIDDEN: '请求被拒绝',
  NOT_FOUND: '资源不存在',
  METHOD_NOT_ALLOWED: '方法不允许',
  CONFLICT: '数据已被修改，请刷新后重试',
  PREVIEW_EXPIRED: '预览已过期，请重新操作',
  PAYLOAD_TOO_LARGE: '请求内容过大',
  UNSUPPORTED_MEDIA_TYPE: '不支持的内容类型',
  PREVIEW_REQUIRED: '该操作需要先预览确认',
  RATE_LIMITED: '请求过于频繁，请稍后再试',
  DB_INTEGRITY: '数据库完整性异常，服务已停止写入',
  INTERNAL: '服务器内部错误',
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? DEFAULT_MESSAGES[code]);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = ERROR_HTTP_STATUS[code];
    this.details = details;
  }

  toBody(): ErrorBody {
    const body: ErrorBody = { error: { code: this.code, message: this.message } };
    if (this.details !== undefined) {
      body.error.details = this.details;
    }
    return body;
  }
}

/** 把任意抛出的异常收敛为 AppError；未知异常一律 INTERNAL，且不透传原始信息。 */
export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  return new AppError('INTERNAL');
}
