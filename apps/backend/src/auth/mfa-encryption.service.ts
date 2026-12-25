import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

/** Marks values produced by this module: `mfa1:<iv>:<authTag>:<ciphertext>` (hex). */
export const MFA_CIPHERTEXT_PREFIX = 'mfa1:';

export function parseMfaKey(hexKey: string | undefined): Buffer {
  if (!hexKey || !/^[0-9a-f]{64}$/i.test(hexKey)) {
    throw new Error('MFA_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hex characters');
  }
  return Buffer.from(hexKey, 'hex');
}

export function encryptMfaSecret(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), data].map((part) => part.toString('hex'));
  return MFA_CIPHERTEXT_PREFIX + parts.join(':');
}

export function decryptMfaSecret(ciphertext: string, key: Buffer): string {
  if (!ciphertext.startsWith(MFA_CIPHERTEXT_PREFIX)) {
    throw new Error('MFA secret is not in the expected encrypted format');
  }
  const [iv, authTag, data] = ciphertext
    .slice(MFA_CIPHERTEXT_PREFIX.length)
    .split(':')
    .map((part) => Buffer.from(part, 'hex'));
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** Encrypts TOTP secrets at rest with a key dedicated to MFA (AES-256-GCM). */
@Injectable()
export class MfaEncryptionService {
  constructor(private readonly configService: ConfigService) {}

  encrypt(plaintext: string): string {
    return encryptMfaSecret(plaintext, this.key());
  }

  decrypt(ciphertext: string): string {
    return decryptMfaSecret(ciphertext, this.key());
  }

  // Resolved on use so environments that never touch MFA can boot without a key.
  // Production is stricter: the config schema requires it at startup.
  private key(): Buffer {
    return parseMfaKey(this.configService.get<string>('mfa.encryptionKey'));
  }
}
