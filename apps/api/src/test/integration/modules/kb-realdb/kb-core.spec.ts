import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import * as shortIdModule from "../../../../modules/kb/domain/short-id.js";
import { KbMoveService } from "../../../../modules/kb/move/move.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { canRead } from "../../../../modules/kb/policy/kb-policy.js";
import type { KbPrincipal, KbSpaceDescriptor } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { readableSpaceIds } from "../../../../modules/kb/policy/readable-space-ids.js";
import { PurgeContributorRegistry } from "../../../../modules/kb/purge/purge-contributor.js";
import { orphanPersonalSpacesInTx } from "../../../../modules/kb/spaces/kb-space-orphaning.js";
import {
  ensureCompanySpace,
  ensurePersonalSpace,
  ensureProjectSpace,
  markProjectSpaceReindex,
} from "../../../../modules/kb/spaces/kb-space-provisioning.js";
import { KbSpacesRepository } from "../../../../modules/kb/spaces/kb-spaces.repository.js";
import { KbSpacesService } from "../../../../modules/kb/spaces/kb-spaces.service.js";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { builtinPurgeContributors } from "../../../../modules/kb/trash/builtin-purge-contributors.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KB_PURGE_SWEEPER_LOCK, KbPurgeSweeper } from "../../../../modules/kb/trash/purge.sweeper.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { KbTrashedGuardHook } from "../../../../modules/kb/trash/trashed-guard.hook.js";
import { KB_SESSION_SWEEPER_LOCK, KbSessionSweeper } from "../../../../modules/kb/versions/kb-session-sweeper.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { IDLE_WINDOW_MS, KbVersionsService, runWithSessionRetry } from "../../../../modules/kb/versions/kb-versions.service.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter, fixturePosition } from "./kb-db.harness.js";
import { purgeUntil } from "./kb-purge-test-utils.js";

// Several tests below do a few dozen statements on a shared CI database; the heavy ones set their own timeout.
jest.setTimeout(60_000);

/**
 * Cross-feature proofs of the kb core on a real PostgreSQL (ciOnly: skipped without OAUTH_DATABASE_URL;
 * ALY-42.16). The kb-db harness has applied the kb_core objects `prisma db push` cannot create, so the
 * CHECK constraints, partial unique indexes, triggers and RLS are the real ones. Covers what the
 * per-feature suites do not: AC-01 (ensure races, `~me` before it exists), AC-07/08 (alternating channels
 * and the sweeper on an archived project), AC-39 (trigger rules, CHECKs, RLS, grants), AC-46 (short id
 * generation and retry), AC-56 (dirty flag in the same transaction), AC-40 (sweeper locks, archived
 * projects) and AC-57 (the SQL policy against the pure policy over every descriptor row).
 *
 * Isolation: every spec of this file owns its tenants (random ids); cleanup is DELETE only (never
 * TRUNCATE) and sets `kb.purge` with set_config(..., true) in the same transaction for the spaces.
 */
