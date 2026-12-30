import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { ClientModule, ModuleAction } from "@prisma/client";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { AuditAction, AuditEntity } from "../../../../modules/audit/types/audit.types.js";
import { AttachmentsPurgeContributor } from "../../../../modules/kb/attachments/attachments-purge.contributor.js";
import { kbObjectKey } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import type { SourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbPrincipalService } from "../../../../modules/kb/policy/kb-principal.service.js";
import { PurgeContributorRegistry } from "../../../../modules/kb/purge/purge-contributor.js";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { builtinPurgeContributors } from "../../../../modules/kb/trash/builtin-purge-contributors.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KbPurgeNowService } from "../../../../modules/kb/trash/purge-now.service.js";
import type { KbPurgeNowOptions } from "../../../../modules/kb/trash/purge-now.service.js";
import { KbPurgeSweeper } from "../../../../modules/kb/trash/purge.sweeper.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { KbTrashedGuardHook } from "../../../../modules/kb/trash/trashed-guard.hook.js";
import { FakeStorage } from "../../../unit/modules/kb/attachments/fakes.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";
import { gate, purgeUntil, waitForSpaceTreeWaiter } from "./kb-purge-test-utils.js";
import type { Gate } from "./kb-purge-test-utils.js";

jest.setTimeout(60_000);

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
const errorOf = (settled: Settled<unknown>): unknown => {
  if (settled.ok) throw new Error("expected a refusal, the call succeeded");
  return settled.error;
};
const refusal = async (promise: Promise<unknown>): Promise<unknown> => errorOf(await settle(promise));
/** What the global filter serializes of a kb error, without the envelope (timestamp, request id): status + body. */
const wire = (error: unknown): string => {
  const e = error as { getStatus?: () => number; getResponse?: () => unknown };
  return JSON.stringify({ status: e.getStatus?.(), body: e.getResponse?.() });
};
const statusOf = (error: unknown) => (error as { getStatus?: () => number }).getStatus?.();
const bodyOf = (error: unknown) => (error as { getResponse?: () => unknown }).getResponse?.();

/**
 * "Delete forever" of a trashed batch root on a real PostgreSQL (ALY-158 AC-01, AC-02, AC-05, AC-06,
 * AC-10, AC-11; ciOnly: skipped without OAUTH_DATABASE_URL, failed in CI without it). `KbPurgeNowService`
 * is built with `new` over the real repositories, the real trash service (restore, list, the shared
 * in-flight slot), the real purge contributors (attachments over an in-memory object storage) and the real
 * `KbPrincipalService` over the real `PermissionsService`: the per-slice policy re-read sees access groups,
 * memberships and project states exactly as they are in the database. Only the audit service is a spy
 * (resolved through a fake ModuleRef), and the slice size is shrunk through the options so the suite stays small.
 *
 * Between two slices: a `test-hooks` purge contributor registered last runs `taps.afterSlice` in its
 * `afterCommit` (after the slice committed, before the next slice transaction) and `taps.inSlice` inside the
 * slice transaction (the purge then holds the space-tree, page and row locks). Races are ordered with gates:
 * the held side waits until the other side queues on the space-tree lock, then is released at once, well
 * within the 2 s `lock_timeout` (R8). No assertion depends on elapsed time.
 *
 * Isolation: own tenants, users, groups, project and spaces (random ids); trashed rows keep `deleted_at = now`
 * (never expired for another suite's sweeper) except the one batch AC-11 backdates for its own scoped sweep.
 * Cleanup is DELETE only, children first, spaces with the transaction-local `kb.purge` flag.
 */
