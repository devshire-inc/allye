import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CanActivate, ExecutionContext, Injectable, RequestMethod, UnauthorizedException } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { applyRequestDefaults } from "../../../../../config/request-defaults.js";
import { SECURITY_METADATA_KEY } from "../../../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../../../access/permissions/guards/auth.guard.js";
import { TeamRequiredInterceptor } from "../../../../../access/permissions/interceptors/team-required.interceptor.js";
import { PermissionsService } from "../../../../../access/permissions/permissions.service.js";
import { createValidationPipe } from "../../../../../common/http/api-error.js";
import { GlobalExceptionsFilter } from "../../../../../common/http/exceptions.filter.js";
import { ResponseEnvelopeInterceptor } from "../../../../../common/http/response.interceptor.js";
import { PrismaService } from "../../../../../database/prisma.service.js";
import { KB_ROUTES } from "../../../../../modules/kb/kb.contract.js";
import { KbDomainError, kbNotFound } from "../../../../../modules/kb/kb.errors.js";
import { KbModule } from "../../../../../modules/kb/kb.module.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { InMemoryKbRateStore, KbRateLimiter } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbPagesRepository } from "../../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPrincipalService } from "../../../../../modules/kb/policy/kb-principal.service.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KbSpaceActivityController } from "../../../../../modules/kb/spaces/kb-space-activity.controller.js";
import { KbSpaceActivityRepository, type KbRecentPageRow } from "../../../../../modules/kb/spaces/kb-space-activity.repository.js";
import { KbSpaceActivityService } from "../../../../../modules/kb/spaces/kb-space-activity.service.js";
import type { KbSpaceRecord } from "../../../../../modules/kb/spaces/kb-spaces.repository.js";
import { KbTrashController } from "../../../../../modules/kb/trash/trash.controller.js";
import { assertMatchesExample, KB_INVALID_INPUT_EXAMPLES } from "../contract-examples.source.js";

// ALY-158.5: GET /api/kb/spaces/:space/activity (BR-07, BR-08, AC-13, AC-14, AC-16, D-05, NFR-01).
// The edges are faked: the auth token, the membership/permission reads, the space lookups of
// KbPagesRepository and the one statement of KbSpaceActivityRepository (its SQL text is pinned below;
// the real-database proof is ALY-158.8).

const TENANT = "tenant-1";
const USER = "user-1";
const COMPANY_ID = "c0c0c0c0-0000-4000-8000-0000000000c0";
const PROJECT_ID = "a1a1a1a1-0000-4000-8000-0000000000a1";
const FOREIGN_PROJECT_ID = "f9f9f9f9-0000-4000-8000-0000000000f9";
const OWN_PERSONAL_ID = "e1e1e1e1-0000-4000-8000-0000000000e1";
const OTHER_PERSONAL_ID = "e2e2e2e2-0000-4000-8000-0000000000e2";
const UNKNOWN_ID = "d0d0d0d0-0000-4000-8000-0000000000d0";
const PAGE_1 = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a01";
const PAGE_2 = "5b0f6f0e-3a4b-4c55-9d52-0d9b6f3f6a02";

const flags = { projectArchived: false, projectDeleted: false, teamDeleted: false };
const SPACES: Record<string, KbSpaceRecord> = {
  [COMPANY_ID]: { id: COMPANY_ID, descriptor: { kind: "company", tenantId: TENANT, projectId: null, ...flags }, projectKey: null, projectName: null },
  [PROJECT_ID]: {
    id: PROJECT_ID,
    descriptor: { kind: "project", tenantId: TENANT, projectId: "project-1", projectTeamId: "team-1", ...flags },
    projectKey: "ALY",
    projectName: "Allye",
  },
  [FOREIGN_PROJECT_ID]: {
    id: FOREIGN_PROJECT_ID,
    descriptor: { kind: "project", tenantId: TENANT, projectId: "project-9", projectTeamId: "team-9", ...flags },
    projectKey: "FOR",
    projectName: "Foreign",
  },
  [OWN_PERSONAL_ID]: {
    id: OWN_PERSONAL_ID,
    descriptor: { kind: "personal", tenantId: TENANT, ownerUserId: USER, projectId: null, ...flags },
    projectKey: null,
    projectName: null,
  },
  [OTHER_PERSONAL_ID]: {
    id: OTHER_PERSONAL_ID,
    descriptor: { kind: "personal", tenantId: TENANT, ownerUserId: "user-2", projectId: null, ...flags },
    projectKey: null,
    projectName: null,
  },
};

