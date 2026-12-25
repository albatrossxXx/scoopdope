import { DataSource } from 'typeorm';

/**
 * Query performance regression tests.
 *
 * Seeds a representative 10,000-row dataset and asserts that the most common
 * queries execute within a configurable time budget (default 100 ms).
 *
 * Thresholds can be overridden via environment variables to ease local
 * development, e.g. QUERY_PERF_THRESHOLD_MS=250.
 */

const DEFAULT_THRESHOLD_MS = 100;
const SEED_ROWS = 10_000;

function getThresholdMs(): number {
  const raw = process.env.QUERY_PERF_THRESHOLD_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_THRESHOLD_MS;
}

interface QueryCase {
  name: string;
  sql: string;
  params?: unknown[];
}

const QUERY_CASES: QueryCase[] = [
  {
    name: 'find courses by category',
    sql: `SELECT c.* FROM courses c WHERE c.category_id = $1 ORDER BY c.created_at DESC LIMIT 50`,
    params: [1],
  },
  {
    name: 'find enrollment by user+course',
    sql: `SELECT e.* FROM enrollments e WHERE e.user_id = $1 AND e.course_id = $2 LIMIT 1`,
    params: [1, 1],
  },
  {
    name: 'get leaderboard top 100',
    sql: `SELECT u.id, u.username, SUM(p.points) AS total_points
          FROM users u
          JOIN points p ON p.user_id = u.id
          GROUP BY u.id, u.username
          ORDER BY total_points DESC
          LIMIT 100`,
  },
  {
    name: 'full-text search',
    sql: `SELECT c.* FROM courses c
          WHERE to_tsvector('english', c.title || ' ' || COALESCE(c.description, ''))
                @@ plainto_tsquery('english', $1)
          LIMIT 50`,
    params: ['javascript'],
  },
];

/**
 * Runs EXPLAIN (ANALYZE, BUFFERS) and extracts the reported Execution Time (ms).
 */
async function measureExecutionTimeMs(
  dataSource: DataSource,
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const rows: Array<Record<string, string>> = await dataSource.query(
    `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
    params,
  );
  const planText = rows.map((row) => Object.values(row)[0]).join('\n');
  const match = planText.match(/Execution Time:\s*([0-9.]+)\s*ms/);
  if (!match) {
    throw new Error(`Could not parse Execution Time from EXPLAIN output:\n${planText}`);
  }
  return Number(match[1]);
}

describe('Query performance regression', () => {
  let dataSource: DataSource;
  const thresholdMs = getThresholdMs();

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USERNAME ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_DATABASE ?? 'test',
      synchronize: false,
    });
    await dataSource.initialize();

    await dataSource.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS categories (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS courses (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        category_id INTEGER NOT NULL REFERENCES categories(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS enrollments (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        course_id INTEGER NOT NULL REFERENCES courses(id)
      );
      CREATE TABLE IF NOT EXISTS points (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        points INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_courses_category ON courses(category_id);
      CREATE INDEX IF NOT EXISTS idx_enrollments_user_course ON enrollments(user_id, course_id);
      CREATE INDEX IF NOT EXISTS idx_points_user ON points(user_id);
    `);

    await dataSource.query(`TRUNCATE users, categories, courses, enrollments, points RESTART IDENTITY CASCADE`);

    // Seed a representative 10,000-row dataset.
    await dataSource.query(`
      INSERT INTO categories (name)
      SELECT 'category-' || g FROM generate_series(1, 100) g;

      INSERT INTO users (username)
      SELECT 'user-' || g FROM generate_series(1, ${SEED_ROWS}) g;

      INSERT INTO courses (title, description, category_id)
      SELECT
        'Course ' || g || CASE WHEN g % 10 = 0 THEN ' javascript' ELSE '' END,
        'Description for course ' || g,
        (g % 100) + 1
      FROM generate_series(1, ${SEED_ROWS}) g;

      INSERT INTO enrollments (user_id, course_id)
      SELECT (g % ${SEED_ROWS}) + 1, (g % ${SEED_ROWS}) + 1
      FROM generate_series(1, ${SEED_ROWS}) g;

      INSERT INTO points (user_id, points)
      SELECT (g % ${SEED_ROWS}) + 1, (g % 100)
      FROM generate_series(1, ${SEED_ROWS}) g;
    `);

    await dataSource.query(`ANALYZE`);
  }, 120_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it.each(QUERY_CASES)('$name executes in under ${thresholdMs} ms', async ({ sql, params }) => {
    const executionTimeMs = await measureExecutionTimeMs(dataSource, sql, params);
    expect(executionTimeMs).toBeLessThan(thresholdMs);
  });
});
