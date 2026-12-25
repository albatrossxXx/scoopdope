export interface CursorPayload {
  createdAt: string;
  id: string;
}

/**
 * Encode the last seen (created_at, id) tuple into an opaque base64 cursor token.
 */
export function encodeCursor(createdAt: Date | string, id: string | number): string {
  const payload: CursorPayload = {
    createdAt: createdAt instanceof Date ? createdAt.toISOString() : createdAt,
    id: String(id),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/**
 * Decode a cursor token. Returns null when the token is malformed so callers
 * can respond with a 400 and a clear error message.
 */
export function decodeCursor(cursor: string): CursorPayload | null {
  if (!cursor || typeof cursor !== 'string') {
    return null;
  }

  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as Partial<CursorPayload>;

    if (
      !parsed ||
      typeof parsed.createdAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      parsed.createdAt.length === 0 ||
      parsed.id.length === 0
    ) {
      return null;
    }

    const date = new Date(parsed.createdAt);
    if (Number.isNaN(date.getTime())) {
      return null;
    }

    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

/**
 * Build the keyset pagination predicate and ordering for a (created_at, id)
 * cursor query. Returns the WHERE clause fragment and its bound parameters.
 */
export function buildKeysetCondition(
  cursor: CursorPayload | null,
  paramOffset = 1,
): { whereClause: string; params: unknown[] } {
  if (!cursor) {
    return { whereClause: '', params: [] };
  }

  const createdAtParam = `$${paramOffset}`;
  const idParam = `$${paramOffset + 1}`;

  return {
    whereClause: `(created_at, id) < (${createdAtParam}, ${idParam})`,
    params: [cursor.createdAt, cursor.id],
  };
}

/**
 * Compute the next cursor from the last row of a result page. Returns null
 * when the page is empty or when there are no more results.
 */
export function getNextCursor<T extends { createdAt?: Date | string; created_at?: Date | string; id: string | number }>(
  rows: T[],
  hasMore: boolean,
): string | null {
  if (!hasMore || rows.length === 0) {
    return null;
  }

  const last = rows[rows.length - 1];
  const createdAt = last.createdAt ?? last.created_at;
  if (createdAt === undefined) {
    return null;
  }

  return encodeCursor(createdAt, last.id);
}
