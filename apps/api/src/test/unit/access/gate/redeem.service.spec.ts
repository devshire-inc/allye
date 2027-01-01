import { HttpException, InternalServerErrorException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PlanLimitsModule } from "../../../../common/plan-limits/plan-limits.module.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../../../config/terms-versions.js";
import { TermsService } from "../../../../modules/terms/terms.service.js";
import { RedeemService, REDEEM_ALREADY_MESSAGE } from "../../../../access/gate/redeem.service.js";
import { OWN, matchesAccount, type Account, type Membership } from "../identity/pending-signup.fake.js";

const TOKEN = "tok-secret-value";
const EMAIL = "jane@example.com";
const ENTRY = "11111111-1111-4111-8111-111111111111";
const V = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION };
const dto = (over: Record<string, unknown> = {}) => ({
  linkToken: TOKEN,
  name: "Jane",
  password: "Passw0rd!x",
  acceptedTerms: true,
  termsVersion: TERMS_VERSION,
  privacyVersion: PRIVACY_VERSION,
  ...over,
});

const codeOf = async (p: Promise<unknown>): Promise<{ status: number; code?: string; body: any }> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) {
      const body = e.getResponse() as any;
      return { status: e.getStatus(), code: body?.code, body };
    }
    throw e;
  }
  throw new Error("expected rejection");
};

function build(deployment?: 'self_hosted') {
  const events: string[] = [];
  const tx = { marker: "tx" };
  /** The local row the redeem finds by email: by default a pending signup. */
  const account: Account = { status: "inactive", memberships: [[OWN, "active"]] };
  const prisma = {
    user: { findFirst: jest.fn(async ({ where }: any) => (matchesAccount(account, where.id, where) ? { id: where.id } : null)) },
    plan: { findFirst: jest.fn().mockResolvedValue({ id: "plan-free" }) },
    $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => {
      events.push("tx:begin");
      const r = await fn(tx);
      events.push("tx:commit");
      return r;
    }),
  };
  const entry = { id: ENTRY, email: EMAIL, status: "approved", approval_mode: "auto", access_not_expired: true, user_id: null as string | null };
  const waitlist = {
    findById: jest.fn().mockResolvedValue(entry),
    claimForRedeem: jest.fn(async () => {
      events.push("claim");
      return { id: ENTRY, email: EMAIL, claim_token: "ts1" };
    }),
    revertClaim: jest.fn(async () => {
      events.push("revert");
      return true;
    }),
    markRedeemed: jest.fn(async () => {
      events.push("markRedeemed");
      return true;
    }),
  };
  const accessLinks = {
    peekEntryId: jest.fn().mockResolvedValue(ENTRY),
    registerAttempt: jest.fn().mockResolvedValue(undefined),
  };
  const links = {
    revokeOthers: jest.fn(async (_id: string) => {
      events.push("revokeOthers");
    }),
    consume: jest.fn(async () => {
      events.push("consume");
      return { userId: ENTRY };
    }),
  };
  const supabase = {
    findUserIdByEmail: jest.fn(async () => {
      events.push("gotrue:lookup");
      return null as string | null;
    }),
    isEmailConfirmed: jest.fn().mockResolvedValue(false),
    deleteUser: jest.fn(async (id: string) => {
      events.push(`gotrue:delete:${id}`);
      return true;
    }),
    createConfirmedUser: jest.fn(async (p: { id?: string }) => {
      events.push("gotrue:create");
      return { id: p.id ?? "gt-new" };
    }),
  };
  const users = { findLiveByEmail: jest.fn().mockResolvedValue(null), findLiveById: jest.fn().mockResolvedValue(null) };
  const termsRepo = { insertMany: jest.fn() };
  const terms = new TermsService(termsRepo as never, { now: () => 1 });
  const mail = {
    sendWelcome: jest.fn(async (_e: string) => {
      events.push("welcome");
      return true;
    }),
  };
  const service = new RedeemService(
    prisma as never,
    waitlist as never,
    accessLinks as never,
    links as never,
    terms,
    supabase as never,
    users as never,
    mail as never,
    deployment,
  );
  const accountTx = jest.spyOn(service, "createAccountTx").mockImplementation(async (input) => {
    events.push("createAccountTx");
    return { userId: input.userId, tenantId: "t1", teamId: "tm1", adopted: false };
  });
  return { service, prisma, waitlist, accessLinks, links, supabase, users, terms, mail, events, entry, accountTx, tx, account };
}

