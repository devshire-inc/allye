jest.mock("../../../../common/logging/logger.service.js", () => ({
  LoggerService: { logInfo: jest.fn() },
}));

import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { PLAN_FEATURES } from "../../../../common/plan-limits/plan-limits.constants.js";
import { PLAN_LIMIT_DEFAULTS } from "../../../../common/plan-limits/plan-limits.defaults.js";
import { answerPlanBusy, PlanLimitsService } from "../../../../common/plan-limits/plan-limits.service.js";

const MB = 1048576;

function setup(row: { limit_value: number | null; is_enabled: boolean } | null | Error, entitlement: object | null = null, deployment?: "cloud" | "self_hosted") {
  const findFirst = row instanceof Error ? jest.fn().mockRejectedValue(row) : jest.fn().mockResolvedValue(row);
  const count = jest.fn();
  const findUnique = jest.fn().mockResolvedValue(entitlement);
  const service = new PlanLimitsService({ planFeature: { findFirst }, tenantUser: { count }, organizationEntitlement: { findUnique } } as any, deployment);
  return { service, findFirst, count, findUnique };
}

async function refusal(promise: Promise<unknown>): Promise<any> {
  const error = await promise.then(
    () => null,
    (e) => e,
  );
  expect(error).toBeInstanceOf(ForbiddenException);
  return error.getResponse();
}

/** The limit as the plan gives it, then the comparison every refusal ends in. */
const within = async (service: PlanLimitsService, check: Parameters<PlanLimitsService["assertWithinResolvedLimit"]>[0]) =>
  service.assertWithinResolvedLimit(check, await service.resolveLimit(check.tenantId, check.feature));

