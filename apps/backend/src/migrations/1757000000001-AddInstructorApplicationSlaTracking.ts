import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddInstructorApplicationSlaTracking1757000000001
  implements MigrationInterface
{
  name = 'AddInstructorApplicationSlaTracking1757000000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "instructor_applications" ADD COLUMN "submitted_at" TIMESTAMP NOT NULL DEFAULT NOW()`,
    );

    await queryRunner.query(
      `ALTER TABLE "instructor_applications" ADD COLUMN "sla_breach_at" TIMESTAMP`,
    );

    // Backfill submitted_at from created_at for existing rows
    await queryRunner.query(
      `UPDATE "instructor_applications" SET "submitted_at" = "created_at" WHERE "submitted_at" IS NULL OR "submitted_at" = NOW()`,
    );

    // Backfill sla_breach_at = submitted_at + 7 days for existing rows
    await queryRunner.query(
      `UPDATE "instructor_applications" SET "sla_breach_at" = "submitted_at" + INTERVAL '7 days' WHERE "sla_breach_at" IS NULL`,
    );

    // Index to support the reminder query: status = 'pending' AND sla_breach_at < NOW()
    await queryRunner.query(
      `CREATE INDEX "IDX_instructor_applications_status_sla_breach_at" ON "instructor_applications" ("status", "sla_breach_at")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "IDX_instructor_applications_status_sla_breach_at"`,
    );

    await queryRunner.query(
      `ALTER TABLE "instructor_applications" DROP COLUMN "sla_breach_at"`,
    );

    await queryRunner.query(
      `ALTER TABLE "instructor_applications" DROP COLUMN "submitted_at"`,
    );
  }
}