const reader = (over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: USER,
  tenantId: TENANT,
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:select"]),
  active: true,
  ...over,
});

const AGENT_ROW: KbRecentPageRow = {
  id: PAGE_1,
  shortId: "k7Xp3mQ9ab",
  title: "Deploy guide",
  updatedAt: new Date("2026-10-11T12:00:00.000Z"),
  actorId: "agent-user",
  source: "agent",
  actorClient: "claude-code",
  missionRef: "ALY-42.4",
};
const HUMAN_ROW: KbRecentPageRow = {
  id: PAGE_2,
  shortId: "m2Nn8vRtYz",
  title: "Runbook",
  updatedAt: new Date("2026-10-10T08:30:00.000Z"),
  actorId: USER,
  source: "human",
  actorClient: null,
  missionRef: null,
};

const PAGES_DB = { name: "pages-client" };
const ACTIVITY_DB = { name: "activity-client" };

function fakes(rows: KbRecentPageRow[] = [AGENT_ROW, HUMAN_ROW], agentUpdates24h = 1) {
  const calls: string[] = [];
  const pages = {
    client: PAGES_DB,
    findSpaceById: jest.fn(async (_db: unknown, tenantId: string, id: string) => {
      calls.push("findSpaceById");
      return tenantId === TENANT ? (SPACES[id] ?? null) : null;
    }),
    findSpaceByKey: jest.fn(async (tenantId: string, key: string) => {
      calls.push("findSpaceByKey");
      if (tenantId !== TENANT) return null;
      if (key === "_company") return SPACES[COMPANY_ID]!;
      return Object.values(SPACES).find((s) => s.projectKey === key) ?? null;
    }),
    findPersonalSpace: jest.fn(async (tenantId: string, owner: string) => {
      calls.push("findPersonalSpace");
      return Object.values(SPACES).find((s) => s.descriptor.kind === "personal" && s.descriptor.tenantId === tenantId && s.descriptor.ownerUserId === owner) ?? null;
    }),
  };
  const repository = {
    client: ACTIVITY_DB,
    listRecent: jest.fn(async () => {
      calls.push("listRecent");
      return { items: rows, agentUpdates24h };
    }),
  };
  const rates = {
    consume: jest.fn(async () => {
      calls.push("consume");
    }),
  };
  return { pages, repository, rates, calls };
}

const limiterWith = (env: Record<string, string>) =>
  new KbRateLimiter(new InMemoryKbRateStore(), new KbLimitsConfig({ get: (n: string) => env[n] } as never));

async function refusal(run: Promise<unknown>): Promise<KbDomainError> {
  const outcome = await run.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(outcome instanceof KbDomainError)) throw new Error(`expected a KbDomainError, got ${String(outcome)}`);
  return outcome;
}

