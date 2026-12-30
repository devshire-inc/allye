import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import { REENCRYPT_COLUMNS } from '../../../common/security/reencryption.service.js';

/**
 * ALY-199 AC-07 (census of encryption call sites). Every file under src/ or scripts/ (excluding
 * scripts/migrations/ and tests) that calls `.encrypt(`, `.decrypt(` or `createCipheriv` is pinned
 * below. A new call site may write a new encrypted column that the encryption-reencrypt task does not
 * know: this test fails until REENCRYPT_COLUMNS (src/common/security/reencryption.service.ts) and both
 * pinned lists here are updated together.
 *
 * Not call sites (checked by grep at ALY-199.4): scripts/oauth-v2/provider-fixture.cjs only builds an
 * EncryptionService for OAuthProviderService.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');

const PINNED_CALL_SITES = [
  'src/access/auth-bridge/auth-bridge.store.ts',
  'src/common/security/encryption.service.ts',
  'src/common/security/reencryption.service.ts',
  'src/modules/oauth/infrastructure/postgres-oidc.adapter.ts',
  'src/modules/user-llm-providers/user-llm-providers.service.ts',
];

/** The encrypted columns those call sites write; must match the task's fixed column list. */
const PINNED_COLUMNS = ['user_llm_providers.api_key_encrypted', 'oauth_provider_artifacts.payload_ciphertext'];

/**
 * Pinned columns the re-encryption task deliberately does not cover (ALY-225.2). auth_bridge_entry.payload holds
 * short-lived sealed values: the longest row life is 24 hours (links), MFA tickets 5 minutes, OAuth codes 60
 * seconds, and rows are deleted on consume and lazily on insert. A row sealed under a key that is no longer
 * loaded is unreadable and fails closed (503), the user restarts the flow. The rotation runbook notes this.
 * Only sealing in auth-bridge.store.ts (seal/open) writes the column; LinkService, tickets and OAuth go through it.
 */
const EXEMPT_COLUMNS = ['auth_bridge_entry.payload'];

const PINNED_COLUMNS_ALL = [...PINNED_COLUMNS, ...EXEMPT_COLUMNS];

const CALL = /\.encrypt\(|\.decrypt\(|createCipheriv/;
const SOURCE = /\.(ts|js|cjs|mjs)$/;

function isExcluded(rel: string): boolean {
  return (
    rel.startsWith('scripts/migrations/') ||
    rel.startsWith('src/test/') ||
    rel.split('/').includes('node_modules') ||
    /\.(test|spec)\.(ts|js|cjs|mjs)$/.test(rel)
  );
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const rel = relative(ROOT, abs).split(sep).join('/');
    if (statSync(abs).isDirectory()) {
      if (!isExcluded(`${rel}/`)) walk(abs, out);
    } else if (SOURCE.test(name) && !isExcluded(rel)) {
      out.push(rel);
    }
  }
  return out;
}

describe('encryption call-site census (ALY-199 AC-07)', () => {
  const files = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'scripts'))];
  const callers = files.filter((f) => CALL.test(readFileSync(join(ROOT, f), 'utf8'))).sort();

  it('scans both trees', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain('src/common/security/encryption.service.ts');
    expect(files).toContain('scripts/reencrypt-secrets.ts');
    expect(files.some((f) => f.startsWith('scripts/migrations/'))).toBe(false);
    expect(files.some((f) => f.startsWith('src/test/'))).toBe(false);
  });

  it('every file calling .encrypt( / .decrypt( / createCipheriv is pinned, and every pinned file still calls one', () => {
    expect(callers).toEqual([...PINNED_CALL_SITES].sort());
  });

  it('the re-encryption task covers exactly the pinned encrypted columns, minus the exempt ones', () => {
    expect(REENCRYPT_COLUMNS.map((c) => c.name)).toEqual(PINNED_COLUMNS_ALL.filter((c) => !EXEMPT_COLUMNS.includes(c)));
  });

  it('only auth_bridge_entry.payload is exempt, and the exempt column is not re-encrypted', () => {
    expect(EXEMPT_COLUMNS).toEqual(['auth_bridge_entry.payload']);
    expect(REENCRYPT_COLUMNS.map((c) => c.name)).not.toContain('auth_bridge_entry.payload');
    expect(PINNED_COLUMNS).toEqual(['user_llm_providers.api_key_encrypted', 'oauth_provider_artifacts.payload_ciphertext']);
  });

  it('only the store seals: no other auth-bridge file calls encrypt/decrypt', () => {
    const bridge = callers.filter((f) => f.startsWith('src/access/auth-bridge/'));
    expect(bridge).toEqual(['src/access/auth-bridge/auth-bridge.store.ts']);
  });

  it('detects a new call site (self-check of the matcher)', () => {
    expect(CALL.test('const v = this.encryption.encrypt(x);')).toBe(true);
    expect(CALL.test('svc.decrypt(row.secret)')).toBe(true);
    expect(CALL.test("crypto.createCipheriv('aes-256-gcm', k, iv)")).toBe(true);
    expect(CALL.test('decryptWithCurrentKey(x)')).toBe(false);
    expect(isExcluded('scripts/migrations/x/up.cjs')).toBe(true);
    expect(isExcluded('scripts/oauth-v2/provider.test.cjs')).toBe(true);
    expect(isExcluded('src/modules/foo/foo.service.ts')).toBe(false);
  });
});
