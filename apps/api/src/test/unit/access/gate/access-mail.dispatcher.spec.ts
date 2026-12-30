jest.mock('../../../../config/environments.js', () => ({
  getFrontendUrl: () => 'https://app.example.test/hq/',
}));

import { LoggerService } from '../../../../common/logging/logger.service.js';
import { AccessMailDispatcher, ACCESS_MAIL_BATCH } from '../../../../access/gate/access-mail.dispatcher.js';

const HOUR = 3_600_000;
const EMAIL = 'someone@example.com';

interface Setup {
  claim?: { id: string; email: string; approval_mode: string | null; ttl_ms: number } | null;
  cap?: boolean;
  sendResult?: { ok: boolean } | 'throw';
  issueFails?: boolean;
  discord?: string;
  due?: string[];
  lockHeld?: boolean;
}

function setup(o: Setup = {}) {
  const claim = o.claim === undefined ? { id: 'e1', email: EMAIL, approval_mode: 'auto', ttl_ms: 24 * HOUR } : o.claim;
  const repo = {
    claimAccessMail: jest.fn(async () => claim),
    releaseAccessMail: jest.fn(async () => undefined),
    listAccessMailDue: jest.fn(async () => o.due ?? []),
  };
  const accessLinks = {
    issue: jest.fn(async () => {
      if (o.issueFails) throw new Error('store down');
      return { token: 'tok_abc-123', expiresAt: new Date() };
    }),
  };
  const links = { checkMailCap: jest.fn(async () => o.cap ?? true) };
  const mail = {
    send: jest.fn(async () => {
      if (o.sendResult === 'throw') throw new Error('boom');
      return o.sendResult ?? { ok: true };
    }),
  };
  const tx = { $queryRaw: jest.fn(async () => [{ acquired: !o.lockHeld }]) };
  const prisma = { $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
  const config = { get: jest.fn((k: string) => (k === 'DISCORD_INVITE_URL' ? o.discord : undefined)) };
  const dispatcher = new AccessMailDispatcher(repo as never, accessLinks as never, links as never, mail as never, prisma as never, config as never);
  return { dispatcher, repo, accessLinks, links, mail, tx, prisma };
}

describe('AccessMailDispatcher', () => {
  let info: jest.SpyInstance;
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    error = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const logged = () => JSON.stringify([...info.mock.calls, ...error.mock.calls, ...warn.mock.calls]);

  describe('sendAccessMail', () => {
    it('claims, issues a link that expires with the slot and sends the access mail with the fragment URL', async () => {
      const { dispatcher, repo, accessLinks, links, mail } = setup({ claim: { id: 'e1', email: EMAIL, approval_mode: 'manual', ttl_ms: 72 * HOUR - 5000 } });
      await dispatcher.sendAccessMail('e1');
      expect(repo.claimAccessMail).toHaveBeenCalledWith('e1');
      expect(links.checkMailCap).toHaveBeenCalledWith('access', EMAIL, undefined, 'neutral');
      expect(accessLinks.issue).toHaveBeenCalledWith('e1', { mode: 'manual', ttlMs: 72 * HOUR - 5000 });
      expect(mail.send).toHaveBeenCalledTimes(1);
      const msg = (mail.send.mock.calls as unknown as Array<[Record<string, string>]>)[0][0];
      expect(msg.type).toBe('access');
      expect(msg.to).toBe(EMAIL);
      expect(msg.text).toContain('https://app.example.test/hq/create-account#token=tok_abc-123');
      expect(msg.html).toContain('href="https://app.example.test/hq/create-account#token=tok_abc-123"');
      expect(msg.text).toContain('72 hours');
      expect(repo.releaseAccessMail).not.toHaveBeenCalled();
    });

    it('treats an unknown approval mode as auto', async () => {
      const { dispatcher, accessLinks } = setup({ claim: { id: 'e1', email: EMAIL, approval_mode: null, ttl_ms: HOUR } });
      await dispatcher.sendAccessMail('e1');
      expect(accessLinks.issue).toHaveBeenCalledWith('e1', { mode: 'auto', ttlMs: HOUR });
    });

    it('includes the Discord link only when DISCORD_INVITE_URL is a valid https URL', async () => {
      const on = setup({ discord: 'https://discord.gg/allye' });
      await on.dispatcher.sendAccessMail('e1');
      expect((on.mail.send.mock.calls as unknown as Array<[Record<string, string>]>)[0][0].html).toContain('https://discord.gg/allye');
      const off = setup({ discord: undefined });
      await off.dispatcher.sendAccessMail('e1');
      expect((off.mail.send.mock.calls as unknown as Array<[Record<string, string>]>)[0][0].html).not.toMatch(/discord/i);
      const bad = setup({ discord: 'http://discord.gg/allye' });
      await bad.dispatcher.sendAccessMail('e1');
      expect((bad.mail.send.mock.calls as unknown as Array<[Record<string, string>]>)[0][0].html).not.toMatch(/discord/i);
    });

    it('does nothing when the claim returns nothing (already sent, not approved, expired or capped)', async () => {
      const { dispatcher, accessLinks, links, mail, repo } = setup({ claim: null });
      await expect(dispatcher.sendAccessMail('e1')).resolves.toBeUndefined();
      expect(links.checkMailCap).not.toHaveBeenCalled();
      expect(accessLinks.issue).not.toHaveBeenCalled();
      expect(mail.send).not.toHaveBeenCalled();
      expect(repo.releaseAccessMail).not.toHaveBeenCalled();
    });

    it('two concurrent runners send one mail when the claim is atomic', async () => {
      const s = setup();
      s.repo.claimAccessMail.mockResolvedValueOnce({ id: 'e1', email: EMAIL, approval_mode: 'auto', ttl_ms: HOUR }).mockResolvedValueOnce(null as never);
      await Promise.all([s.dispatcher.sendAccessMail('e1'), s.dispatcher.sendAccessMail('e1')]);
      expect(s.mail.send).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['provider ok:false', { ok: false }],
      ['provider throws', 'throw' as const],
    ])('releases the claim and logs dispatcher.mail_failed without the address on %s', async (_n, sendResult) => {
      const { dispatcher, repo } = setup({ sendResult });
      await expect(dispatcher.sendAccessMail('e1')).resolves.toBeUndefined();
      expect(repo.releaseAccessMail).toHaveBeenCalledWith('e1');
      expect(logged()).toContain('dispatcher.mail_failed');
      expect(logged()).not.toContain(EMAIL);
    });

    it('releases the claim and logs mail_failed when issuing the link fails, sending nothing', async () => {
      const { dispatcher, repo, mail } = setup({ issueFails: true });
      await expect(dispatcher.sendAccessMail('e1')).resolves.toBeUndefined();
      expect(mail.send).not.toHaveBeenCalled();
      expect(repo.releaseAccessMail).toHaveBeenCalledWith('e1');
      expect(logged()).toContain('dispatcher.mail_failed');
    });

    it('never throws even when the repository fails', async () => {
      const s = setup();
      s.repo.claimAccessMail.mockRejectedValueOnce(new Error('db down') as never);
      await expect(s.dispatcher.sendAccessMail('e1')).resolves.toBeUndefined();
      expect(logged()).toContain('dispatcher.mail_failed');
    });

    it('on the access mail cap: logs dispatcher.mail_capped without the address, releases the claim, sends nothing', async () => {
      const { dispatcher, repo, mail, accessLinks } = setup({ cap: false });
      await dispatcher.sendAccessMail('e1');
      expect(mail.send).not.toHaveBeenCalled();
      expect(accessLinks.issue).not.toHaveBeenCalled();
      expect(repo.releaseAccessMail).toHaveBeenCalledWith('e1');
      expect(logged()).toContain('dispatcher.mail_capped');
      expect(logged()).not.toContain(EMAIL);
    });
  });

  describe('poll', () => {
    it('sends every due entry selected under the advisory lock, batch limited', async () => {
      const s = setup({ due: ['a', 'b', 'c'] });
      await s.dispatcher.poll();
      expect(s.tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(s.repo.listAccessMailDue).toHaveBeenCalledWith(s.tx, ACCESS_MAIL_BATCH);
      expect(s.repo.claimAccessMail.mock.calls.map((c) => (c as unknown as string[])[0])).toEqual(['a', 'b', 'c']);
    });

    it('does nothing when another instance holds the lock', async () => {
      const s = setup({ due: ['a'], lockHeld: true });
      await s.dispatcher.poll();
      expect(s.repo.listAccessMailDue).not.toHaveBeenCalled();
      expect(s.mail.send).not.toHaveBeenCalled();
    });

    it('never throws when selection fails and a failing entry does not stop the others', async () => {
      const s = setup({ due: ['a', 'b'] });
      s.repo.claimAccessMail.mockRejectedValueOnce(new Error('x') as never);
      await expect(s.dispatcher.poll()).resolves.toBeUndefined();
      expect(s.repo.claimAccessMail).toHaveBeenCalledTimes(2);
      s.prisma.$transaction.mockRejectedValueOnce(new Error('db') as never);
      await expect(s.dispatcher.poll()).resolves.toBeUndefined();
    });

    it('is re-entrancy safe: an overlapping tick returns without selecting again', async () => {
      const s = setup({ due: ['a'] });
      let release!: () => void;
      s.repo.claimAccessMail.mockImplementationOnce(
        () => new Promise((resolve) => { release = () => resolve(null); }) as never,
      );
      const first = s.dispatcher.poll();
      await new Promise((r) => setImmediate(r));
      await s.dispatcher.poll();
      expect(s.prisma.$transaction).toHaveBeenCalledTimes(1);
      release();
      await first;
      await s.dispatcher.poll();
      expect(s.prisma.$transaction).toHaveBeenCalledTimes(2);
    });
  });

  describe('sendWelcome', () => {
    it('sends the welcome mail to the login URL with the Discord link when configured', async () => {
      const { dispatcher, mail } = setup({ discord: 'https://discord.gg/allye' });
      await expect(dispatcher.sendWelcome(EMAIL)).resolves.toBe(true);
      const msg = (mail.send.mock.calls as unknown as Array<[Record<string, string>]>)[0][0];
      expect(msg.type).toBe('welcome');
      expect(msg.to).toBe(EMAIL);
      expect(msg.text).toContain('Sign in: https://app.example.test/hq/login');
      expect(msg.html).toContain('https://discord.gg/allye');
    });

    it.each([
      ['ok:false', { ok: false }],
      ['throw', 'throw' as const],
    ])('never throws on provider %s and logs without the address', async (_n, sendResult) => {
      const { dispatcher } = setup({ sendResult });
      await expect(dispatcher.sendWelcome(EMAIL)).resolves.toBe(false);
      expect(logged()).toContain('dispatcher.welcome_failed');
      expect(logged()).not.toContain(EMAIL);
    });
  });
});