describe("KbSpaceActivityService", () => {
  const build = (f: ReturnType<typeof fakes>, rates: unknown = f.rates) =>
    new KbSpaceActivityService(f.pages as never, f.repository as never, rates as never);
  const nothingTouched = (f: ReturnType<typeof fakes>) => expect(f.calls).toEqual([]);

  describe("limit (BR-08: a plain query field parsed in the service, 1 to 50, default 20)", () => {
    it.each([
      ["absent", undefined, 20],
      ["null", null, 20],
      ["empty", "", 20],
      ["the lower bound", "1", 1],
      ["the upper bound", "50", 50],
      ["the default spelled out", "20", 20],
      ["a leading zero", "05", 5],
    ])("%s gives %s → limit %s on the one statement", async (_label, limit, expected) => {
      const f = fakes();
      await build(f).activity(reader(), COMPANY_ID, { limit });
      expect(f.repository.listRecent).toHaveBeenCalledWith(ACTIVITY_DB, { tenantId: TENANT, spaceId: COMPANY_ID, limit: expected });
    });

    it.each([
      ["zero", "0"],
      ["above the cap", "51"],
      ["far above the cap (6 digits)", "999999"],
      ["7 digits", "1000000"],
      ["negative", "-1"],
      ["a plus sign", "+5"],
      ["a fraction", "1.5"],
      ["an exponent", "1e1"],
      ["hexadecimal", "0x10"],
      ["letters", "abc"],
      ["a leading space", " 5"],
      ["a trailing space", "5 "],
      ["a repeated parameter (array)", ["5", "6"]],
      ["an object (limit[a]=1)", { a: "1" }],
      ["a number (not a query string value)", 5],
      ["a boolean", true],
    ])("%s is 422 KB_INVALID_CONTENT with the contract body, before any lookup", async (_label, limit) => {
      const f = fakes();
      const error = await refusal(build(f).activity(reader(), COMPANY_ID, { limit }));
      expect(error.getStatus()).toBe(422);
      expect(error.getResponse()).toStrictEqual(KB_INVALID_INPUT_EXAMPLES.spaceActivity.limit);
      nothingTouched(f);
    });

    it("is checked before the space: a malformed limit on an unknown space or for an inactive caller is still 422", async () => {
      for (const [principal, space] of [
        [reader(), UNKNOWN_ID],
        [reader(), "not a key!"],
        [reader({ active: false }), COMPANY_ID],
      ] as const) {
        const f = fakes();
        const error = await refusal(build(f).activity(principal, space, { limit: "0" }));
        expect(error.getResponse()).toStrictEqual(KB_INVALID_INPUT_EXAMPLES.spaceActivity.limit);
        nothingTouched(f);
      }
    });
  });

  describe("space resolution (BR-08: the read policy of the space)", () => {
    it("`~me` is the caller's own personal space (url paths under /kb/~me)", async () => {
      const f = fakes();
      const result = await build(f).activity(reader(), "~me", {});
      expect(f.pages.findPersonalSpace).toHaveBeenCalledWith(TENANT, USER);
      expect(result.space_id).toBe(OWN_PERSONAL_ID);
      expect(result.items.map((i) => [i.url_path, i.space_kind])).toEqual([
        ["/kb/~me/deploy-guide-k7Xp3mQ9ab", "personal"],
        ["/kb/~me/runbook-m2Nn8vRtYz", "personal"],
      ]);
    });

    it("a space UUID is looked up lowercased, on the pages client, inside the caller's tenant", async () => {
      const f = fakes();
      const result = await build(f).activity(reader(), PROJECT_ID.toUpperCase(), {});
      expect(f.pages.findSpaceById).toHaveBeenCalledWith(PAGES_DB, TENANT, PROJECT_ID);
      expect(result.space_id).toBe(PROJECT_ID);
      expect(result.items[0]!.url_path).toBe("/kb/ALY/deploy-guide-k7Xp3mQ9ab");
    });

    it("`_company` and a project key resolve through findSpaceByKey", async () => {
      const f = fakes();
      const company = await build(f).activity(reader(), "_company", {});
      expect(f.pages.findSpaceByKey).toHaveBeenCalledWith(TENANT, "_company");
      expect(company.space_id).toBe(COMPANY_ID);
      expect(company.items[0]).toMatchObject({ url_path: "/kb/_company/deploy-guide-k7Xp3mQ9ab", space_kind: "company" });
      const project = await build(f).activity(reader(), "ALY", {});
      expect(f.pages.findSpaceByKey).toHaveBeenLastCalledWith(TENANT, "ALY");
      expect(project.space_id).toBe(PROJECT_ID);
      expect(project.items[0]).toMatchObject({ url_path: "/kb/ALY/deploy-guide-k7Xp3mQ9ab", space_kind: "project" });
    });

    it.each([
      ["empty", ""],
      ["too long", "A".repeat(65)],
      ["not a key", "not a key!"],
      ["a NUL character", "AL\u0000Y"],
      ["a lone surrogate", "AL\uD800"],
      ["another user's alias", "~you"],
      ["a number", 42],
      ["an array", ["ALY"]],
      ["absent", undefined],
    ])("a malformed reference (%s) is KB_NOT_FOUND without any database lookup", async (_label, ref) => {
      const f = fakes();
      const error = await refusal(build(f).activity(reader(), ref, {}));
      expect(error.getResponse()).toStrictEqual(kbNotFound().getResponse());
      nothingTouched(f);
    });

    it("an inactive caller is KB_NOT_FOUND without any lookup, `~me` included", async () => {
      for (const ref of [COMPANY_ID, "_company", "~me"]) {
        const f = fakes();
        const error = await refusal(build(f).activity(reader({ active: false }), ref, {}));
        expect(error.getResponse()).toStrictEqual(kbNotFound().getResponse());
        nothingTouched(f);
      }
    });

    it("unknown, unreadable, another user's personal space and a missing own space all answer the SAME 404 body; nothing is read or spent (AC-14)", async () => {
      const cases: Array<[string, KbPrincipal, unknown]> = [
        ["unknown UUID", reader(), UNKNOWN_ID],
        ["unknown project key", reader(), "NOPE"],
        ["project space of another team", reader(), FOREIGN_PROJECT_ID],
        ["project key of another team", reader(), "FOR"],
        ["company space without documentation_items:select", reader({ permissions: new Set() }), COMPANY_ID],
        ["another user's personal space by UUID", reader(), OTHER_PERSONAL_ID],
        ["`~me` before the personal space exists (Q-a)", reader({ userId: "user-3" }), "~me"],
      ];
      const bodies: unknown[] = [];
      for (const [label, principal, ref] of cases) {
        const f = fakes();
        const error = await refusal(build(f).activity(principal, ref, {}));
        expect({ label, status: error.getStatus() }).toEqual({ label, status: 404 });
        bodies.push(error.getResponse());
        expect({ label, listRecent: f.repository.listRecent.mock.calls.length, consume: f.rates.consume.mock.calls.length }).toEqual({
          label,
          listRecent: 0,
          consume: 0,
        });
      }
      for (const body of bodies) expect(body).toStrictEqual(kbNotFound().getResponse());
    });
  });

  describe("the searches budget (BR-08, AC-14)", () => {
    it("is spent once, AFTER the space was resolved and read-checked, BEFORE the one statement", async () => {
      const f = fakes();
      await build(f).activity(reader(), COMPANY_ID, { limit: "5" });
      expect(f.calls).toEqual(["findSpaceById", "consume", "listRecent"]);
      expect(f.rates.consume).toHaveBeenCalledTimes(1);
      expect(f.rates.consume).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER }, "searches");
    });

    it("a spent budget is 429 KB_LIMIT_EXCEEDED searches_per_minute with Retry-After, and the statement does not run", async () => {
      const f = fakes();
      const service = build(f, limiterWith({ [KB_LIMIT_ENV.searchesPerMinute]: "1" }));
      await service.activity(reader(), COMPANY_ID, {});
      const error = await refusal(service.activity(reader(), COMPANY_ID, {}));
      expect(error.getStatus()).toBe(429);
      expect(error.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "searches_per_minute" } });
      expect(error.headers?.["Retry-After"]).toMatch(/^[0-9]+$/);
      expect(f.repository.listRecent).toHaveBeenCalledTimes(1);
    });

    it("refused calls (malformed limit, unknown or unreadable space) spend nothing: the one unit is still there afterwards", async () => {
      const f = fakes();
      const service = build(f, limiterWith({ [KB_LIMIT_ENV.searchesPerMinute]: "1" }));
      await refusal(service.activity(reader(), COMPANY_ID, { limit: "51" }));
      await refusal(service.activity(reader(), UNKNOWN_ID, {}));
      await refusal(service.activity(reader(), FOREIGN_PROJECT_ID, {}));
      await refusal(service.activity(reader(), OTHER_PERSONAL_ID, {}));
      await expect(service.activity(reader(), COMPANY_ID, {})).resolves.toMatchObject({ space_id: COMPANY_ID });
    });
  });

  describe("the answer (BR-07, AC-13, D-05)", () => {
    it("maps every row of the one statement, in its order, to the contract shape (live title, url path, ISO updated_at, nullable client and mission)", async () => {
      const f = fakes();
      const result = await build(f).activity(reader(), PROJECT_ID, {});
      assertMatchesExample("KbSpaceActivity", result);
      expect(result).toStrictEqual({
        space_id: PROJECT_ID,
        agent_updates_24h: 1,
        items: [
          {
            id: PAGE_1,
            short_id: "k7Xp3mQ9ab",
            url_path: "/kb/ALY/deploy-guide-k7Xp3mQ9ab",
            space_kind: "project",
            title: "Deploy guide",
            updated_at: "2026-10-11T12:00:00.000Z",
            actor_id: "agent-user",
            source: "agent",
            actor_client: "claude-code",
            mission_ref: "ALY-42.4",
          },
          {
            id: PAGE_2,
            short_id: "m2Nn8vRtYz",
            url_path: "/kb/ALY/runbook-m2Nn8vRtYz",
            space_kind: "project",
            title: "Runbook",
            updated_at: "2026-10-10T08:30:00.000Z",
            actor_id: USER,
            source: "human",
            actor_client: null,
            mission_ref: null,
          },
        ],
      });
      expect(f.repository.listRecent).toHaveBeenCalledTimes(1);
    });

    it("the agent count comes from the statement, not from the listed items (it covers pages beyond the limit)", async () => {
      const f = fakes([HUMAN_ROW], 7);
      const result = await build(f).activity(reader(), COMPANY_ID, { limit: "1" });
      expect(result.agent_updates_24h).toBe(7);
      expect(result.items.map((i) => i.source)).toEqual(["human"]);
    });

    it("an empty space answers items [] and agent_updates_24h 0", async () => {
      const f = fakes([], 0);
      const result = await build(f).activity(reader(), COMPANY_ID, {});
      expect(result).toStrictEqual({ space_id: COMPANY_ID, agent_updates_24h: 0, items: [] });
      assertMatchesExample("KbSpaceActivity", result);
    });
  });
});

