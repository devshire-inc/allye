import * as fs from 'node:fs';
import * as path from 'node:path';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { OrphanGotrueCleanup } from '../../../../access/gate/orphan-gotrue.cleanup.js';

// ALY-247.5 AC-11, D-62: inline orphan GoTrue cleanup after the safety checks; no periodic sweep.
const EMAIL = 'jane@corp.test';

function build(o: { entry?: any; deleteFails?: boolean } = {}) {
  const repository = { findEntryByIdentityKey: jest.fn(async (..._a: unknown[]) => o.entry ?? null) };
  const supabase = {
    findUserIdByEmail: jest.fn(async (..._a: unknown[]) => 'other-id'),
    deleteUser: jest.fn(async (..._a: unknown[]) => {
      if (o.deleteFails) throw new Error('boom jane@corp.test');
      return true;
    }),
  };
  const cleanup = new OrphanGotrueCleanup(repository as any, supabase as any);
  const input = (over: Record<string, unknown> = {}) => ({
    userId: 'gt-session',
    email: EMAIL,
    hasNoAccount: async () => true,
    hasLiveIntent: async () => false,
    ...over,
  });
  return { cleanup, repository, supabase, input };
}

beforeEach(() => {
  jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});
  jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const logged = () => JSON.stringify([LoggerService.logInfo, LoggerService.logWarn].map((f) => (f as jest.Mock).mock.calls));

describe('OrphanGotrueCleanup', () => {
  it('deletes the session GoTrue user by its own id (never an email scan) and logs ids only', async () => {
    const h = build();
    expect(await h.cleanup.deleteIfOrphan(h.input())).toBe(true);
    expect(h.supabase.deleteUser).toHaveBeenCalledWith('gt-session');
    expect(h.supabase.findUserIdByEmail).not.toHaveBeenCalled();
    expect(logged()).toContain('orphan.gotrue_deleted');
    expect(logged()).not.toContain(EMAIL);
  });

  it.each([
    ['a local user exists', { hasNoAccount: async () => false }, undefined],
    ['a live social intent exists', { hasLiveIntent: async () => true }, undefined],
    ['an approved unexpired entry exists', {}, { status: 'approved', access_not_expired: true }],
    ['a redeeming unexpired entry exists', {}, { status: 'redeeming', access_not_expired: true }],
  ])('deletes nothing when %s', async (_n, over, entry) => {
    const h = build({ entry });
    expect(await h.cleanup.deleteIfOrphan(h.input(over))).toBe(false);
    expect(h.supabase.deleteUser).not.toHaveBeenCalled();
  });

  it.each([
    ['pending', { status: 'pending', access_not_expired: false }],
    ['rejected', { status: 'rejected', access_not_expired: false }],
    ['approved but expired', { status: 'approved', access_not_expired: false }],
  ])('a %s entry does not protect the orphan', async (_n, entry) => {
    const h = build({ entry });
    expect(await h.cleanup.deleteIfOrphan(h.input())).toBe(true);
  });

  it('a missing user id deletes nothing', async () => {
    const h = build();
    expect(await h.cleanup.deleteIfOrphan(h.input({ userId: '' }))).toBe(false);
    expect(h.supabase.deleteUser).not.toHaveBeenCalled();
  });

  it('swallows errors and logs orphan.gotrue_delete_failed without the email', async () => {
    const h = build({ deleteFails: true });
    expect(await h.cleanup.deleteIfOrphan(h.input())).toBe(false);
    expect(logged()).toContain('orphan.gotrue_delete_failed');
    expect(logged()).not.toContain(EMAIL);
  });

  it('a failing safety check swallows too and deletes nothing', async () => {
    const h = build();
    expect(await h.cleanup.deleteIfOrphan(h.input({ hasNoAccount: async () => { throw new Error('db'); } }))).toBe(false);
    expect(h.supabase.deleteUser).not.toHaveBeenCalled();
  });

  it('AC-11: no periodic sweep is registered by the cleanup or the gate module wiring', () => {
    const root = path.resolve(__dirname, '../../../../access/gate');
    const cleanupSrc = fs.readFileSync(path.join(root, 'orphan-gotrue.cleanup.ts'), 'utf8');
    const socialSrc = fs.readFileSync(path.join(root, 'social-gate.service.ts'), 'utf8');
    for (const src of [cleanupSrc, socialSrc]) {
      expect(src).not.toMatch(/@Cron|@Interval|@Timeout|SchedulerRegistry|setInterval|node-cron/);
    }
    const moduleSrc = fs.readFileSync(path.join(root, 'gate.module.ts'), 'utf8');
    expect(moduleSrc).not.toMatch(/ScheduleModule|SchedulerRegistry/);
  });
});
