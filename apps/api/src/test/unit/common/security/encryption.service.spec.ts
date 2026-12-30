import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  ENCRYPTION_LOGGER,
  EncryptionKeyLogger,
  EncryptionService,
  encryptionKeyFingerprint,
} from '../../../../common/security/encryption.service.js';

// Generated test keys only (ALY-199 D-20): never a real key, never real data.
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_C = 'c'.repeat(64);

interface FingerprintVector {
  message: string;
  vectors: { name: string; key: string; fingerprint: string }[];
}

const vector = JSON.parse(
  readFileSync(join(__dirname, '../../../fixtures/encryption-key-fingerprint.vector.json'), 'utf8'),
) as FingerprintVector;

function fakeConfig(values: Record<string, string | undefined>): ConfigService {
  return { get: (name: string) => values[name] } as unknown as ConfigService;
}

function fakeLogger(): jest.Mocked<EncryptionKeyLogger> {
  return { log: jest.fn(), warn: jest.fn() };
}

function makeService(
  current: string | undefined,
  previous?: string,
  logger: EncryptionKeyLogger = fakeLogger(),
): EncryptionService {
  const service = new EncryptionService(
    fakeConfig({ ENCRYPTION_KEY: current, ENCRYPTION_KEY_PREVIOUS: previous }),
    logger,
  );
  service.onModuleInit();
  return service;
}

function loggedText(logger: jest.Mocked<EncryptionKeyLogger>): string {
  return JSON.stringify([...logger.log.mock.calls, ...logger.warn.mock.calls]);
}

