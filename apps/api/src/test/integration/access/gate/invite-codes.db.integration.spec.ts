import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { InviteCodesRepository } from '../../../../access/gate/invite-codes.repository.js';
import { INVITE_CODE_INVALID, InviteCodesService, inviteDerivedLimit, normalizeInviteCode } from '../../../../access/gate/invite-codes.service.js';
import { WaveCapacityService } from '../../../../access/gate/wave-capacity.service.js';
import { WAITLIST_NEUTRAL_MESSAGE } from '../../../../access/waitlist/waitlist.service.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { describeDb } from '../../modules/projects/projects-db.harness.js';

/**
 * ALY-247.6 AC-12..AC-16, AC-22, AC-23 on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL).
 * Real InviteCodesService, repositories, AuthBridgeStore and advisory lock; the access mail port and MailService are
 * fakes. Run alone:
 * OAUTH_DATABASE_URL=<url> DATABASE_URL=<url> NODE_ENV=test bunx jest --runInBand --forceExit --testPathPatterns "test/integration/access/gate/invite-codes"
 */
// ciOnly
describeDb('invite codes on PostgreSQL (ALY-247.6)', () => {
  let prisma: PrismaService;
  let store: AuthBridgeStore;
  let tag: string;
  let savedCap: number | null = null;
  let ipSeq = 0;
  const userIds = new Set<string>();
  const emails = new Set<string>();
  const sent: string[] = [];
  const disposableDomains = new Set(['mailinator.test']);

  const mkEmail = (name = 'friend') => {
    const e = `${name}-${tag}@example.com`;
    emails.add(e);
    return e;
  };
  const mkUser = async (status: 'active' | 'suspended' | 'deleted' = 'active', email?: string) => {
    const id = randomUUID();
    userIds.add(id);
    const e = email ?? `inviter-${randomBytes(4).toString('hex')}-${tag}@example.com`;
    await prisma.user.create({ data: { id, email: e, name: 'Inviter', type: 'individual', status } });
    return { id, email: e };
  };
  const build = () => {
    const waitlist = new WaitlistRepository(prisma);
    const service = new InviteCodesService(
      new InviteCodesRepository(prisma),
      waitlist,
      new WaveCapacityService(prisma),
      { isDisposable: (d: string) => disposableDomains.has(d) } as never,
      store,
      { sendAccessMail: async (id: string) => void sent.push(id) },
      { send: async () => ({ ok: true }) } as never,
    );
    return service;
  };
  const ip = () => `203.0.113.${(ipSeq += 1) % 250}`;
  const norm = (c: string) => normalizeInviteCode(c);
  const setCap = async (cap: number) => {
    await prisma.$executeRaw`INSERT INTO public.alpha_settings (singleton, wave_cap) VALUES (true, ${cap}) ON CONFLICT (singleton) DO UPDATE SET wave_cap = ${cap}`;
  };
  const setRoom = async (room: number) => setCap((await prisma.user.count({ where: { status: 'active' } })) + room);
  const entry = async (email: string) =>
    (
      await prisma.$queryRaw<Array<{ id: string; status: string; source: string; priority: boolean; approval_mode: string | null }>>`
        SELECT id::text AS id, status, source, priority, approval_mode FROM public.waitlist_entries WHERE identity_key = ${email}`
    )[0];
  const codeRows = (userId: string) =>
    prisma.$queryRaw<Array<{ code: string; used_at: Date | null; used_waitlist_id: string | null }>>`
      SELECT code, used_at, used_waitlist_id::text AS used_waitlist_id FROM public.invite_codes WHERE inviter_user_id = ${userId} ORDER BY slot`;
  const counter = async (userId: string) =>
    Number((await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.invite_invitations WHERE inviter_user_id = ${userId}`)[0].n);
  const firstCode = async (service: InviteCodesService, userId: string) => (await service.list(userId)).codes[0].code;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    const saved = await prisma.$queryRaw<Array<{ wave_cap: number }>>`SELECT wave_cap FROM public.alpha_settings WHERE singleton`;
    savedCap = saved.length ? saved[0].wave_cap : null;
    const key64 = randomBytes(32).toString('hex');
    const config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? key64 : undefined) } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    store = new AuthBridgeStore(prisma, encryption, config);
  }, 120_000);

  beforeEach(() => {
    tag = randomBytes(6).toString('hex');
    sent.length = 0;
  });

  afterEach(async () => {
    const list = [...emails];
    await prisma.$executeRaw`DELETE FROM public.waitlist_entries WHERE identity_key = ANY(${list}::text[]) OR identity_key LIKE ${`seed-%-${tag}@example.com`}`;
    await prisma.user.deleteMany({ where: { id: { in: [...userIds] } } });
    await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE id LIKE 'ic:%'`;
    userIds.clear();
    emails.clear();
  });

  afterAll(async () => {
    if (savedCap === null) await prisma.$executeRaw`DELETE FROM public.alpha_settings WHERE singleton`;
    else await prisma.$executeRaw`UPDATE public.alpha_settings SET wave_cap = ${savedCap} WHERE singleton`;
    await prisma?.$disconnect();
  });

  it('AC-12: concurrent first reads create exactly 3 codes and return the same ones', async () => {
    const service = build();
    const inviter = await mkUser();
    const results = await Promise.all(Array.from({ length: 8 }, () => service.list(inviter.id)));
    expect(await codeRows(inviter.id)).toHaveLength(3);
    for (const r of results) {
      expect(r.max).toBe(3);
      expect(r.codes).toHaveLength(3);
      expect(r.codes.map((c) => c.code)).toEqual(results[0].codes.map((c) => c.code));
      for (const c of r.codes) expect(c.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    }
    expect((await service.list(inviter.id)).codes.every((c) => c.status === 'available' && c.usedAt === null)).toBe(true);
  });

  it('AC-12: a suspended user cannot read codes', async () => {
    const inviter = await mkUser('suspended');
    await expect(build().list(inviter.id)).rejects.toMatchObject({ status: 403 });
    expect(await codeRows(inviter.id)).toHaveLength(0);
  });

  it('AC-13: room -> consumed, approved invite entry with priority, access mail port called, counter row', async () => {
    await setRoom(5);
    const service = build();
    const inviter = await mkUser();
    const code = await firstCode(service, inviter.id);
    const email = mkEmail();
    expect(await service.redeem({ code: code.toLowerCase(), email: email.toUpperCase() }, ip())).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    const e = await entry(email);
    expect(e).toMatchObject({ status: 'approved', source: 'invite', priority: true, approval_mode: 'invite' });
    const rows = await codeRows(inviter.id);
    expect(rows[0].used_at).not.toBeNull();
    expect(rows[0].used_waitlist_id).toBe(e.id);
    expect(rows[0].code).toBe(norm(code));
    expect(await counter(inviter.id)).toBe(1);
    expect(sent).toEqual([e.id]);
    expect((await service.list(inviter.id)).codes[0].status).toBe('used');
  });

  it('AC-14: full wave -> pending with priority, code consumed, no approval', async () => {
    await setRoom(0);
    const service = build();
    const inviter = await mkUser();
    const email = mkEmail();
    await service.redeem({ code: await firstCode(service, inviter.id), email }, ip());
    expect(await entry(email)).toMatchObject({ status: 'pending', source: 'invite', priority: true, approval_mode: null });
    expect((await codeRows(inviter.id))[0].used_at).not.toBeNull();
    expect(sent).toEqual([]);
  });

  it('AC-14: an invited approval counts toward the cap (the next one finds no room)', async () => {
    // cap large enough that the 40% share is not the limiter; manual approvals leave exactly one free slot
    const used = await prisma.user.count({ where: { status: 'active' } });
    const cap = used + 30;
    await setCap(cap);
    for (let i = 0; i < 29; i += 1) {
      const e = `seed-${randomBytes(4).toString('hex')}-${tag}@example.com`;
      await prisma.$executeRaw`
        INSERT INTO public.waitlist_entries (email, identity_key, status, approval_mode, approved_at, access_expires_at)
        VALUES (${e}, ${e}, 'approved', 'manual', ${new Date(Date.now() - 60_000)}, ${new Date(Date.now() + 3_600_000)})`;
    }
    const service = build();
    const inviter = await mkUser();
    await setCap(cap + 1); // the inviter is an active user too
    const codes = (await service.list(inviter.id)).codes;
    const a = mkEmail('a');
    const b = mkEmail('b');
    await service.redeem({ code: codes[0].code, email: a }, ip());
    await service.redeem({ code: codes[1].code, email: b }, ip());
    expect((await entry(a)).status).toBe('approved');
    expect((await entry(b)).status).toBe('pending');
  });

  it('single use: two simultaneous redeems of the same code consume it exactly once', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const code = await firstCode(service, inviter.id);
    const a = mkEmail('a');
    const b = mkEmail('b');
    const results = await Promise.allSettled([service.redeem({ code, email: a }, ip()), service.redeem({ code, email: b }, ip())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason.getResponse()).toMatchObject({ code: INVITE_CODE_INVALID });
    const created = [await entry(a), await entry(b)].filter(Boolean);
    expect(created).toHaveLength(1);
    expect(await counter(inviter.id)).toBe(1);
  });

  it('AC-15: unknown, used and inactive-owner codes give the same 422 and consume nothing', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const suspended = await mkUser('suspended');
    await prisma.$executeRaw`INSERT INTO public.invite_codes (inviter_user_id, slot, code) VALUES (${suspended.id}, 1, ${'SUSPENDED001'})`;
    const used = await firstCode(service, inviter.id);
    await service.redeem({ code: used, email: mkEmail('first') }, ip());
    const bodies = new Set<string>();
    for (const code of ['ZZZZ-ZZZZ-ZZZZ', used, 'SUSPENDED001', 'nope']) {
      const err: any = await service.redeem({ code, email: mkEmail('x') }, ip()).catch((e) => e);
      expect(err.getStatus()).toBe(422);
      bodies.add(JSON.stringify(err.getResponse()));
    }
    expect(bodies.size).toBe(1);
    expect((await codeRows(suspended.id))[0].used_at).toBeNull();
    expect(await entry(mkEmail('x'))).toBeUndefined();
  });

  it('AC-15: more than 10 attempts per hour from one IP -> 429', async () => {
    const service = build();
    const same = '198.51.100.77';
    for (let i = 0; i < 10; i += 1) await service.redeem({ code: 'ZZZZ-ZZZZ-ZZZZ', email: mkEmail('r') }, same).catch(() => undefined);
    await expect(service.redeem({ code: 'ZZZZ-ZZZZ-ZZZZ', email: mkEmail('r') }, same)).rejects.toMatchObject({ status: 429 });
  });

  it('AC-16: a rejected email gets the neutral 202, the code is not consumed and the entry is untouched', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const email = mkEmail();
    await prisma.$executeRaw`INSERT INTO public.waitlist_entries (email, identity_key, status) VALUES (${email}, ${email}, 'rejected')`;
    expect(await service.redeem({ code: await firstCode(service, inviter.id), email }, ip())).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(await entry(email)).toMatchObject({ status: 'rejected', source: 'waitlist', priority: false });
    expect((await codeRows(inviter.id))[0].used_at).toBeNull();
    expect(await counter(inviter.id)).toBe(0);
  });

  it('AC-23: an existing non-deleted user (alias aware) or an approved unexpired link -> neutral, nothing consumed', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const codes = (await service.list(inviter.id)).codes;
    const gmailBase = `aliasbase${tag}@gmail.com`;
    await mkUser('active', gmailBase);
    expect(await service.redeem({ code: codes[0].code, email: `alias.base${tag}+x@gmail.com` }, ip())).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    const linked = mkEmail('linked');
    await prisma.$executeRaw`
      INSERT INTO public.waitlist_entries (email, identity_key, status, approval_mode, approved_at, access_expires_at)
      VALUES (${linked}, ${linked}, 'approved', 'manual', ${new Date(Date.now() - 60_000)}, ${new Date(Date.now() + 3_600_000)})`;
    expect(await service.redeem({ code: codes[1].code, email: linked }, ip())).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect((await codeRows(inviter.id)).every((r) => r.used_at === null)).toBe(true);
    expect(await counter(inviter.id)).toBe(0);
    expect(await entry(linked)).toMatchObject({ status: 'approved', source: 'waitlist' });
  });

  it('AC-22: disposable invitee domain -> pending with priority, code consumed', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const email = `x-${tag}@mailinator.test`;
    emails.add(email);
    await service.redeem({ code: await firstCode(service, inviter.id), email }, ip());
    expect(await entry(email)).toMatchObject({ status: 'pending', priority: true, source: 'invite' });
    expect((await codeRows(inviter.id))[0].used_at).not.toBeNull();
  });

  it('AC-22: invite-derived reserved plus active users at floor(cap * 0.4) -> pending; one below approves', async () => {
    const used = await prisma.user.count({ where: { status: 'active' } });
    const cap = used + 100;
    await setCap(cap);
    const limit = inviteDerivedLimit(cap);
    const seed = async (n: number) => {
      for (let i = 0; i < n; i += 1) {
        const e = `seed-${randomBytes(4).toString('hex')}-${tag}@example.com`;
        await prisma.$executeRaw`
          INSERT INTO public.waitlist_entries (email, identity_key, source, priority, status, approval_mode, approved_at, access_expires_at)
          VALUES (${e}, ${e}, 'invite', true, 'approved', 'invite', ${new Date(Date.now() - 60_000)}, ${new Date(Date.now() + 3_600_000)})`;
      }
    };
    const service = build();
    const inviter = await mkUser();
    const codes = (await service.list(inviter.id)).codes;
    await seed(limit - 1);
    const under = mkEmail('under');
    await service.redeem({ code: codes[0].code, email: under }, ip());
    expect((await entry(under)).status).toBe('approved'); // now limit reached
    const over = mkEmail('over');
    await service.redeem({ code: codes[1].code, email: over }, ip());
    expect(await entry(over)).toMatchObject({ status: 'pending', priority: true });
    expect((await codeRows(inviter.id))[1].used_at).not.toBeNull();
  });

  it('AC-22: a suspended or deleted inviter cannot approve (the code answers 422, nothing consumed)', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const code = await firstCode(service, inviter.id);
    await prisma.user.update({ where: { id: inviter.id }, data: { status: 'suspended' } });
    await expect(service.redeem({ code, email: mkEmail() }, ip())).rejects.toMatchObject({ status: 422 });
    await prisma.user.update({ where: { id: inviter.id }, data: { status: 'deleted' } });
    await expect(service.redeem({ code, email: mkEmail() }, ip())).rejects.toMatchObject({ status: 422 });
    expect((await codeRows(inviter.id))[0].used_at).toBeNull();
  });

  it('AC-22 / BR-15: the lifetime invitation count survives delete and re-signup of the invitee', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const codes = (await service.list(inviter.id)).codes;
    const email = mkEmail('again');
    await service.redeem({ code: codes[0].code, email }, ip());
    expect(await counter(inviter.id)).toBe(1);
    // the invitee signs up, then deletes the account and its waitlist entry
    const invitee = await mkUser('active', email);
    await prisma.user.delete({ where: { id: invitee.id } });
    await prisma.$executeRaw`DELETE FROM public.waitlist_entries WHERE identity_key = ${email}`;
    expect(await counter(inviter.id)).toBe(1);
    expect((await codeRows(inviter.id))[0].used_at).not.toBeNull(); // consumed, only the entry link is nulled
    expect((await codeRows(inviter.id))[0].used_waitlist_id).toBeNull();
    // re-signup through another code of the same inviter does not add a second counted invitation
    await service.redeem({ code: codes[1].code, email }, ip());
    expect(await counter(inviter.id)).toBe(1);
    const hmac = store.hmac('invite-invitee', email);
    const rows = await prisma.$queryRaw<Array<{ invitee_email_hmac: string }>>`SELECT invitee_email_hmac FROM public.invite_invitations WHERE inviter_user_id = ${inviter.id}`;
    expect(rows[0].invitee_email_hmac).toBe(hmac);
    expect(rows[0].invitee_email_hmac).not.toContain('example.com');
  });

  it('an existing pending waitlist entry is upgraded to invite priority and approved', async () => {
    await setRoom(10);
    const service = build();
    const inviter = await mkUser();
    const email = mkEmail('pend');
    await prisma.$executeRaw`INSERT INTO public.waitlist_entries (email, identity_key) VALUES (${email}, ${email})`;
    await service.redeem({ code: await firstCode(service, inviter.id), email }, ip());
    expect(await entry(email)).toMatchObject({ status: 'approved', source: 'invite', priority: true, approval_mode: 'invite' });
  });
});
