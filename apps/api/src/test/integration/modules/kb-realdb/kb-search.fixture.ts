import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry, markPageDirty } from "../../../../modules/kb/pages/save-hooks.js";
import { canRead } from "../../../../modules/kb/policy/kb-policy.js";
import type { KbPrincipal, KbSpaceDescriptor } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbSearchService } from "../../../../modules/kb/search/search.service.js";
import { orphanPersonalSpacesInTx } from "../../../../modules/kb/spaces/kb-space-orphaning.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { KbTrashedGuardHook } from "../../../../modules/kb/trash/trashed-guard.hook.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService, runWithSessionRetry } from "../../../../modules/kb/versions/kb-versions.service.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { fixturePosition, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

// The same loopback `*_oauth_test` database guard the harness uses (scripts/oauth-v2/fixtures.cjs).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { testDatabaseUrl } = require("../../../../../scripts/oauth-v2/fixtures.cjs") as { testDatabaseUrl(): string };

/**
 * The ALY-43 ACL fixture of the kb real-database search suites (ALY-43.10), extracted verbatim from
 * kb-search.spec.ts (ALY-48.4, contract C10: a pure move, no behavior change) so kb-vector.spec.ts can
 * reuse it. Every call builds a fresh set of random tenants, users, teams, projects and spaces;
 * `setup()` is the suite's `beforeAll` body (services, rows, post-creation states) and `teardown()`
 * its `afterAll` body (DELETE only, `kb.purge` set transaction locally for the spaces). The caller
 * registers both hooks inside its `describeKbDb` block. Pages are added by `mkPage` (through the
 * real KbPagesService, then marked dirty); the full-text `search` service has embeddings disabled.
 */

export type UserKey =
  | "admin" | "memberA" | "editorB" | "outsider" | "orphanOwner" | "t2admin"
  | "noSelect" | "projectsOnly" | "inactive" | "zeroPerm" | "t2foreign";

export interface Fix {
  key: string;
  id: string;
  tenantId: string;
  spaceId: string;
  token: string;
  trashed: boolean;
}

