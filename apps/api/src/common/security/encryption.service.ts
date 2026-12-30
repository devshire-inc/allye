import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';

/** Optional DI token for the logger used by EncryptionService (defaults to a Nest Logger). */
export const ENCRYPTION_LOGGER = Symbol('ENCRYPTION_LOGGER');

/** The logger surface EncryptionService needs. Log arguments never carry ids, values or ciphertext. */
export interface EncryptionKeyLogger {
  log(message: string): void;
  warn(message: string): void;
}

/** Which key of the ring decrypted a value (ALY-199). */
export type EncryptionKeyUsed = 'current' | 'previous';
export type EncryptionClassification = EncryptionKeyUsed | 'unreadable';

export interface DecryptWithKeyInfoResult {
  plaintext: string;
  key: EncryptionKeyUsed;
}

export interface EncryptionKeyFingerprints {
  current: string;
  previous: string | null;
}

const FINGERPRINT_MESSAGE = 'allye-encryption-key-fingerprint-v1';
const HEX_KEY = /^[a-fA-F0-9]{64}$/;

/**
 * One-way key fingerprint (ALY-199 D-06): the first 12 lowercase hex characters of
 * HMAC-SHA256 keyed with the 32 key bytes (hex trimmed, case-insensitive) over
 * the ASCII message "allye-encryption-key-fingerprint-v1".
 */
export function encryptionKeyFingerprint(keyHex: string): string {
  const key = Buffer.from(keyHex.trim().toLowerCase(), 'hex');
  return crypto.createHmac('sha256', key).update(FINGERPRINT_MESSAGE, 'ascii').digest('hex').slice(0, 12);
}

/**
 * AES-256-GCM Encryption Service for sensitive data like API keys.
 *
 * Security features:
 * - AES-256-GCM authenticated encryption
 * - Random IV per encryption (prevents pattern analysis)
 * - Authentication tag validation (prevents tampering)
 * - Environment-based key management
 *
 * Key ring (ALY-199 D-01): encrypts with ENCRYPTION_KEY only; decrypts with
 * ENCRYPTION_KEY, then the optional decrypt-only ENCRYPTION_KEY_PREVIOUS.
 * The GCM tag rejects the wrong key; the format is unchanged.
 */
@Injectable()
export class EncryptionService implements OnModuleInit {
  private readonly algorithm = 'aes-256-gcm';
  private readonly ivLength = 16; // 128 bits for GCM
  private readonly tagLength = 16; // 128 bits auth tag
  private encryptionKey: Buffer | null = null;
  private previousKey: Buffer | null = null;
  private keyFingerprints: EncryptionKeyFingerprints | null = null;
  private previousKeyUseLogged = false;
  private readonly logger: EncryptionKeyLogger;

  constructor(
    private readonly configService: ConfigService,
    @Optional() @Inject(ENCRYPTION_LOGGER) logger?: EncryptionKeyLogger,
  ) {
    this.logger = logger ?? new Logger(EncryptionService.name);
  }

  onModuleInit() {
    const keyHex = this.configService.get<string>('ENCRYPTION_KEY')?.trim();

    if (!keyHex) {
      throw new Error('ENCRYPTION_KEY environment variable is required');
    }

    // Validate key is 64 hex characters (256 bits)
    if (!HEX_KEY.test(keyHex)) {
      throw new Error('ENCRYPTION_KEY must be 64 hex characters (256 bits)');
    }

    // Empty or whitespace-only counts as unset (AC-02). Errors name the variable, never the value.
    const previousHex = this.configService.get<string>('ENCRYPTION_KEY_PREVIOUS')?.trim() || null;
    if (previousHex !== null) {
      if (!HEX_KEY.test(previousHex)) {
        throw new Error('ENCRYPTION_KEY_PREVIOUS must be 64 hex characters (256 bits)');
      }
      if (previousHex.toLowerCase() === keyHex.toLowerCase()) {
        throw new Error('ENCRYPTION_KEY_PREVIOUS must differ from ENCRYPTION_KEY');
      }
    }

    this.encryptionKey = Buffer.from(keyHex, 'hex');
    this.previousKey = previousHex === null ? null : Buffer.from(previousHex, 'hex');
    this.keyFingerprints = {
      current: encryptionKeyFingerprint(keyHex),
      previous: previousHex === null ? null : encryptionKeyFingerprint(previousHex),
    };
    this.logger.log(
      `encryption_keys_loaded current=${this.keyFingerprints.current} previous=${this.keyFingerprints.previous ?? 'none'}`,
    );
  }