describe("RedeemService.redeem (ALY-243.4)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe("AC-06 happy path and order (BR-16, D-53)", () => {
    it("claims, looks GoTrue up, creates the user, runs ONE tx, then marks redeemed, consumes and sends the welcome mail; returns 201 body without session", async () => {
      const { service, events, accountTx, supabase, mail, prisma, tx } = build();
      const out = await service.redeem(dto(), { userAgent: "UA/1" });
      expect(out).toEqual({ created: true, email: EMAIL });
      expect(events).toEqual(["claim", "gotrue:lookup", "gotrue:create", "tx:begin", "createAccountTx", "tx:commit", "markRedeemed", "consume", "welcome"]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(accountTx).toHaveBeenCalledWith(
        expect.objectContaining({ email: EMAIL, name: "Jane", userId: "gt-new", entryId: ENTRY, claimToken: "ts1", terms: V, userAgent: "UA/1" }),
        tx,
      );
      expect(supabase.createConfirmedUser).toHaveBeenCalledWith({ email: EMAIL, password: "Passw0rd!x", name: "Jane", id: undefined });
      expect(mail.sendWelcome).toHaveBeenCalledWith(EMAIL);
      expect(JSON.stringify(out)).not.toMatch(/token|session|password/i);
    });

    it("welcome goes to the ENTRY email, never to request input", async () => {
      const { service, mail } = build();
      await service.redeem(dto({ email: "attacker@evil.com" } as never), {});
      expect(mail.sendWelcome).toHaveBeenCalledWith(EMAIL);
    });

    it("while passwords ended, a sent password is ignored and the account gets a random one (ALY-373 BR-07)", async () => {
      process.env.AUTH_PASSWORDS_ENDED = "true";
      try {
        const { service, supabase } = build();
        await service.redeem(dto(), {});
        await service.redeem(dto({ password: undefined }), {});
        const sent = supabase.createConfirmedUser.mock.calls.map(([user]: unknown[]) => (user as { password: string }).password);
        expect(sent).toEqual([expect.stringMatching(/^[\w-]{43}$/), expect.stringMatching(/^[\w-]{43}$/)]);
        expect(sent[0]).not.toBe(sent[1]);
      } finally {
        delete process.env.AUTH_PASSWORDS_ENDED;
      }
    });

    it("never logs the email, password or token (redeem.created only)", async () => {
      const { service } = build();
      await service.redeem(dto(), {});
      const logged = JSON.stringify([
        ...(LoggerService.logInfo as jest.Mock).mock.calls,
        ...(LoggerService.logWarn as jest.Mock).mock.calls,
        ...(LoggerService.logError as jest.Mock).mock.calls,
      ]);
      expect(logged).toContain("redeem.created");
      expect(logged).not.toMatch(/jane@example|Passw0rd|tok-secret/);
    });
  });

  describe("AC-07 terms before anything (BR-07)", () => {
    it.each([
      ["acceptedTerms false", { acceptedTerms: false }, 422, "TERMS_NOT_ACCEPTED"],
      ["acceptedTerms missing", { acceptedTerms: undefined }, 422, "TERMS_NOT_ACCEPTED"],
      ["acceptedTerms a string", { acceptedTerms: "true" }, 422, "TERMS_NOT_ACCEPTED"],
      ["stale terms version", { termsVersion: "1999-01-01" }, 409, "TERMS_VERSION_STALE"],
      ["stale privacy version", { privacyVersion: "1999-01-01" }, 409, "TERMS_VERSION_STALE"],
    ])("%s answers %i %s with the current versions and touches nothing", async (_n, over, status, code) => {
      const { service, waitlist, supabase, prisma, accessLinks } = build();
      const r = await codeOf(service.redeem(dto(over as never), {}));
      expect(r.status).toBe(status);
      expect(r.code).toBe(code);
      expect(r.body).toMatchObject({ termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
      expect(accessLinks.peekEntryId).not.toHaveBeenCalled();
      expect(waitlist.claimForRedeem).not.toHaveBeenCalled();
      expect(supabase.findUserIdByEmail).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe("link and entry checks before claiming", () => {
    it("a link error from peek is passed through and nothing is claimed", async () => {
      const { service, accessLinks, waitlist } = build();
      accessLinks.peekEntryId.mockRejectedValue(new HttpException({ statusCode: 410, code: "LINK_EXPIRED", message: "x" }, 410));
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("LINK_EXPIRED");
      expect(waitlist.claimForRedeem).not.toHaveBeenCalled();
    });

    it("counts one attempt on the link and refuses past the cap", async () => {
      const { service, accessLinks, waitlist } = build();
      accessLinks.registerAttempt.mockRejectedValue(new HttpException({ statusCode: 410, code: "LINK_EXPIRED", message: "x" }, 410));
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("LINK_EXPIRED");
      expect(waitlist.claimForRedeem).not.toHaveBeenCalled();
    });

    it.each([
      ["rejected entry", { status: "rejected" }, 403, "ACCESS_REVOKED"],
      ["pending entry", { status: "pending" }, 403, "ACCESS_REVOKED"],
      ["redeemed entry", { status: "redeemed" }, 409, "ACCESS_ALREADY_REDEEMED"],
      ["approved but expired", { access_not_expired: false }, 410, "LINK_EXPIRED"],
    ])("%s answers %i %s without claiming", async (_n, over, status, code) => {
      const { service, entry, waitlist, supabase } = build();
      Object.assign(entry, over);
      const r = await codeOf(service.redeem(dto(), {}));
      expect([r.status, r.code]).toEqual([status, code]);
      expect(waitlist.claimForRedeem).not.toHaveBeenCalled();
      expect(supabase.findUserIdByEmail).not.toHaveBeenCalled();
    });

    it("a missing entry is ACCESS_REVOKED", async () => {
      const { service, waitlist } = build();
      waitlist.findById.mockResolvedValue(null);
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_REVOKED");
    });
  });

  describe("Free plan missing (edge case)", () => {
    it("answers 500 'Free plan not found', logs the specific cause and does nothing else (no claim, no GoTrue)", async () => {
      const { service, prisma, waitlist, supabase } = build();
      prisma.plan.findFirst.mockResolvedValue(null);
      const err = await service.redeem(dto(), {}).catch((e) => e);
      expect(err).toBeInstanceOf(InternalServerErrorException);
      expect((err as HttpException).message).toBe("Free plan not found");
      expect(prisma.plan.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { name: "Free", is_active: true } }));
      expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).toContain("Free plan not found");
      expect(waitlist.claimForRedeem).not.toHaveBeenCalled();
      expect(supabase.findUserIdByEmail).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
    });
  });

  it("ALY-342 AC-15: an own server without its Self-hosted plan stops before any side effect", async () => {
    const { service, prisma, waitlist } = build("self_hosted");
    prisma.plan.findFirst.mockResolvedValue(null);
    await expect(service.redeem(dto(), {})).rejects.toThrow("Self-hosted plan not found");
    expect(prisma.plan.findFirst).toHaveBeenCalledWith({ where: { name: "Self-hosted", is_active: true } });
    expect(waitlist.claimForRedeem).not.toHaveBeenCalled();
  });

  it("ALY-342 D-09: the setting of the server reaches the redemption through the global module", async () => {
    const before = process.env.ALLYE_DEPLOYMENT;
    process.env.ALLYE_DEPLOYMENT = "self_hosted";
    try {
      const moduleRef = await Test.createTestingModule({ imports: [PlanLimitsModule], providers: [RedeemService] }).useMocker(() => ({})).compile();
      const plan = { findFirst: jest.fn().mockResolvedValue(null) };
      await expect(moduleRef.get(RedeemService).createAccountTx({} as never, { plan } as never)).rejects.toThrow("Self-hosted plan not found");
    } finally {
      if (before === undefined) delete process.env.ALLYE_DEPLOYMENT;
      else process.env.ALLYE_DEPLOYMENT = before;
    }
  });

  describe("AC-09 claim race (BR-16 a)", () => {
    it("the loser answers LINK_USED BEFORE touching GoTrue or the database transaction", async () => {
      const { service, waitlist, supabase, prisma, entry } = build();
      waitlist.claimForRedeem.mockResolvedValue(null as never);
      const r = await codeOf(service.redeem(dto(), {}));
      expect([r.status, r.code]).toEqual([409, "LINK_USED"]);
      expect(supabase.findUserIdByEmail).not.toHaveBeenCalled();
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).not.toHaveBeenCalled();
      expect(entry.status).toBe("approved");
    });

    it("a lost claim whose entry already has the committed account answers ACCESS_ALREADY_REDEEMED", async () => {
      const { service, waitlist, entry } = build();
      waitlist.findById.mockResolvedValueOnce({ ...entry }).mockResolvedValueOnce({ ...entry, status: "redeeming", user_id: "u-1" });
      waitlist.claimForRedeem.mockResolvedValue(null as never);
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_ALREADY_REDEEMED");
    });
  });

  describe("AC-21 GoTrue lookup (BR-16 b)", () => {
    it("a GoTrue user with no local row is deleted by the looked-up id, then a fresh user is created", async () => {
      const { service, supabase, events } = build();
      supabase.findUserIdByEmail.mockResolvedValue("orphan-9");
      await service.redeem(dto(), {});
      const del = events.indexOf("gotrue:delete:orphan-9");
      expect(del).toBeGreaterThan(events.indexOf("gotrue:lookup"));
      expect(del).toBeLessThan(events.indexOf("gotrue:create"));
      expect(supabase.deleteUser).toHaveBeenCalledTimes(1);
    });

    it("an ACTIVE local user ends the request with ACCESS_ALREADY_REDEEMED (sign-in message), changes nothing and reverts the claim", async () => {
      const { service, supabase, users, waitlist, prisma, account } = build();
      account.status = "active";
      supabase.findUserIdByEmail.mockResolvedValue("g-1");
      users.findLiveByEmail.mockResolvedValue({ id: "g-1", status: "active" });
      const r = await codeOf(service.redeem(dto(), {}));
      expect([r.status, r.code]).toEqual([409, "ACCESS_ALREADY_REDEEMED"]);
      expect(r.body.message).toBe(REDEEM_ALREADY_MESSAGE);
      expect(REDEEM_ALREADY_MESSAGE).toBe("An account already exists for this email. Sign in instead.");
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
    });

    it.each(["suspended", "invited"])("a %s local user is never adopted", async (status) => {
      const { service, users, supabase, account } = build();
      account.status = status;
      users.findLiveByEmail.mockResolvedValue({ id: "g-1", status });
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_ALREADY_REDEEMED");
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
    });

    it("a GoTrue lookup failure fails the request, reverts the claim and creates nothing", async () => {
      const { service, supabase, waitlist } = build();
      supabase.findUserIdByEmail.mockRejectedValue(new Error("auth.user_lookup_failed"));
      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
    });
  });

  describe("AC-22 legacy inactive user (BR-17, D-103)", () => {
    it("adopts the legacy local row: revokes its open links first, deletes the old GoTrue user, recreates it with the SAME id, passes the id to createAccountTx", async () => {
      const { service, supabase, users, accountTx, events, links } = build();
      supabase.findUserIdByEmail.mockResolvedValue("legacy-1");
      users.findLiveByEmail.mockResolvedValue({ id: "legacy-1", status: "inactive" });
      await service.redeem(dto(), {});
      expect(links.revokeOthers).toHaveBeenCalledWith("legacy-1");
      expect(events.indexOf("revokeOthers")).toBeLessThan(events.indexOf("gotrue:create"));
      expect(events.indexOf("gotrue:delete:legacy-1")).toBeLessThan(events.indexOf("gotrue:create"));
      expect(supabase.createConfirmedUser).toHaveBeenCalledWith(expect.objectContaining({ id: "legacy-1" }));
      expect(accountTx).toHaveBeenCalledWith(expect.objectContaining({ userId: "legacy-1" }), expect.anything());
    });

    it("a failing link revoke aborts the adoption before any GoTrue change and reverts the claim", async () => {
      const { service, supabase, users, links, waitlist } = build();
      supabase.findUserIdByEmail.mockResolvedValue("legacy-1");
      users.findLiveByEmail.mockResolvedValue({ id: "legacy-1", status: "inactive" });
      links.revokeOthers.mockRejectedValue(new Error("store down"));
      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
    });

    it("an inactive local row with NO GoTrue user is not adopted: ACCESS_ALREADY_REDEEMED, nothing changed, claim reverted", async () => {
      const { service, supabase, users, waitlist, links, prisma } = build();
      users.findLiveByEmail.mockResolvedValue({ id: "legacy-2", status: "inactive" });
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_ALREADY_REDEEMED");
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
      expect(links.revokeOthers).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
    });

    it("a GoTrue user that maps to a local account by id is never deleted (ACCESS_ALREADY_REDEEMED)", async () => {
      const { service, supabase, users, waitlist } = build();
      supabase.findUserIdByEmail.mockResolvedValue("g-7");
      users.findLiveById.mockResolvedValue({ id: "g-7", status: "suspended" });
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_ALREADY_REDEEMED");
      expect(users.findLiveById).toHaveBeenCalledWith("g-7");
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).toHaveBeenCalledTimes(1);
    });

    it("does not adopt an inactive row whose GoTrue user is confirmed (a real account): ACCESS_ALREADY_REDEEMED", async () => {
      const { service, supabase, users } = build();
      supabase.findUserIdByEmail.mockResolvedValue("legacy-3");
      supabase.isEmailConfirmed.mockResolvedValue(true);
      users.findLiveByEmail.mockResolvedValue({ id: "legacy-3", status: "inactive" });
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_ALREADY_REDEEMED");
      expect(supabase.deleteUser).not.toHaveBeenCalled();
    });
  });

  describe("ALY-301 AC-09 only a pending signup is adopted (BR-01, D-05, D-06)", () => {
    it.each<[string, Membership[]]>([
      ["a founder invited again to their own organization", [[OWN, "invited"]]],
      ["an invited person who owns no organization", [["boss", "invited"]]],
      ["own plus somebody else's organization", [[OWN, "active"], ["boss", "active"]]],
      ["no membership", []],
    ])("%s: 409 before any effect on the account, claim reverted", async (_label, memberships) => {
      const { service, supabase, users, links, waitlist, prisma, account } = build();
      account.memberships = memberships;
      supabase.findUserIdByEmail.mockResolvedValue("legacy-4");
      users.findLiveByEmail.mockResolvedValue({ id: "legacy-4", status: "inactive" });

      const r = await codeOf(service.redeem(dto(), {}));

      expect([r.status, r.code]).toEqual([409, "ACCESS_ALREADY_REDEEMED"]);
      expect(links.revokeOthers).not.toHaveBeenCalled();
      expect(links.consume).not.toHaveBeenCalled();
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
      // the local conditions come first: a refused account needs no email lookup
      expect(supabase.isEmailConfirmed).not.toHaveBeenCalled();
    });

    it("a failing account read fails the request before any effect and reverts the claim", async () => {
      const { service, supabase, users, links, waitlist, prisma } = build();
      prisma.user.findFirst.mockRejectedValue(new Error("db down"));
      supabase.findUserIdByEmail.mockResolvedValue("legacy-5");
      users.findLiveByEmail.mockResolvedValue({ id: "legacy-5", status: "inactive" });

      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);

      expect(links.revokeOthers).not.toHaveBeenCalled();
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
    });
  });

  describe("AC-08 compensation (BR-16 e, D-53)", () => {
    it("a failure inside the transaction deletes ONLY the GoTrue id returned by this request and reverts the claim", async () => {
      const { service, supabase, accountTx, waitlist, events } = build();
      supabase.findUserIdByEmail.mockResolvedValue("orphan-9"); // deleted earlier, must NOT be deleted again
      accountTx.mockRejectedValue(new Error("boom inside tx"));
      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(supabase.deleteUser.mock.calls.map((c) => c[0])).toEqual(["orphan-9", "gt-new"]);
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
      expect(events).not.toContain("markRedeemed");
      expect(events).not.toContain("consume");
      expect(events).not.toContain("welcome");
      expect(events).not.toContain("tx:commit");
      expect(JSON.stringify((LoggerService.logWarn as jest.Mock).mock.calls)).toContain("redeem.compensated");
    });

    it("a failure right after the GoTrue user is created (transaction cannot start) is compensated the same way", async () => {
      const { service, prisma, supabase, waitlist } = build();
      prisma.$transaction.mockRejectedValue(new Error("db down"));
      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(supabase.deleteUser).toHaveBeenCalledWith("gt-new");
      expect(waitlist.revertClaim).toHaveBeenCalledWith(ENTRY, "ts1");
    });

    it("when createUser itself fails nothing is deleted (no own id exists) and the claim is reverted", async () => {
      const { service, supabase, waitlist } = build();
      supabase.createConfirmedUser.mockRejectedValue(new Error("auth.user_create_failed"));
      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(supabase.deleteUser).not.toHaveBeenCalled();
      expect(waitlist.revertClaim).toHaveBeenCalledTimes(1);
    });

    it("a failing GoTrue delete during compensation does not hide the original failure and the claim is still reverted", async () => {
      const { service, supabase, accountTx, waitlist } = build();
      accountTx.mockRejectedValue(new Error("boom"));
      supabase.deleteUser.mockRejectedValue(new Error("gotrue down"));
      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(waitlist.revertClaim).toHaveBeenCalledTimes(1);
      expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).toContain("redeem.compensation_failed");
    });

    it("a failing claim revert does not replace the original error", async () => {
      const { service, accountTx, waitlist } = build();
      accountTx.mockRejectedValue(new Error("boom"));
      waitlist.revertClaim.mockRejectedValue(new Error("db"));
      await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(InternalServerErrorException);
    });

    it("an HttpException raised inside the tx (e.g. ACCESS_ALREADY_REDEEMED race) is rethrown as is, after compensation", async () => {
      const { service, accountTx, supabase } = build();
      accountTx.mockRejectedValue(new HttpException({ statusCode: 409, code: "ACCESS_ALREADY_REDEEMED", message: "m" }, 409));
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_ALREADY_REDEEMED");
      expect(supabase.deleteUser).toHaveBeenCalledWith("gt-new");
    });
  });

  describe("AC-23 after commit (BR-16 f)", () => {
    it("consume, mark-redeemed and welcome failures never fail the 201", async () => {
      const { service, links, waitlist, mail } = build();
      links.consume.mockRejectedValue(new Error("store down"));
      waitlist.markRedeemed.mockRejectedValue(new Error("db down"));
      mail.sendWelcome.mockRejectedValue(new Error("mail down"));
      await expect(service.redeem(dto(), {})).resolves.toEqual({ created: true, email: EMAIL });
      expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).toContain("redeem.finalize_failed");
    });

    it("never reverts the claim or deletes GoTrue after a commit", async () => {
      const { service, links, supabase, waitlist } = build();
      links.consume.mockRejectedValue(new Error("x"));
      await service.redeem(dto(), {});
      expect(waitlist.revertClaim).not.toHaveBeenCalled();
      expect(supabase.deleteUser).not.toHaveBeenCalled();
    });

    it("the same link redeemed again after a commit whose finalize failed answers 409 ACCESS_ALREADY_REDEEMED with the sign-in message and retries the finalize", async () => {
      const { service, waitlist, entry, links, supabase } = build();
      Object.assign(entry, { status: "redeeming", user_id: "u-1" });
      const r = await codeOf(service.redeem(dto(), {}));
      expect([r.status, r.code]).toEqual([409, "ACCESS_ALREADY_REDEEMED"]);
      expect(r.body.message).toBe("An account already exists for this email. Sign in instead.");
      expect(waitlist.claimForRedeem).not.toHaveBeenCalled();
      expect(supabase.createConfirmedUser).not.toHaveBeenCalled();
      expect(waitlist.markRedeemed).toHaveBeenCalledWith(ENTRY);
      expect(links.consume).toHaveBeenCalledWith("access", TOKEN);
    });

    it("a redeemed entry with a still-live link answers ACCESS_ALREADY_REDEEMED too", async () => {
      const { service, entry } = build();
      Object.assign(entry, { status: "redeemed", user_id: "u-1" });
      expect((await codeOf(service.redeem(dto(), {}))).code).toBe("ACCESS_ALREADY_REDEEMED");
    });
  });
});