describeDb("kb purge on demand (delete forever) on PostgreSQL (ALY-158 AC-01, AC-02, AC-05, AC-06, AC-10, AC-11)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let trashRepository: KbTrashRepository;
  let resolver: KbPageResolver;
  let pages: KbPagesService;
  let trash: KbTrashService;
  let registry: PurgeContributorRegistry;
  let principals: KbPrincipalService;
  let sweeper: KbPurgeSweeper;
  let storage: FakeStorage;

  const run = randomUUID().replace(/-/g, "").slice(0, 6);
  const T = randomUUID();
  const T2 = randomUUID(); // another tenant: only a company space and a trashed page
  const tenants = [T, T2];
  const userNames = ["admin", "writer", "reader", "outsider", "revokee", "suspendee", "archiver"] as const;
  type UserName = (typeof userNames)[number];
  const userId = Object.fromEntries(userNames.map((n) => [n, randomUUID()])) as Record<UserName, string>;
  const emailOf = (n: UserName) => `kbpurgenow-${n}-${run}@example.invalid`;
  const team = randomUUID();
  const project = randomUUID();
  const company = randomUUID();
  const projectSpace = randomUUID();
  const companyT2 = randomUUID();
  const groupId: Record<"docsAdmin" | "docsWriter" | "docsReader" | "projectAdmin", string> = {
    docsAdmin: "",
    docsWriter: "",
    docsReader: "",
    projectAdmin: "",
  };

  const loaded: Partial<Record<UserName, KbPrincipal>> = {};
  const principalOf = (n: UserName): KbPrincipal => {
    const p = loaded[n];
    if (!p) throw new Error(`principal ${n} not loaded`);
    return p;
  };
  /** The principal as the request would build it NOW (real membership and access groups). */
  const load = (n: UserName): Promise<KbPrincipal> =>
    principals.refresh({ userId: userId[n], tenantId: T, teamIds: [], permissions: new Set(), active: true });
  const sourceOf = (p: KbPrincipal): SourceContext =>
    buildSourceContext({ user: { userId: p.userId, tenantId: p.tenantId, teamIds: [...p.teamIds] } });
  const t2Principal: KbPrincipal = {
    userId: randomUUID(),
    tenantId: T2,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  };

  const audit = { createAuditLog: jest.fn(async (_dto: unknown) => ({})) };
  const auditRef = { get: () => audit } as never;
  /** Hooks of the `test-hooks` contributor; reset after every test. Failures are recorded (runAfterCommit swallows them). */
  const taps: { inSlice: (() => Promise<void>) | null; afterSlice: (() => Promise<void>) | null; failures: unknown[] } = {
    inSlice: null,
    afterSlice: null,
    failures: [],
  };
  const gates: Gate[] = [];
  const newGate = (): Gate => {
    const g = gate();
    gates.push(g);
    return g;
  };
  const once = (fn: () => Promise<void>) => {
    let done = false;
    return async () => {
      if (done) return;
      done = true;
      await fn();
    };
  };

  const purgeNow = (options: KbPurgeNowOptions = {}) =>
    new KbPurgeNowService(pagesRepository, trashRepository, resolver, trash, registry, principals, auditRef, relaxedRateLimiter(), options);

  const create = (who: KbPrincipal, spaceId: string, title: string, parent?: string) =>
    pages.create(who, sourceOf(who), { space: spaceId, title, ...(parent ? { parent } : {}) } as never);
  /** Live ids among `ids`, sorted. */
  const alive = async (ids: string[]): Promise<string[]> =>
    (await prisma.kbPage.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id).sort();
  const trashedIn = (ids: string[], batch: string) =>
    prisma.kbPage.count({ where: { id: { in: ids }, delete_batch_id: batch, deleted_at: { not: null } } });
  const row = (id: string) => prisma.kbPage.findUniqueOrThrow({ where: { id } });
  const listed = async (who: KbPrincipal, spaceId: string) => (await trash.list(who, spaceId)).items;
  const auditMetadata = (call: number) =>
    JSON.parse(((audit.createAuditLog.mock.calls[call] ?? [])[0] as { metadata: string }).metadata) as Record<string, unknown>;

  /** R -> C1 -> G1 and R -> C2 -> G2, created live then trashed in ONE batch: 5 rows on levels 1, 2 and 3. */
  async function trashedTree(who: KbPrincipal, spaceId: string, label: string) {
    const root = await create(who, spaceId, `${label} root`);
    const c1 = await create(who, spaceId, `${label} c1`, root.id);
    const c2 = await create(who, spaceId, `${label} c2`, root.id);
    const g1 = await create(who, spaceId, `${label} g1`, c1.id);
    const g2 = await create(who, spaceId, `${label} g2`, c2.id);
    const deleted = await trash.delete(who, sourceOf(who), root.id);
    expect(deleted.deleted_count).toBe(5);
    return {
      root: root.id,
      children: [c1.id, c2.id],
      leaves: [g1.id, g2.id],
      ids: [root.id, c1.id, c2.id, g1.id, g2.id],
      batch: deleted.delete_batch_id,
    };
  }

  async function setGroups(n: UserName, groups: string[]): Promise<void> {
    const membership = await prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: T, user_id: userId[n] } });
    await prisma.tenantUserAccessGroup.deleteMany({ where: { user_id: membership.id } });
    for (const g of groups) await prisma.tenantUserAccessGroup.create({ data: { user_id: membership.id, group_id: g } });
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    pagesRepository = new KbPagesRepository(prisma);
    trashRepository = new KbTrashRepository(prisma);
    resolver = new KbPageResolver(pagesRepository);
    const hooks = new KbSaveHookRegistry();
    hooks.register(new KbTrashedGuardHook());
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    pages = new KbPagesService(pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    trash = new KbTrashService(pagesRepository, trashRepository, resolver, hooks, relaxedRateLimiter(), relaxedLimitsConfig());
    storage = new FakeStorage({ events: [], inTx: false });
    registry = new PurgeContributorRegistry();
    for (const c of builtinPurgeContributors()) registry.register(c);
    registry.register(new AttachmentsPurgeContributor(storage));
    registry.register({
      name: "test-hooks",
      purge: async () => {
        try {
          if (taps.inSlice) await taps.inSlice();
        } catch (error) {
          taps.failures.push(error);
          throw error;
        }
      },
      afterCommit: async () => {
        try {
          if (taps.afterSlice) await taps.afterSlice();
        } catch (error) {
          taps.failures.push(error);
          throw error;
        }
      },
    });
    principals = new KbPrincipalService(new PermissionsService(prisma), prisma);
    sweeper = new KbPurgeSweeper(new KbSweeperLock(prisma), trashRepository, registry, { get: () => undefined } as never);

    for (const n of userNames) {
      await prisma.user.create({ data: { id: userId[n], email: emailOf(n), name: n, type: "enterprise" } });
    }
    const plan = await prisma.plan.upsert({
      where: { name: "kb-purge-now-db-test-plan" },
      update: {},
      create: { name: "kb-purge-now-db-test-plan", type: "free" },
    });
    await prisma.tenant.create({ data: { id: T, user_id: userId.admin, name: `kb purge now ${run}`, type: "enterprise", plan_id: plan.id } });
    const group = async (name: string, grants: Array<[ClientModule, ModuleAction]>) =>
      (
        await prisma.accessGroup.create({
          data: { tenant_id: T, name: `${name} ${run}`, group_permissions: { create: grants.map(([module, action]) => ({ module, action })) } },
        })
      ).id;
    const DOC = ClientModule.documentation_items;
    groupId.docsAdmin = await group("kb purge docs admin", [[DOC, ModuleAction.manage]]);
    // A tenant admin (projects:manage) whose documentation role has no delete: write without delete.
    groupId.docsWriter = await group("kb purge docs writer", [
      [ClientModule.projects, ModuleAction.manage],
      [DOC, ModuleAction.select],
      [DOC, ModuleAction.insert],
      [DOC, ModuleAction.update],
    ]);
    groupId.docsReader = await group("kb purge docs reader", [[DOC, ModuleAction.select]]);
    groupId.projectAdmin = await group("kb purge project admin", [
      [DOC, ModuleAction.manage],
      [ClientModule.projects, ModuleAction.manage],
    ]);
    const groupsOf: Record<UserName, string[]> = {
      admin: [groupId.docsAdmin],
      writer: [groupId.docsWriter],
      reader: [groupId.docsReader],
      outsider: [],
      revokee: [groupId.docsAdmin],
      suspendee: [groupId.docsAdmin],
      archiver: [groupId.projectAdmin],
    };
    for (const n of userNames) {
      const membership = await prisma.tenantUser.create({
        data: { tenant_id: T, user_id: userId[n], email: emailOf(n), name: n, status: "active" },
      });
      for (const g of groupsOf[n]) await prisma.tenantUserAccessGroup.create({ data: { user_id: membership.id, group_id: g } });
    }
    await prisma.team.create({ data: { id: team, tenant_id: T, name: `kb purge now ${run}`, prefix: `K${run}`.slice(0, 10) } });
    await prisma.project.create({
      data: { id: project, tenant_id: T, team_id: team, name: `kb purge now ${run}`, key: `KP${run}`.slice(0, 10), created_by: userId.admin },
    });
    await prisma.kbSpace.create({ data: { id: company, tenant_id: T, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: projectSpace, tenant_id: T, kind: "project", project_id: project } });
    await prisma.kbSpace.create({ data: { id: companyT2, tenant_id: T2, kind: "company" } });
    for (const n of userNames) loaded[n] = await load(n);
  }, 180_000);

  afterEach(() => {
    for (const g of gates.splice(0)) g.release();
    taps.inSlice = null;
    taps.afterSlice = null;
    taps.failures = [];
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbAttachment.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: { in: tenants } } });
    // children before parents: the parent key is NO ACTION per statement, so peel the tree level by level
    for (let i = 0; i < 20; i++) {
      const n = await prisma.$executeRaw`
        DELETE FROM kb_pages p WHERE p.tenant_id = ANY(${tenants}::text[])
           AND NOT EXISTS (SELECT 1 FROM kb_pages c WHERE c.parent_id = p.id)`;
      if (n === 0) break;
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: tenants } } });
    });
    await prisma.project.deleteMany({ where: { tenant_id: T } });
    await prisma.team.deleteMany({ where: { tenant_id: T } });
    await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id: T } } });
    await prisma.accessGroupPermission.deleteMany({ where: { group: { tenant_id: T } } });
    await prisma.accessGroup.deleteMany({ where: { tenant_id: T } });
    await prisma.tenantUser.deleteMany({ where: { tenant_id: T } });
    await prisma.tenant.deleteMany({ where: { id: T } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(userId) } } });
    await moduleRef?.close();
  }, 180_000);

  // -------------------------------------------------------------------------------------------
  // AC-01: the batch goes for good
  // -------------------------------------------------------------------------------------------
  it("AC-01 purges a trashed root and the 3 rows of its batch with their versions, revisions, links and attachment rows; the page is no longer listed nor resolvable", async () => {
    const admin = principalOf("admin");
    const root = await create(admin, company, "ac01 root");
    const a = await create(admin, company, "ac01 a", root.id);
    const b = await create(admin, company, "ac01 b", root.id);
    const a1 = await create(admin, company, "ac01 a1", a.id);
    const bystander = await create(admin, company, "ac01 bystander");
    const ids = [root.id, a.id, b.id, a1.id];
    await prisma.kbLink.create({ data: { tenant_id: T, source_page_id: a.id, target_page_id: b.id } });
    await prisma.kbLink.create({ data: { tenant_id: T, source_page_id: bystander.id, target_page_id: root.id } });
    const attachmentId = randomUUID();
    const objectKey = kbObjectKey({ tenantId: T, pageId: a1.id }, "ready", attachmentId);
    storage.put(objectKey, new Uint8Array([1, 2, 3]));
    await prisma.kbAttachment.create({
      data: {
        id: attachmentId, tenant_id: T, page_id: a1.id, storage_key: objectKey, sha256: "a".repeat(64), filename: "a.png",
        mime_type: "image/png", size_bytes: 3, status: "ready", created_by: userId.admin,
      },
    });
    const deleted = await trash.delete(admin, sourceOf(admin), root.id);
    expect(deleted.deleted_count).toBe(4);
    const linksOf = () => prisma.kbLink.count({ where: { OR: [{ source_page_id: { in: ids } }, { target_page_id: { in: ids } }] } });
    expect(await prisma.kbPageVersion.count({ where: { page_id: { in: ids } } })).toBe(4);
    expect(await prisma.kbPageRevision.count({ where: { page_id: { in: ids } } })).toBe(4);
    expect(await linksOf()).toBe(2);
    expect((await listed(admin, company)).some((i) => i.id === root.id)).toBe(true);

    const result = await purgeNow().purge(admin, sourceOf(admin), root.id, deleted.delete_batch_id);

    expect(result).toEqual({ id: root.id, delete_batch_id: deleted.delete_batch_id, purged_count: 4, remaining: false });
    expect(await alive(ids)).toEqual([]);
    expect(await prisma.kbPageVersion.count({ where: { page_id: { in: ids } } })).toBe(0);
    expect(await prisma.kbPageRevision.count({ where: { page_id: { in: ids } } })).toBe(0);
    expect(await linksOf()).toBe(0);
    expect(await prisma.kbAttachment.count({ where: { page_id: { in: ids } } })).toBe(0);
    expect(storage.objects.has(objectKey)).toBe(false); // afterCommit of the attachments contributor
    // events are kept on purpose (no foreign key: audit and caps outlive the page)
    expect(await prisma.kbPageEvent.count({ where: { page_id: root.id, type: "deleted" } })).toBe(1);
    // the live bystander is untouched
    expect(await alive([bystander.id])).toEqual([bystander.id]);
    expect((await listed(admin, company)).some((i) => i.id === root.id)).toBe(false);
    for (const ref of [root.id, root.short_id]) {
      const error = await refusal(resolver.resolveReadable(admin, ref));
      expect(statusOf(error)).toBe(404);
      expect(bodyOf(error)).toMatchObject({ code: "KB_NOT_FOUND" });
    }
    // ONE audit entry: ids and counts only, never a title
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(audit.createAuditLog).toHaveBeenCalledWith({
      action: AuditAction.KB_PAGE_PURGE,
      entity: AuditEntity.KB_PAGE,
      entity_id: root.id,
      resource: "/api/kb/pages/:page/purge",
      user_id: userId.admin,
      tenant_id: T,
      metadata: JSON.stringify({ space_id: company, delete_batch_id: deleted.delete_batch_id, purged_count: 4 }),
    });
    expect(JSON.stringify(audit.createAuditLog.mock.calls)).not.toContain("ac01");
  });

  // -------------------------------------------------------------------------------------------
  // AC-02: one KB_NOT_FOUND for every "not yours or not there", nothing deleted
  // -------------------------------------------------------------------------------------------
  it("AC-02 live, unknown, malformed, other tenant, unreadable, no access, non-root member, wrong and stale batch ids are ONE KB_NOT_FOUND body and delete nothing; a writer without delete is KB_FORBIDDEN", async () => {
    const admin = principalOf("admin");
    const live = await create(admin, company, "ac02 live");
    const root = await create(admin, company, "ac02 root");
    const child = await create(admin, company, "ac02 child", root.id);
    const batch = (await trash.delete(admin, sourceOf(admin), root.id)).delete_batch_id;
    // restored and deleted again: the batch id of the first delete is stale
    const again = await create(admin, company, "ac02 again");
    const stale = (await trash.delete(admin, sourceOf(admin), again.id)).delete_batch_id;
    await trash.restore(admin, sourceOf(admin), again.id);
    const current = (await trash.delete(admin, sourceOf(admin), again.id)).delete_batch_id;
    expect(current).not.toBe(stale);
    const foreign = await create(t2Principal, companyT2, "ac02 other tenant");
    const foreignBatch = (await trash.delete(t2Principal, sourceOf(t2Principal), foreign.id)).delete_batch_id;

    const counts = async () => ({
      pages: await prisma.kbPage.count({ where: { tenant_id: { in: tenants } } }),
      trashed: await prisma.kbPage.count({ where: { tenant_id: { in: tenants }, deleted_at: { not: null } } }),
      versions: await prisma.kbPageVersion.count({ where: { tenant_id: { in: tenants } } }),
    });
    const before = await counts();
    const service = purgeNow();
    const cases: Array<{ label: string; who: KbPrincipal; ref: string; batch: string }> = [
      { label: "live page", who: admin, ref: live.id, batch },
      { label: "unknown id", who: admin, ref: randomUUID(), batch },
      { label: "malformed reference", who: admin, ref: "not a page", batch },
      { label: "another tenant's trashed page", who: admin, ref: foreign.id, batch: foreignBatch },
      { label: "reader (cannot write)", who: principalOf("reader"), ref: root.id, batch },
      { label: "member without any access group", who: principalOf("outsider"), ref: root.id, batch },
      { label: "non-root member of the batch", who: admin, ref: child.id, batch },
      { label: "wrong batch id", who: admin, ref: root.id, batch: randomUUID() },
      { label: "stale batch id (restored, deleted again)", who: admin, ref: again.id, batch: stale },
    ];
    const bodies: Array<{ label: string; wire: string }> = [];
    for (const c of cases) {
      bodies.push({ label: c.label, wire: wire(await refusal(service.purge(c.who, sourceOf(c.who), c.ref, c.batch))) });
    }
    const first = JSON.parse(bodies[0].wire) as { status: number; body: { code: string } };
    expect(first).toMatchObject({ status: 404, body: { code: "KB_NOT_FOUND" } });
    expect(bodies).toEqual(cases.map((c) => ({ label: c.label, wire: bodies[0].wire })));

    const writer = principalOf("writer");
    const forbidden = await refusal(service.purge(writer, sourceOf(writer), root.id, batch));
    expect(statusOf(forbidden)).toBe(403);
    expect(bodyOf(forbidden)).toMatchObject({ code: "KB_FORBIDDEN" });

    expect(await counts()).toEqual(before);
    expect(await trashedIn([root.id, child.id], batch)).toBe(2);
    expect(await trashedIn([again.id], current)).toBe(1);
    expect(await trashedIn([foreign.id], foreignBatch)).toBe(1);
    expect(audit.createAuditLog).not.toHaveBeenCalled();
    // positive control on the same fixtures: the right caller with the current batch id purges
    await expect(service.purge(admin, sourceOf(admin), root.id, batch)).resolves.toEqual({
      id: root.id,
      delete_batch_id: batch,
      purged_count: 2,
      remaining: false,
    });
  });

  // -------------------------------------------------------------------------------------------
  // AC-05: slices, deepest first, root last, a repeated call finishes
  // -------------------------------------------------------------------------------------------
  it("AC-05 with slices of 2 the deepest rows go first and the root last; remaining: true keeps the root listed, a repeated call finishes", async () => {
    const admin = principalOf("admin");
    const tree = await trashedTree(admin, company, "ac05");
    const afterEachSlice: string[][] = [];
    taps.afterSlice = async () => {
      afterEachSlice.push(await alive(tree.ids));
    };

    const first = await purgeNow({ sliceSize: 2, maxSlices: 1 }).purge(admin, sourceOf(admin), tree.root, tree.batch);
    expect(first).toEqual({ id: tree.root, delete_batch_id: tree.batch, purged_count: 2, remaining: true });
    const shallower = [tree.root, ...tree.children].sort();
    expect(await alive(tree.ids)).toEqual(shallower); // the two level-3 rows went first
    expect(await trashedIn(shallower, tree.batch)).toBe(3);
    expect((await listed(admin, company)).find((i) => i.id === tree.root)).toMatchObject({ delete_batch_id: tree.batch });

    const second = await purgeNow({ sliceSize: 2 }).purge(admin, sourceOf(admin), tree.root, tree.batch);
    expect(second).toEqual({ id: tree.root, delete_batch_id: tree.batch, purged_count: 3, remaining: false });
    expect(await alive(tree.ids)).toEqual([]);
    expect((await listed(admin, company)).some((i) => i.id === tree.root)).toBe(false);
    // committed state after every slice: level 3, then level 2, then the root alone
    expect(afterEachSlice).toEqual([shallower, [tree.root], []]);
    expect(taps.failures).toEqual([]);
    expect(audit.createAuditLog).toHaveBeenCalledTimes(2); // one per request
    expect([auditMetadata(0).purged_count, auditMetadata(1).purged_count]).toEqual([2, 3]);
  });

  // -------------------------------------------------------------------------------------------
  // AC-06: serialized with restore
  // -------------------------------------------------------------------------------------------
  it("AC-06 one-slice batch, restore holding the locks first: the restore wins, the queued purge answers KB_NOT_FOUND, every row is back", async () => {
    const admin = principalOf("admin");
    const tree = await trashedTree(admin, company, "ac06 restore first");
    const versions = await prisma.kbPageVersion.count({ where: { page_id: { in: tree.ids } } });
    const held = newGate();
    const gated = new KbSaveHookRegistry();
    gated.register({
      name: "gate",
      run: async () => {
        held.enter();
        await held.opened;
      },
    });
    const slowTrash = new KbTrashService(pagesRepository, trashRepository, resolver, gated, relaxedRateLimiter(), relaxedLimitsConfig());
    const restoring = settle(slowTrash.restore(admin, sourceOf(admin), tree.root));
    await held.entered; // the restore holds the space-tree, page and row locks, its rows updated but not committed

    let purgeSettled = false;
    const purging = settle(purgeNow({ sliceSize: 50 }).purge(admin, sourceOf(admin), tree.root, tree.batch)).finally(() => {
      purgeSettled = true;
    });
    const queued = await waitForSpaceTreeWaiter(prisma, company, () => purgeSettled);
    held.release();
    const [restored, purged] = await Promise.all([restoring, purging]);

    expect(queued).toBe(true); // the purge passed its snapshot checks and decided under the locks
    expect(restored).toMatchObject({ ok: true, value: { id: tree.root, restored_count: 5 } });
    const error = errorOf(purged);
    expect(statusOf(error)).toBe(404);
    expect(bodyOf(error)).toMatchObject({ code: "KB_NOT_FOUND" });
    // no half result
    expect(await alive(tree.ids)).toEqual([...tree.ids].sort());
    expect(await prisma.kbPage.count({ where: { id: { in: tree.ids }, deleted_at: null, delete_batch_id: null } })).toBe(5);
    expect(await prisma.kbPageVersion.count({ where: { page_id: { in: tree.ids } } })).toBe(versions);
    expect(audit.createAuditLog).not.toHaveBeenCalled();
  });

  it("AC-06 one-slice batch, purge holding the locks first: the purge wins whole, the queued restore answers KB_NOT_FOUND", async () => {
    const admin = principalOf("admin");
    const tree = await trashedTree(admin, company, "ac06 purge first");
    const held = newGate();
    taps.inSlice = async () => {
      held.enter();
      await held.opened;
    };
    const purging = settle(purgeNow({ sliceSize: 50 }).purge(admin, sourceOf(admin), tree.root, tree.batch));
    await held.entered; // inside the only slice: locks held, contributors ran, rows not deleted yet

    let restoreSettled = false;
    const restoring = settle(trash.restore(admin, sourceOf(admin), tree.root)).finally(() => {
      restoreSettled = true;
    });
    const queued = await waitForSpaceTreeWaiter(prisma, company, () => restoreSettled);
    held.release();
    const [purged, restored] = await Promise.all([purging, restoring]);

    expect(queued).toBe(true);
    expect(purged).toMatchObject({ ok: true, value: { id: tree.root, delete_batch_id: tree.batch, purged_count: 5, remaining: false } });
    const error = errorOf(restored);
    expect(statusOf(error)).toBe(404);
    expect(bodyOf(error)).toMatchObject({ code: "KB_NOT_FOUND" });
    // no half result
    expect(await alive(tree.ids)).toEqual([]);
    expect(await prisma.kbPageVersion.count({ where: { page_id: { in: tree.ids } } })).toBe(0);
    expect(taps.failures).toEqual([]);
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
  });

  it("AC-06 larger batch, a restore landing between two slices of one request: it restores the rows still present, the purge stops with 200 and what it deleted", async () => {
    const admin = principalOf("admin");
    const tree = await trashedTree(admin, company, "ac06 between slices");
    let restored: Settled<{ restored_count: number }> | undefined;
    taps.afterSlice = once(async () => {
      restored = await settle(trash.restore(admin, sourceOf(admin), tree.root));
    });

    const result = await purgeNow({ sliceSize: 2, maxSlices: 4 }).purge(admin, sourceOf(admin), tree.root, tree.batch);

    expect(taps.failures).toEqual([]);
    expect(restored).toMatchObject({ ok: true, value: { restored_count: 3 } });
    expect(result).toEqual({ id: tree.root, delete_batch_id: tree.batch, purged_count: 2, remaining: false });
    const shallower = [tree.root, ...tree.children].sort();
    expect(await alive(tree.ids)).toEqual(shallower); // the purged level-3 rows stay purged
    expect(await prisma.kbPage.count({ where: { id: { in: shallower }, deleted_at: null } })).toBe(3);
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(auditMetadata(0)).toMatchObject({ purged_count: 2 });
  });

  it("AC-06 larger batch, a restore between two requests: the rows still present come back and the next purge with the old batch id is KB_NOT_FOUND", async () => {
    const admin = principalOf("admin");
    const tree = await trashedTree(admin, company, "ac06 between requests");
    const service = purgeNow({ sliceSize: 2, maxSlices: 1 });
    await expect(service.purge(admin, sourceOf(admin), tree.root, tree.batch)).resolves.toMatchObject({ purged_count: 2, remaining: true });

    await expect(trash.restore(admin, sourceOf(admin), tree.root)).resolves.toMatchObject({ restored_count: 3 });
    const error = await refusal(service.purge(admin, sourceOf(admin), tree.root, tree.batch));

    expect(statusOf(error)).toBe(404);
    expect(bodyOf(error)).toMatchObject({ code: "KB_NOT_FOUND" });
    const shallower = [tree.root, ...tree.children].sort();
    expect(await alive(tree.ids)).toEqual(shallower);
    expect(await prisma.kbPage.count({ where: { id: { in: shallower }, deleted_at: null } })).toBe(3);
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1); // the refused call purged nothing
  });

  // -------------------------------------------------------------------------------------------
  // AC-10: the policy is read again in every slice
  // -------------------------------------------------------------------------------------------
  it("AC-10 a role revoked between two slices (delete removed from the access groups) stops the purge with KB_FORBIDDEN, keeps what went and deletes nothing further", async () => {
    const caller = principalOf("revokee");
    const tree = await trashedTree(caller, company, "ac10 revoked");
    taps.afterSlice = once(async () => {
      await setGroups("revokee", [groupId.docsWriter]);
    });

    const error = await refusal(purgeNow({ sliceSize: 2, maxSlices: 4 }).purge(caller, sourceOf(caller), tree.root, tree.batch));

    expect(taps.failures).toEqual([]);
    expect(statusOf(error)).toBe(403);
    expect(bodyOf(error)).toMatchObject({ code: "KB_FORBIDDEN" });
    const shallower = [tree.root, ...tree.children].sort();
    expect(await alive(tree.ids)).toEqual(shallower);
    expect(await trashedIn(shallower, tree.batch)).toBe(3);
    // the slice that went is recorded before the refusal (BR-06)
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(auditMetadata(0)).toMatchObject({ purged_count: 2 });
    // the next request answers as its first check would, and deletes nothing
    const next = await load("revokee");
    const again = await refusal(purgeNow({ sliceSize: 2 }).purge(next, sourceOf(next), tree.root, tree.batch));
    expect(wire(again)).toBe(wire(error));
    expect(await alive(tree.ids)).toEqual(shallower);
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
  });

  it("AC-10 a membership deactivated between two slices stops the purge with KB_NOT_FOUND, keeps what went and deletes nothing further", async () => {
    const caller = principalOf("suspendee");
    const tree = await trashedTree(caller, company, "ac10 suspended");
    taps.afterSlice = once(async () => {
      await prisma.tenantUser.updateMany({ where: { tenant_id: T, user_id: userId.suspendee }, data: { status: "suspended" } });
    });

    const error = await refusal(purgeNow({ sliceSize: 2, maxSlices: 4 }).purge(caller, sourceOf(caller), tree.root, tree.batch));

    expect(taps.failures).toEqual([]);
    expect(statusOf(error)).toBe(404);
    expect(bodyOf(error)).toMatchObject({ code: "KB_NOT_FOUND" });
    const shallower = [tree.root, ...tree.children].sort();
    expect(await alive(tree.ids)).toEqual(shallower);
    expect(await trashedIn(shallower, tree.batch)).toBe(3);
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(auditMetadata(0)).toMatchObject({ purged_count: 2 });
    const next = await load("suspendee");
    expect(next.active).toBe(false);
    const again = await refusal(purgeNow({ sliceSize: 2 }).purge(next, sourceOf(next), tree.root, tree.batch));
    expect(wire(again)).toBe(wire(error));
    expect(await alive(tree.ids)).toEqual(shallower);
  });

  it("AC-10 the project archived between two slices stops the purge with KB_NOT_FOUND, keeps what went and deletes nothing further", async () => {
    const caller = principalOf("archiver");
    const tree = await trashedTree(caller, projectSpace, "ac10 archived");
    taps.afterSlice = once(async () => {
      await prisma.project.update({ where: { id: project }, data: { status: "archived" } });
    });

    const error = await refusal(purgeNow({ sliceSize: 2, maxSlices: 4 }).purge(caller, sourceOf(caller), tree.root, tree.batch));

    expect(taps.failures).toEqual([]);
    expect(statusOf(error)).toBe(404);
    expect(bodyOf(error)).toMatchObject({ code: "KB_NOT_FOUND" });
    const shallower = [tree.root, ...tree.children].sort();
    expect(await alive(tree.ids)).toEqual(shallower);
    expect(await trashedIn(shallower, tree.batch)).toBe(3);
    expect(audit.createAuditLog).toHaveBeenCalledTimes(1);
    expect(auditMetadata(0)).toMatchObject({ purged_count: 2 });
    const again = await refusal(purgeNow({ sliceSize: 2 }).purge(caller, sourceOf(caller), tree.root, tree.batch));
    expect(wire(again)).toBe(wire(error));
    expect(await alive(tree.ids)).toEqual(shallower);
  });

  // -------------------------------------------------------------------------------------------
  // AC-11: a descendant trashed earlier in another batch survives as its own root
  // -------------------------------------------------------------------------------------------
  it("AC-11 a child trashed earlier (its own batch, with its child) stays in the trash under the purged root's parent, listed and restorable", async () => {
    const admin = principalOf("admin");
    const parent = await create(admin, company, "ac11 parent");
    const a = await create(admin, company, "ac11 a", parent.id);
    const b = await create(admin, company, "ac11 b", a.id);
    const c = await create(admin, company, "ac11 c", a.id);
    const d = await create(admin, company, "ac11 d", c.id);
    const earlier = await trash.delete(admin, sourceOf(admin), c.id);
    expect(earlier.deleted_count).toBe(2);
    const later = await trash.delete(admin, sourceOf(admin), a.id);
    expect(later.deleted_count).toBe(2); // the delete stops at the trashed child

    const result = await purgeNow().purge(admin, sourceOf(admin), a.id, later.delete_batch_id);

    expect(result).toEqual({ id: a.id, delete_batch_id: later.delete_batch_id, purged_count: 2, remaining: false });
    expect(await alive([a.id, b.id])).toEqual([]);
    expect(await row(c.id)).toMatchObject({ parent_id: parent.id, delete_batch_id: earlier.delete_batch_id });
    expect((await row(c.id)).deleted_at).not.toBeNull();
    expect(await row(d.id)).toMatchObject({ parent_id: c.id, delete_batch_id: earlier.delete_batch_id });
    const items = await listed(admin, company);
    expect(items.find((i) => i.id === c.id)).toMatchObject({ parent_id: parent.id, delete_batch_id: earlier.delete_batch_id });
    expect(items.some((i) => i.id === d.id || i.id === a.id)).toBe(false);

    await expect(trash.restore(admin, sourceOf(admin), c.id)).resolves.toMatchObject({
      restored_count: 2,
      delete_batch_id: earlier.delete_batch_id,
    });
    expect(await row(c.id)).toMatchObject({ deleted_at: null, parent_id: parent.id });
    expect(await row(d.id)).toMatchObject({ deleted_at: null, parent_id: c.id });
  });

  it("AC-11 a purged root at the space root leaves the earlier batch as a top-level trash root that the retention sweeper still purges once expired", async () => {
    const admin = principalOf("admin");
    const a = await create(admin, company, "ac11 top a");
    const c = await create(admin, company, "ac11 top c", a.id);
    const d = await create(admin, company, "ac11 top d", c.id);
    const earlier = await trash.delete(admin, sourceOf(admin), c.id);
    const later = await trash.delete(admin, sourceOf(admin), a.id);
    expect(later.deleted_count).toBe(1);

    await expect(purgeNow().purge(admin, sourceOf(admin), a.id, later.delete_batch_id)).resolves.toMatchObject({
      purged_count: 1,
      remaining: false,
    });
    expect(await row(c.id)).toMatchObject({ parent_id: null, delete_batch_id: earlier.delete_batch_id });
    expect((await listed(admin, company)).find((i) => i.id === c.id)).toMatchObject({ parent_id: null });

    // expired: backdated far beyond the retention, then the sweeper scoped to this tenant
    await prisma.kbPage.updateMany({
      where: { tenant_id: T, delete_batch_id: earlier.delete_batch_id },
      data: { deleted_at: new Date(Date.now() - 800 * 24 * 3600 * 1000) },
    });
    const outcomes = await purgeUntil({ sweeper, tenantIds: [T], until: (o) => o.kind === "purged" && o.id === c.id });
    expect(outcomes.some((o) => o.kind === "purged" && o.id === c.id)).toBe(true);
    expect(await alive([c.id, d.id])).toEqual([]);
  });
});
