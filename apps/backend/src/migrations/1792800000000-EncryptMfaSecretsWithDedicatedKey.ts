import { MigrationInterface, QueryRunner } from 'typeorm';
import * as crypto from 'crypto';
import {
  MFA_CIPHERTEXT_PREFIX,
  decryptMfaSecret,
  encryptMfaSecret,
  parseMfaKey,
} from '../auth/mfa-encryption.service';

// Must match EncryptionService, which encrypted MFA secrets before this migration.
const LEGACY_ALGORITHM = 'aes-256-cbc';
const legacyKey = () =>
  crypto.scryptSync(
    process.env.ENCRYPTION_KEY || 'default-very-long-and-secure-secret-key-32-chars-long',
    'salt',
    32
  );

function readExistingSecret(stored: string, key: Buffer): string {
  // Raw base32 TOTP secret that was never encrypted
  if (/^[A-Z2-7]+=*$/.test(stored)) return stored;

  const [iv, data] = stored.split(':');
  const decipher = crypto.createDecipheriv(LEGACY_ALGORITHM, key, Buffer.from(iv, 'hex'));
  return decipher.update(data, 'hex', 'utf8') + decipher.final('utf8');
}

/**
 * Re-encrypts every stored TOTP secret (plaintext or legacy AES-CBC) with
 * MFA_ENCRYPTION_KEY. The column stays nullable: NULL means "not enrolled".
 * Any unreadable secret aborts the migration rather than silently disabling MFA.
 */
export class EncryptMfaSecretsWithDedicatedKey1792800000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const users = await this.findUsers(queryRunner, 'NOT LIKE');
    if (users.length === 0) return;

    const key = parseMfaKey(process.env.MFA_ENCRYPTION_KEY);
    const oldKey = legacyKey();
    for (const { id, mfaSecret } of users) {
      await this.save(queryRunner, id, encryptMfaSecret(readExistingSecret(mfaSecret, oldKey), key));
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const users = await this.findUsers(queryRunner, 'LIKE');
    if (users.length === 0) return;

    const key = parseMfaKey(process.env.MFA_ENCRYPTION_KEY);
    const oldKey = legacyKey();
    for (const { id, mfaSecret } of users) {
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv(LEGACY_ALGORITHM, oldKey, iv);
      const data = cipher.update(decryptMfaSecret(mfaSecret, key), 'utf8', 'hex') + cipher.final('hex');
      await this.save(queryRunner, id, `${iv.toString('hex')}:${data}`);
    }
  }

  private findUsers(
    queryRunner: QueryRunner,
    operator: 'LIKE' | 'NOT LIKE'
  ): Promise<{ id: string; mfaSecret: string }[]> {
    return queryRunner.query(
      `SELECT "id", "mfaSecret" FROM "users" WHERE "mfaSecret" <> '' AND "mfaSecret" ${operator} $1`,
      [`${MFA_CIPHERTEXT_PREFIX}%`]
    );
  }

  private save(queryRunner: QueryRunner, id: string, mfaSecret: string): Promise<unknown> {
    return queryRunner.query(`UPDATE "users" SET "mfaSecret" = $1 WHERE "id" = $2`, [mfaSecret, id]);
  }
}
