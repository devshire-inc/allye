import { HttpException } from '@nestjs/common';
import { AccessLinkService, INSPECT_MAX_ATTEMPTS } from '../../../../access/gate/access-link.service.js';

const HOUR = 3_600_000;

interface Entry {
  id: string;
  email: string;
  status: string;
  access_not_expired: boolean;
  approval_mode: string | null;
}

function setup(entry: Entry | null, opts: { attempts?: number | null } = {}) {
  const link = {
    issue: jest.fn(async (_t: string, _u: string, o?: { ttlMs?: number }) => ({ linkToken: 'tok', expiresAt: new Date(Date.now() + (o?.ttlMs ?? 0)) })),
    peek: jest.fn(async () => ({ userId: 'e1' })),
  };
  const store = { incrementAttempts: jest.fn(async () => (opts.attempts === undefined ? 1 : opts.attempts)) };
  const repo = { findById: jest.fn(async () => entry) };
  const terms = { getCurrentVersions: jest.fn(() => ({ terms: 'T1', privacy: 'P1' })) };
  const service = new AccessLinkService(link as never, store as never, repo as never, terms as never);
  return { service, link, store, repo };
}

const approved = (over: Partial<Entry> = {}): Entry => ({ id: 'e1', email: 'a@b.co', status: 'approved', access_not_expired: true, approval_mode: 'auto', ...over });

async function fail(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() as Record<string, unknown> };
    throw e;
  }
  throw new Error('expected rejection');
}

describe('AccessLinkService', () => {
  describe('issue', () => {
    it('auto links last 24h and manual links 72h, keyed by the entry id', async () => {
      const { service, link } = setup(null);
      const a = await service.issue('e1', { mode: 'auto' });
      const m = await service.issue('e1', { mode: 'manual' });
      expect(link.issue).toHaveBeenNthCalledWith(1, 'access', 'e1', { ttlMs: 24 * HOUR });
      expect(link.issue).toHaveBeenNthCalledWith(2, 'access', 'e1', { ttlMs: 72 * HOUR });
      expect(a.token).toBe('tok');
      expect(m.expiresAt).toBeInstanceOf(Date);
    });
  });

  describe('inspect', () => {
    it('returns email and current versions for an approved entry', async () => {
      const { service } = setup(approved());
      await expect(service.inspect('tok')).resolves.toEqual({ email: 'a@b.co', termsVersion: 'T1', privacyVersion: 'P1' });
    });

    it('accepts a redeeming entry', async () => {
      const { service } = setup(approved({ status: 'redeeming' }));
      await expect(service.inspect('tok')).resolves.toMatchObject({ email: 'a@b.co' });
    });

    it.each(['rejected', 'pending'])('answers 403 ACCESS_REVOKED for a %s entry', async (status) => {
      const { service } = setup(approved({ status }));
      expect(await fail(service.inspect('tok'))).toMatchObject({ status: 403, body: { code: 'ACCESS_REVOKED' } });
    });

    it('answers 403 ACCESS_REVOKED when the entry is missing', async () => {
      const { service } = setup(null);
      expect(await fail(service.inspect('tok'))).toMatchObject({ status: 403, body: { code: 'ACCESS_REVOKED' } });
    });

    it('answers 409 LINK_USED for a redeemed entry', async () => {
      const { service } = setup(approved({ status: 'redeemed' }));
      expect(await fail(service.inspect('tok'))).toMatchObject({ status: 409, body: { code: 'LINK_USED' } });
    });

    it('answers 410 LINK_EXPIRED when the entry access window has passed', async () => {
      const { service } = setup(approved({ access_not_expired: false }));
      expect(await fail(service.inspect('tok'))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
    });

    it('propagates the LinkService rejection (expired, used, wrong type) untouched', async () => {
      const { service, link, store } = setup(approved());
      link.peek.mockRejectedValueOnce(new HttpException({ statusCode: 400, code: 'LINK_INVALID_TYPE', message: 'x' }, 400));
      expect(await fail(service.inspect('tok'))).toMatchObject({ status: 400, body: { code: 'LINK_INVALID_TYPE' } });
      expect(store.incrementAttempts).not.toHaveBeenCalled();
    });

    it('refuses with 410 LINK_EXPIRED once the attempt cap is passed, without loading the entry', async () => {
      const { service, repo } = setup(approved(), { attempts: INSPECT_MAX_ATTEMPTS + 1 });
      expect(await fail(service.inspect('tok'))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
      expect(repo.findById).not.toHaveBeenCalled();
    });

    it('treats a vanished row (null attempts) as expired', async () => {
      const { service } = setup(approved(), { attempts: null });
      expect(await fail(service.inspect('tok'))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
    });

    it('still serves the last allowed attempt', async () => {
      const { service } = setup(approved(), { attempts: INSPECT_MAX_ATTEMPTS });
      await expect(service.inspect('tok')).resolves.toMatchObject({ email: 'a@b.co' });
    });
  });
});

describe('AccessLinkService.issue ttlMs override (ALY-243.3)', () => {
  it('uses ttlMs when given so the link expires with the slot', async () => {
    const { service, link } = setup(null);
    await service.issue('e1', { mode: 'manual', ttlMs: 5_000 });
    expect(link.issue).toHaveBeenCalledWith('access', 'e1', { ttlMs: 5_000 });
  });

  it('ignores a non-positive ttlMs and falls back to the mode default', async () => {
    const { service, link } = setup(null);
    await service.issue('e1', { mode: 'auto', ttlMs: 0 });
    expect(link.issue).toHaveBeenCalledWith('access', 'e1', { ttlMs: 24 * HOUR });
  });
});
