import { HttpException, InternalServerErrorException } from "@nestjs/common";
import { ClientModule, ModuleAction } from "@prisma/client";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../../../config/terms-versions.js";
import { createAccountInTx, generateTeamPrefix } from "../../../../access/gate/create-account.tx.js";
import { OWN, matchesAccount, type Account } from "../identity/pending-signup.fake.js";

const V = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION };
const input = { email: "jane@example.com", name: "Jane", userId: "gt-1", entryId: "e-1", claimToken: "ts", terms: V, userAgent: "UA" };

function build(deployment: "cloud" | "self_hosted" = "cloud") {
  const order: string[] = [];
  const account: Account = { status: "inactive", memberships: [[OWN, "active"]] };
  const mk = (name: string, ret: unknown) =>
    jest.fn(async () => {
      order.push(name);
      return typeof ret === "function" ? (ret as () => unknown)() : ret;
    });
  const tx: any = {
    plan: { findFirst: mk("plan", { id: "plan-free", trial_days: 14 }) },
    tenant: { create: mk("tenant", { id: "t1" }) },
    team: { create: mk("team", { id: "tm1" }) },
    accessGroup: { create: mk("group", { id: "g1" }) },
    accessGroupPermission: { createMany: mk("permissions", { count: 1 }) },
    user: {
      create: mk("user", { id: "gt-1", email: "jane@example.com", name: "Jane" }),
      findFirst: jest.fn(async ({ where }: any) => {
        order.push("recheck");
        return matchesAccount(account, "gt-1", where) ? { id: "gt-1" } : null;
      }),
    },
    tenantUser: { create: mk("tenantUser", { id: "tu1" }), findFirst: mk("tuFind", { id: "tu9", tenant_id: "t9" }), update: mk("tuUpdate", {}) },
    teamMember: { create: mk("teamMember", {}) },
    tenantUserAccessGroup: { create: mk("tuag", {}) },
    subscription: { create: mk("subscription", {}) },
  };
  const users = {
    findDeletedByEmail: mk("findDeleted", null),
    anonymizeAndDetach: mk("anonymize", {}),
    findLiveByEmail: mk("findLive", null),
    activateAdopted: mk("activate", {}),
  };
  const waitlist = { attachRedeemUser: mk("attach", true) };
  const terms = { record: mk("terms", undefined) };
  return { tx, users, waitlist, terms, order, account, deps: { users, waitlist, terms, deployment } as never };
}