  /**
   * Encrypts plaintext using AES-256-GCM with ENCRYPTION_KEY.
   * Returns format: base64(iv + authTag + ciphertext)
   */
  encrypt(plaintext: string): string {
    const key = this.requireKey();

    const iv = crypto.randomBytes(this.ivLength);
    const cipher = crypto.createCipheriv(this.algorithm, key, iv, {
      authTagLength: this.tagLength,
    });

    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

    const authTag = cipher.getAuthTag();

    // Format: IV (16 bytes) + AuthTag (16 bytes) + Ciphertext
    const combined = Buffer.concat([iv, authTag, encrypted]);

    return combined.toString('base64');
  }

  /**
   * Decrypts ciphertext encrypted with AES-256-GCM, trying ENCRYPTION_KEY then
   * ENCRYPTION_KEY_PREVIOUS. Expects format: base64(iv + authTag + ciphertext)
   */
  decrypt(encryptedData: string): string {
    return this.decryptWithKeyInfo(encryptedData).plaintext;
  }

  /**
   * Like decrypt, but also reports which key decrypted the value. Under neither
   * key it throws the current-key error, exactly as decrypt did before the ring.
   */
  decryptWithKeyInfo(encryptedData: string): DecryptWithKeyInfoResult {
    const key = this.requireKey();
    const combined = this.parse(encryptedData);

    try {
      return { plaintext: this.decryptWith(key, combined), key: 'current' };
    } catch (currentError) {
      if (!this.previousKey) {
        throw currentError;
      }
      let plaintext: string;
      try {
        plaintext = this.decryptWith(this.previousKey, combined);
      } catch {
        throw currentError;
      }
      if (!this.previousKeyUseLogged) {
        this.previousKeyUseLogged = true;
        this.logger.warn('encryption_previous_key_used');
      }
      return { plaintext, key: 'previous' };
    }
  }

  /** Decrypts with ENCRYPTION_KEY alone, ignoring ENCRYPTION_KEY_PREVIOUS. */
  decryptWithCurrentKey(encryptedData: string): string {
    const key = this.requireKey();
    return this.decryptWith(key, this.parse(encryptedData));
  }

  /** Which key decrypts the value, or 'unreadable' (malformed or neither key); never throws on bad data. */
  classify(encryptedData: string): EncryptionClassification {
    this.requireKey();
    try {
      return this.decryptWithKeyInfo(encryptedData).key;
    } catch {
      return 'unreadable';
    }
  }

  /** D-06 fingerprints of the loaded keys (previous is null when unset). */
  fingerprints(): EncryptionKeyFingerprints {
    this.requireKey();
    return { ...(this.keyFingerprints as EncryptionKeyFingerprints) };
  }

  private requireKey(): Buffer {
    if (!this.encryptionKey) {
      throw new Error('Encryption key not initialized');
    }
    return this.encryptionKey;
  }

  private parse(encryptedData: string): Buffer {
    const combined = Buffer.from(encryptedData, 'base64');

    if (combined.length < this.ivLength + this.tagLength + 1) {
      throw new Error('Invalid encrypted data format');
    }
    return combined;
  }

  private decryptWith(key: Buffer, combined: Buffer): string {
    const iv = combined.subarray(0, this.ivLength);
    const authTag = combined.subarray(this.ivLength, this.ivLength + this.tagLength);
    const ciphertext = combined.subarray(this.ivLength + this.tagLength);

    const decipher = crypto.createDecipheriv(this.algorithm, key, iv, {
      authTagLength: this.tagLength,
    });

    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    return decrypted.toString('utf8');
  }

  /**
   * Generate a new encryption key for setup.
   * Run: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   */
  static generateKey(): string {
    return crypto.randomBytes(32).toString('hex');
  }
}