describe("KbSpaceActivityRepository.listRecent: ONE statement, no content (AC-16, NFR-01)", () => {
  const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();
  const args = { tenantId: TENANT, spaceId: COMPANY_ID, limit: 7 };
  const dbReturning = (rows: unknown[]) => ({ $queryRaw: jest.fn().mockResolvedValue(rows), $executeRaw: jest.fn().mockResolvedValue(0) });
  const row = (over: Record<string, unknown> = {}) => ({
    agent_updates_24h: 3,
    id: PAGE_1,
    short_id: "k7Xp3mQ9ab",
    title: "Deploy guide",
    updated_at: new Date("2026-10-11T12:00:00.000Z"),
    actor_id: "agent-user",
    source: "agent",
    actor_client: "claude-code",
    mission_ref: "ALY-42.4",
    ...over,
  });

  async function statement() {
    const db = dbReturning([]);
    await new KbSpaceActivityRepository({} as never).listRecent(db as never, args);
    return { db, query: db.$queryRaw.mock.calls[0]![0], sql: flat(db.$queryRaw.mock.calls[0]![0]) };
  }

  it("runs exactly one statement on the given client and nothing else", async () => {
    const { db } = await statement();
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("never selects page or version content", async () => {
    const { sql } = await statement();
    expect(sql).not.toMatch(/content/i);
    expect(sql).not.toMatch(/\bv\.title\b/); // the LIVE title, never a version's (redaction)
    expect(sql).not.toMatch(/SELECT \*|\.\*/); // no star projection: every column is named
  });

  it("reads live pages of ONE space of the caller's tenant, newest update first, with a bound LIMIT and a fixed ORDER BY", async () => {
    const { sql, query } = await statement();
    expect(sql).toMatch(/WHERE p\.tenant_id = \$\d+ AND p\.space_id = \$\d+ AND p\.deleted_at IS NULL/);
    expect(sql).toMatch(/ORDER BY p\.updated_at DESC, p\.id DESC LIMIT \$\d+/);
    expect(sql).not.toMatch(/LIMIT 7\b/);
    expect(query.values).toEqual(expect.arrayContaining([TENANT, COMPANY_ID, 7]));
    expect(sql).toContain("SELECT p.id, p.short_id, p.title, p.updated_at");
  });

  it("takes the authorship of the LATEST version through the unique (page_id, version) row, tenant scoped", async () => {
    const { sql } = await statement();
    expect(sql).toContain("JOIN kb_page_versions v ON v.tenant_id = p.tenant_id AND v.page_id = p.id AND v.version = p.version");
    expect(sql).toContain("v.actor_id, v.source::text AS source, v.actor_client, v.mission_ref");
  });

  it("counts agent updates over live pages of the same space updated within the last 24 hours of the UTC database clock, in the SAME statement", async () => {
    const { sql } = await statement();
    expect(sql).toContain("count(*)::int");
    expect(sql).toContain("AND p.updated_at >= (clock_timestamp() AT TIME ZONE 'UTC') - interval '24 hours' AND v.source = 'agent'::\"KbSource\"");
    // the count scans the same live pages of the same space as the list: both scopes appear once per scan
    expect(sql.match(/WHERE p\.tenant_id = \$\d+ AND p\.space_id = \$\d+ AND p\.deleted_at IS NULL/g)).toHaveLength(2);
    expect(sql.match(/JOIN kb_page_versions v ON v\.tenant_id = p\.tenant_id AND v\.page_id = p\.id AND v\.version = p\.version/g)).toHaveLength(2);
    // the clock is read once, and only the 24 h window uses it
    expect(sql.match(/clock_timestamp\(\)/g)).toHaveLength(1);
  });

  it("orders the answer rows again outside (a join never promises the order of the list)", async () => {
    const { sql } = await statement();
    expect(sql).toMatch(/ORDER BY r\.updated_at DESC, r\.id DESC$/);
  });

  it("maps the rows in order, with the count of the statement", async () => {
    const db = dbReturning([
      row(),
      row({ id: PAGE_2, short_id: "m2Nn8vRtYz", title: "Runbook", updated_at: new Date("2026-10-10T08:30:00.000Z"), actor_id: USER, source: "human", actor_client: null, mission_ref: null }),
    ]);
    const result = await new KbSpaceActivityRepository({} as never).listRecent(db as never, args);
    expect(result).toStrictEqual({ items: [AGENT_ROW, HUMAN_ROW], agentUpdates24h: 3 });
  });

  it("an empty space: the count row alone (no page columns) gives items [] and 0", async () => {
    const empty = row({ agent_updates_24h: 0, id: null, short_id: null, title: null, updated_at: null, actor_id: null, source: null, actor_client: null, mission_ref: null });
    expect(await new KbSpaceActivityRepository({} as never).listRecent(dbReturning([empty]) as never, args)).toStrictEqual({ items: [], agentUpdates24h: 0 });
    expect(await new KbSpaceActivityRepository({} as never).listRecent(dbReturning([]) as never, args)).toStrictEqual({ items: [], agentUpdates24h: 0 });
  });

  it("the client is the injected Prisma service", () => {
    const prisma = { $queryRaw: jest.fn() };
    expect(new KbSpaceActivityRepository(prisma as never).client).toBe(prisma);
  });
});

describe("KbSpaceActivityController route metadata", () => {
  const handler = (KbSpaceActivityController.prototype as unknown as Record<string, object>).activity;

  it("is the spaceActivity row of the route table (GET, not delegated) behind the guard stack of the other kb controllers", () => {
    expect(KB_ROUTES.spaceActivity).toMatchObject({ method: "GET", path: "spaces/:space/activity", delegated: false });
    expect(Reflect.getMetadata(PATH_METADATA, KbSpaceActivityController)).toBe("kb");
    expect(Reflect.getMetadata(GUARDS_METADATA, KbSpaceActivityController)).toEqual(Reflect.getMetadata(GUARDS_METADATA, KbTrashController));
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("spaces/:space/activity");
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
  });

  it("is a controller of KbModule, and its service and repository are providers", () => {
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, KbModule)).toContain(KbSpaceActivityController);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbModule)).toEqual(expect.arrayContaining([KbSpaceActivityService, KbSpaceActivityRepository]));
  });

  it("is tenant-secured and throttled per client like search, the other route of the searches budget", () => {
    expect(Reflect.getMetadata(SECURITY_METADATA_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", handler)).toBe(120);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", handler)).toBe(60000);
  });

  it("documents the limit query (1 to 50, default 20) and the 200, 404, 422 and 429 answers", () => {
    expect(Reflect.getMetadata("swagger/apiUseTags", KbSpaceActivityController)).toEqual(["kb"]);
    expect(Reflect.getMetadata("swagger/apiSecurity", KbSpaceActivityController)).toEqual([{ bearer: [] }]);
    expect(Reflect.getMetadata("swagger/apiOperation", handler)).toMatchObject({ summary: expect.stringMatching(/recent/i) });
    const params = Reflect.getMetadata("swagger/apiParameters", handler) as Array<Record<string, any>>;
    expect(params).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "limit", in: "query", required: false, schema: expect.objectContaining({ minimum: 1, maximum: 50, default: 20 }) }),
      ]),
    );
    const responses = Reflect.getMetadata("swagger/apiResponse", handler) as Record<string, { description?: string }>;
    expect(Object.keys(responses).sort()).toEqual(["200", "404", "422", "429"]);
    for (const status of Object.keys(responses)) expect({ status, described: !!responses[status]!.description }).toEqual({ status, described: true });
  });

  it("never reads the active team and never names a repository", () => {
    const text = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "modules", "kb", "spaces", "kb-space-activity.controller.ts"), "utf8");
    expect(text).not.toMatch(/x-team-id|teamId/i);
    expect(text).not.toMatch(/Repository/);
    expect(text).toContain(".fromRequest(req)");
  });
});

