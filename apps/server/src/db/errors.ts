/**
 * Returns true if the given error represents a PostgreSQL unique constraint violation (SQLSTATE 23505).
 */
export function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  return record.code === '23505' || record.cause?.code === '23505';
}
