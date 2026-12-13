/** SQLite 约束错误识别：把驱动异常翻译为业务错误时使用。 */

export function isUniqueViolation(err: unknown, needle?: string): boolean {
  if (!(err instanceof Error)) return false;
  if (!err.message.includes('UNIQUE constraint failed')) return false;
  return needle === undefined || err.message.includes(needle);
}

export function isForeignKeyViolation(err: unknown): boolean {
  return err instanceof Error && err.message.includes('FOREIGN KEY constraint failed');
}

export function isCheckViolation(err: unknown): boolean {
  return err instanceof Error && err.message.includes('CHECK constraint failed');
}
