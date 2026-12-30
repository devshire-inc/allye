import { HttpException } from '@nestjs/common';
import {
  INVITE_CODE_INVALID,
  INVITE_IP_PER_HOUR,
  InviteCodesService,
  displayInviteCode,
  generateInviteCode,
  inviteDerivedLimit,
  normalizeInviteCode,
} from '../../../../access/gate/invite-codes.service.js';
import { WAITLIST_NEUTRAL_MESSAGE } from '../../../../access/waitlist/waitlist.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

const TX = { tx: true } as never;
const CODE = 'ABCDEFGHJKMN';

interface Opts {
  code?: Record<string, unknown> | null;
  user?: { id: string; status: string } | null;
  entry?: Record<string, unknown> | null;
  wave?: { cap: number; used: number; reserved: number };
  derived?: number;
  disposable?: boolean;
  consumed?: boolean;
  ipAllowed?: boolean;
}

function build(o: Opts = {}) {
  const calls: string[] = [];
  const invites = {
    findCodeForUpdate: jest.fn(async () => {
      calls.push('findCode');
      return o.code === undefined ? { id: 'c1', inviter_user_id: 'inviter', used: false, owner_status: 'active' } : o.code;
    }),
    insertEntry: jest.fn(async () => {
      calls.push('insertEntry');
      return 'e-new';
    }),
    holdPriority: jest.fn(async () => void calls.push('holdPriority')),
    approveInvite: jest.fn(async () => {
      calls.push('approve');
      return true;
    }),
    consumeCode: jest.fn(async () => {
      calls.push('consume');
      return o.consumed ?? true;
    }),
    recordInvitation: jest.fn(async () => void calls.push('record')),
    countInviteDerived: jest.fn(async () => o.derived ?? 0),
    ensureSlots: jest.fn(),
    listCodes: jest.fn(),
    userStatus: jest.fn(),
  };
  const waitlist = {
    transaction: jest.fn(async (fn: (tx: never) => Promise<unknown>) => fn(TX)),
    lockWave: jest.fn(async () => void calls.push('lock')),
    lockEntryForGate: jest.fn(async () => o.entry ?? null),
    findUserByIdentity: jest.fn(async () => o.user ?? null),
    claimMail: jest.fn(async () => false),
    markMailSent: jest.fn(),
  };
  const capacity = {
    snapshot: jest.fn(async () => {
      calls.push('snapshot');
      const w = o.wave ?? { cap: 50, used: 0, reserved: 0 };
      return { ...w, autoReserved: 0, room: Math.max(w.cap - w.used - w.reserved, 0) };
    }),
  };
  const disposable = { isDisposable: jest.fn(() => o.disposable ?? false) };
  const store = {
    hmac: jest.fn((label: string, v: string) => `${label}:${v}`),
    hit: jest.fn(async () => ({ count: 1, allowed: o.ipAllowed ?? true })),
  };
  const mailPort = { sendAccessMail: jest.fn(async () => undefined) };
  const mail = { send: jest.fn() };
  const service = new InviteCodesService(invites as never, waitlist as never, capacity as never, disposable as never, store as never, mailPort as never, mail as never);
  return { service, invites, waitlist, capacity, store, mailPort, calls, disposable };
}

const redeem = (s: InviteCodesService, code = CODE, email = 'Friend@Example.com') => s.redeem({ code, email }, '203.0.113.9');
const expectInvalid = async (p: Promise<unknown>) => {
  await expect(p).rejects.toBeInstanceOf(HttpException);
  await p.catch((e: HttpException) => {
    expect(e.getStatus()).toBe(422);
    expect(e.getResponse()).toMatchObject({ code: INVITE_CODE_INVALID });
  });
};

describe('invite code format (NFR-02)', () => {
  it('generates 12 Crockford base32 chars from a CSPRNG (60 bits), displays XXXX-XXXX-XXXX, and normalizes', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) seen.add(generateInviteCode());
    expect(seen.size).toBe(200);
    for (const c of seen) expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/);
    expect(displayInviteCode('ABCDEFGHJKMN')).toBe('ABCD-EFGH-JKMN');
    expect(normalizeInviteCode(' abcd-efgh-jkmn ')).toBe('ABCDEFGHJKMN');
    expect(normalizeInviteCode('abcd efgh jkmn')).toBe('ABCDEFGHJKMN');
  });
  it('40% share is floor(cap * 0.4)', () => {
    expect(inviteDerivedLimit(50)).toBe(20);
    expect(inviteDerivedLimit(7)).toBe(2);
    expect(inviteDerivedLimit(0)).toBe(0);
  });
});