describe("PlanLimitsService", () => {
  beforeEach(() => jest.clearAllMocks());

  describe("resolveLimit", () => {
    it("uses the plan feature row of the tenant's plan with a single query", async () => {
      const { service, findFirst } = setup({ limit_value: 9, is_enabled: true });
      await expect(service.resolveLimit("t1", PLAN_FEATURES.MAX_PROJECTS)).resolves.toBe(9);
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { feature_name: "max_projects", plan: { tenants: { some: { id: "t1" } } } },
        }),
      );
    });

    it("falls back to the built-in default when the row is missing", async () => {
      const { service } = setup(null);
      expect(PLAN_LIMIT_DEFAULTS).toEqual({
        max_teams: 1, max_members: 1, max_projects: 3, max_pats: 5, storage_mb: 500, max_memories: 500, max_skills: 10, max_kb_pages: 50,
      });
      for (const [feature, value] of Object.entries(PLAN_LIMIT_DEFAULTS)) {
        await expect(service.resolveLimit("t1", feature as any)).resolves.toBe(value);
      }
    });

    it("treats NULL limit_value as unlimited", async () => {
      const { service } = setup({ limit_value: null, is_enabled: true });
      await expect(service.resolveLimit("t1", PLAN_FEATURES.MAX_TEAMS)).resolves.toBeNull();
    });

    it("treats is_enabled=false as limit 0", async () => {
      const { service } = setup({ limit_value: null, is_enabled: false });
      await expect(service.resolveLimit("t1", PLAN_FEATURES.MAX_TEAMS)).resolves.toBe(0);
    });

    it("propagates database errors (fails closed)", async () => {
      const { service } = setup(new Error("db down"));
      await expect(service.resolveLimit("t1", PLAN_FEATURES.MAX_TEAMS)).rejects.toThrow("db down");
      await expect(
        within(service, { tenantId: "t1", feature: PLAN_FEATURES.MAX_TEAMS, current: 0 }),
      ).rejects.toThrow("db down");
    });
  });

  // ALY-380 BR-02, BR-03, BR-07
  describe("the people limit of an organization that pays", () => {
    const UNLIMITED = { limit_value: null, is_enabled: true };
    const team = (seats: number, pending_seats: number | null = null) => ({ plan: "team", seats, pending_seats });

    it.each([
      ["its paid seats, although the plan itself has no limit", team(5), 5],
      ["the lower number while a request for fewer seats runs", team(5, 3), 3],
      ["never a higher number than what is paid", team(3, 5), 3],
      ["the limit of the plan without a statement", null, null],
      ["the limit of the plan when only a payment page was asked for", { plan: null, seats: null, pending_seats: null }, null],
      ["the limit of the plan when the statement says none", { plan: "none", seats: null, pending_seats: null }, null],
    ])("is %s", async (_label, entitlement, limit) => {
      await expect(setup(UNLIMITED, entitlement).service.resolveLimit("t1", PLAN_FEATURES.MAX_MEMBERS)).resolves.toBe(limit);
    });

    it("counts for people only, and only in the cloud", async () => {
      const cloud = setup({ limit_value: 9, is_enabled: true }, team(2));
      await expect(cloud.service.resolveLimit("t1", PLAN_FEATURES.MAX_TEAMS)).resolves.toBe(9);
      const own = setup(UNLIMITED, team(2), "self_hosted");
      await expect(own.service.resolveLimit("t1", PLAN_FEATURES.MAX_MEMBERS)).resolves.toBeNull();
      expect(cloud.findUnique).not.toHaveBeenCalled();
      expect(own.findUnique).not.toHaveBeenCalled();
    });

    it("the refusal says to add a seat", async () => {
      const refuse = async (seats: number, people: number, increment?: number) => {
        const { service, count } = setup(UNLIMITED, team(seats));
        count.mockResolvedValue(people);
        return refusal(service.assertRoomEarly({ tenantId: "t1", feature: PLAN_FEATURES.MAX_MEMBERS, increment }));
      };
      expect(await refuse(3, 3)).toEqual({
        code: "PLAN_LIMIT_REACHED",
        message: "Your organization has 3 seats, and 3 active or invited people use them. Remove a member or add a seat.",
        details: { feature: "max_members", limit: 3, current: 3 },
      });
      expect((await refuse(1, 1)).message).toBe("Your organization has 1 seat, and 1 active or invited person uses it. Remove a member or add a seat.");
      expect((await refuse(5, 4, 3)).message).toBe(
        "Your organization has 5 seats, and 4 active or invited people use them. You asked for 3 more and 1 fits. Remove a member or add a seat.",
      );
    });
  });

  // ALY-305 D-07: the same answer for a limit read before a transaction
  describe("assertWithinResolvedLimit", () => {
    const check = { tenantId: "t1", feature: PLAN_FEATURES.MAX_MEMBERS, current: 2 };

    it("refuses with the same body when one more does not fit, without reading the plan", async () => {
      const { service, findFirst } = setup({ limit_value: 2, is_enabled: true });
      const expected = await refusal(within(service, check));
      findFirst.mockClear();

      const refused = await refusal(Promise.resolve().then(() => service.assertWithinResolvedLimit(check, 2)));

      expect(refused).toEqual(expected);
      expect(findFirst).not.toHaveBeenCalled();
    });

    it.each([3, null])("allows one more under a limit of %s", (limit) => {
      const { service } = setup(null);

      expect(() => service.assertWithinResolvedLimit(check, limit)).not.toThrow();
    });
  });

  describe("a creation", () => {
    it("allows when current + increment is within the limit", async () => {
      const { service } = setup({ limit_value: 1, is_enabled: true });
      await expect(
        within(service, { tenantId: "t1", feature: PLAN_FEATURES.MAX_TEAMS, current: 0 }),
      ).resolves.toBeUndefined();
    });

    it("always allows an unlimited (Owner) plan", async () => {
      const { service } = setup({ limit_value: null, is_enabled: true });
      await expect(
        within(service, { tenantId: "t1", feature: PLAN_FEATURES.MAX_PATS, current: 10000 }),
      ).resolves.toBeUndefined();
      expect(LoggerService.logInfo).not.toHaveBeenCalled();
    });

    it("refuses with PLAN_LIMIT_REACHED, a specific message and details, and logs without PII", async () => {
      const { service } = setup({ limit_value: 1, is_enabled: true });
      const body = await refusal(
        within(service, { tenantId: "t1", feature: PLAN_FEATURES.MAX_TEAMS, current: 1 }),
      );
      expect(body).toEqual({
        code: "PLAN_LIMIT_REACHED",
        message: "Your plan allows at most 1 team. You already have 1. Delete a team or upgrade your plan.",
        details: { feature: "max_teams", limit: 1, current: 1 },
      });
      expect(LoggerService.logInfo).toHaveBeenCalledWith("plan_limit_reached", {
        service: "PlanLimitsService",
        tenant: { id: "t1" },
        data: { feature: "max_teams", limit: 1, current: 1 },
      });
    });

    it("honours increment", async () => {
      const { service } = setup({ limit_value: 5, is_enabled: true });
      await expect(
        within(service, { tenantId: "t1", feature: PLAN_FEATURES.MAX_PROJECTS, current: 4, increment: 2 }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("refuses everything when the feature is disabled (limit 0)", async () => {
      const { service } = setup({ limit_value: 5, is_enabled: false });
      const body = await refusal(
        within(service, { tenantId: "t1", feature: PLAN_FEATURES.MAX_MEMBERS, current: 0 }),
      );
      expect(body.details).toEqual({ feature: "max_members", limit: 0, current: 0 });
    });

    it("compares storage in bytes and reports MB rounded up", async () => {
      const { service } = setup({ limit_value: 500, is_enabled: true });
      await expect(
        within(service, {
          tenantId: "t1", feature: PLAN_FEATURES.STORAGE_MB, unit: "mb", current: 499 * MB, increment: MB,
        }),
      ).resolves.toBeUndefined();
      const body = await refusal(
        within(service, {
          tenantId: "t1", feature: PLAN_FEATURES.STORAGE_MB, unit: "mb", current: 499 * MB + 1, increment: MB,
        }),
      );
      expect(body.details).toEqual({ feature: "storage_mb", limit: 500, current: 500 });
      expect(body.message).toBe("Your plan allows at most 500 MB of uploads. You already use 500 MB. Delete files or upgrade your plan.");
    });
  });

  // ALY-342 AC-03, D-01
  describe("the refusal", () => {
    const refused = async (feature: string, limit: number, current: number, increment?: number) => {
      const { service } = setup({ limit_value: limit, is_enabled: true });
      return refusal(within(service, { tenantId: "t1", feature: feature as any, current, increment }));
    };

    it("says how many were asked for and how many fit, only when more than one was asked for", async () => {
      const body = await refused("max_skills", 10, 8, 4);
      expect(body.details).toEqual({ feature: "max_skills", limit: 10, current: 8, requested: 4 });
      expect(body.message).toBe(
        "Your plan allows at most 10 skills. You already have 8. You asked for 4 more and 2 fit. Move a skill to the trash or upgrade your plan.",
      );
      expect((await refused("max_skills", 10, 10)).details).toEqual({ feature: "max_skills", limit: 10, current: 10 });
    });

    it.each([
      ["max_members", "Your plan allows at most 9 members. You already have 9. Remove a member or upgrade your plan."],
      ["max_projects", "Your plan allows at most 9 active projects. You already have 9. Archive or delete a project or upgrade your plan."],
      ["max_pats", "Your plan allows at most 9 active personal access tokens. You already have 9. Revoke a token or upgrade your plan."],
      ["max_memories", "Your plan allows at most 9 memories. You already have 9. Update or delete a memory or upgrade your plan."],
      ["max_kb_pages", "Your plan allows at most 9 knowledge base pages. You already have 9. Move a page to the trash or upgrade your plan."],
    ])("names the limit, the use and the next step for %s", async (feature, message) => {
      expect((await refused(feature, 9, 9)).message).toBe(message);
    });

    it("refuses an amount that is not a number", async () => {
      expect((await refused("max_kb_pages", 50, 0, NaN)).code).toBe("PLAN_LIMIT_REACHED");
    });
  });

  // ALY-342 BR-12: callers without a "busy" answer of their own
  describe("answerPlanBusy", () => {
    it.each([
      ["a raw query that waited too long", { code: "P2010", meta: { code: "55P03" } }],
      ["a model call that waited too long", new Error('ConnectorError(... code: "55P03", message: "canceling statement")')],
      ["a transaction that ran out of time", { code: "P2028" }],
    ])("answers a 503 that may be retried for %s", async (_label, error) => {
      const answer = await answerPlanBusy(() => Promise.reject(error)).catch((e) => e);
      expect(answer).toBeInstanceOf(ServiceUnavailableException);
      expect(answer.getResponse()).toMatchObject({ code: "PLAN_LIMIT_BUSY" });
      expect(answer.headers).toEqual({ "Retry-After": "2" });
    });

    it("leaves every other error and the result alone", async () => {
      const other = new Error("unique");
      await expect(answerPlanBusy(() => Promise.reject(other))).rejects.toBe(other);
      await expect(answerPlanBusy(async () => 7)).resolves.toBe(7);
    });
  });

  describe("assertNotOver", () => {
    it("allows at the limit and refuses only when over it", async () => {
      const { service, count } = setup({ limit_value: 1, is_enabled: true });
      count.mockResolvedValue(1);
      await expect(
        service.assertNotOver({ tenantId: "t1", feature: PLAN_FEATURES.MAX_MEMBERS }),
      ).resolves.toBeUndefined();
      count.mockResolvedValue(2);
      const body = await refusal(
        service.assertNotOver({ tenantId: "t1", feature: PLAN_FEATURES.MAX_MEMBERS }),
      );
      expect(body.code).toBe("PLAN_LIMIT_REACHED");
      expect(body.details).toEqual({ feature: "max_members", limit: 1, current: 2 });
    });

    it("allows an unlimited plan", async () => {
      const { service, count } = setup({ limit_value: null, is_enabled: true });
      count.mockResolvedValue(99);
      await expect(
        service.assertNotOver({ tenantId: "t1", feature: PLAN_FEATURES.MAX_MEMBERS }),
      ).resolves.toBeUndefined();
    });
  });
});
