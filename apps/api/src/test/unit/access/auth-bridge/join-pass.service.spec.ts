import { AuthBridgeModule } from '../../../../access/auth-bridge/auth-bridge.module.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { JoinPassService } from '../../../../access/auth-bridge/join-pass.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { MfaTicketService, type MfaTicketPurpose } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { authBridgeUnavailable } from '../../../../access/auth-bridge/auth-bridge.types.js';
import { AuthModule } from '../../../../access/auth/auth.module.js';
import { MemoryBridgeStore, USER_ID } from './fake-gotrue.js';

const OTHER = '22222222-2222-4222-8222-222222222222';
const INVALID = { status: 401, response: { code: 'JOIN_PASS_INVALID' } };

/** ALY-332 D-08, AC-18: the pass is not a session, not a two-step ticket, and works once for one person and one link. */
describe('JoinPassService', () => {
  let store: MemoryBridgeStore;
  let links: LinkService;
  let passes: JoinPassService;
  let link: string;
  const kept = () => [...store.rows.values()].filter((row) => row.kind === 'mfa_ticket').length;

  beforeEach(async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    store = new MemoryBridgeStore();
    links = new LinkService(store as never);
    passes = new JoinPassService(store as never, links);
    link = (await links.issue('invite', USER_ID, { tenantId: 'tenant-1' })).linkToken;
  });
  afterEach(() => jest.useRealTimers());

  it('names the person once; the second use is refused', async () => {
    const pass = await passes.issue(USER_ID, link);

    await expect(passes.redeem(pass, link)).resolves.toBe(USER_ID);
    await expect(passes.redeem(pass, link)).rejects.toMatchObject(INVALID);
  });

  it('of two uses at the same time exactly one wins', async () => {
    const pass = await passes.issue(USER_ID, link);

    const results = await Promise.allSettled([passes.redeem(pass, link), passes.redeem(pass, link)]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('lives five minutes', async () => {
    const pass = await passes.issue(USER_ID, link);
    jest.advanceTimersByTime(5 * 60_000 - 1);
    const late = await passes.issue(USER_ID, link);
    jest.advanceTimersByTime(1);

    await expect(passes.redeem(pass, link)).rejects.toMatchObject(INVALID);
    await expect(passes.redeem(late, link)).resolves.toBe(USER_ID);
  });

  it('with another link it is refused, and stays for its own link', async () => {
    const pass = await passes.issue(USER_ID, link);
    const elsewhere = (await links.issue('invite', USER_ID, { tenantId: 'tenant-2' })).linkToken;

    await expect(passes.redeem(pass, elsewhere)).rejects.toMatchObject(INVALID);

    await expect(passes.redeem(pass, link)).resolves.toBe(USER_ID);
  });

  it.each(['', 'short', 'x'.repeat(300), undefined, { toString: () => 'x' }])('refuses %p before the store is read', async (pass) => {
    const peek = jest.spyOn(store, 'peek');
    await expect(passes.redeem(pass as never, link)).rejects.toMatchObject(INVALID);
    expect(peek).not.toHaveBeenCalled();
  });

  it('stores only hashes, the purpose and the person: no pass, link or provider session', async () => {
    const pass = await passes.issue(USER_ID, link);

    const row = [...store.rows.values()].find((entry) => entry.kind === 'mfa_ticket')!;

    expect(row).toMatchObject({ id: AuthBridgeStore.sha256(pass), userId: USER_ID, payload: { purpose: 'join_pass', linkHash: AuthBridgeStore.sha256(link) } });
    expect(Object.keys(row.payload as object)).toEqual(['purpose', 'linkHash']);
  });

  describe('beside the two-step tickets of the same kind', () => {
    const lock = { assertNotLocked: async () => undefined, recordFailure: async () => undefined, recordRejection: async () => undefined, reset: async () => undefined };
    const session = { accessToken: 'at', refreshToken: 'rt' };

    it.each<[MfaTicketPurpose, 'aal1' | 'aal2']>([['login_mfa', 'aal1'], ['login_mfa', 'aal2'], ['setup', 'aal1'], ['sudo', 'aal2']])(
      'a %s ticket (%s) is no pass, and is not consumed by the try',
      async (purpose, aal) => {
        const tickets = new MfaTicketService(store as never, lock as never);
        const ticket = await tickets.issue({ userId: USER_ID, purpose, session, aal });
        const before = kept();

        await expect(passes.redeem(ticket, link)).rejects.toMatchObject(INVALID);

        expect(kept()).toBe(before);
        await expect(tickets.load(ticket, { purposes: [purpose] })).resolves.toMatchObject({ userId: USER_ID });
      },
    );

    it('a pass is no two-step ticket for any purpose, and is not consumed by the try', async () => {
      const tickets = new MfaTicketService(store as never, lock as never);
      const pass = await passes.issue(USER_ID, link);
      const access = { purposes: ['login_mfa', 'setup', 'sudo'] as const };

      await expect(tickets.load(pass, access)).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
      await expect(tickets.consume(pass, access)).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
      await expect(tickets.markAal2(pass, USER_ID, session)).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });

      await expect(passes.redeem(pass, link)).resolves.toBe(USER_ID);
    });
  });

  describe('isLinkOf()', () => {
    it('is true only for a live invite link of the person', async () => {
      const [own, other, recovery] = [link, (await links.issue('invite', OTHER)).linkToken, (await links.issue('recovery', USER_ID)).linkToken];
      const used = (await links.issue('invite', USER_ID)).linkToken;
      await links.consume('invite', used);

      const answers = [];
      for (const token of [own, other, recovery, used, 'unknown']) answers.push(await passes.isLinkOf(USER_ID, token));

      expect(answers).toEqual([true, false, false, false, false]);
    });

    it('a failing store is an error, never a "no"', async () => {
      jest.spyOn(store, 'peek').mockRejectedValue(authBridgeUnavailable());
      await expect(passes.isLinkOf(USER_ID, link)).rejects.toMatchObject({ status: 503 });
    });
  });

  // the sign-in and the invite take the pass as an optional dependency, so a missing export would go unnoticed
  it('reaches the services of the auth module', () => {
    const list = (module: object, key: string) => Reflect.getMetadata(key, module) as unknown[];
    expect(list(AuthBridgeModule, 'providers')).toContain(JoinPassService);
    expect(list(AuthBridgeModule, 'exports')).toContain(JoinPassService);
    expect(list(AuthModule, 'imports')).toContain(AuthBridgeModule);
  });
});
