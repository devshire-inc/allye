import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { generateShortId } from "../../../../modules/kb/domain/short-id.js";
import type { KbSourceName, KbSpaceActivity, KbSpaceActivityItem, KbSpaceKind } from "../../../../modules/kb/kb.contract.js";
import { kbNotFound } from "../../../../modules/kb/kb.errors.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbSpaceActivityRepository } from "../../../../modules/kb/spaces/kb-space-activity.repository.js";
import { KbSpaceActivityService } from "../../../../modules/kb/spaces/kb-space-activity.service.js";
import { assertMatchesExample, KB_INVALID_INPUT_EXAMPLES } from "../../../unit/modules/kb/contract-examples.source.js";
import { describeKbDb, fixturePosition, relaxedRateLimiter } from "./kb-db.harness.js";

jest.setTimeout(120_000);

/**
 * `GET /api/kb/spaces/:space/activity` on a real PostgreSQL (ALY-158 AC-13, AC-14, AC-16, BR-07, BR-08,
 * D-05, NFR-01). ciOnly: skipped locally without OAUTH_DATABASE_URL; db-required.spec.ts fails the CI run
 * when the database is missing, so in CI this file always executes. A skipped run is never evidence.
 *
 * Seam: `KbSpaceActivityService.activity(principal, spaceRef, { limit })`, built with `new` over the real
 * repositories; the controller passes these values through unchanged (unit suite of ALY-158.5). A call that
 * resolves is the route's 200; a rejection carries the HTTP status and body (no envelope at this seam).
 *
 * Fixture: own tenants, teams, projects and spaces; pages and versions inserted with raw SQL like the other
 * kb-realdb suites, `kb_pages.version` always equal to the number of the page's newest `kb_page_versions`
 * row (the real writers keep them in lockstep and the statement joins on it). Ages are minutes before the
 * database clock in UTC (`clock_timestamp() AT TIME ZONE 'UTC'`, the clock of the statement under test) and
 * are written again in ONE statement right before every read (`restamp`), so the 23h59 / 24h01 pair and the
 * equal `updated_at` of the tie pair hold whatever the runner's speed. Expectations come from that ledger
 * and from plain Prisma reads, never from the SQL under test.
 *
 * Statements: the space lookups (KbPagesRepository) and the activity statement (KbSpaceActivityRepository)
 * each run on their own PrismaService built with PRISMA_LOG_QUERIES=true, whose `query` events are recorded
 * per client. The activity client is used by nothing else, so its events are exactly the statements run
 * after the space was resolved. Titles and contents are never logged. No EXPLAIN assertion (manual HML note).
 */