/** The real AuthGuard's `req.user` shape: membership teams from the token, the active team from X-Team-Id. */
@Injectable()
class TokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    if (!req.headers.authorization) throw new UnauthorizedException();
    const teamIds = ["team-1", "team-2"];
    const header = req.headers["x-team-id"] as string | undefined;
    req.user = { userId: USER, tenantId: TENANT, teamId: header && teamIds.includes(header) ? header : undefined, teamIds, isMcpDelegation: false };
    return true;
  }
}

describe("GET /api/kb/spaces/:space/activity (KbSpaceActivityController, global pipe, filter and envelope)", () => {
  let app: NestExpressApplication;
  let f: ReturnType<typeof fakes>;
  let permissions: jest.Mock;
  const get = (path: string, headers: Record<string, string> = {}) => {
    let req = request(app.getHttpServer()).get(path).set("Authorization", "Bearer t");
    for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
    return req;
  };

  beforeEach(async () => {
    f = fakes();
    permissions = jest.fn(async () => ["documentation_items:select"]);
    const prisma = { tenantUser: { findFirst: jest.fn(async () => ({ id: "tu-1" })) }, team: { findMany: jest.fn(async () => []) } };
    const moduleRef = await Test.createTestingModule({
      controllers: [KbSpaceActivityController],
      providers: [
        KbPrincipalService,
        KbSpaceActivityService,
        { provide: KbPagesRepository, useValue: f.pages },
        { provide: KbSpaceActivityRepository, useValue: f.repository },
        { provide: KbRateLimiter, useValue: limiterWith({ [KB_LIMIT_ENV.searchesPerMinute]: "2" }) },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: permissions } },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(TokenGuard)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyRequestDefaults(app);
    app.setGlobalPrefix("api");
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new TeamRequiredInterceptor(prisma as unknown as PrismaService), new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it("answers 200 with the KbSpaceActivity of the space, default limit 20, for the caller's principal", async () => {
    const res = await get(`/api/kb/spaces/${PROJECT_ID}/activity`);
    expect(res.status).toBe(200);
    assertMatchesExample("KbSpaceActivity", res.body.data);
    expect(res.body.data).toMatchObject({ space_id: PROJECT_ID, agent_updates_24h: 1 });
    expect(res.body.data.items.map((i: { url_path: string }) => i.url_path)).toEqual(["/kb/ALY/deploy-guide-k7Xp3mQ9ab", "/kb/ALY/runbook-m2Nn8vRtYz"]);
    expect(JSON.stringify(res.body.data)).not.toMatch(/content/);
    expect(f.repository.listRecent).toHaveBeenCalledWith(ACTIVITY_DB, { tenantId: TENANT, spaceId: PROJECT_ID, limit: 20 });
  });

  it("accepts `limit` through the whitelisting pipe and passes it to the one statement; `~me` and `_company` resolve", async () => {
    expect((await get(`/api/kb/spaces/~me/activity?limit=5`)).body.data.space_id).toBe(OWN_PERSONAL_ID);
    expect(f.repository.listRecent).toHaveBeenLastCalledWith(ACTIVITY_DB, { tenantId: TENANT, spaceId: OWN_PERSONAL_ID, limit: 5 });
    expect((await get(`/api/kb/spaces/_company/activity?limit=`)).body.data.space_id).toBe(COMPANY_ID);
    expect(f.repository.listRecent).toHaveBeenLastCalledWith(ACTIVITY_DB, { tenantId: TENANT, spaceId: COMPANY_ID, limit: 20 });
  });

  it("an unknown query parameter is still the pipe's 400 VALIDATION_FAILED (only limit is declared)", async () => {
    const res = await get(`/api/kb/spaces/${COMPANY_ID}/activity?cursor=x`);
    expect(res.status).toBe(400);
    expect(res.body.error.message.code).toBe("VALIDATION_FAILED");
    expect(f.calls).toEqual([]);
  });

  it.each([
    ["zero", "limit=0"],
    ["above the cap", "limit=51"],
    ["negative", "limit=-1"],
    ["a fraction", "limit=1.5"],
    ["letters", "limit=abc"],
    ["a leading space", "limit=%205"],
    ["a repeated parameter", "limit=5&limit=6"],
    ["an object", "limit[a]=1"],
  ])("a malformed limit (%s) is 422 KB_INVALID_CONTENT with the contract body, nothing looked up or spent (AC-14)", async (_label, query) => {
    const res = await get(`/api/kb/spaces/${COMPANY_ID}/activity?${query}`);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toStrictEqual(KB_INVALID_INPUT_EXAMPLES.spaceActivity.limit);
    expect(f.calls).toEqual([]);
  });

  it("unknown, unreadable and another user's personal space answer 404 KB_NOT_FOUND with identical bodies (AC-14)", async () => {
    const bodies: unknown[] = [];
    for (const space of [UNKNOWN_ID, "NOPE", FOREIGN_PROJECT_ID, OTHER_PERSONAL_ID, "not-a-key!"]) {
      const res = await get(`/api/kb/spaces/${encodeURIComponent(space)}/activity`);
      expect({ space, status: res.status }).toEqual({ space, status: 404 });
      bodies.push(res.body.error.message);
    }
    for (const body of bodies) expect(body).toStrictEqual(kbNotFound().getResponse());
    expect(f.repository.listRecent).not.toHaveBeenCalled();
  });

  it("a spent searches budget is 429 with Retry-After; refused calls before it spent nothing", async () => {
    await get(`/api/kb/spaces/${UNKNOWN_ID}/activity`).expect(404);
    await get(`/api/kb/spaces/${COMPANY_ID}/activity?limit=0`).expect(422);
    await get(`/api/kb/spaces/${COMPANY_ID}/activity`).expect(200);
    await get(`/api/kb/spaces/${COMPANY_ID}/activity`).expect(200);
    const res = await get(`/api/kb/spaces/${COMPANY_ID}/activity`);
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toMatch(/^[0-9]+$/);
    expect(res.body.error.message).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "searches_per_minute" } });
    expect(f.repository.listRecent).toHaveBeenCalledTimes(2);
  });

  it("never reads X-Team-Id: the active team changes nothing the statement or the answer sees", async () => {
    const without = await get(`/api/kb/spaces/${PROJECT_ID}/activity`);
    const withHeader = await get(`/api/kb/spaces/${PROJECT_ID}/activity`, { "X-Team-Id": "team-2" });
    expect(withHeader.status).toBe(200);
    expect(withHeader.body.data).toEqual(without.body.data);
    expect(f.repository.listRecent.mock.calls[1]).toEqual(f.repository.listRecent.mock.calls[0]);
    // naming the project's team as the active team grants nothing: membership comes from the token only
    const foreign = await get(`/api/kb/spaces/${FOREIGN_PROJECT_ID}/activity`, { "X-Team-Id": "team-9" });
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.message).toStrictEqual(kbNotFound().getResponse());
    expect(permissions).toHaveBeenCalled();
  });
});
