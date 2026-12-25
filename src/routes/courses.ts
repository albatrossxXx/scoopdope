import { Router, Request, Response } from 'express';
import { Pool } from 'pg';

const router = Router();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

interface CursorPayload {
  created_at: string;
  id: string;
}

function encodeCursor(createdAt: Date | string, id: string): string {
  const payload: CursorPayload = {
    created_at: new Date(createdAt).toISOString(),
    id: String(id),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function decodeCursor(token: string): CursorPayload {
  let parsed: unknown;
  try {
    const json = Buffer.from(token, 'base64').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Invalid cursor: unable to decode token');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as CursorPayload).created_at !== 'string' ||
    typeof (parsed as CursorPayload).id !== 'string' ||
    Number.isNaN(Date.parse((parsed as CursorPayload).created_at))
  ) {
    throw new Error('Invalid cursor: malformed payload');
  }
  return parsed as CursorPayload;
}

function parseLimit(raw: unknown, fallback = 20, max = 100): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

router.get('/courses', async (req: Request, res: Response) => {
  const limit = parseLimit(req.query.limit);
  let cursor: CursorPayload | null = null;

  if (typeof req.query.cursor === 'string' && req.query.cursor.length > 0) {
    try {
      cursor = decodeCursor(req.query.cursor);
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message });
    }
  }

  try {
    const params: unknown[] = [limit + 1];
    let whereClause = '';
    if (cursor) {
      params.push(cursor.created_at, cursor.id);
      whereClause = 'WHERE (created_at, id) < ($2, $3)';
    }

    const result = await pool.query(
      `SELECT id, title, description, created_at
       FROM courses
       ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      params
    );

    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;

    return res.json({ data: rows, nextCursor });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch courses' });
  }
});

router.get('/enrollments', async (req: Request, res: Response) => {
  const limit = parseLimit(req.query.limit);
  let cursor: CursorPayload | null = null;

  if (typeof req.query.cursor === 'string' && req.query.cursor.length > 0) {
    try {
      cursor = decodeCursor(req.query.cursor);
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message });
    }
  }

  try {
    const params: unknown[] = [limit + 1];
    let whereClause = '';
    if (cursor) {
      params.push(cursor.created_at, cursor.id);
      whereClause = 'WHERE (created_at, id) < ($2, $3)';
    }

    const result = await pool.query(
      `SELECT id, course_id, user_id, created_at
       FROM enrollments
       ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      params
    );

    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;

    return res.json({ data: rows, nextCursor });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch enrollments' });
  }
});

export default router;