describeDb("kb core cross-feature proofs on PostgreSQL (AC-01, AC-07, AC-08, AC-39, AC-40, AC-46, AC-56, AC-57)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let pagesService: KbPagesService;
  let versionsRepository: KbVersionsRepository;
  let versions: KbVersionsService;
  let moves: KbMoveService;
  let trash: KbTrashService;
  let purge: KbPurgeSweeper;
  let sessionSweeper: KbSessionSweeper;
  let sweeperLock: KbSweeperLock;
  let spacesService: KbSpacesService;
  let principalService: KbPrincipalService;

  const run = randomUUID().replace(/-/g, "").slice(0, 6);
  const T = randomUUID(); // parity matrix tenant
  const T2 = randomUUID(); // another tenant (cross tenant rows)
  const T3 = randomUUID(); // ensure races, `~me`, orphaning
  const T4 = randomUUID(); // trigger rules, short ids, dirty flag, concurrency
  const tenants = [T, T2, T3, T4];

  const userNames = [
    "owner", "admin", "docManager", "member", "editor", "nonMemberEditor", "noSelect", "projectsManager",
    "docsAndManager", "orphanOwner", "deletedOwner", "suspended", "pending", "tenantSuspended", "outsider",
    "otherTenantAdmin", "fresh", "reactivated", "t4Actor", "t4Other",
  ] as const;
  type UserName = (typeof userNames)[number];
  const userId = Object.fromEntries(userNames.map((n) => [n, randomUUID()])) as Record<UserName, string>;
  const emailOf = (n: UserName) => `kbcore-${n}-${run}@example.invalid`;

  const team1 = randomUUID();
  const team4 = randomUUID(); // deleted
  const team6 = randomUUID();
  const teamT2 = randomUUID();
  const teamT3 = randomUUID();
  const project = {
    p1: randomUUID(), // live
    p2: randomUUID(), // archived
    p3: randomUUID(), // deleted
    p4: randomUUID(), // its team is deleted
    p5: randomUUID(), // live, its space is soft-deleted
    p6: randomUUID(), // live, another team
    shared: randomUUID(), // live in T, no T space (a T2 row points at it)
    t2: randomUUID(), // live in T2, has the T2 project space
    t2other: randomUUID(), // live in T2, a tenant T row points at it
    t3a: randomUUID(), // T3, ensured by a race
    t3b: randomUUID(), // T3, ensured by the listing
  };
  const space = {
    company: randomUUID(),
    p1: randomUUID(),
    p2: randomUUID(),
    p3: randomUUID(),
    p4: randomUUID(),
    p5: randomUUID(),
    p6: randomUUID(),
    missing: randomUUID(), // project_id of no project
    mismatchT: randomUUID(), // tenant T row pointing at a project of T2
    mismatchT2: randomUUID(), // tenant T2 row pointing at a project of T
    t2Company: randomUUID(),
    t2Project: randomUUID(),
    c4: randomUUID(), // T4 company
    pj4: randomUUID(), // T4 project kind (no project row)
    pe4: randomUUID(), // T4 personal
  };
  const personalOf: Partial<Record<UserName, string>> = {};

  // ---------------------------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------------------------
  const t4Principal = (who: UserName = "t4Actor"): KbPrincipal => ({
    userId: userId[who],
    tenantId: T4,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  });
  const sourceOf = (tenantId: string, who: string, agent = false) =>
    buildSourceContext({ user: { userId: who, tenantId, teamIds: [], ...(agent ? { isMcpDelegation: true, clientId: "claude-code" } : {}) } });
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  let positionCounter = 0;
  const nextPosition = () => fixturePosition(`n${String(++positionCounter).padStart(8, "0")}`);
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const rejected = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e ?? new Error("empty rejection"),
    );
    expect(error).toBeDefined();
    expect(String((error as { message?: unknown }).message ?? error)).toMatch(pattern);
  };

  async function mkPage(over: { space?: string; tenant?: string; parent?: string | null; position?: string; deleted?: boolean; title?: string } = {}) {
    const id = randomUUID();
    const batch = randomUUID();
    await prisma.kbPage.create({
      data: {
        id,
        tenant_id: over.tenant ?? T4,
        space_id: over.space ?? space.c4,
        parent_id: over.parent ?? null,
        position: over.position ?? nextPosition(),
        short_id: shortIdModule.generateShortId(),
        title: over.title ?? "t",
        content_md: "c",
        created_by: userId.t4Actor,
        updated_by: userId.t4Actor,
        ...(over.deleted ? { deleted_at: new Date(), deleted_by: userId.t4Actor, delete_batch_id: batch } : {}),
      },
    });
    return id;
  }

  /** A closed version row with consistent timestamps (closed_at >= started_at), a minute old. */
  async function mkClosedVersion(pageId: string, version = 1, over: { title?: string; content?: string } = {}) {
    const at = new Date(Date.now() - 60_000);
    const id = randomUUID();
    await prisma.kbPageVersion.create({
      data: {
        id, tenant_id: T4, page_id: pageId, version, title: over.title ?? "Title secret", content_md: over.content ?? "Body with secret value",
        source: "human", actor_id: userId.t4Actor, started_at: at, last_save_at: at, closed_at: at,
      },
    });
    return id;
  }

  async function mkOpenVersion(pageId: string, version = 1, tenant = T4) {
    const at = new Date(Date.now() - 1_000);
    const id = randomUUID();
    await prisma.kbPageVersion.create({
      data: {
        id, tenant_id: tenant, page_id: pageId, version, title: "open title", content_md: "open body", source: "human",
        actor_id: userId.t4Actor, started_at: at, last_save_at: at,
      },
    });
    return id;
  }

  const saveAs = (tenant: string, pageId: string, who: string, contentMd: string, agent = false) =>
    runWithSessionRetry(() =>
      pagesRepository.transaction((tx) =>
        versions.applySave(tx, { tenantId: tenant, pageId, source: sourceOf(tenant, who, agent), title: "T", contentMd }),
      ),
    );
  const versionRows = (pageId: string) => prisma.kbPageVersion.findMany({ where: { page_id: pageId }, orderBy: { version: "asc" } });
  const dirtyOf = async (...ids: string[]) =>
    new Map((await prisma.kbPage.findMany({ where: { id: { in: ids } }, select: { id: true, index_dirty_at: true } })).map((r) => [r.id, r.index_dirty_at !== null]));
  const clearDirty = (...ids: string[]) =>
    prisma.kbPage.updateMany({ where: { id: { in: ids } }, data: { index_dirty_at: null, index_attempts: 3 } });

  /** Ages the open session of a page (started_at with last_save_at: CHECK + identity trigger need triggers off). */
  const backdate = (pageId: string, ms: number) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('session_replication_role', 'replica', true)`;
      await tx.$executeRaw`UPDATE kb_page_versions
                              SET last_save_at = last_save_at - (${ms}::float8 * interval '1 millisecond'),
                                  started_at = started_at - (${ms}::float8 * interval '1 millisecond')
                            WHERE page_id = ${pageId} AND closed_at IS NULL`;
    });

  /** The session sweeper is shared by every worker (one lock): retry while another worker holds it. */
  const sweepIdle = async (): Promise<number> => {
    for (let attempt = 1; attempt <= 40; attempt += 1) {
      const closed = await sessionSweeper.closeIdleSessions();
      if (closed !== null) return closed;
      await sleep(100);
    }
    throw new Error("the kb session sweeper lock stayed held by another worker");
  };

  /** Takes a sweeper lock (retrying while another worker holds it) and keeps it until `release()`. */
  async function holdLock(name: string): Promise<{ release: () => void; done: Promise<unknown> }> {
    for (let attempt = 1; attempt <= 60; attempt += 1) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let signalHeld!: () => void;
      const held = new Promise<boolean>((r) => (signalHeld = () => r(true)));
      const done = sweeperLock.runExclusive(name, async () => {
        signalHeld();
        await gate;
      });
      const got = await Promise.race([held, done.then(() => false)]);
      if (got) return { release, done };
      await sleep(100);
    }
    throw new Error(`the sweeper lock ${name} stayed held by another worker`);
  }

  async function descriptorOf(spaceId: string): Promise<KbSpaceDescriptor> {
    // Independent of the SQL under test: plain reads, tenant scoped joins done here.
    const s = await prisma.kbSpace.findUniqueOrThrow({ where: { id: spaceId } });
    const proj = s.project_id ? await prisma.project.findFirst({ where: { id: s.project_id, tenant_id: s.tenant_id } }) : null;
    const team = proj ? await prisma.team.findFirst({ where: { id: proj.team_id, tenant_id: proj.tenant_id } }) : null;
    const isProject = s.kind === "project";
    return {
      kind: s.kind,
      tenantId: s.tenant_id,
      projectId: s.project_id,
      projectTeamId: proj?.team_id ?? null,
      projectArchived: proj?.status === "archived",
      projectDeleted: isProject ? !proj || proj.deleted_at !== null : false,
      teamDeleted: isProject ? !team || team.deleted_at !== null : false,
      ownerUserId: s.owner_user_id,
      orphanedAt: s.orphaned_at,
      deletedAt: s.deleted_at,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // fixtures
  // ---------------------------------------------------------------------------------------------
  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    pagesRepository = new KbPagesRepository(prisma);
    versionsRepository = new KbVersionsRepository(prisma);
    const resolver = new KbPageResolver(pagesRepository);
    const hooks = new KbSaveHookRegistry();
    hooks.register(new KbTrashedGuardHook());
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    pagesService = new KbPagesService(pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    versions = new KbVersionsService(versionsRepository, pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    moves = new KbMoveService(pagesRepository, resolver, hooks, missionRefs, relaxedRateLimiter(), relaxedLimitsConfig());
    const trashRepository = new KbTrashRepository(prisma);
    trash = new KbTrashService(pagesRepository, trashRepository, resolver, hooks, relaxedRateLimiter(), relaxedLimitsConfig());
    const registry = new PurgeContributorRegistry();
    for (const c of builtinPurgeContributors()) registry.register(c);
    sweeperLock = new KbSweeperLock(prisma);
    purge = new KbPurgeSweeper(sweeperLock, trashRepository, registry, { get: () => undefined } as never);
    sessionSweeper = new KbSessionSweeper(sweeperLock, versionsRepository);
    spacesService = new KbSpacesService(prisma, new KbSpacesRepository(prisma));
    principalService = new KbPrincipalService(
      { getPermissionsAsStrings: async () => ["documentation_items:manage", "projects:manage"] } as never,
      prisma,
    );

    const plan = await prisma.plan.upsert({ where: { name: "kb-core-db-test-plan" }, update: {}, create: { name: "kb-core-db-test-plan", type: "free" } });
    for (const name of userNames) {
      await prisma.user.create({
        data: { id: userId[name], email: emailOf(name), name, type: "enterprise", ...(name === "suspended" ? { status: "suspended" as const } : {}) },
      });
    }
    for (const [id, label] of [[T, "T"], [T2, "T2"], [T3, "T3"], [T4, "T4"]] as const) {
      await prisma.tenant.create({ data: { id, user_id: userId.owner, name: `kb core ${label} ${run}`, type: "enterprise", plan_id: plan.id } });
    }
    const member = (tenantId: string, name: UserName, status: "active" | "invited" | "suspended" = "active") =>
      prisma.tenantUser.create({ data: { tenant_id: tenantId, user_id: userId[name], email: emailOf(name), name, status } });
    for (const name of userNames) {
      if (name === "otherTenantAdmin" || name === "outsider") continue;
      await member(T, name, name === "pending" ? "invited" : name === "tenantSuspended" ? "suspended" : "active");
    }
    await member(T2, "otherTenantAdmin");
    for (const name of ["member", "fresh", "reactivated"] as const) await member(T3, name);

    const team = (id: string, tenantId: string, letter: string, deleted = false) =>
      prisma.team.create({
        data: { id, tenant_id: tenantId, name: `kbcore ${letter} ${run}`, prefix: `${letter}${run.slice(0, 5)}`, ...(deleted ? { deleted_at: new Date() } : {}) },
      });
    await team(team1, T, "A");
    await team(team4, T, "B", true);
    await team(team6, T, "C");
    await team(teamT2, T2, "D");
    await team(teamT3, T3, "E");

    const proj = (id: string, tenantId: string, teamId: string, key: string, over: Record<string, unknown> = {}) =>
      prisma.project.create({
        data: { id, tenant_id: tenantId, team_id: teamId, name: `kbcore ${key} ${run}`, key: `${key}${run}`.slice(0, 10), created_by: userId.owner, ...over } as never,
      });
    await proj(project.p1, T, team1, "P1");
    await proj(project.p2, T, team1, "P2", { status: "archived" });
    await proj(project.p3, T, team1, "P3", { deleted_at: new Date() });
    await proj(project.p4, T, team4, "P4");
    await proj(project.p5, T, team1, "P5");
    await proj(project.p6, T, team6, "P6");
    await proj(project.shared, T, team1, "PS");
    await proj(project.t2, T2, teamT2, "PT");
    await proj(project.t2other, T2, teamT2, "PU");
    await proj(project.t3a, T3, teamT3, "PA");
    await proj(project.t3b, T3, teamT3, "PB");

    const kbSpace = (id: string, tenantId: string, over: Record<string, unknown>) =>
      prisma.kbSpace.create({ data: { id, tenant_id: tenantId, ...over } as never });
    await kbSpace(space.company, T, { kind: "company" });
    await kbSpace(space.p1, T, { kind: "project", project_id: project.p1 });
    await kbSpace(space.p2, T, { kind: "project", project_id: project.p2 });
    await kbSpace(space.p3, T, { kind: "project", project_id: project.p3 });
    await kbSpace(space.p4, T, { kind: "project", project_id: project.p4 });
    await kbSpace(space.p5, T, { kind: "project", project_id: project.p5, deleted_at: new Date() });
    await kbSpace(space.p6, T, { kind: "project", project_id: project.p6 });
    await kbSpace(space.missing, T, { kind: "project", project_id: randomUUID() });
    await kbSpace(space.mismatchT, T, { kind: "project", project_id: project.t2other });
    await kbSpace(space.mismatchT2, T2, { kind: "project", project_id: project.shared });
    await kbSpace(space.t2Company, T2, { kind: "company" });
    await kbSpace(space.t2Project, T2, { kind: "project", project_id: project.t2 });
    for (const name of ["admin", "docManager", "member", "editor", "nonMemberEditor", "noSelect", "projectsManager", "docsAndManager", "orphanOwner", "deletedOwner"] as const) {
      personalOf[name] = randomUUID();
      await kbSpace(personalOf[name]!, T, {
        kind: "personal",
        owner_user_id: userId[name],
        ...(name === "orphanOwner" ? { orphaned_at: new Date() } : {}),
        ...(name === "deletedOwner" ? { deleted_at: new Date() } : {}),
      });
    }
    await kbSpace(space.c4, T4, { kind: "company" });
    await kbSpace(space.pj4, T4, { kind: "project", project_id: randomUUID() });
    await kbSpace(space.pe4, T4, { kind: "personal", owner_user_id: userId.t4Other });
  }, 180_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants }, parent_id: { not: null } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: tenants } } });
    });
    await prisma.project.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.team.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(userId) } } });
    await moduleRef?.close();
  }, 180_000);

  // ---------------------------------------------------------------------------------------------
  // AC-01: ensure races and `~me`
  // ---------------------------------------------------------------------------------------------
  describe("AC-01 spaces", () => {
    it("concurrent ensures of the company, project and personal spaces give every caller the same row (one row each)", async () => {
      const owner = userId.member;
      const results = await Promise.all([
        ...range(6).map(() => ensureCompanySpace(prisma, T3)),
        ...range(6).map(() => ensureProjectSpace(prisma, { tenantId: T3, projectId: project.t3a })),
        ...range(6).map(() => ensurePersonalSpace(prisma, { tenantId: T3, ownerUserId: owner })),
      ]);
      for (const slice of [results.slice(0, 6), results.slice(6, 12), results.slice(12)]) {
        expect(slice.every((r) => r !== null)).toBe(true);
        expect(new Set(slice.map((r) => r!.id)).size).toBe(1);
      }
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "company" } })).toBe(1);
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "project", project_id: project.t3a } })).toBe(1);
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "personal", owner_user_id: owner } })).toBe(1);
    }, 60_000);

    it("a project of another tenant gets no space in this tenant from the ensure", async () => {
      expect(await ensureProjectSpace(prisma, { tenantId: T3, projectId: project.t2 })).toBeNull();
      expect(await prisma.kbSpace.count({ where: { project_id: project.t2, tenant_id: T3 } })).toBe(0);
    });

    it("concurrent listings ensure the readable project space and the company space once, and never create a personal space", async () => {
      const principal: KbPrincipal = {
        userId: userId.fresh,
        tenantId: T3,
        teamIds: [teamT3],
        permissions: new Set(["documentation_items:select", "projects:select"]),
        active: true,
      };
      const lists = await Promise.all(range(4).map(() => spacesService.list(principal)));
      for (const items of lists) {
        expect(items.some((i) => i.space_kind === "company")).toBe(true);
        expect(items.filter((i) => i.project_id === project.t3b)).toHaveLength(1);
        expect(items.some((i) => i.space_kind === "personal")).toBe(false);
      }
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "project", project_id: project.t3b } })).toBe(1);
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "company" } })).toBe(1);
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "personal", owner_user_id: userId.fresh } })).toBe(0);
    }, 60_000);

    it("reading ~me before it exists is empty (never KB_NOT_FOUND) and writes nothing; once orphaned it is KB_NOT_FOUND for good", async () => {
      const principal: KbPrincipal = { userId: userId.fresh, tenantId: T3, teamIds: [], permissions: new Set(), active: true };
      const tree = await pagesService.tree(principal, "~me");
      expect(tree).toMatchObject({ space_id: null, nodes: [], capabilities: { read: true, write: true, delete: true } });
      expect(await spacesService.findPersonal(principal)).toBeNull();
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, owner_user_id: userId.fresh } })).toBe(0);

      const ensured = await ensurePersonalSpace(prisma, { tenantId: T3, ownerUserId: userId.fresh });
      expect(ensured).not.toBeNull();
      await expect(pagesService.tree(principal, "~me")).resolves.toMatchObject({ space_id: ensured!.id, nodes: [] });
      await prisma.$transaction((tx) => orphanPersonalSpacesInTx(tx, { tenantId: T3, userId: userId.fresh }));
      await expect(pagesService.tree(principal, "~me")).rejects.toMatchObject({ status: 404 });
      expect(await spacesService.findPersonal(principal)).toBeNull();
      // the ensure never recreates or un-orphans it
      const again = await ensurePersonalSpace(prisma, { tenantId: T3, ownerUserId: userId.fresh });
      expect(again).toMatchObject({ id: ensured!.id });
      expect(again!.orphanedAt).not.toBeNull();
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "personal", owner_user_id: userId.fresh } })).toBe(1);
    }, 60_000);
  });

  // ---------------------------------------------------------------------------------------------
  // AC-07 / AC-08 / AC-40: sessions, sweepers
  // ---------------------------------------------------------------------------------------------
  describe("AC-07 / AC-08 / AC-40 sessions and sweepers", () => {
    it("parallel saves alternating web and agent channels keep contiguous versions, exactly one open row and closed rows at their last save", async () => {
      const id = (await pagesService.create(t4Principal(), sourceOf(T4, userId.t4Actor), { space: space.c4, title: "alt", content_md: "v0" } as never)).id;
      await Promise.all([
        saveAs(T4, id, userId.t4Actor, "w1"),
        saveAs(T4, id, userId.t4Actor, "a1", true),
        saveAs(T4, id, userId.t4Other, "o1"),
        saveAs(T4, id, userId.t4Actor, "a2", true),
        saveAs(T4, id, userId.t4Actor, "w2"),
        saveAs(T4, id, userId.t4Other, "o2", true),
      ]);
      const rows = await versionRows(id);
      expect(rows.map((r) => r.version)).toEqual(rows.map((_, i) => i + 1));
      expect(rows.filter((r) => r.closed_at === null)).toHaveLength(1);
      for (const r of rows.filter((x) => x.closed_at !== null)) {
        expect(r.closed_at!.getTime()).toBeLessThanOrEqual(r.last_save_at.getTime());
        expect(r.closed_at!.getTime()).toBeGreaterThanOrEqual(r.started_at.getTime());
      }
      const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
      expect(page.version).toBe(rows.length);
      expect(rows[rows.length - 1].content_md).toBe(page.content_md);
      // the database itself refuses a second open row (index, not only the page lock)
      await rejected(
        prisma.$executeRaw`INSERT INTO kb_page_versions (id, tenant_id, page_id, version, title, content_md, source, actor_id)
                           VALUES (${randomUUID()}, ${T4}, ${id}, ${rows.length + 1}, 't', 'c', 'agent'::"KbSource", ${userId.t4Other})`,
        // Prisma's raw error carries the SQLSTATE and the `Key (page_id)=(..) already exists.` detail, not the index name
        /Code: `23505`|already exists|kb_page_versions_one_open_per_page_idx|duplicate key/,
      );
    }, 60_000);

    it("the session sweeper closes an idle session of an ARCHIVED project space (no project join), racing a save gives one new version", async () => {
      const pageId = await mkPage({ tenant: T, space: space.p2 });
      await prisma.kbPageVersion.create({
        data: {
          id: randomUUID(), tenant_id: T, page_id: pageId, version: 1, title: "t", content_md: "c", source: "human", actor_id: userId.t4Actor,
          started_at: new Date(Date.now() - IDLE_WINDOW_MS - 120_000), last_save_at: new Date(Date.now() - IDLE_WINDOW_MS - 60_000),
        },
      });
      await clearDirty(pageId);
      await sweepIdle();
      const [row] = await versionRows(pageId);
      expect(row.closed_at).not.toBeNull();
      expect(row.closed_at!.getTime()).toBe(row.last_save_at.getTime());
      expect((await dirtyOf(pageId)).get(pageId)).toBe(true);

      // an idle session of the same archived space raced by a save: exactly one new version, no error
      const racing = await mkPage({ tenant: T, space: space.p2 });
      await mkOpenVersion(racing, 1, T);
      await backdate(racing, IDLE_WINDOW_MS + 60_000);
      const [saved] = await Promise.all([saveAs(T, racing, userId.t4Other, "new"), sweepIdle()]);
      expect(saved.version).toBe(2);
      expect((await versionRows(racing)).map((r) => [r.version, r.closed_at !== null])).toEqual([[1, true], [2, false]]);
    }, 60_000);

    it("the purge sweeper never purges the space of an archived project, a recently deleted project or a deleted team", async () => {
      const outcomes = await purgeUntil({ sweeper: purge, tenantIds: [T], mode: "spaces" });
      expect(outcomes).toEqual([]);
      expect(await prisma.kbSpace.count({ where: { id: { in: [space.p2, space.p3, space.p4] } } })).toBe(3);
    }, 60_000);

    it("both sweepers run under their advisory lock names (a held lock answers null, the work runs after release)", async () => {
      const spy = jest.spyOn(sweeperLock, "runExclusive");
      try {
        await sweepIdle();
        const roots = await purge.purgeNextRoot([], { tenantIds: [T4] });
        expect(roots === null || typeof roots === "object").toBe(true);
        const names = spy.mock.calls.map((c) => c[0]);
        expect(names).toContain(KB_SESSION_SWEEPER_LOCK);
        expect(names).toContain(KB_PURGE_SWEEPER_LOCK);
      } finally {
        spy.mockRestore();
      }
      // a connection holding the purge lock makes a second purge pick answer null (skipped), then it runs
      const holder = await holdLock(KB_PURGE_SWEEPER_LOCK);
      try {
        await expect(purge.purgeNextRoot([], { tenantIds: [T4] })).resolves.toBeNull();
      } finally {
        holder.release();
        await holder.done;
      }
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const out = await purge.purgeNextRoot([], { tenantIds: [T4] });
        if (out !== null) {
          expect(out.kind).toBe("idle");
          return;
        }
        await sleep(100);
      }
      throw new Error("the purge lock stayed held by another worker");
    }, 60_000);
  });

  // ---------------------------------------------------------------------------------------------
  // AC-39 / AC-47: the database rules
  // ---------------------------------------------------------------------------------------------
  describe("AC-39 / AC-47 database rules", () => {
    it("every kb_* table has row level security enabled and no privilege for anon / authenticated / PUBLIC functions", async () => {
      const pattern = "kb\\_%";
      const withoutRls = await prisma.$queryRaw<Array<{ relname: string }>>`
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE ${pattern} AND NOT c.relrowsecurity`;
      expect(withoutRls).toEqual([]);
      const tables = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE ${pattern}`;
      expect(tables[0].n).toBeGreaterThanOrEqual(12);
      const exposed = await prisma.$queryRaw<Array<{ rolname: string; relname: string }>>`
        SELECT r.rolname, c.relname FROM pg_roles r CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE r.rolname IN ('anon', 'authenticated') AND n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE ${pattern}
           AND has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')`;
      expect(exposed).toEqual([]);
      const functions = await prisma.$queryRaw<Array<{ proname: string }>>`
        SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname LIKE ${pattern} AND has_function_privilege('public', p.oid, 'EXECUTE')`;
      expect(functions).toEqual([]);
    });

    it("the guard triggers exist, the four truncate guards are TRUNCATE triggers (never fired: TRUNCATE is not allowed in the suites)", async () => {
      const rows = await prisma.$queryRaw<Array<{ tgname: string; tgtype: number }>>`
        SELECT tgname, tgtype::int AS tgtype FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE ${"kb\\_%"}`;
      const names = rows.map((r) => r.tgname);
      for (const expected of [
        "kb_pages_short_id_immutable", "kb_pages_space_immutable", "kb_page_versions_closed_frozen", "kb_page_versions_guard_delete",
        "kb_spaces_guard_update", "kb_spaces_guard_delete", "kb_spaces_check_inbox", "kb_pages_no_cycle", "kb_pages_release_refs",
        "kb_page_versions_no_truncate", "kb_pages_no_truncate", "kb_page_events_no_truncate", "kb_spaces_no_truncate",
      ]) {
        expect(names).toContain(expected);
      }
      for (const r of rows.filter((x) => x.tgname.endsWith("_no_truncate"))) expect(r.tgtype & 32).toBe(32);
    });

    it("a page keeps its short id and its space for life (the database refuses the update); short ids are unique over every row", async () => {
      const a = await mkPage();
      const b = await mkPage();
      const shortB = (await prisma.kbPage.findUniqueOrThrow({ where: { id: b } })).short_id;
      await rejected(prisma.$executeRaw`UPDATE kb_pages SET short_id = ${generateOther(shortB)} WHERE id = ${a}`, /short_id is immutable/);
      await rejected(prisma.$executeRaw`UPDATE kb_pages SET space_id = ${space.pe4} WHERE id = ${a}`, /space_id is immutable/);
      await expect(
        prisma.kbPage.create({
          data: { id: randomUUID(), tenant_id: T4, space_id: space.c4, position: nextPosition(), short_id: shortB, created_by: userId.t4Actor, updated_by: userId.t4Actor },
        }),
      ).rejects.toMatchObject({ code: "P2002" });
    });

    it("the CHECK constraints and the tenant composite keys refuse malformed rows", async () => {
      await rejected(
        prisma.$executeRaw`INSERT INTO kb_spaces (id, tenant_id, kind, project_id) VALUES (${randomUUID()}, ${T4}, 'company'::"KbSpaceKind", 'x')`,
        /kb_spaces_kind_shape_check/,
      );
      const pageId = await mkPage();
      await rejected(
        prisma.$executeRaw`INSERT INTO kb_pages (id, tenant_id, space_id, position, short_id, created_by, updated_by)
                           VALUES (${randomUUID()}, ${T4}, ${space.c4}, ${nextPosition()}, 'abc', 'u', 'u')`,
        /kb_pages_short_id_length_check/,
      );
      await rejected(
        prisma.$executeRaw`INSERT INTO kb_page_events (id, tenant_id, page_id, type, actor_id, source)
                           VALUES (${randomUUID()}, ${T4}, ${pageId}, 'Bad-Type', 'u', 'human'::"KbSource")`,
        /kb_page_events_type_check/,
      );
      await rejected(
        prisma.$executeRaw`INSERT INTO kb_page_versions (id, tenant_id, page_id, version, title, content_md, source, actor_id, started_at, closed_at)
                           VALUES (${randomUUID()}, ${T4}, ${pageId}, 7, 't', 'c', 'human'::"KbSource", 'u',
                                   TIMESTAMP '2026-01-01 10:00:00', TIMESTAMP '2026-01-01 09:00:00')`,
        /kb_page_versions_closed_after_start_check/,
      );
      // a page of another tenant can never sit in this tenant's space (composite foreign key)
      await expect(
        prisma.kbPage.create({
          data: {
            id: randomUUID(), tenant_id: T2, space_id: space.c4, position: nextPosition(), short_id: shortIdModule.generateShortId(),
            created_by: userId.t4Actor, updated_by: userId.t4Actor,
          },
        }),
      ).rejects.toMatchObject({ code: "P2003" });
    });

    it("partial unique indexes: one company and one personal per owner, one live page per sibling position (a trashed page frees it)", async () => {
      await expect(prisma.kbSpace.create({ data: { id: randomUUID(), tenant_id: T4, kind: "company" } })).rejects.toMatchObject({ code: "P2002" });
      await expect(
        prisma.kbSpace.create({ data: { id: randomUUID(), tenant_id: T4, kind: "personal", owner_user_id: userId.t4Other } }),
      ).rejects.toMatchObject({ code: "P2002" });
      const parent = await mkPage();
      const position = nextPosition();
      const first = await mkPage({ position });
      await expect(mkPage({ position })).rejects.toMatchObject({ code: "P2002" });
      await prisma.kbPage.update({ where: { id: first }, data: { deleted_at: new Date(), deleted_by: userId.t4Actor, delete_batch_id: randomUUID() } });
      await expect(mkPage({ position })).resolves.toBeDefined();
      const childPosition = nextPosition();
      await mkPage({ parent, position: childPosition });
      await expect(mkPage({ parent, position: childPosition })).rejects.toMatchObject({ code: "P2002" });
      // the same position under another parent (and at the root) is free
      await expect(mkPage({ position: childPosition })).resolves.toBeDefined();
    });

    it("the page tree refuses cycles of any length, and a parent of another space", async () => {
      const a = await mkPage();
      const b = await mkPage({ parent: a });
      const c = await mkPage({ parent: b });
      await rejected(prisma.$executeRaw`UPDATE kb_pages SET parent_id = ${c} WHERE id = ${a}`, /own ancestor/);
      await rejected(prisma.$executeRaw`UPDATE kb_pages SET parent_id = ${a} WHERE id = ${a}`, /ancestor|kb_pages_not_own_parent_check/);
      const foreign = await mkPage({ space: space.pe4 });
      await rejected(
        prisma.$executeRaw`UPDATE kb_pages SET parent_id = ${foreign} WHERE id = ${c}`,
        /foreign key constraint|kb_pages_parent_id_tenant_id_space_id_fkey/,
      );
    });

    it("a closed version row is frozen except a bounded redaction with a strictly newer redacted_at", async () => {
      const pageId = await mkPage();
      const v = await mkClosedVersion(pageId);
      await rejected(prisma.$executeRaw`UPDATE kb_page_versions SET last_save_at = now() WHERE id = ${v}`, /frozen/);
      await rejected(prisma.$executeRaw`UPDATE kb_page_versions SET title = 'x' WHERE id = ${v}`, /frozen/);
      await rejected(prisma.$executeRaw`UPDATE kb_page_versions SET actor_id = 'someone-else' WHERE id = ${v}`, /frozen/);
      await rejected(
        prisma.$executeRaw`UPDATE kb_page_versions SET title = 'x', redacted_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 day' WHERE id = ${v}`,
        /frozen/,
      );
      // a legitimate redaction
      await expect(
        prisma.$executeRaw`UPDATE kb_page_versions
                              SET title = 'Title [redacted]', content_md = 'Body with [redacted]', redacted_at = clock_timestamp() AT TIME ZONE 'UTC'
                            WHERE id = ${v}`,
      ).resolves.toBe(1);
      // not newer (equal, older) is refused; one millisecond newer is accepted
      await rejected(prisma.$executeRaw`UPDATE kb_page_versions SET title = 'x2', redacted_at = redacted_at WHERE id = ${v}`, /frozen/);
      await rejected(
        prisma.$executeRaw`UPDATE kb_page_versions SET title = 'x3', redacted_at = redacted_at - interval '1 second' WHERE id = ${v}`,
        /frozen/,
      );
      // growth beyond old * 2.5 + 64 code points is refused even with a newer stamp
      await rejected(
        prisma.$executeRaw`UPDATE kb_page_versions SET content_md = repeat('x', 500), redacted_at = redacted_at + interval '1 millisecond' WHERE id = ${v}`,
        /frozen/,
      );
      await expect(
        prisma.$executeRaw`UPDATE kb_page_versions SET title = 'Title [x]', redacted_at = redacted_at + interval '1 millisecond' WHERE id = ${v}`,
      ).resolves.toBe(1);
    });

    it("an open version row changes only title, content, last_save_at, closed_at and redacted_at (open to closed allowed)", async () => {
      const pageId = await mkPage();
      const v = await mkOpenVersion(pageId);
      await expect(prisma.$executeRaw`UPDATE kb_page_versions SET title = 'n', content_md = 'm', last_save_at = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = ${v}`).resolves.toBe(1);
      await rejected(prisma.$executeRaw`UPDATE kb_page_versions SET source = 'agent'::"KbSource" WHERE id = ${v}`, /identity columns/);
      await rejected(prisma.$executeRaw`UPDATE kb_page_versions SET actor_id = 'someone-else' WHERE id = ${v}`, /identity columns/);
      await rejected(
        prisma.$executeRaw`UPDATE kb_page_versions SET redacted_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 day' WHERE id = ${v}`,
        /future/,
      );
      await expect(prisma.$executeRaw`UPDATE kb_page_versions SET closed_at = last_save_at WHERE id = ${v}`).resolves.toBe(1);
    });

    it("version rows are deleted only by the cascade of their page or inside a kb.purge transaction", async () => {
      const kept = await mkPage();
      const keptVersion = await mkClosedVersion(kept);
      await rejected(prisma.$executeRaw`DELETE FROM kb_page_versions WHERE id = ${keptVersion}`, /removed only by the purge/);
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
        await tx.$executeRaw`DELETE FROM kb_page_versions WHERE id = ${keptVersion}`;
      });
      expect(await prisma.kbPageVersion.count({ where: { id: keptVersion } })).toBe(0);
      const flag = await prisma.$queryRaw<Array<{ v: string | null }>>`SELECT current_setting('kb.purge', true) AS v`;
      expect(flag[0]?.v ?? "").not.toBe("on");

      const doomed = await mkPage();
      await mkClosedVersion(doomed);
      await mkOpenVersion(doomed, 2);
      await prisma.$executeRaw`DELETE FROM kb_pages WHERE id = ${doomed}`;
      expect(await prisma.kbPageVersion.count({ where: { page_id: doomed } })).toBe(0);
    });

    it("spaces never change owner, kind or id, are un-orphaned only with the support flag, and the inbox must be a page of the same space", async () => {
      const personal = randomUUID();
      await prisma.kbSpace.create({ data: { id: personal, tenant_id: T4, kind: "personal", owner_user_id: randomUUID() } });
      await rejected(prisma.$executeRaw`UPDATE kb_spaces SET owner_user_id = 'someone-else' WHERE id = ${personal}`, /immutable/);
      await rejected(prisma.$executeRaw`UPDATE kb_spaces SET id = ${randomUUID()} WHERE id = ${personal}`, /immutable/);
      await prisma.$executeRaw`UPDATE kb_spaces SET orphaned_at = now() WHERE id = ${personal}`;
      await rejected(prisma.$executeRaw`UPDATE kb_spaces SET orphaned_at = NULL WHERE id = ${personal}`, /support runbook/);
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('kb.support_unorphan', 'on', true)`;
        await tx.$executeRaw`UPDATE kb_spaces SET orphaned_at = NULL WHERE id = ${personal}`;
      });
      expect((await prisma.kbSpace.findUniqueOrThrow({ where: { id: personal } })).orphaned_at).toBeNull();

      const inCompany = await mkPage();
      await rejected(prisma.$executeRaw`UPDATE kb_spaces SET inbox_page_id = ${inCompany} WHERE id = ${space.pe4}`, /same tenant and space/);
      await rejected(prisma.$executeRaw`UPDATE kb_spaces SET inbox_page_id = ${inCompany} WHERE id = ${space.c4}`, /kb_spaces_inbox_personal_check/);
      await rejected(prisma.$executeRaw`DELETE FROM kb_spaces WHERE id = ${personal}`, /kb\.purge|purge runbook/);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // AC-46: short ids
  // ---------------------------------------------------------------------------------------------
  describe("AC-46 short ids", () => {
    it("the short id is generated by the server: a client supplied value is ignored", async () => {
      const created = await pagesService.create(
        t4Principal(),
        sourceOf(T4, userId.t4Actor),
        { space: space.c4, title: "client id", short_id: "AAAAAAAAAA" } as never,
      );
      expect(created.short_id).not.toBe("AAAAAAAAAA");
      expect(shortIdModule.isValidShortId(created.short_id)).toBe(true);
      expect((await prisma.kbPage.findUniqueOrThrow({ where: { id: created.id } })).short_id).toBe(created.short_id);
    });

    it("a collision with an existing id (trashed pages included) is retried with a new id; five collisions fail without a trace", async () => {
      const held = await pagesService.create(t4Principal(), sourceOf(T4, userId.t4Actor), { space: space.c4, title: "held" } as never);
      await prisma.kbPage.update({ where: { id: held.id }, data: { deleted_at: new Date(), deleted_by: userId.t4Actor, delete_batch_id: randomUUID() } });
      const generate = jest.spyOn(shortIdModule, "generateShortId");
      try {
        generate.mockReturnValueOnce(held.short_id).mockReturnValueOnce(held.short_id);
        const retried = await pagesService.create(t4Principal(), sourceOf(T4, userId.t4Actor), { space: space.c4, title: "retried" } as never);
        expect(generate).toHaveBeenCalledTimes(3);
        expect(retried.short_id).not.toBe(held.short_id);

        generate.mockClear();
        generate.mockReturnValue(held.short_id);
        await expect(
          pagesService.create(t4Principal(), sourceOf(T4, userId.t4Actor), { space: space.c4, title: "exhausted" } as never),
        ).rejects.toMatchObject({ status: 500 });
        expect(generate).toHaveBeenCalledTimes(5);
      } finally {
        generate.mockRestore();
      }
      expect(await prisma.kbPage.count({ where: { tenant_id: T4, title: "exhausted" } })).toBe(0);
    }, 60_000);
  });

  // ---------------------------------------------------------------------------------------------
  // AC-56: dirty flag in the same transaction
  // ---------------------------------------------------------------------------------------------
  describe("AC-56 dirty flag", () => {
    it("closing a session by another actor marks dirty in the same transaction: a rolled back write leaves it unset", async () => {
      const id = (await pagesService.create(t4Principal(), sourceOf(T4, userId.t4Actor), { space: space.c4, title: "tx", content_md: "a" } as never)).id;
      await clearDirty(id);
      await expect(
        prisma.$transaction(async (tx) => {
          await versions.applySave(tx, { tenantId: T4, pageId: id, source: sourceOf(T4, userId.t4Other), title: "T", contentMd: "b" });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await dirtyOf(id)).get(id)).toBe(false);
      expect(await versionRows(id)).toHaveLength(1);
      await saveAs(T4, id, userId.t4Other, "b");
      expect((await dirtyOf(id)).get(id)).toBe(true);
    });

    it("an owner close of a session, a restore and a trash restore each mark the page dirty; a close without an open row does not", async () => {
      const principal = t4Principal();
      const id = (await pagesService.create(principal, sourceOf(T4, userId.t4Actor), { space: space.c4, title: "own", content_md: "v1" } as never)).id;
      await clearDirty(id);
      const closed = await versions.closeOwnSession({ tenantId: T4, userId: userId.t4Actor }, async () => principal, sourceOf(T4, userId.t4Actor), id);
      expect(closed).toMatchObject({ closed: true });
      expect((await dirtyOf(id)).get(id)).toBe(true);

      await clearDirty(id);
      const none = await versions.closeOwnSession({ tenantId: T4, userId: userId.t4Actor }, async () => principal, sourceOf(T4, userId.t4Actor), id);
      expect(none).toMatchObject({ closed: false });
      expect((await dirtyOf(id)).get(id)).toBe(false);

      await saveAs(T4, id, userId.t4Other, "v2"); // version 2 (closes nothing: the row was closed above)
      await clearDirty(id);
      const restored = await versions.restoreVersion(principal, sourceOf(T4, userId.t4Actor), id, "1");
      expect(restored).toMatchObject({ created: true, restored_from: 1 });
      expect((await dirtyOf(id)).get(id)).toBe(true);

      const parent = await pagesService.create(principal, sourceOf(T4, userId.t4Actor), { space: space.c4, title: "trash parent" } as never);
      const child = await pagesService.create(principal, sourceOf(T4, userId.t4Actor), { space: space.c4, title: "trash child", parent: parent.id } as never);
      await trash.delete(principal, sourceOf(T4, userId.t4Actor), parent.id);
      await clearDirty(parent.id, child.id);
      await trash.restore(principal, sourceOf(T4, userId.t4Actor), parent.id);
      const dirty = await dirtyOf(parent.id, child.id);
      expect(dirty.get(parent.id)).toBe(true);
      expect(dirty.get(child.id)).toBe(true);
    }, 60_000);

    it("a move marks the whole moved subtree (live pages only); a reorder under the same parent marks only the page", async () => {
      const principal = t4Principal();
      const create = (over: Record<string, unknown>) =>
        pagesService.create(principal, sourceOf(T4, userId.t4Actor), { space: space.c4, title: "m", ...over } as never);
      const root = await create({ title: "root" });
      const child = await create({ title: "child", parent: root.id });
      const grandchild = await create({ title: "grandchild", parent: child.id });
      const trashedChild = await mkPage({ parent: root.id, deleted: true });
      const target = await create({ title: "target" });
      const sibling = await create({ title: "sibling" });
      const all = [root.id, child.id, grandchild.id, trashedChild, target.id, sibling.id];

      await clearDirty(...all);
      await moves.move(principal, sourceOf(T4, userId.t4Actor), root.id, { parent: target.id } as never);
      let dirty = await dirtyOf(...all);
      expect([root.id, child.id, grandchild.id].map((i) => dirty.get(i))).toEqual([true, true, true]);
      expect([trashedChild, target.id, sibling.id].map((i) => dirty.get(i))).toEqual([false, false, false]);

      await clearDirty(...all);
      await moves.move(principal, sourceOf(T4, userId.t4Actor), sibling.id, { parent: null, before: target.id } as never);
      dirty = await dirtyOf(...all);
      expect(dirty.get(sibling.id)).toBe(true);
      expect([root.id, child.id, grandchild.id, target.id].map((i) => dirty.get(i))).toEqual([false, false, false, false]);
    }, 60_000);

    it("a project rename marks the live pages of its space set-based (committed) and leaves them unset on rollback", async () => {
      const inSpace = await mkPage({ tenant: T, space: space.p1 });
      const second = await mkPage({ tenant: T, space: space.p1 });
      const trashedInSpace = await mkPage({ tenant: T, space: space.p1, deleted: true });
      const otherProject = await mkPage({ tenant: T, space: space.p6 });
      const otherTenantPage = await mkPage({ tenant: T4, space: space.c4 });
      const all = [inSpace, second, trashedInSpace, otherProject, otherTenantPage];
      await clearDirty(...all);
      const updatedBefore = (await prisma.kbPage.findUniqueOrThrow({ where: { id: inSpace } })).updated_at.getTime();
      await expect(
        prisma.$transaction(async (tx) => {
          await markProjectSpaceReindex(tx, { tenantId: T, projectId: project.p1 });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect([...(await dirtyOf(...all)).values()]).toEqual([false, false, false, false, false]);

      const marked = await prisma.$transaction((tx) => markProjectSpaceReindex(tx, { tenantId: T, projectId: project.p1 }));
      expect(marked).toBe(2);
      const dirty = await dirtyOf(...all);
      expect(all.map((i) => dirty.get(i))).toEqual([true, true, false, false, false]);
      expect((await prisma.kbPage.findUniqueOrThrow({ where: { id: inSpace } })).updated_at.getTime()).toBe(updatedBefore);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // AC-57: SQL parity of the policy
  // ---------------------------------------------------------------------------------------------
  describe("AC-57 policy parity", () => {
    const allSpaceIds = () => [
      ...Object.values(space).filter((id) => ![space.c4, space.pj4, space.pe4].includes(id)),
      ...(Object.values(personalOf) as string[]),
    ];
    const principalDefs: Array<{ key: string; principal: () => KbPrincipal; expected: () => string[] }> = [
      {
        key: "tenant admin (docs manage + projects manage)",
        principal: () => ({ userId: userId.admin, tenantId: T, teamIds: [], permissions: new Set(["documentation_items:manage", "projects:manage"]), active: true }),
        expected: () => [space.company, space.p1, space.p2, space.p6, personalOf.admin!],
      },
      {
        key: "doc manager (team member)",
        principal: () => ({ userId: userId.docManager, tenantId: T, teamIds: [team1], permissions: new Set(["documentation_items:manage"]), active: true }),
        expected: () => [space.company, space.p1, space.p2, personalOf.docManager!],
      },
      {
        key: "member (docs select)",
        principal: () => ({ userId: userId.member, tenantId: T, teamIds: [team1], permissions: new Set(["documentation_items:select", "projects:select"]), active: true }),
        expected: () => [space.company, space.p1, space.p2, personalOf.member!],
      },
      {
        key: "editor (docs write, projects update)",
        principal: () => ({
          userId: userId.editor, tenantId: T, teamIds: [team1],
          permissions: new Set(["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:select", "projects:update"]),
          active: true,
        }),
        expected: () => [space.company, space.p1, space.p2, personalOf.editor!],
      },
      {
        key: "non member holding projects:update",
        principal: () => ({
          userId: userId.nonMemberEditor, tenantId: T, teamIds: [],
          permissions: new Set(["documentation_items:select", "projects:select", "projects:update", "projects:delete"]),
          active: true,
        }),
        expected: () => [space.company, personalOf.nonMemberEditor!],
      },
      {
        key: "no documentation select",
        principal: () => ({ userId: userId.noSelect, tenantId: T, teamIds: [team1], permissions: new Set(["projects:select"]), active: true }),
        expected: () => [personalOf.noSelect!],
      },
      {
        key: "projects:manage without documentation permission",
        principal: () => ({ userId: userId.projectsManager, tenantId: T, teamIds: [], permissions: new Set(["projects:manage"]), active: true }),
        expected: () => [personalOf.projectsManager!],
      },
      {
        key: "docs select + projects:manage (no membership)",
        principal: () => ({ userId: userId.docsAndManager, tenantId: T, teamIds: [], permissions: new Set(["documentation_items:select", "projects:manage"]), active: true }),
        expected: () => [space.company, space.p1, space.p2, space.p6, personalOf.docsAndManager!],
      },
      {
        key: "owner of an ORPHANED personal space",
        principal: () => ({ userId: userId.orphanOwner, tenantId: T, teamIds: [], permissions: new Set(), active: true }),
        expected: () => [],
      },
      {
        key: "owner of a soft-deleted personal space",
        principal: () => ({ userId: userId.deletedOwner, tenantId: T, teamIds: [], permissions: new Set(), active: true }),
        expected: () => [],
      },
      {
        key: "admin of another tenant",
        principal: () => ({ userId: userId.otherTenantAdmin, tenantId: T2, teamIds: [teamT2], permissions: new Set(["documentation_items:manage", "projects:manage"]), active: true }),
        expected: () => [space.t2Company, space.t2Project],
      },
      {
        key: "inactive principal with every permission",
        principal: () => ({ userId: userId.admin, tenantId: T, teamIds: [team1], permissions: new Set(["documentation_items:manage", "projects:manage"]), active: false }),
        expected: () => [],
      },
    ];

    it("readableSpaceIds equals the set of rows where the pure canRead is true, for every principal over every descriptor row", async () => {
      const ids = allSpaceIds();
      const descriptors = new Map<string, KbSpaceDescriptor>();
      for (const id of ids) descriptors.set(id, await descriptorOf(id));
      for (const def of principalDefs) {
        const principal = def.principal();
        const viaPolicy = ids.filter((id) => canRead(principal, descriptors.get(id)!)).sort();
        const viaSql = (await readableSpaceIds(prisma, principal)).filter((id) => ids.includes(id)).sort();
        expect({ who: def.key, ids: viaSql }).toEqual({ who: def.key, ids: viaPolicy });
        expect({ who: def.key, ids: viaSql }).toEqual({ who: def.key, ids: [...def.expected()].sort() });
      }
    }, 120_000);

    it("the tenant clause excludes a row of another tenant that points at this tenant's project, and the reverse", async () => {
      // mismatchT is a tenant T row of a T2 project (the project join is tenant scoped: no project at all);
      // mismatchT2 is a T2 row of a T project. Nobody reads either, whatever the permissions.
      const everyone = principalDefs.filter((d) => d.key !== "inactive principal with every permission");
      for (const def of everyone) {
        const readable = await readableSpaceIds(prisma, def.principal());
        expect(readable).not.toContain(space.mismatchT);
        expect(readable).not.toContain(space.mismatchT2);
      }
      const admin: KbPrincipal = { userId: userId.admin, tenantId: T, teamIds: [], permissions: new Set(["documentation_items:manage", "projects:manage"]), active: true };
      const asT2: KbPrincipal = { ...admin, tenantId: T2, userId: userId.otherTenantAdmin, teamIds: [teamT2] };
      expect(await readableSpaceIds(prisma, asT2)).not.toContain(space.p1);
      expect(await readableSpaceIds(prisma, admin)).not.toContain(space.t2Company);
    });

    it("the membership predicate reads the real tenant_users.status and users.status: only an active member of an active user is active", async () => {
      const load = (who: UserName, tenantId = T) =>
        principalService.fromRequest({ user: { userId: userId[who], tenantId, teamIds: [team1] } });
      expect(await load("member")).toMatchObject({ active: true });
      for (const who of ["suspended", "pending", "tenantSuspended", "outsider"] as const) {
        const principal = await load(who);
        expect({ who, active: principal.active }).toEqual({ who, active: false });
        expect(principal.permissions.size).toBe(0);
        expect(await readableSpaceIds(prisma, principal)).toEqual([]);
      }
      // the same user is active in the tenant where it is a member
      expect(await load("otherTenantAdmin", T2)).toMatchObject({ active: true });
      expect(await load("otherTenantAdmin", T)).toMatchObject({ active: false });
    });

    it("a departed member's personal space stays KB_NOT_FOUND after reactivation, also with the same user id and e-mail", async () => {
      const who = userId.reactivated;
      const principal: KbPrincipal = { userId: who, tenantId: T3, teamIds: [], permissions: new Set(), active: true };
      const personal = await ensurePersonalSpace(prisma, { tenantId: T3, ownerUserId: who });
      expect(personal).not.toBeNull();
      const pageInPersonal = await pagesService.create(principal, sourceOf(T3, who), { space: "~me", title: "kept note", content_md: "x" } as never);
      // departure: removed from the tenant, then the orphaning transaction
      await prisma.tenantUser.deleteMany({ where: { tenant_id: T3, user_id: who } });
      await prisma.$transaction((tx) => orphanPersonalSpacesInTx(tx, { tenantId: T3, userId: who }));
      // reactivated: a NEW membership row with the same user id and e-mail
      await prisma.tenantUser.create({ data: { tenant_id: T3, user_id: who, email: emailOf("reactivated"), name: "reactivated", status: "active" } });
      const loaded = await principalService.fromRequest({ user: { userId: who, tenantId: T3, teamIds: [] } });
      expect(loaded.active).toBe(true);
      expect(await readableSpaceIds(prisma, loaded)).not.toContain(personal!.id);
      await expect(pagesService.tree(loaded, "~me")).rejects.toMatchObject({ status: 404 });
      await expect(pagesService.create(loaded, sourceOf(T3, who), { space: "~me", title: "again" } as never)).rejects.toMatchObject({ status: 404 });
      await expect(pagesService.get(loaded, pageInPersonal.id)).rejects.toMatchObject({ status: 404 });
      // the content is kept untouched, and the ensure neither recreates nor reopens the space
      expect(await prisma.kbPage.count({ where: { id: pageInPersonal.id } })).toBe(1);
      const ref = await ensurePersonalSpace(prisma, { tenantId: T3, ownerUserId: who });
      expect(ref).toMatchObject({ id: personal!.id });
      expect(ref!.orphanedAt).not.toBeNull();
      expect(await prisma.kbSpace.count({ where: { tenant_id: T3, kind: "personal", owner_user_id: who } })).toBe(1);
    }, 60_000);
  });

  // ---------------------------------------------------------------------------------------------
  // concurrency not covered elsewhere
  // ---------------------------------------------------------------------------------------------
  describe("concurrency", () => {
    it("1,000 inserts at one gap, 4 callers at a time, stay unique, between their neighbours and within the key cap", async () => {
      const principal = t4Principal();
      const first = await pagesService.create(principal, sourceOf(T4, userId.t4Actor), { space: space.c4, title: "gap first" } as never);
      const last = await pagesService.create(principal, sourceOf(T4, userId.t4Actor), { space: space.c4, title: "gap last" } as never);
      const total = 1000;
      let next = 0;
      // A lock timeout under contention answers 429 (space_write_contention / concurrent_writes): bounded retry,
      // the uniqueness and order assertions below stay strict.
      const createRetrying = async (caller: string, n: number) => {
        for (let attempt = 1; ; attempt += 1) {
          try {
            return await pagesService.create(
              { ...principal, userId: caller },
              sourceOf(T4, caller),
              { space: space.c4, title: `g${n}`, after: first.id } as never,
            );
          } catch (error) {
            const status = (error as { getStatus?: () => number }).getStatus?.();
            if (status !== 429 || attempt >= 10) throw error;
            await sleep(250 * attempt);
          }
        }
      };
      const worker = async () => {
        const caller = randomUUID();
        while (next < total) {
          const n = next++;
          await createRetrying(caller, n);
        }
      };
      await Promise.all(range(4).map(worker));
      const rows = await prisma.kbPage.findMany({
        where: { tenant_id: T4, space_id: space.c4, parent_id: null, deleted_at: null },
        select: { id: true, position: true, title: true },
      });
      const inserted = rows.filter((r) => /^g\d+$/.test(r.title));
      expect(inserted).toHaveLength(total);
      expect(new Set(rows.map((r) => r.position)).size).toBe(rows.length);
      expect(rows.every((r) => r.position.length <= 64)).toBe(true);
      const sorted = [...rows].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
      const indexOf = (id: string) => sorted.findIndex((r) => r.id === id);
      expect(indexOf(first.id)).toBeLessThan(indexOf(last.id));
      for (const r of inserted) {
        const at = indexOf(r.id);
        expect(at).toBeGreaterThan(indexOf(first.id));
        expect(at).toBeLessThan(indexOf(last.id));
      }
    }, 600_000);
  });
});

/** A different valid-looking short id (the update must be refused by the trigger, not by the length check). */
function generateOther(shortId: string): string {
  return shortId.slice(0, 9) + (shortId.endsWith("Z") ? "Y" : "Z");
}