describeKbDb("kb space activity on PostgreSQL (ALY-158 AC-13, AC-14, AC-16)", () => {
  let moduleRef: TestingModule;
  /** Fixture writes and plain reads (no query log). */
  let prisma: PrismaService;
  let lookupDb: PrismaService;
  let activityDb: PrismaService;
  let activity: KbSpaceActivityService;

  const tag = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const userA = randomUUID(); // reader of team T, owner of the personal space
  const userB = randomUUID(); // reader of team T, no personal space
  const userC = randomUUID(); // member of the foreign team only
  const userD = randomUUID(); // reader of the other tenant
  const userE = randomUUID(); // member of team T without documentation_items:select
  const agentUser = randomUUID();
  const migrationActor = randomUUID();
  const team = randomUUID();
  const foreignTeam = randomUUID();
  const projMix = randomUUID();
  const projEmpty = randomUUID();
  const projForeign = randomUUID();
  const spMix = randomUUID();
  const spEmpty = randomUUID();
  const spForeign = randomUUID();
  const spCompany = randomUUID();
  const spPersonalA = randomUUID();
  const spOtherCompany = randomUUID();
  const mixKey = `M${tag}`;
  const foreignKey = `F${tag}`;
  /** Page and version bodies: must never reach the answer. */
  const CONTENT = `activity-body-${tag}`;

  const SELECT = new Set(["documentation_items:select"]);
  const principal = (userId: string, over: Partial<KbPrincipal> = {}): KbPrincipal => ({
    userId,
    tenantId: tenant,
    teamIds: [team],
    permissions: SELECT,
    active: true,
    ...over,
  });
  const readerA = principal(userA);
  const readerB = principal(userB);
  const foreignMember = principal(userC, { teamIds: [foreignTeam] });
  const otherTenantReader = principal(userD, { tenantId: otherTenant, teamIds: [] });
  const withoutDocs = principal(userE, { permissions: new Set<string>() });

  interface Authorship {
    source: KbSourceName;
    actorId: string;
    actorClient?: string;
    missionRef?: string;
    /** The version's own title, when it differs from the live title (a rename). */
    title?: string;
  }
  interface Seeded {
    id: string;
    shortId: string;
    title: string;
    slug: string;
    latest: Authorship;
  }

  /** Page id -> minutes before the database clock; applied by `restamp`. */
  const minutesAgo = new Map<string, number>();

  /** One page row (version = number of versions) and its closed version rows, newest last. */
  async function seedPage(a: {
    key: string;
    spaceId: string;
    tenantId?: string;
    id?: string;
    title: string;
    slug: string;
    minutes: number;
    versions: Authorship[];
    trashed?: boolean;
  }): Promise<Seeded> {
    const first = a.versions[0];
    const latest = a.versions[a.versions.length - 1];
    if (!first || !latest) throw new Error("a fixture page needs at least one version");
    const tenantId = a.tenantId ?? tenant;
    const id = a.id ?? randomUUID();
    const shortId = generateShortId();
    const trashed = a.trashed === true;
    await prisma.$executeRaw`
      INSERT INTO kb_pages (id, tenant_id, space_id, parent_id, position, short_id, title, content_md, version, revision,
                            created_by, updated_by, updated_at, deleted_at, deleted_by, delete_batch_id)
      VALUES (${id}, ${tenantId}, ${a.spaceId}, NULL, ${fixturePosition(a.key)}, ${shortId}, ${a.title}, ${CONTENT},
              ${a.versions.length}, ${a.versions.length}, ${first.actorId}, ${latest.actorId},
              (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(mins => ${a.minutes}::int),
              CASE WHEN ${trashed}::boolean THEN (clock_timestamp() AT TIME ZONE 'UTC') END,
              CASE WHEN ${trashed}::boolean THEN ${latest.actorId} END,
              CASE WHEN ${trashed}::boolean THEN ${randomUUID()}::text END)`;
    for (const [index, v] of a.versions.entries()) {
      // ONE timestamp for started_at, last_save_at and closed_at, like the real writer (closed_at >= started_at).
      await prisma.$executeRaw`
        WITH t AS (SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS ts)
        INSERT INTO kb_page_versions (id, tenant_id, page_id, version, title, content_md, source, actor_id,
                                      actor_client, mission_ref, started_at, last_save_at, closed_at)
        VALUES (${randomUUID()}, ${tenantId}, ${id}, ${index + 1}, ${v.title ?? a.title}, ${CONTENT}, ${v.source}::"KbSource",
                ${v.actorId}, ${v.actorClient ?? null}, ${v.missionRef ?? null},
                (SELECT ts FROM t), (SELECT ts FROM t), (SELECT ts FROM t))`;
    }
    minutesAgo.set(id, a.minutes);
    return { id, shortId, title: a.title, slug: a.slug, latest };
  }

  /** Every fixture page's `updated_at` = one database instant minus its minutes, in ONE statement. */
  async function restamp(): Promise<void> {
    const ids = [...minutesAgo.keys()];
    const minutes = ids.map((id) => String(minutesAgo.get(id)));
    await prisma.$executeRaw`
      WITH t AS MATERIALIZED (SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS now_utc)
      UPDATE kb_pages p
         SET updated_at = t.now_utc - make_interval(mins => v.minutes::int)
        FROM t, unnest(${ids}::text[], ${minutes}::text[]) AS v(id, minutes)
       WHERE p.tenant_id IN (${tenant}, ${otherTenant}) AND p.id = v.id`;
  }

  /** `updated_at` of every page of a space as Prisma reads it (ISO, UTC). */
  async function updatedAtOf(spaceId: string): Promise<Map<string, string>> {
    const rows = await prisma.kbPage.findMany({ where: { space_id: spaceId }, select: { id: true, updated_at: true } });
    return new Map(rows.map((r) => [r.id, r.updated_at.toISOString()]));
  }

  const itemOf = (page: Seeded, stamps: Map<string, string>, spaceKey: string, kind: KbSpaceKind): KbSpaceActivityItem => ({
    id: page.id,
    short_id: page.shortId,
    url_path: `/kb/${spaceKey}/${page.slug}-${page.shortId}`,
    space_kind: kind,
    title: page.title,
    updated_at: stamps.get(page.id) ?? "missing",
    actor_id: page.latest.actorId,
    source: page.latest.source,
    actor_client: page.latest.actorClient ?? null,
    mission_ref: page.latest.missionRef ?? null,
  });

  // ---------------------------------------------------------------------------------------------
  // statement log
  // ---------------------------------------------------------------------------------------------
  type Client = "lookup" | "activity";
  interface QueryEvents {
    $on(event: "query", listener: (event: { query: string }) => void): void;
  }
  const statements: Array<{ client: Client; sql: string }> = [];

  function loggedClient(client: Client): PrismaService {
    const saved = process.env.PRISMA_LOG_QUERIES;
    process.env.PRISMA_LOG_QUERIES = "true"; // PrismaService then emits 'query' events
    const db = (() => {
      try {
        return new PrismaService();
      } finally {
        if (saved === undefined) delete process.env.PRISMA_LOG_QUERIES;
        else process.env.PRISMA_LOG_QUERIES = saved;
      }
    })();
    (db as unknown as QueryEvents).$on("query", (event) => statements.push({ client, sql: event.query }));
    return db;
  }

  /** Lets pending engine log callbacks run: they arrive on the event loop, not with the query result. */
  async function settle(rounds = 5): Promise<void> {
    for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  interface Observed {
    value?: KbSpaceActivity;
    error?: unknown;
    lookups: string[];
    activitySql: string[];
  }

  /** Runs one call and returns its outcome with the statements each client ran during it. */
  async function observe(run: () => Promise<KbSpaceActivity>): Promise<Observed> {
    await settle();
    statements.length = 0;
    let value: KbSpaceActivity | undefined;
    let error: unknown;
    try {
      value = await run();
    } catch (e) {
      error = e;
    }
    if (value) {
      // an answer ran the statement: wait (bounded, no clock) until its event has arrived
      for (let i = 0; i < 100 && !statements.some((s) => s.client === "activity"); i++) await settle(1);
    }
    await settle();
    return {
      value,
      error,
      lookups: statements.filter((s) => s.client === "lookup").map((s) => s.sql),
      activitySql: statements.filter((s) => s.client === "activity").map((s) => s.sql),
    };
  }

  function answer(observed: Observed): KbSpaceActivity {
    if (observed.value) return observed.value;
    const http = observed.error as { getStatus?: () => number; getResponse?: () => unknown };
    if (typeof http?.getStatus !== "function") throw observed.error; // not an HTTP answer (a database error): surface it as is
    throw new Error(`expected an answer, got status ${http.getStatus()} ${JSON.stringify(http.getResponse?.() ?? null)}`);
  }

  function refusal(observed: Observed): { status: number; body: unknown; serialized: string; headers?: Record<string, string> } {
    if (observed.value) throw new Error("expected a refusal but the call resolved");
    const http = observed.error as { getStatus?: () => number; getResponse?: () => unknown; headers?: Record<string, string> };
    if (typeof http?.getStatus !== "function" || typeof http.getResponse !== "function") throw observed.error;
    const body = http.getResponse();
    return { status: http.getStatus(), body, serialized: JSON.stringify(body), headers: http.headers };
  }

  // ---------------------------------------------------------------------------------------------
  // fixture
  // ---------------------------------------------------------------------------------------------
  /** The project space with every authorship case. Newest first: hoa, agent, human, migr, renamed, tieHigh, tieLow, inside, outside. */
  const mix = {} as Record<"hoa" | "agent" | "human" | "migr" | "renamed" | "tieHigh" | "tieLow" | "inside" | "outside" | "trashed", Seeded>;
  /** The company space: 55 live pages, bulk[g - 1] updated g minutes ago; g 41..55 are agent pages. */
  const bulk: Seeded[] = [];
  let bulkTrashed: Seeded;
  let personalPage: Seeded;
  let foreignPage: Seeded;
  let otherTenantPage: Seeded;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    lookupDb = loggedClient("lookup");
    activityDb = loggedClient("activity");
    activity = new KbSpaceActivityService(new KbPagesRepository(lookupDb), new KbSpaceActivityRepository(activityDb), relaxedRateLimiter());

    const plan = await prisma.plan.upsert({
      where: { name: "kb-pages-db-test-plan" },
      update: {},
      create: { name: "kb-pages-db-test-plan", type: "free" },
    });
    await prisma.tenant.create({ data: { id: tenant, user_id: userA, name: `kb activity ${tag}`, type: "enterprise", plan_id: plan.id } });
    await prisma.tenant.create({ data: { id: otherTenant, user_id: userD, name: `kb activity other ${tag}`, type: "enterprise", plan_id: plan.id } });
    await prisma.team.create({ data: { id: team, tenant_id: tenant, name: "activity team", prefix: `T${tag}` } });
    await prisma.team.create({ data: { id: foreignTeam, tenant_id: tenant, name: "foreign team", prefix: `F${tag}` } });
    const project = (id: string, teamId: string, key: string) =>
      prisma.project.create({ data: { id, tenant_id: tenant, team_id: teamId, name: `kb activity ${key}`, key, created_by: userA } });
    await project(projMix, team, mixKey);
    await project(projEmpty, team, `E${tag}`);
    await project(projForeign, foreignTeam, foreignKey);
    await prisma.kbSpace.create({ data: { id: spMix, tenant_id: tenant, kind: "project", project_id: projMix } });
    await prisma.kbSpace.create({ data: { id: spEmpty, tenant_id: tenant, kind: "project", project_id: projEmpty } });
    await prisma.kbSpace.create({ data: { id: spForeign, tenant_id: tenant, kind: "project", project_id: projForeign } });
    await prisma.kbSpace.create({ data: { id: spCompany, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: spPersonalA, tenant_id: tenant, kind: "personal", owner_user_id: userA } });
    await prisma.kbSpace.create({ data: { id: spOtherCompany, tenant_id: otherTenant, kind: "company" } });

    const human = (actorId: string, title?: string): Authorship => ({ source: "human", actorId, ...(title ? { title } : {}) });
    /** An agent version of `agentUser`; `missionRef` null leaves the column NULL. */
    const agent = (actorClient = "claude-code", missionRef: string | null = "ALY-158.8"): Authorship => ({
      source: "agent",
      actorId: agentUser,
      actorClient,
      ...(missionRef === null ? {} : { missionRef }),
    });
    const inMix = (key: string, title: string, slug: string, minutes: number, versions: Authorship[], extra: { id?: string; trashed?: boolean } = {}) =>
      seedPage({ spaceId: spMix, key, title, slug, minutes, versions, ...extra });
    // latest version human over an older agent version: listed with the human actor, never counted
    mix.hoa = await inMix("hoa", "Human edit over agent", "human-edit-over-agent", 30, [agent(), human(userA)]);
    // latest version agent over an older human version: counted, listed with the agent's client and mission
    mix.agent = await inMix("agent", "Agent deploy notes", "agent-deploy-notes", 60, [human(userB), agent()]);
    mix.human = await inMix("human", "Team runbook", "team-runbook", 120, [human(userB)]);
    mix.migr = await inMix("migr", "Imported page", "imported-page", 180, [{ source: "migration", actorId: migrationActor }]);
    // renamed: the version keeps its old title, the live row has the new one
    mix.renamed = await inMix("renamed", "Renamed page", "renamed-page", 240, [human(userA, "Draft name")]);
    // equal updated_at (same restamp instant, same minutes): ordered by id descending, "9..." before "1..."
    mix.tieHigh = await inMix("tieHigh", "Tie high", "tie-high", 300, [human(userA)], { id: `9${randomUUID().slice(1)}` });
    mix.tieLow = await inMix("tieLow", "Tie low", "tie-low", 300, [human(userB)], { id: `1${randomUUID().slice(1)}` });
    // 23h59 ago counts, 24h01 ago does not (both stay listed: they are live); the second agent has no mission
    mix.inside = await inMix("inside", "Agent inside window", "agent-inside-window", 23 * 60 + 59, [agent("cursor", "ALY-158.3")]);
    mix.outside = await inMix("outside", "Agent outside window", "agent-outside-window", 24 * 60 + 1, [agent("claude-code", null)]);
    // trashed agent page updated 10 minutes ago: neither listed nor counted
    mix.trashed = await inMix("trashed", "Trashed agent page", "trashed-agent-page", 10, [agent()], { trashed: true });

    for (let g = 1; g <= 55; g++) {
      const author = g > 40 ? agent() : human(userA);
      bulk.push(await seedPage({ spaceId: spCompany, key: `b${g}`, title: `Bulk page ${g}`, slug: `bulk-page-${g}`, minutes: g, versions: [author] }));
    }
    bulkTrashed = await seedPage({ spaceId: spCompany, key: "bt", title: "Bulk trashed", slug: "bulk-trashed", minutes: 0, versions: [agent()], trashed: true });

    personalPage = await seedPage({ spaceId: spPersonalA, key: "p1", title: "My notes", slug: "my-notes", minutes: 15, versions: [human(userA)] });
    foreignPage = await seedPage({ spaceId: spForeign, key: "f1", title: "Foreign plan", slug: "foreign-plan", minutes: 15, versions: [human(userC)] });
    otherTenantPage = await seedPage({
      spaceId: spOtherCompany,
      tenantId: otherTenant,
      key: "o1",
      title: "Other tenant page",
      slug: "other-tenant-page",
      minutes: 15,
      versions: [human(userD)],
    });

    // warm both logged clients up (connection) before any statement is counted
    await activity.activity(readerA, spEmpty, {});
    await activity.activity(readerA, "~me", {});
    await settle();
  }, 180_000);

  afterAll(async () => {
    await lookupDb?.$disconnect();
    await activityDb?.$disconnect();
    if (!prisma) return;
    const tenants = [tenant, otherTenant];
    // every fixture page is a root: one statement; versions follow through the FK (their page is gone)
    await prisma.$executeRaw`DELETE FROM kb_pages WHERE tenant_id = ANY(${tenants}::text[])`;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: tenants } } });
    });
    await prisma.project.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.team.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    await moduleRef?.close();
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // AC-13: the answer
  // ---------------------------------------------------------------------------------------------
  describe("AC-13: live pages newest first with the authorship of their latest version", () => {
    it("lists every live page of the space once, newest first (ties by id descending), with the contract fields, the live title and no trashed or other-space page", async () => {
      await restamp();
      const stamps = await updatedAtOf(spMix);
      // the tie is real: the same updated_at, and the ids differ in their first character
      expect(stamps.get(mix.tieHigh.id)).toBe(stamps.get(mix.tieLow.id));

      const result = answer(await observe(() => activity.activity(readerA, spMix, {})));

      assertMatchesExample("KbSpaceActivity", result);
      const order = [mix.hoa, mix.agent, mix.human, mix.migr, mix.renamed, mix.tieHigh, mix.tieLow, mix.inside, mix.outside];
      expect(result.space_id).toBe(spMix);
      expect(result.items).toStrictEqual(order.map((page) => itemOf(page, stamps, mixKey, "project")));
      expect(result.items.map((i) => i.id)).not.toContain(mix.trashed.id);
    });

    it("maps source, actor, client and mission of the LATEST version: agent over human, human over agent, migration, and an agent without a mission", async () => {
      await restamp();
      const result = answer(await observe(() => activity.activity(readerA, spMix, {})));
      const byId = new Map(result.items.map((i) => [i.id, i]));
      const authorship = (page: Seeded) => {
        const item = byId.get(page.id);
        return item && { actor_id: item.actor_id, source: item.source, actor_client: item.actor_client, mission_ref: item.mission_ref };
      };
      expect(authorship(mix.agent)).toEqual({ actor_id: agentUser, source: "agent", actor_client: "claude-code", mission_ref: "ALY-158.8" });
      expect(authorship(mix.hoa)).toEqual({ actor_id: userA, source: "human", actor_client: null, mission_ref: null });
      expect(authorship(mix.migr)).toEqual({ actor_id: migrationActor, source: "migration", actor_client: null, mission_ref: null });
      expect(authorship(mix.inside)).toEqual({ actor_id: agentUser, source: "agent", actor_client: "cursor", mission_ref: "ALY-158.3" });
      expect(authorship(mix.outside)).toEqual({ actor_id: agentUser, source: "agent", actor_client: "claude-code", mission_ref: null });
    });

    it("a renamed page shows its LIVE title (and url slug), and no page or version content reaches the answer", async () => {
      await restamp();
      const result = answer(await observe(() => activity.activity(readerA, spMix, {})));
      const renamed = result.items.find((i) => i.id === mix.renamed.id);
      expect(renamed?.title).toBe("Renamed page");
      expect(renamed?.url_path).toBe(`/kb/${mixKey}/renamed-page-${mix.renamed.shortId}`);
      const text = JSON.stringify(result);
      expect(text).not.toContain("Draft name");
      expect(text).not.toContain("draft-name");
      expect(text).not.toContain(CONTENT);
    });

    it("agent_updates_24h counts live pages updated within 24 h whose latest version is agent: 23h59 counts; 24h01, human over agent and trashed do not", async () => {
      await restamp();
      const result = answer(await observe(() => activity.activity(readerA, spMix, {})));
      // agent (1 h) and inside (23h59) only. Each defect gives another number: outside (24h01) +1, the
      // trashed agent page +1, any agent version instead of the latest (hoa) +1.
      expect(result.agent_updates_24h).toBe(2);
    });

    it("agent pages beyond the limit still count: limit 1 lists the newest (human) page and the count stays 2", async () => {
      await restamp();
      const stamps = await updatedAtOf(spMix);
      const result = answer(await observe(() => activity.activity(readerA, spMix, { limit: "1" })));
      expect(result.items).toStrictEqual([itemOf(mix.hoa, stamps, mixKey, "project")]);
      expect(result.agent_updates_24h).toBe(2);
    });

    it("default limit 20 and limit 50 on a space with 55 live pages (cap 50), newest first; the 15 older agent pages count in both", async () => {
      await restamp();
      const stamps = await updatedAtOf(spCompany);
      // the cap is meaningful: more than 50 live pages, plus a trashed one updated most recently
      expect(await prisma.kbPage.count({ where: { space_id: spCompany, deleted_at: null } })).toBe(55);

      const byDefault = answer(await observe(() => activity.activity(readerA, spCompany, {})));
      assertMatchesExample("KbSpaceActivity", byDefault);
      expect(byDefault.items.map((i) => i.id)).toEqual(bulk.slice(0, 20).map((p) => p.id));
      expect(byDefault.items.every((i) => i.source === "human")).toBe(true);
      expect(byDefault.agent_updates_24h).toBe(15);
      expect(byDefault.items[0]).toStrictEqual(itemOf(bulk[0] as Seeded, stamps, "_company", "company"));

      const fifty = answer(await observe(() => activity.activity(readerA, spCompany, { limit: "50" })));
      expect(fifty.items.map((i) => i.id)).toEqual(bulk.slice(0, 50).map((p) => p.id));
      expect(fifty.items.map((i) => i.id)).not.toContain(bulkTrashed.id);
      expect(fifty.agent_updates_24h).toBe(15);
    });

    it("an empty space answers items [] and agent_updates_24h 0", async () => {
      const result = answer(await observe(() => activity.activity(readerA, spEmpty, {})));
      expect(result).toStrictEqual({ space_id: spEmpty, agent_updates_24h: 0, items: [] });
      assertMatchesExample("KbSpaceActivity", result);
    });

    it("`~me` is the caller's own personal space (url paths under /kb/~me), the same answer as its UUID", async () => {
      await restamp();
      const stamps = await updatedAtOf(spPersonalA);
      const byAlias = answer(await observe(() => activity.activity(readerA, "~me", {})));
      expect(byAlias).toStrictEqual({ space_id: spPersonalA, agent_updates_24h: 0, items: [itemOf(personalPage, stamps, "~me", "personal")] });
      const byId = answer(await observe(() => activity.activity(readerA, spPersonalA, {})));
      expect(byId).toStrictEqual(byAlias);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // AC-14: refusals
  // ---------------------------------------------------------------------------------------------
  describe("AC-14: unknown, unreadable and malformed", () => {
    it("unknown, unreadable, another user's personal space and another tenant's space answer the SAME 404 KB_NOT_FOUND body, and the activity statement never runs", async () => {
      await restamp();
      // non-vacuous: every existing space below answers its rightful reader
      const controls: Array<[string, KbPrincipal, string, string, string[]]> = [
        ["user A's own ~me", readerA, "~me", spPersonalA, [personalPage.id]],
        ["user A's personal space by UUID", readerA, spPersonalA, spPersonalA, [personalPage.id]],
        ["the foreign project space for its team", foreignMember, spForeign, spForeign, [foreignPage.id]],
        ["the foreign project key for its team", foreignMember, foreignKey, spForeign, [foreignPage.id]],
        ["the company space with documentation_items:select", readerA, spCompany, spCompany, bulk.slice(0, 20).map((p) => p.id)],
        ["the other tenant's space for its own reader", otherTenantReader, spOtherCompany, spOtherCompany, [otherTenantPage.id]],
      ];
      for (const [label, who, ref, spaceId, ids] of controls) {
        const result = answer(await observe(() => activity.activity(who, ref, {})));
        expect({ label, space: result.space_id, ids: result.items.map((i) => i.id) }).toEqual({ label, space: spaceId, ids });
      }

      const cases: Array<[string, KbPrincipal, string]> = [
        ["an unknown space UUID", readerA, randomUUID()],
        ["an unknown project key", readerA, `Q${tag}`],
        ["~me of a caller without a personal space (user A's is never reachable through it)", readerB, "~me"],
        ["user A's personal space by UUID, asked by user B", readerB, spPersonalA],
        ["a project space of a team the caller is not in, by UUID", readerA, spForeign],
        ["a project space of a team the caller is not in, by key", readerA, foreignKey],
        ["the company space without documentation_items:select", withoutDocs, spCompany],
        ["another tenant's space by UUID", readerA, spOtherCompany],
      ];
      const expected = JSON.stringify(kbNotFound().getResponse());
      expect(expected).toContain('"code":"KB_NOT_FOUND"');
      for (const [label, who, ref] of cases) {
        const observed = await observe(() => activity.activity(who, ref, {}));
        const refused = refusal(observed);
        expect({ label, status: refused.status, body: refused.serialized, activityStatements: observed.activitySql.length }).toEqual({
          label,
          status: 404,
          body: expected,
          activityStatements: 0,
        });
      }
    });

    it("a malformed limit is 422 KB_INVALID_CONTENT with the contract body, before any lookup or statement", async () => {
      const contractBody = KB_INVALID_INPUT_EXAMPLES.spaceActivity.limit;
      const malformed: Array<[string, unknown]> = [
        ["zero", "0"],
        ["above the cap", "51"],
        ["negative", "-1"],
        ["letters", "abc"],
        ["a fraction", "1.5"],
        ["a repeated parameter", ["5", "6"]],
        ["an object (limit[a]=1)", { a: "1" }],
      ];
      for (const [label, limit] of malformed) {
        const observed = await observe(() => activity.activity(readerA, spMix, { limit }));
        const refused = refusal(observed);
        expect({ label, status: refused.status, lookups: observed.lookups.length, activityStatements: observed.activitySql.length }).toEqual({
          label,
          status: 422,
          lookups: 0,
          activityStatements: 0,
        });
        expect(refused.body).toStrictEqual(contractBody);
        expect({ label, body: refused.serialized }).toEqual({ label, body: JSON.stringify(contractBody) });
      }
    });

    it("a spent searches budget is 429 KB_LIMIT_EXCEEDED with Retry-After, and the statement does not run", async () => {
      const env: Record<string, string> = { [KB_LIMIT_ENV.searchesPerMinute]: "1" };
      const limited = new KbSpaceActivityService(
        new KbPagesRepository(lookupDb),
        new KbSpaceActivityRepository(activityDb),
        new KbRateLimiter(undefined, new KbLimitsConfig({ get: (name: string) => env[name] } as never)),
      );
      answer(await observe(() => limited.activity(readerA, spEmpty, {})));
      const observed = await observe(() => limited.activity(readerA, spEmpty, {}));
      const refused = refusal(observed);
      expect(refused.status).toBe(429);
      expect(refused.body).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "searches_per_minute" } });
      expect(refused.headers?.["Retry-After"]).toMatch(/^[0-9]+$/);
      expect(observed.activitySql).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // AC-16 / NFR-01: one statement, no content
  // ---------------------------------------------------------------------------------------------
  describe("AC-16: one statement after the space is resolved, never a content column", () => {
    it("runs exactly one statement on the activity client for every space kind and limit, after the lookup, and that statement names no content column", async () => {
      await restamp();
      const calls: Array<[string, KbPrincipal, string, string | undefined]> = [
        ["project space, default limit", readerA, spMix, undefined],
        ["company space, limit 1", readerA, spCompany, "1"],
        ["company space, limit 50", readerA, spCompany, "50"],
        ["company space by key", readerA, "_company", undefined],
        ["empty space", readerA, spEmpty, undefined],
        ["~me", readerA, "~me", undefined],
      ];
      for (const [label, who, ref, limit] of calls) {
        const observed = await observe(() => activity.activity(who, ref, { limit }));
        answer(observed);
        const sql = observed.activitySql[0] ?? "";
        expect({
          label,
          spaceResolved: observed.lookups.length > 0,
          activityStatements: observed.activitySql.length,
          readsVersions: sql.includes("kb_page_versions"),
          namesContent: /content/i.test(sql),
        }).toEqual({ label, spaceResolved: true, activityStatements: 1, readsVersions: true, namesContent: false });
      }
    });
  });
});