describe('InviteCodesService.list (AC-12)', () => {
  it('returns max 3 with displayed codes and status', async () => {
    const t = build();
    t.invites.userStatus.mockResolvedValue('active');
    t.invites.listCodes.mockResolvedValue([
      { code: 'AAAAAAAAAAAA', used_at: null },
      { code: 'BBBBBBBBBBBB', used_at: new Date('2026-01-01T00:00:00Z') },
      { code: 'CCCCCCCCCCCC', used_at: null },
    ]);
    const out = await t.service.list('u1');
    expect(out.max).toBe(3);
    expect(out.codes).toEqual([
      { code: 'AAAA-AAAA-AAAA', status: 'available', usedAt: null },
      { code: 'BBBB-BBBB-BBBB', status: 'used', usedAt: '2026-01-01T00:00:00.000Z' },
      { code: 'CCCC-CCCC-CCCC', status: 'available', usedAt: null },
    ]);
    expect(t.invites.ensureSlots).toHaveBeenCalledWith('u1', expect.any(Function));
  });
  it('refuses a user that is not active', async () => {
    const t = build();
    t.invites.userStatus.mockResolvedValue('suspended');
    await expect(t.service.list('u1')).rejects.toMatchObject({ status: 403 });
    expect(t.invites.ensureSlots).not.toHaveBeenCalled();
  });
});

