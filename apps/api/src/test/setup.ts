// Global test setup
import { Test } from '@nestjs/testing';
import { generateKeyPairSync } from 'node:crypto';
import { CLOSED_DATABASE_URL } from './closed-database.js';

// Mock environment variables
process.env.NODE_ENV = 'test';
// ALY-199: no .env is needed. An unset or empty address gets the closed placeholder; a given one is kept.
process.env.DATABASE_URL ||= CLOSED_DATABASE_URL;
process.env.OAUTH_DATABASE_URL ||= CLOSED_DATABASE_URL;
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
// ALY-199: tests that need a previous key set it themselves; never inherit one from the shell.
delete process.env.ENCRYPTION_KEY_PREVIOUS;
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
// Dotenv never replaces a variable that is already set, so a local .env cannot hand the tests a real
// outside key. Empty means "not configured"; a spec that needs a value sets its own.
for (const name of [
  'RESEND_API_KEY',
  'GOOGLE_AI_API_KEY',
  'OPENROUTER_API_KEY',
  'COHERE_API_KEY',
  'VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'CLOUDFLARE_API_TOKEN',
  'ALLYE_PAT_TOKEN',
]) {
  process.env[name] = '';
}
// Other database addresses: one passed on purpose is kept.
for (const name of [
  'LIVE_NOTIFY_DATABASE_URL',
  'MIGRATION_DATABASE_URL',
  'EXPOSURE_DATABASE_URL',
  'WAITLIST_OPS_DATABASE_URL',
  'TEST_DATABASE_URL',
]) {
  process.env[name] ||= '';
}
// API token key (ALY-192 D-08): a throwaway P-256 key generated per test process, never a real key.
process.env.API_JWT_PRIVATE_KEY = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
process.env.API_JWT_KID = 'test-api-jwt-kid';
// JwtService.onModuleInit requires an execution issuer; apps booted with the real config read it from here.
process.env.SKILL_DISTRIBUTION_EXECUTION_ISSUER = 'test-execution-issuer';

// Global test utilities
global.beforeEach(async () => {
  // Reset mocks between tests
  jest.clearAllMocks();
});

global.afterEach(async () => {
  // Cleanup after each test
});
