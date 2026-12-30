import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { generateShortId } from "../../../../modules/kb/domain/short-id.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbSpacesRepository } from "../../../../modules/kb/spaces/kb-spaces.repository.js";
import { orphanPersonalSpacesInTx } from "../../../../modules/kb/spaces/kb-space-orphaning.js";
import { KbUsageRepository } from "../../../../modules/kb/usage/kb-usage.repository.js";
import { KbUsageService } from "../../../../modules/kb/usage/kb-usage.service.js";
import { canRead } from "../../../../modules/kb/policy/kb-policy.js";
import { describeKbDb as describeDb, fixturePosition } from "./kb-db.harness.js";

/**
 * Orphaning and usage aggregate on a real PostgreSQL (ciOnly: skipped without OAUTH_DATABASE_URL).
 * Cleanup uses DELETE (never TRUNCATE) and sets `kb.purge` with set_config(..., true) in the same
 * transaction for the spaces.
 */
describeDb("kb personal space orphaning and usage on PostgreSQL (BR-15, AC-57, AC-61)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const emptyTenant = randomUUID();
  const team = randomUUID();
  const projectId = randomUUID();
  const admin = randomUUID();
  const leaver = randomUUID();
  const stayer = randomUUID();
  const ghost = randomUUID();
  const companySpace = randomUUID();
  const projectSpace = randomUUID();
  const leaverSpace = randomUUID();
  const stayerSpace = randomUUID();
  const trashedSpace = randomUUID();
  const otherLeaverSpace = randomUUID();
  const projectKey = `K${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;

  const principalOf = (userId: string, tenantId = tenant, perms: string[] = []): KbPrincipal => ({
    userId,
    tenantId,
    teamIds: [],
    permissions: new Set(perms),
    active: true,
  });
  const orphanLeaver = () => prisma.$transaction((tx) => orphanPersonalSpacesInTx(tx, { tenantId: tenant, userId: leaver }));

  async function addPage(spaceId: string, tenantId: string, over: { deleted?: boolean } = {}) {
    const id = randomUUID();
    await prisma.kbPage.create({
      data: {
        id,
        tenant_id: tenantId,
        space_id: spaceId,
        position: fixturePosition(id.slice(0, 8)),
        short_id: generateShortId(),
        title: "secret title",
        created_by: admin,
        updated_by: admin,
        deleted_at: over.deleted ? new Date() : null,
      },
    });
    return id;
  }

  async function addAttachment(pageId: string, tenantId: string, size: number, status: "pending" | "ready") {
    await prisma.kbAttachment.create({
      data: {
        id: randomUUID(),
        tenant_id: tenantId,
        page_id: pageId,
        filename: "private-name.png",
        mime_type: "image/png",
        size_bytes: size,
        status,
        created_by: admin,
        ...(status === "ready" ? { storage_key: `k/${randomUUID()}`, sha256: "a".repeat(64) } : {}),
      },
    });
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    const plan = await prisma.plan.upsert({
      where: { name: "kb-pages-db-test-plan" },
      update: {},
      create: { name: "kb-pages-db-test-plan", type: "free" },
    });
    await prisma.tenant.create({ data: { id: tenant, user_id: admin, name: "kb usage", type: "enterprise", plan_id: plan.id } });
    await prisma.team.create({ data: { id: team, tenant_id: tenant, name: "kb usage team", prefix: "KU" + projectKey.slice(1, 5) } });
    await prisma.project.create({
      data: { id: projectId, tenant_id: tenant, team_id: team, name: "kb usage project", key: projectKey, created_by: admin },
    });
    await prisma.kbSpace.create({ data: { id: companySpace, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: projectSpace, tenant_id: tenant, kind: "project", project_id: projectId } });
    await prisma.kbSpace.create({ data: { id: leaverSpace, tenant_id: tenant, kind: "personal", owner_user_id: leaver } });
    await prisma.kbSpace.create({ data: { id: stayerSpace, tenant_id: tenant, kind: "personal", owner_user_id: stayer } });
    // Soft-deleted space (purge path): excluded from rows and totals.
    await prisma.kbSpace.create({
      data: { id: trashedSpace, tenant_id: tenant, kind: "personal", owner_user_id: ghost, deleted_at: new Date() },
    });
    // The same user id has a personal space in another tenant: it must stay untouched.
    await prisma.kbSpace.create({ data: { id: otherLeaverSpace, tenant_id: otherTenant, kind: "personal", owner_user_id: leaver } });

    const p1 = await addPage(companySpace, tenant);
    await addPage(companySpace, tenant, { deleted: true });
    // Two attachments whose sum exceeds 2^31 (bigint aggregate, not an int overflow).
    await addAttachment(p1, tenant, 2_000_000_000, "ready");
    await addAttachment(p1, tenant, 1_500_000_000, "pending");
    const pp = await addPage(projectSpace, tenant);
    await addPage(projectSpace, tenant);
    await addAttachment(pp, tenant, 10, "ready");
    const lp = await addPage(leaverSpace, tenant);
    await addAttachment(lp, tenant, 200, "ready");
    await addPage(stayerSpace, tenant);
    const tp = await addPage(trashedSpace, tenant);
    await addAttachment(tp, tenant, 999_999, "ready");
    const op = await addPage(otherLeaverSpace, otherTenant);
    await addAttachment(op, otherTenant, 77777, "ready");
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    const tenants = [tenant, otherTenant, emptyTenant];
    await prisma.kbAttachment.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: tenants } } });
    });
    await prisma.project.deleteMany({ where: { id: projectId } });
    await prisma.team.deleteMany({ where: { id: team } });
    await prisma.tenant.deleteMany({ where: { id: tenant } });
    await moduleRef?.close();
  }, 120_000);

  it("orphans only the departed member's personal space of that tenant, keeps content, and is idempotent", async () => {
    const pagesBefore = await prisma.kbPage.count({ where: { tenant_id: tenant } });
    const first = await orphanLeaver();
    expect(first).toBeLessThanOrEqual(1);
    const row1 = await prisma.kbSpace.findUniqueOrThrow({ where: { id: leaverSpace } });
    expect(row1.orphaned_at).not.toBeNull();

    // A second run matches nothing and keeps the first timestamp.
    expect(await orphanLeaver()).toBe(0);
    const row2 = await prisma.kbSpace.findUniqueOrThrow({ where: { id: leaverSpace } });
    expect(row2.orphaned_at?.getTime()).toBe(row1.orphaned_at?.getTime());

    expect((await prisma.kbSpace.findUniqueOrThrow({ where: { id: stayerSpace } })).orphaned_at).toBeNull();
    expect((await prisma.kbSpace.findUniqueOrThrow({ where: { id: companySpace } })).orphaned_at).toBeNull();
    expect((await prisma.kbSpace.findUniqueOrThrow({ where: { id: otherLeaverSpace } })).orphaned_at).toBeNull();
    expect(await prisma.kbPage.count({ where: { tenant_id: tenant } })).toBe(pagesBefore);
  });

  it("nobody reads the orphaned space: not the owner returning (reactivated, same user id), not an admin", async () => {
    await orphanLeaver();
    const repo = new KbSpacesRepository(prisma);
    const record = await repo.findById(tenant, leaverSpace);
    expect(record).not.toBeNull();
    expect(canRead(principalOf(leaver), record!.descriptor)).toBe(false);
    expect(canRead(principalOf(admin, tenant, ["documentation_items:manage", "projects:manage"]), record!.descriptor)).toBe(false);

    const personal = await repo.findPersonal(tenant, leaver);
    expect(personal === null || !canRead(principalOf(leaver), personal.descriptor)).toBe(true);
    const listed = await repo.listReadable(principalOf(leaver));
    expect(listed.map((r) => r.id)).not.toContain(leaverSpace);
  });

  it("usage aggregate: numbers per space and member, orphaned flagged, other tenant untouched, content free", async () => {
    await orphanLeaver();
    const service = new KbUsageService(new KbUsageRepository(prisma));
    const out = await service.usage(principalOf(admin, tenant, ["documentation_items:manage"]));
    const byId = new Map(out.spaces.map((s) => [s.space_id, s]));
    expect(out.spaces).toHaveLength(4);
    expect(byId.get(companySpace)).toMatchObject({
      space_kind: "company",
      key: "_company",
      page_count: 1,
      trashed_page_count: 1,
      attachment_bytes: 3_500_000_000,
      attachment_count: 2,
      orphaned: false,
      owner_user_id: null,
    });
    expect(byId.get(projectSpace)).toMatchObject({
      space_kind: "project",
      key: projectKey,
      page_count: 2,
      attachment_bytes: 10,
      attachment_count: 1,
      owner_user_id: null,
    });
    expect(byId.get(leaverSpace)).toMatchObject({
      space_kind: "personal",
      owner_user_id: leaver,
      orphaned: true,
      page_count: 1,
      attachment_bytes: 200,
    });
    expect(byId.get(stayerSpace)).toMatchObject({ owner_user_id: stayer, orphaned: false, page_count: 1, attachment_bytes: 0 });
    expect(byId.has(otherLeaverSpace)).toBe(false);
    expect(byId.has(trashedSpace)).toBe(false);
    expect(out.total_pages).toBe(1 + 2 + 1 + 1);
    expect(out.total_attachment_bytes).toBe(3_500_000_000 + 10 + 200);
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("secret title");
    expect(serialized).not.toContain("private-name");

    await expect(service.usage(principalOf(stayer, tenant, ["documentation_items:select"]))).rejects.toMatchObject({
      code: "KB_FORBIDDEN",
    });
  });

  it("a tenant without spaces gets an empty aggregate with zero totals", async () => {
    const service = new KbUsageService(new KbUsageRepository(prisma));
    const out = await service.usage(principalOf(admin, emptyTenant, ["projects:manage"]));
    expect(out).toEqual({ spaces: [], total_pages: 0, total_attachment_bytes: 0 });
  });
});