export function createKbSearchFixture() {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let pagesService: KbPagesService;
  let versions: KbVersionsService;
  let trash: KbTrashService;
  let chunksRepository: KbChunksRepository;
  let reindex: ReindexService;
  let searchRepository: KbSearchRepository;
  let search: KbSearchService;
  let resolver: KbPageResolver;

  const run = randomUUID().replace(/-/g, "").slice(0, 6);
  const COMMON = `kball${run}`;
  const T = randomUUID(); // the ACL fixture
  const T2 = randomUUID(); // another tenant (leak checks)
  const TG = randomUUID(); // probes and reindex behavior (its own company space)
  const FAIR = Array.from({ length: 5 }, () => randomUUID()); // fairness tenants (raw pages)
  const tenants = [T, T2, TG, ...FAIR];

  const U = {
    owner: randomUUID(),
    admin: randomUUID(),
    memberA: randomUUID(),
    editorB: randomUUID(),
    outsider: randomUUID(),
    orphanOwner: randomUUID(),
    t2admin: randomUUID(),
    noSelect: randomUUID(), // team member WITHOUT documentation_items select
    projectsOnly: randomUUID(), // projects:manage WITHOUT any documentation_items permission
    inactive: randomUUID(), // admin permissions, inactive membership
    zeroPerm: randomUUID(), // no permission at all, owns a personal space (D-07)
    t2foreign: randomUUID(), // tenant T2 principal whose teamIds hold the id of a team of T
    tgAdmin: randomUUID(),
    g1: randomUUID(),
    g2: randomUUID(),
  };
  const team = { a: randomUUID(), b: randomUUID(), dead: randomUUID(), t2: randomUUID() };
  const project = {
    p1: randomUUID(),
    p2: randomUUID(),
    p3: randomUUID(),
    p4: randomUUID(),
    p5: randomUUID(), // deleted AFTER indexing
    p6: randomUUID(), // its team is deleted AFTER indexing
    t2: randomUUID(),
    t2k: randomUUID(), // tenant T2, the SAME key as P1 of tenant T
  };
  const projectKey = { p1: `PA${run}`, p2: `PB${run}`, p3: `PC${run}`, p4: `PD${run}`, p5: `PF${run}`, p6: `PG${run}`, t2: `PE${run}` };
  const space = {
    company: randomUUID(),
    p1: randomUUID(),
    p2: randomUUID(), // project archived after the pages are created
    p3: randomUUID(),
    p4: randomUUID(), // space soft-deleted after the page is created
    p5: randomUUID(),
    p6: randomUUID(),
    personalA: randomUUID(),
    personalO: randomUUID(), // orphaned after the page is created
    personalZ: randomUUID(), // owner without any permission
    t2Company: randomUUID(),
    t2Project: randomUUID(),
    t2k: randomUUID(),
    tg: randomUUID(),
  };
  const fairSpace = FAIR.map(() => randomUUID());

  const USERS: UserKey[] = [
    "admin", "memberA", "editorB", "outsider", "orphanOwner", "t2admin", "noSelect", "projectsOnly", "inactive", "zeroPerm", "t2foreign",
  ];
  const principals: Record<UserKey, KbPrincipal> = {
    admin: { userId: U.admin, tenantId: T, teamIds: [], permissions: new Set(["documentation_items:manage", "projects:manage"]), active: true },
    // member of team A without any edit right: reads company, P1 and P2
    memberA: { userId: U.memberA, tenantId: T, teamIds: [team.a], permissions: new Set(["documentation_items:select"]), active: true },
    // member of team B with edit rights: reads company and P3
    editorB: {
      userId: U.editorB,
      tenantId: T,
      teamIds: [team.b],
      permissions: new Set(["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:update"]),
      active: true,
    },
    // no team: reads the company space only
    outsider: { userId: U.outsider, tenantId: T, teamIds: [], permissions: new Set(["documentation_items:select"]), active: true },
    orphanOwner: { userId: U.orphanOwner, tenantId: T, teamIds: [], permissions: new Set(["documentation_items:select"]), active: true },
    t2admin: { userId: U.t2admin, tenantId: T2, teamIds: [], permissions: new Set(["documentation_items:manage", "projects:manage"]), active: true },
    // each rule of readableSpacesWhere is the deciding one for at least one of these
    noSelect: { userId: U.noSelect, tenantId: T, teamIds: [team.a], permissions: new Set<string>(), active: true },
    projectsOnly: { userId: U.projectsOnly, tenantId: T, teamIds: [], permissions: new Set(["projects:manage"]), active: true },
    inactive: { userId: U.inactive, tenantId: T, teamIds: [team.a], permissions: new Set(["documentation_items:manage", "projects:manage"]), active: false },
    zeroPerm: { userId: U.zeroPerm, tenantId: T, teamIds: [], permissions: new Set<string>(), active: true },
    // a team id of ANOTHER tenant in teamIds must open nothing
    t2foreign: { userId: U.t2foreign, tenantId: T2, teamIds: [team.a], permissions: new Set(["documentation_items:select"]), active: true },
  };
  const tgAdmin: KbPrincipal = {
    userId: U.tgAdmin,
    tenantId: TG,
    teamIds: [],
    permissions: new Set(["documentation_items:manage", "projects:manage"]),
    active: true,
  };
  /** The key a hit of each fixture space must carry (A4). */
  const spaceKeyOfFixture = (spaceId: string): string => {
    const byProjectSpace: Record<string, string> = {
      [space.p1]: projectKey.p1,
      [space.p2]: projectKey.p2,
      [space.p3]: projectKey.p3,
      [space.p4]: projectKey.p4,
      [space.p5]: projectKey.p5,
      [space.p6]: projectKey.p6,
      [space.t2Project]: projectKey.t2,
      [space.t2k]: projectKey.p1,
    };
    if (spaceId === space.company || spaceId === space.t2Company) return "_company";
    if (([space.personalA, space.personalO, space.personalZ] as string[]).includes(spaceId)) return "~me";
    return byProjectSpace[spaceId];
  };

  const fix: Record<string, Fix> = {};
  const tenantPages = (tenantId: string): Fix[] => Object.values(fix).filter((f) => f.tenantId === tenantId);
  const allPages = (): Fix[] => Object.values(fix);

  const sourceOf = (tenantId: string, who: string) => buildSourceContext({ user: { userId: who, tenantId, teamIds: [] } });
  /** The agent channel (ALY-54.17): the same user through the MCP delegation, as `req.user` carries it. */
  const agentSourceOf = (tenantId: string, who: string, clientId = "claude-code") =>
    buildSourceContext({ user: { userId: who, tenantId, teamIds: [], isMcpDelegation: true, clientId } });
  let positionCounter = 0;
  const nextPosition = () => fixturePosition(`s${String(++positionCounter).padStart(8, "0")}`);

  // ---------------------------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------------------------
  async function mkPage(
    key: string,
    tenantId: string,
    as: KbPrincipal,
    spaceId: string,
    over: { parent?: string; content?: string; title?: string } = {},
  ): Promise<Fix> {
    const token = `tk${key}${run}`;
    const created = await pagesService.create(as, sourceOf(tenantId, as.userId), {
      space: spaceId,
      title: over.title ?? `Page ${key}`,
      content_md: over.content ?? `${COMMON} ${token} body text`,
      ...(over.parent ? { parent: over.parent } : {}),
    } as never);
    // KbPagesService.create leaves index_dirty_at NULL while the editing session is open; the core marks the
    // page only when the session closes (session sweeper, another actor's save). Marking here, through the
    // same core helper (markPageDirty), is that close: every page of this file is dirty before its first reindex.
    await markDirty(tenantId, created.id);
    const fixture: Fix = { key, id: created.id, tenantId, spaceId, token, trashed: false };
    fix[key] = fixture;
    return fixture;
  }

  /** Same shape as kb-core.spec: plain reads, tenant scoped joins done here, independent of the SQL under test. */
  async function descriptorOf(spaceId: string): Promise<KbSpaceDescriptor> {
    const s = await prisma.kbSpace.findUniqueOrThrow({ where: { id: spaceId } });
    const proj = s.project_id ? await prisma.project.findFirst({ where: { id: s.project_id, tenant_id: s.tenant_id } }) : null;
    const owningTeam = proj ? await prisma.team.findFirst({ where: { id: proj.team_id, tenant_id: proj.tenant_id } }) : null;
    const isProject = s.kind === "project";
    return {
      kind: s.kind,
      tenantId: s.tenant_id,
      projectId: s.project_id,
      projectTeamId: proj?.team_id ?? null,
      projectArchived: proj?.status === "archived",
      projectDeleted: isProject ? !proj || proj.deleted_at !== null : false,
      teamDeleted: isProject ? !owningTeam || owningTeam.deleted_at !== null : false,
      ownerUserId: s.owner_user_id,
      orphanedAt: s.orphaned_at,
      deletedAt: s.deleted_at,
    };
  }

  const fixtureSpaceIds = (): string[] => [
    space.company, space.p1, space.p2, space.p3, space.p4, space.p5, space.p6, space.personalA, space.personalO, space.personalZ,
    space.t2Company, space.t2Project, space.t2k,
  ];
  async function descriptors(): Promise<Map<string, KbSpaceDescriptor>> {
    const map = new Map<string, KbSpaceDescriptor>();
    for (const id of fixtureSpaceIds()) map.set(id, await descriptorOf(id));
    return map;
  }

  /** The expectation of the pure policy: a live page of a readable space, personal ones only with the opt-in. */
  const visible = (d: Map<string, KbSpaceDescriptor>, user: UserKey, f: Fix, optIn: boolean): boolean => {
    const descriptor = d.get(f.spaceId)!;
    if (f.trashed || !canRead(principals[user], descriptor)) return false;
    return descriptor.kind !== "personal" || optIn;
  };

  const chunkCount = async (pageId: string): Promise<number> =>
    (await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM kb_chunks WHERE page_id = ${pageId}`)[0].n;
  const chunkRows = (pageId: string) =>
    prisma.$queryRaw<Array<{ id: string; ordinal: number; heading: string | null; xmin: string }>>`
      SELECT id, ordinal, heading_path[1] AS heading, xmin::text AS xmin
        FROM kb_chunks WHERE page_id = ${pageId} ORDER BY ordinal`;
  const dirtyText = async (pageId: string): Promise<string | null> =>
    (await prisma.$queryRaw<Array<{ d: string | null }>>`SELECT index_dirty_at::text AS d FROM kb_pages WHERE id = ${pageId}`)[0].d;
  const markDirty = (tenantId: string, ...pageIds: string[]) => prisma.$transaction((tx) => markPageDirty(tx, { tenantId, pageIds }));

  let editToggle = 0;
  /** A content change through the core (alternating actors so the open session closes), then an explicit mark. */
  async function edit(tenantId: string, pageId: string, title: string, contentMd: string): Promise<void> {
    const actor = editToggle++ % 2 === 0 ? U.g1 : U.g2;
    await runWithSessionRetry(() =>
      pagesRepository.transaction((tx) => versions.applySave(tx, { tenantId, pageId, source: sourceOf(tenantId, actor), title, contentMd })),
    );
    await markDirty(tenantId, pageId);
  }
  const section = (name: string, body: string) => `# ${name}\n\n${body}\n\n`;

  /** The suite's beforeAll body: services, then the fixture rows and the states the policy and the SQL must honor. */
  async function setup(): Promise<void> {
    testDatabaseUrl(); // loopback `*_oauth_test` guard, before anything is written
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    pagesRepository = new KbPagesRepository(prisma);
    resolver = new KbPageResolver(pagesRepository);
    const hooks = new KbSaveHookRegistry();
    hooks.register(new KbTrashedGuardHook());
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    pagesService = new KbPagesService(pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    versions = new KbVersionsService(
      new KbVersionsRepository(prisma), pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig(),
    );
    trash = new KbTrashService(pagesRepository, new KbTrashRepository(prisma), resolver, hooks, relaxedRateLimiter(), relaxedLimitsConfig());
    chunksRepository = new KbChunksRepository();
    reindex = new ReindexService(prisma, chunksRepository);
    searchRepository = new KbSearchRepository(prisma);
    // Embeddings disabled (no version, global flag off): full text only, zero port calls.
    search = new KbSearchService(resolver, pagesRepository, searchRepository, relaxedRateLimiter(), {} as never, { version: () => null, embeddingsActive: () => false } as never, {} as never, {} as never);

    // Shared plan row: two suites using this fixture can race on the upsert; a concurrent create (P2002) is re-read.
    const planName = "kb-search-db-test-plan";
    const plan = await prisma.plan
      .upsert({ where: { name: planName }, update: {}, create: { name: planName, type: "free" } })
      .catch(async (error: unknown) => {
        if ((error as { code?: unknown } | null)?.code !== "P2002") throw error;
        return prisma.plan.findUniqueOrThrow({ where: { name: planName } });
      });
    await prisma.user.create({ data: { id: U.owner, email: `kbsearch-owner-${run}@example.invalid`, name: "owner", type: "enterprise" } });
    for (const [id, label] of [[T, "T"], [T2, "T2"], [TG, "TG"]] as const) {
      await prisma.tenant.create({ data: { id, user_id: U.owner, name: `kb search ${label} ${run}`, type: "enterprise", plan_id: plan.id } });
    }
    const mkTeam = (id: string, tenantId: string, letter: string) =>
      prisma.team.create({ data: { id, tenant_id: tenantId, name: `kbsearch ${letter} ${run}`, prefix: `${letter}${run.slice(0, 5)}` } });
    await mkTeam(team.a, T, "A");
    await mkTeam(team.b, T, "B");
    await mkTeam(team.dead, T, "D"); // deleted after its project page is indexed
    await mkTeam(team.t2, T2, "C");
    const mkProject = (id: string, tenantId: string, teamId: string, key: string) =>
      prisma.project.create({ data: { id, tenant_id: tenantId, team_id: teamId, name: `kbsearch ${key}`, key, created_by: U.owner } as never });
    await mkProject(project.p1, T, team.a, projectKey.p1);
    await mkProject(project.p2, T, team.a, projectKey.p2);
    await mkProject(project.p3, T, team.b, projectKey.p3);
    await mkProject(project.p4, T, team.a, projectKey.p4);
    await mkProject(project.p5, T, team.a, projectKey.p5);
    await mkProject(project.p6, T, team.dead, projectKey.p6);
    await mkProject(project.t2, T2, team.t2, projectKey.t2);
    // (tenant_id, key) is the unique pair: the same key in another tenant is legal and must stay isolated
    await mkProject(project.t2k, T2, team.t2, projectKey.p1);

    const mkSpace = (id: string, tenantId: string, over: Record<string, unknown>) =>
      prisma.kbSpace.create({ data: { id, tenant_id: tenantId, ...over } as never });
    await mkSpace(space.company, T, { kind: "company" });
    await mkSpace(space.p1, T, { kind: "project", project_id: project.p1 });
    await mkSpace(space.p2, T, { kind: "project", project_id: project.p2 });
    await mkSpace(space.p3, T, { kind: "project", project_id: project.p3 });
    await mkSpace(space.p4, T, { kind: "project", project_id: project.p4 });
    await mkSpace(space.p5, T, { kind: "project", project_id: project.p5 });
    await mkSpace(space.p6, T, { kind: "project", project_id: project.p6 });
    await mkSpace(space.personalA, T, { kind: "personal", owner_user_id: U.memberA });
    await mkSpace(space.personalZ, T, { kind: "personal", owner_user_id: U.zeroPerm });
    await mkSpace(space.personalO, T, { kind: "personal", owner_user_id: U.orphanOwner });
    await mkSpace(space.t2Company, T2, { kind: "company" });
    await mkSpace(space.t2Project, T2, { kind: "project", project_id: project.t2 });
    await mkSpace(space.t2k, T2, { kind: "project", project_id: project.t2k });
    await mkSpace(space.tg, TG, { kind: "company" });
    for (let i = 0; i < FAIR.length; i += 1) await mkSpace(fairSpace[i], FAIR[i], { kind: "company" });

    // pages, created through the core and marked dirty by mkPage (the session close the core would do)
    const admin = principals.admin;
    const c1 = await mkPage("c1", T, admin, space.company, { title: "Company handbook" });
    await mkPage("c1c", T, admin, space.company, { parent: c1.id, title: "Company child" });
    await mkPage("ct", T, admin, space.company, { title: "Company trashed" });
    const p1 = await mkPage("p1", T, admin, space.p1, { title: "Alpha runbook" });
    await mkPage("p1c", T, admin, space.p1, { parent: p1.id, title: "Alpha child" });
    await mkPage("p2", T, admin, space.p2, { title: "Beta archived" });
    await mkPage("p3", T, admin, space.p3, { title: "Gamma runbook" });
    await mkPage("p4", T, admin, space.p4, { title: "Delta deleted space" });
    await mkPage("p5", T, admin, space.p5, { title: "Echo deleted project" });
    await mkPage("p6", T, admin, space.p6, { title: "Foxtrot deleted team" });
    await mkPage("pzero", T, principals.zeroPerm, space.personalZ, { title: "Zero notes" });
    const pa = await mkPage("pa", T, principals.memberA, space.personalA, { title: "My notes" });
    await mkPage("pac", T, principals.memberA, space.personalA, { parent: pa.id, title: "My notes child" });
    await mkPage("po", T, principals.orphanOwner, space.personalO, { title: "Departed notes" });
    await mkPage("t2c", T2, principals.t2admin, space.t2Company, { title: "Other tenant company" });
    await mkPage("t2p", T2, principals.t2admin, space.t2Project, { title: "Other tenant project" });
    await mkPage("t2k", T2, principals.t2admin, space.t2k, { title: "Other tenant same key" });

    // states the policy and the SQL must honor
    await prisma.project.update({ where: { id: project.p2 }, data: { status: "archived" } });
    await prisma.$transaction((tx) => orphanPersonalSpacesInTx(tx, { tenantId: T, userId: U.orphanOwner }));
    await prisma.kbSpace.update({ where: { id: space.p4 }, data: { deleted_at: new Date() } });
  }

  /** The suite's afterAll body: DELETE only, never TRUNCATE. */
  async function teardown(): Promise<void> {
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
    await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    await prisma.user.deleteMany({ where: { id: U.owner } });
    await shutdownValidationPool();
    await moduleRef?.close();
  }

  return {
    run, COMMON, T, T2, TG, FAIR, tenants, U, team, project, projectKey, space, fairSpace, USERS, principals, tgAdmin,
    spaceKeyOfFixture, fix, tenantPages, allPages, sourceOf, agentSourceOf, nextPosition, mkPage, descriptorOf, fixtureSpaceIds, descriptors, visible,
    chunkCount, chunkRows, dirtyText, markDirty, edit, section, setup, teardown,
    /** The services built by `setup()` (read after it resolved). */
    services: () => ({ moduleRef, prisma, pagesRepository, resolver, pagesService, versions, trash, chunksRepository, reindex, searchRepository, search }),
  };
}

export type KbSearchFixture = ReturnType<typeof createKbSearchFixture>;
