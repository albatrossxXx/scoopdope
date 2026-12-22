import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddStudySessionsActiveUniqueIndex1757000000000
  implements MigrationInterface
{
  name = 'AddStudySessionsActiveUniqueIndex1757000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Deduplicate existing active sessions: keep the most recent row per
    // (user_id, course_id) and close the older duplicates so the unique
    // index can be created without failing on existing data.
    await queryRunner.query(`
      WITH ranked AS (
        SELECT
          id,
          ROW_NUMBER() OVER (
            PARTITION BY user_id, course_id
            ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
          ) AS rn
        FROM study_sessions
        WHERE ended_at IS NULL
      )
      UPDATE study_sessions
      SET ended_at = NOW()
      WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_study_sessions_active
      ON study_sessions (user_id, course_id)
      WHERE ended_at IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS idx_study_sessions_active`);
  }
}