describe("createAccountInTx (ALY-243.4 BR-06, BR-17, D-104)", () => {
  beforeEach(() => {
    jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("creates tenant, team, Admin group + ALL permissions in one createMany, user, memberships, subscription, terms and the entry link, in order, on the tx", async () => {
    const { tx, deps, order, terms, waitlist } = build();
    const out = await createAccountInTx(deps, tx, input);
    expect(out).toEqual({ userId: "gt-1", tenantId: "t1", teamId: "tm1", adopted: false });
    expect(order).toEqual(["plan", "findDeleted", "findLive", "tenant", "team", "group", "permissions", "user", "tenantUser", "teamMember", "tuag", "subscription", "terms", "attach"]);
    expect(tx.tenant.create.mock.calls[0][0].data).toMatchObject({ type: "individual", status: "active", plan_id: "plan-free", user_id: "gt-1" });
    const perms = tx.accessGroupPermission.createMany.mock.calls[0][0].data;
    expect(perms).toHaveLength(Object.values(ClientModule).length * Object.values(ModuleAction).length);
    expect(perms.every((p: any) => p.is_granted === true && p.group_id === "g1")).toBe(true);
    expect(tx.user.create.mock.calls[0][0].data).toMatchObject({ id: "gt-1", status: "active", email: "jane@example.com" });
    expect(tx.team.create.mock.calls[0][0].data.prefix).toMatch(/^[A-Z0-9]{2,4}$/);
    expect(tx.subscription.create.mock.calls[0][0].data).toMatchObject({ tenant_id: "t1", plan_id: "plan-free", status: "active", tenant_type: "individual" });
    expect(terms.record).toHaveBeenCalledWith("gt-1", V, "t1", "UA", tx);
    expect(waitlist.attachRedeemUser).toHaveBeenCalledWith(tx, "e-1", "gt-1", "ts");
  });

  it("without entryId it does not touch the waitlist (ALY-247 reuse)", async () => {
    const { tx, deps, waitlist } = build();
    await createAccountInTx(deps, tx, { ...input, entryId: undefined });
    expect(waitlist.attachRedeemUser).not.toHaveBeenCalled();
  });

  it.each([["cloud", "Free"], ["self_hosted", "Self-hosted"]] as const)("ALY-342 AC-15: on a %s server the organization and its subscription get the plan %s", async (deployment, name) => {
    const { tx, deps } = build(deployment);
    tx.plan.findFirst.mockImplementation(async ({ where }: any) => ({ id: `plan ${where.name}`, trial_days: 0 }));
    await createAccountInTx(deps, tx, input);
    expect(tx.plan.findFirst).toHaveBeenCalledWith({ where: { name, is_active: true } });
    expect(tx.tenant.create.mock.calls[0][0].data.plan_id).toBe(`plan ${name}`);
    expect(tx.subscription.create.mock.calls[0][0].data.plan_id).toBe(`plan ${name}`);
  });

  it("Free plan missing: 500 'Free plan not found' with a logged cause and no write", async () => {
    const { tx, deps } = build();
    tx.plan.findFirst.mockResolvedValue(null);
    const err = await createAccountInTx(deps, tx, input).catch((e) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(err.message).toBe("Free plan not found");
    expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).toContain("Free plan not found");
    expect(tx.tenant.create).not.toHaveBeenCalled();
  });

  it("anonymizes a soft-deleted user with the same email on the tx BEFORE inserting the new user (BR-17)", async () => {
    const { tx, deps, users, order } = build();
    users.findDeletedByEmail.mockResolvedValue({ id: "old-1" } as never);
    await createAccountInTx(deps, tx, input);
    expect(users.anonymizeAndDetach).toHaveBeenCalledWith("old-1", tx);
    expect(users.findDeletedByEmail).toHaveBeenCalledWith("jane@example.com", tx);
    expect(order.indexOf("anonymize")).toBeLessThan(order.indexOf("user"));
  });

  it("adopts the legacy inactive row: activates it, creates NO tenant/team/user, records terms for its tenant", async () => {
    const { tx, deps, users, terms } = build();
    users.findLiveByEmail.mockResolvedValue({ id: "gt-1", status: "inactive" } as never);
    const out = await createAccountInTx(deps, tx, input);
    expect(out).toEqual({ userId: "gt-1", tenantId: "t9", teamId: null, adopted: true });
    expect(users.activateAdopted).toHaveBeenCalledWith("gt-1", "Jane", tx);
    expect(tx.tenant.create).not.toHaveBeenCalled();
    expect(tx.team.create).not.toHaveBeenCalled();
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(tx.subscription.create).not.toHaveBeenCalled();
    expect(terms.record).toHaveBeenCalledWith("gt-1", V, "t9", "UA", tx);
    // Only the membership of the user's OWN individual tenant is reactivated
    expect(tx.tenantUser.findFirst.mock.calls[0][0].where).toEqual({ user_id: "gt-1", tenant: { user_id: "gt-1", type: "individual" } });
  });

  it("ALY-301 AC-11: the conditions are read again on the tx before the adoption", async () => {
    const { tx, deps, users, order } = build();
    users.findLiveByEmail.mockResolvedValue({ id: "gt-1", status: "inactive" } as never);
    await createAccountInTx(deps, tx, input);
    expect(order.indexOf("recheck")).toBeGreaterThan(-1);
    expect(order.indexOf("recheck")).toBeLessThan(order.indexOf("activate"));
  });

  it.each([
    ["the membership is no longer active", [[OWN, "invited"]]],
    ["the person joined somebody else's organization", [[OWN, "active"], ["boss", "active"]]],
    ["the membership is gone", []],
  ] as Array<[string, Account["memberships"]]>)("ALY-301 AC-10: %s by tx time: 409, and neither user nor membership is activated", async (_n, memberships) => {
    const { tx, deps, users, terms, waitlist, account } = build();
    account.memberships = memberships;
    users.findLiveByEmail.mockResolvedValue({ id: "gt-1", status: "inactive" } as never);
    const err = (await createAccountInTx(deps, tx, input).catch((e) => e)) as HttpException;
    expect((err.getResponse() as any).code).toBe("ACCESS_ALREADY_REDEEMED");
    expect(users.activateAdopted).not.toHaveBeenCalled();
    expect(tx.tenantUser.update).not.toHaveBeenCalled();
    expect(terms.record).not.toHaveBeenCalled();
    expect(waitlist.attachRedeemUser).not.toHaveBeenCalled();
  });

  it.each([
    ["an active user", { id: "gt-1", status: "active" }],
    ["an inactive row with another id", { id: "other", status: "inactive" }],
  ])("%s appearing at tx time aborts with ACCESS_ALREADY_REDEEMED and creates nothing", async (_n, live) => {
    const { tx, deps, users, account } = build();
    account.status = live.status;
    users.findLiveByEmail.mockResolvedValue(live as never);
    const err = (await createAccountInTx(deps, tx, input).catch((e) => e)) as HttpException;
    expect((err.getResponse() as any).code).toBe("ACCESS_ALREADY_REDEEMED");
    expect(tx.tenant.create).not.toHaveBeenCalled();
  });

  it("an error in any step propagates (no swallowed per-row errors)", async () => {
    const { tx, deps } = build();
    tx.accessGroupPermission.createMany.mockRejectedValue(new Error("perm fail"));
    await expect(createAccountInTx(deps, tx, input)).rejects.toThrow("perm fail");
    expect(tx.user.create).not.toHaveBeenCalled();
  });

  it("a lost claim fence (attach returns false) aborts the transaction", async () => {
    const { tx, deps, waitlist } = build();
    waitlist.attachRedeemUser.mockResolvedValue(false as never);
    await expect(createAccountInTx(deps, tx, input)).rejects.toThrow("redeem.claim_lost");
  });

  it("generateTeamPrefix: 4 uppercase alphanumerics, padded to 2", () => {
    expect(generateTeamPrefix("Personal")).toBe("PERS");
    expect(generateTeamPrefix("a")).toBe("AX");
    expect(generateTeamPrefix("日本")).toBe("XX");
  });
});