describe('EncryptionService', () => {
  describe('Nest wiring', () => {
    it('resolves without an injected logger and initializes from ConfigService', async () => {
      const module: TestingModule = await Test.createTestingModule({
        providers: [EncryptionService, { provide: ConfigService, useValue: fakeConfig({ ENCRYPTION_KEY: KEY_A }) }],
      }).compile();
      const service = module.get(EncryptionService);
      service.onModuleInit();
      expect(service.decrypt(service.encrypt('hello'))).toBe('hello');
    });

    it('uses a logger provided under ENCRYPTION_LOGGER', async () => {
      const logger = fakeLogger();
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          EncryptionService,
          { provide: ConfigService, useValue: fakeConfig({ ENCRYPTION_KEY: KEY_A }) },
          { provide: ENCRYPTION_LOGGER, useValue: logger },
        ],
      }).compile();
      module.get(EncryptionService).onModuleInit();
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('encryption_keys_loaded'));
    });
  });

  describe('onModuleInit: ENCRYPTION_KEY', () => {
    it('initializes with a valid key', () => {
      expect(() => makeService(KEY_A)).not.toThrow();
    });

    it('throws when ENCRYPTION_KEY is missing', () => {
      expect(() => makeService(undefined)).toThrow('ENCRYPTION_KEY environment variable is required');
    });

    it('throws when ENCRYPTION_KEY is not 64 hex chars', () => {
      expect(() => makeService('too-short')).toThrow('ENCRYPTION_KEY must be 64 hex characters');
    });

    it('throws when ENCRYPTION_KEY has non-hex characters', () => {
      expect(() => makeService('g'.repeat(64))).toThrow('ENCRYPTION_KEY must be 64 hex characters');
    });

    it('trims ENCRYPTION_KEY before validation (D-01)', () => {
      const padded = makeService(`  ${KEY_A}\n`);
      const plain = makeService(KEY_A);
      expect(plain.decrypt(padded.encrypt('x'))).toBe('x');
    });
  });

  describe('onModuleInit: ENCRYPTION_KEY_PREVIOUS (AC-02)', () => {
    it.each([
      ['too short', 'abc'],
      ['non-hex', 'z'.repeat(64)],
      ['65 hex', 'a'.repeat(65)],
    ])('refuses a malformed value (%s) naming the variable but never the value', (_label, bad) => {
      let message = '';
      try {
        makeService(KEY_A, bad);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('ENCRYPTION_KEY_PREVIOUS');
      expect(message).not.toContain(bad);
      expect(message).not.toContain(KEY_A);
    });

    it('refuses a value equal to ENCRYPTION_KEY ignoring case and whitespace', () => {
      const upper = 'AB'.repeat(32);
      let message = '';
      try {
        makeService('ab'.repeat(32), ` ${upper} `);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('ENCRYPTION_KEY_PREVIOUS');
      expect(message.toLowerCase()).not.toContain('abab');
    });

    it.each([[''], ['   '], ['\n\t ']])('treats an empty or whitespace-only value (%j) as unset', (empty) => {
      const logger = fakeLogger();
      const service = makeService(KEY_A, empty, logger);
      expect(service.fingerprints().previous).toBeNull();
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('previous=none'));
    });

    it('accepts an upper-case, whitespace-padded previous key', () => {
      const writer = makeService(KEY_B);
      const reader = makeService(KEY_A, `  ${KEY_B.toUpperCase()}\n`);
      expect(reader.decrypt(writer.encrypt('padded'))).toBe('padded');
    });
  });

  describe('encrypt / decrypt with one key', () => {
    let service: EncryptionService;

    beforeEach(() => {
      service = makeService(KEY_A);
    });

    it('round-trips a string', () => {
      const encrypted = service.encrypt('my-secret-api-key-12345');
      expect(encrypted).not.toBe('my-secret-api-key-12345');
      expect(service.decrypt(encrypted)).toBe('my-secret-api-key-12345');
    });

    it('produces different ciphertexts for the same plaintext (random IV)', () => {
      expect(service.encrypt('same-text')).not.toBe(service.encrypt('same-text'));
    });

    it('keeps the format base64(iv16 || tag16 || ciphertext)', () => {
      const raw = Buffer.from(service.encrypt('abcd'), 'base64');
      expect(raw.length).toBe(16 + 16 + 4);
    });

    it('encrypts an empty string but decrypt throws (ciphertext too short)', () => {
      expect(() => service.decrypt(service.encrypt(''))).toThrow('Invalid encrypted data format');
    });

    it('handles unicode and long text', () => {
      const unicode = '🔐 chave secreta: ñoño';
      expect(service.decrypt(service.encrypt(unicode))).toBe(unicode);
      const long = 'x'.repeat(10000);
      expect(service.decrypt(service.encrypt(long))).toBe(long);
    });
  });

  describe('key ring (AC-01)', () => {
    it('encrypts with ENCRYPTION_KEY only and decrypts values written under either key', () => {
      const ring = makeService(KEY_A, KEY_B);
      const onlyA = makeService(KEY_A);
      const onlyB = makeService(KEY_B);

      const written = ring.encrypt('from-ring');
      expect(onlyA.decrypt(written)).toBe('from-ring');
      expect(() => onlyB.decrypt(written)).toThrow();

      expect(ring.decrypt(onlyA.encrypt('under-a'))).toBe('under-a');
      expect(ring.decrypt(onlyB.encrypt('under-b'))).toBe('under-b');
    });
  });

  describe('failures under neither key (AC-03)', () => {
    const ring = () => makeService(KEY_A, KEY_B);

    it('fails with the GCM authentication error for a value written under a third key', () => {
      const foreign = makeService(KEY_C).encrypt('foreign');
      expect(() => ring().decrypt(foreign)).toThrow('Unsupported state or unable to authenticate data');
      expect(() => makeService(KEY_A).decrypt(foreign)).toThrow('Unsupported state or unable to authenticate data');
    });

    it('fails with the GCM authentication error for tampered data', () => {
      const tampered = Buffer.from(ring().encrypt('test'), 'base64');
      tampered[0] = tampered[0] ^ 0xff;
      expect(() => ring().decrypt(tampered.toString('base64'))).toThrow(
        'Unsupported state or unable to authenticate data',
      );
    });

    it.each([
      ['empty', ''],
      ['non-base64', '%%%***'],
      ['under 33 bytes', Buffer.from('short').toString('base64')],
      ['truncated tag', randomBytes(20).toString('base64')],
    ])('fails with "Invalid encrypted data format" for malformed input (%s)', (_label, input) => {
      expect(() => ring().decrypt(input)).toThrow('Invalid encrypted data format');
      expect(ring().classify(input)).toBe('unreadable');
    });

    it('throws when the key is not initialized', () => {
      const fresh = new EncryptionService(fakeConfig({ ENCRYPTION_KEY: KEY_A }), fakeLogger());
      expect(() => fresh.encrypt('test')).toThrow('Encryption key not initialized');
      expect(() => fresh.decrypt('dGVzdA==')).toThrow('Encryption key not initialized');
    });
  });

  describe('logging (AC-03)', () => {
    it('logs encryption_previous_key_used once across two previous-key decrypts, with no value', () => {
      const logger = fakeLogger();
      const ring = makeService(KEY_A, KEY_B, logger);
      const underB1 = makeService(KEY_B).encrypt('secret-plaintext-1');
      const underB2 = makeService(KEY_B).encrypt('secret-plaintext-2');
      logger.log.mockClear();
      logger.warn.mockClear();

      ring.decrypt(underB1);
      ring.decrypt(underB2);

      const calls = [...logger.log.mock.calls, ...logger.warn.mock.calls];
      expect(calls).toEqual([['encryption_previous_key_used']]);
      const text = loggedText(logger);
      expect(text).not.toContain('secret-plaintext');
      expect(text).not.toContain(underB1);
    });

    it('logs nothing for current-key decrypts', () => {
      const logger = fakeLogger();
      const ring = makeService(KEY_A, KEY_B, logger);
      logger.log.mockClear();
      logger.warn.mockClear();

      ring.decrypt(ring.encrypt('one'));
      ring.decrypt(makeService(KEY_A).encrypt('two'));

      expect(logger.log).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('logs encryption_keys_loaded with both fingerprints and never a key', () => {
      const logger = fakeLogger();
      makeService(KEY_A, KEY_B, logger);
      expect(logger.log).toHaveBeenCalledWith(
        `encryption_keys_loaded current=${encryptionKeyFingerprint(KEY_A)} previous=${encryptionKeyFingerprint(KEY_B)}`,
      );
      const text = loggedText(logger);
      expect(text).not.toContain(KEY_A);
      expect(text).not.toContain(KEY_B);
    });

    it('logs previous=none when no previous key is set', () => {
      const logger = fakeLogger();
      makeService(KEY_A, undefined, logger);
      expect(logger.log).toHaveBeenCalledWith(
        `encryption_keys_loaded current=${encryptionKeyFingerprint(KEY_A)} previous=none`,
      );
    });
  });

  describe('overlap pairs (AC-18, D-24)', () => {
    it.each([
      ['(A) and (A, previous B)', [KEY_A], [KEY_A, KEY_B]],
      ['(A, previous B) and (B, previous A)', [KEY_A, KEY_B], [KEY_B, KEY_A]],
    ])('%s decrypt each other\'s writes', (_label, first, second) => {
      const one = makeService(first[0], first[1]);
      const two = makeService(second[0], second[1]);
      expect(two.decrypt(one.encrypt('from-one'))).toBe('from-one');
      expect(one.decrypt(two.encrypt('from-two'))).toBe('from-two');
    });
  });

  describe('additive key info for the re-encryption task', () => {
    it('decryptWithKeyInfo reports which key decrypted the value', () => {
      const ring = makeService(KEY_A, KEY_B);
      expect(ring.decryptWithKeyInfo(makeService(KEY_A).encrypt('a'))).toEqual({ plaintext: 'a', key: 'current' });
      expect(ring.decryptWithKeyInfo(makeService(KEY_B).encrypt('b'))).toEqual({ plaintext: 'b', key: 'previous' });
    });

    it('classify returns current, previous or unreadable without throwing', () => {
      const ring = makeService(KEY_A, KEY_B);
      expect(ring.classify(makeService(KEY_A).encrypt('a'))).toBe('current');
      expect(ring.classify(makeService(KEY_B).encrypt('b'))).toBe('previous');
      expect(ring.classify(makeService(KEY_C).encrypt('c'))).toBe('unreadable');
    });

    it('decryptWithCurrentKey ignores the previous key', () => {
      const ring = makeService(KEY_A, KEY_B);
      expect(ring.decryptWithCurrentKey(makeService(KEY_A).encrypt('a'))).toBe('a');
      expect(() => ring.decryptWithCurrentKey(makeService(KEY_B).encrypt('b'))).toThrow(
        'Unsupported state or unable to authenticate data',
      );
    });

    it('fingerprints returns D-06 fingerprints', () => {
      expect(makeService(KEY_A, KEY_B).fingerprints()).toEqual({
        current: encryptionKeyFingerprint(KEY_A),
        previous: encryptionKeyFingerprint(KEY_B),
      });
    });
  });

  describe('fingerprint vector (D-06)', () => {
    it.each(vector.vectors.map((v) => [v.name, v.key, v.fingerprint]))(
      'matches the shared vector (%s)',
      (_name, key, fingerprint) => {
        expect(encryptionKeyFingerprint(key)).toBe(fingerprint);
        expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
      },
    );

    it('covers upper-case and whitespace-padded keys', () => {
      expect(vector.message).toBe('allye-encryption-key-fingerprint-v1');
      expect(vector.vectors.some((v) => /[A-F]/.test(v.key))).toBe(true);
      expect(vector.vectors.some((v) => v.key !== v.key.trim())).toBe(true);
    });
  });

  describe('generateKey (static)', () => {
    it('generates unique 64 hex character keys', () => {
      const key1 = EncryptionService.generateKey();
      expect(key1).toMatch(/^[a-f0-9]{64}$/);
      expect(key1).not.toBe(EncryptionService.generateKey());
    });
  });
});