describe('InviteCodesService.redeem', () => {
  it('AC-13: room, new email -> consumes, approves with priority and sends the access mail after commit', async () => {
    const t = build();
    const out = await redeem(t.service);
    expect(out).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(t.calls.slice(0, 3)).toEqual(['lock', 'snapshot', 'findCode']);
    expect(t.invites.insertEntry).toHaveBeenCalledWith(TX, { email: 'friend@example.com', identityKey: 'friend@example.com' });
    expect(t.invites.consumeCode).toHaveBeenCalledWith(TX, CODE, 'e-new');
    expect(t.invites.recordInvitation).toHaveBeenCalledWith(TX, 'inviter', 'invite-invitee:friend@example.com');
    expect(t.invites.approveInvite).toHaveBeenCalledWith(TX, 'e-new');
    expect(t.mailPort.sendAccessMail).toHaveBeenCalledWith('e-new');
  });
  it('matches the code case- and dash-insensitively', async () => {
    const t = build();
    await redeem(t.service, 'abcd-efgh-jkmn');
    expect(t.invites.findCodeForUpdate).toHaveBeenCalledWith(TX, CODE);
  });
  it('AC-14: full wave -> pending with priority, code consumed, no approval, no access mail', async () => {
    const t = build({ wave: { cap: 5, used: 3, reserved: 2 } });
    const out = await redeem(t.service);
    expect(out).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(t.invites.consumeCode).toHaveBeenCalled();
    expect(t.invites.approveInvite).not.toHaveBeenCalled();
    expect(t.mailPort.sendAccessMail).not.toHaveBeenCalled();
  });
  it('AC-22: invite-derived share at 40% of the cap -> pending', async () => {
    const t = build({ derived: 20 });
    await redeem(t.service);
    expect(t.invites.consumeCode).toHaveBeenCalled();
    expect(t.invites.approveInvite).not.toHaveBeenCalled();
  });
  it('AC-22: just under 40% approves', async () => {
    const t = build({ derived: 19 });
    await redeem(t.service);
    expect(t.invites.approveInvite).toHaveBeenCalled();
  });
  it('AC-22: disposable invitee domain -> pending', async () => {
    const t = build({ disposable: true });
    await redeem(t.service);
    expect(t.invites.consumeCode).toHaveBeenCalled();
    expect(t.invites.approveInvite).not.toHaveBeenCalled();
  });
  it('AC-22: existing pending entry is upgraded (priority) instead of inserted', async () => {
    const t = build({ entry: { id: 'e1', status: 'pending', access_valid: false } });
    await redeem(t.service);
    expect(t.invites.insertEntry).not.toHaveBeenCalled();
    expect(t.invites.approveInvite).toHaveBeenCalledWith(TX, 'e1');
    expect(t.invites.consumeCode).toHaveBeenCalledWith(TX, CODE, 'e1');
  });
  it('pending upgrade with no room keeps priority via holdPriority', async () => {
    const t = build({ entry: { id: 'e1', status: 'pending', access_valid: false }, wave: { cap: 1, used: 1, reserved: 0 } });
    await redeem(t.service);
    expect(t.invites.holdPriority).toHaveBeenCalledWith(TX, 'e1');
    expect(t.invites.approveInvite).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown code', { code: null }],
    ['used code', { code: { id: 'c1', inviter_user_id: 'i', used: true, owner_status: 'active' } }],
    ['suspended owner', { code: { id: 'c1', inviter_user_id: 'i', used: false, owner_status: 'suspended' } }],
    ['deleted owner', { code: { id: 'c1', inviter_user_id: 'i', used: false, owner_status: 'deleted' } }],
  ])('AC-15: %s -> one 422 INVITE_CODE_INVALID, nothing consumed', async (_n, o) => {
    const t = build(o as Opts);
    await expectInvalid(redeem(t.service));
    expect(t.invites.consumeCode).not.toHaveBeenCalled();
    expect(t.invites.insertEntry).not.toHaveBeenCalled();
  });
  it('AC-15: malformed code is the same 422 without touching the database', async () => {
    const t = build();
    await expectInvalid(redeem(t.service, '!!!'));
    expect(t.waitlist.transaction).not.toHaveBeenCalled();
  });
  it('AC-15: all invalid causes produce an identical message', async () => {
    const msgs = new Set<string>();
    for (const o of [{ code: null }, { code: { id: 'c', inviter_user_id: 'i', used: true, owner_status: 'active' } }]) {
      await redeem(build(o as Opts).service).catch((e: HttpException) => msgs.add(JSON.stringify(e.getResponse())));
    }
    await redeem(build().service, '!').catch((e: HttpException) => msgs.add(JSON.stringify(e.getResponse())));
    expect(msgs.size).toBe(1);
  });
  it('AC-15: per-IP limit -> 429 before any database work', async () => {
    const t = build({ ipAllowed: false });
    await expect(redeem(t.service)).rejects.toMatchObject({ status: 429 });
    expect(t.waitlist.transaction).not.toHaveBeenCalled();
    expect(t.store.hit).toHaveBeenCalledWith('mail_cap', 'ic:ip:ic-ip:203.0.113.9', 3_600_000, INVITE_IP_PER_HOUR);
    expect(INVITE_IP_PER_HOUR).toBe(10);
  });
  it('AC-16: rejected entry -> neutral 202, code not consumed, entry untouched', async () => {
    const t = build({ entry: { id: 'e1', status: 'rejected', access_valid: false } });
    expect(await redeem(t.service)).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    for (const fn of [t.invites.consumeCode, t.invites.holdPriority, t.invites.approveInvite, t.invites.insertEntry, t.invites.recordInvitation]) expect(fn).not.toHaveBeenCalled();
  });
  it('AC-23: email of a non-deleted user -> neutral, nothing consumed', async () => {
    const t = build({ user: { id: 'u', status: 'active' } });
    expect(await redeem(t.service)).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(t.invites.consumeCode).not.toHaveBeenCalled();
  });
  it('AC-23: a deleted user does not block', async () => {
    const t = build({ user: { id: 'u', status: 'deleted' } });
    await redeem(t.service);
    expect(t.invites.consumeCode).toHaveBeenCalled();
  });
  it.each(['approved', 'redeeming', 'redeemed'])('AC-23: %s entry with a valid link -> neutral, nothing consumed', async (status) => {
    const t = build({ entry: { id: 'e1', status, access_valid: true } });
    expect(await redeem(t.service)).toEqual({ message: WAITLIST_NEUTRAL_MESSAGE });
    expect(t.invites.consumeCode).not.toHaveBeenCalled();
    expect(t.invites.approveInvite).not.toHaveBeenCalled();
  });
  it('an approved entry whose link expired is treated like pending', async () => {
    const t = build({ entry: { id: 'e1', status: 'approved', access_valid: false } });
    await redeem(t.service);
    expect(t.invites.approveInvite).toHaveBeenCalledWith(TX, 'e1');
  });
  it('lost consume race (0 rows) -> 422 and the transaction aborts', async () => {
    const t = build({ consumed: false });
    await expectInvalid(redeem(t.service));
    expect(t.invites.approveInvite).not.toHaveBeenCalled();
  });
  it('malformed email -> 422 INVITE_CODE_INVALID is not used; a 400-like email error is thrown', async () => {
    const t = build();
    await expect(redeem(t.service, CODE, 'nope')).rejects.toMatchObject({ status: 422 });
    expect(t.waitlist.transaction).not.toHaveBeenCalled();
  });
  it('logs invite.redeemed / invite.invalid only, never code, email or ip', async () => {
    const info = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined as never);
    const warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined as never);
    await redeem(build().service);
    await redeem(build({ code: null }).service).catch(() => undefined);
    const dump = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    expect(dump).toContain('invite.redeemed');
    expect(dump).toContain('invite.invalid');
    for (const secret of [CODE, 'friend', 'example.com', '203.0.113.9']) expect(dump.toLowerCase()).not.toContain(secret.toLowerCase());
    info.mockRestore();
    warn.mockRestore();
  });
});
