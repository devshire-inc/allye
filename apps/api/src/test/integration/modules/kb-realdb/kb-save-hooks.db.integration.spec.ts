import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { markPageDirty, markSpaceDirty, markSubtreeDirty } from "../../../../modules/kb/pages/save-hooks.js";
import { describeKbDb as describeDb } from "./kb-db.harness.js";

/**
 * AC-56 on a real database (ciOnly: skipped without OAUTH_DATABASE_URL). Only the kb tables are
 * needed (the CI database comes from `prisma db push`; the kb_core triggers are not required).
 * Rows are created through Prisma and removed with DELETE; spaces are deleted with
 * `kb.purge = 'on'` set for the transaction only, never TRUNCATE.
 */
describeDb("kb save-hook dirty marking on PostgreSQL (AC-56)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const user = randomUUID();
  const ids = {
    spaceA: randomUUID(),
    spaceA2: randomUUID(),
    spaceB: randomUUID(),
    root: randomUUID(),
    child: randomUUID(),
    grandchild: randomUUID(),
    trashedChild: randomUUID(),
    trashedGrandchild: randomUUID(),
    sibling: randomUUID(),
    otherSpacePage: randomUUID(),
    foreign: randomUUID(),
  };
  const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");

  async function page(
    id: string,
    tenant: string,
    space: string,
    parent: string | null,
    position: string,
    extra: { deleted?: boolean } = {},
  ) {
    await prisma.kbPage.create({
      data: {
        id,
        tenant_id: tenant,
        space_id: space,
        parent_id: parent,
        position,
        short_id: id.replace(/-/g, "").slice(0, 10),
        title: `t-${position}`,
        created_by: user,
        updated_by: user,
        updated_at: LONG_AGO,
        index_attempts: 3,
        index_dirty_at: null,
        ...(extra.deleted ? { deleted_at: new Date(), deleted_by: user, delete_batch_id: randomUUID() } : {}),
      },
    });
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    await prisma.kbSpace.create({ data: { id: ids.spaceA, tenant_id: tenantA, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: ids.spaceA2, tenant_id: tenantA, kind: "personal", owner_user_id: user } });
    await prisma.kbSpace.create({ data: { id: ids.spaceB, tenant_id: tenantB, kind: "company" } });
    await page(ids.root, tenantA, ids.spaceA, null, "a0");
    await page(ids.child, tenantA, ids.spaceA, ids.root, "a0");
    await page(ids.grandchild, tenantA, ids.spaceA, ids.child, "a0");
    await page(ids.trashedChild, tenantA, ids.spaceA, ids.root, "a1", { deleted: true });
    await page(ids.trashedGrandchild, tenantA, ids.spaceA, ids.trashedChild, "a0");
    await page(ids.sibling, tenantA, ids.spaceA, null, "a1");
    await page(ids.otherSpacePage, tenantA, ids.spaceA2, null, "a0");
    await page(ids.foreign, tenantB, ids.spaceB, null, "a0");
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: [tenantA, tenantB] } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: [tenantA, tenantB] } } });
    });
    await moduleRef?.close();
  }, 60_000);

  beforeEach(async () => {
    await prisma.kbPage.updateMany({
      where: { tenant_id: { in: [tenantA, tenantB] } },
      data: { index_attempts: 3, index_dirty_at: null, updated_at: LONG_AGO },
    });
  });

  async function state() {
    const rows = await prisma.kbPage.findMany({
      where: { tenant_id: { in: [tenantA, tenantB] } },
      select: { id: true, index_dirty_at: true, index_attempts: true, updated_at: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      dirty: (id: string) => byId.get(id)!.index_dirty_at !== null && byId.get(id)!.index_attempts === 0,
      untouched: (id: string) => byId.get(id)!.index_dirty_at === null && byId.get(id)!.index_attempts === 3,
      updatedAt: (id: string) => byId.get(id)!.updated_at.getTime(),
    };
  }

  it("markPageDirty marks exactly the listed pages of the tenant and leaves updated_at alone", async () => {
    const changed = await prisma.$transaction((tx) => markPageDirty(tx, { tenantId: tenantA, pageIds: [ids.root, ids.sibling] }));
    expect(changed).toBe(2);
    const s = await state();
    expect(s.dirty(ids.root)).toBe(true);
    expect(s.dirty(ids.sibling)).toBe(true);
    expect(s.untouched(ids.child)).toBe(true);
    expect(s.updatedAt(ids.root)).toBe(LONG_AGO.getTime());
  });

  it("markPageDirty never touches a page of another tenant, even by its id", async () => {
    const changed = await prisma.$transaction((tx) => markPageDirty(tx, { tenantId: tenantA, pageIds: [ids.foreign] }));
    expect(changed).toBe(0);
    expect((await state()).untouched(ids.foreign)).toBe(true);
  });

  it("markSubtreeDirty marks the root and live descendants, skipping the trashed branch, and resets attempts", async () => {
    await prisma.$transaction((tx) => markSubtreeDirty(tx, { tenantId: tenantA, spaceId: ids.spaceA, rootPageId: ids.root }));
    const s = await state();
    for (const id of [ids.root, ids.child, ids.grandchild]) expect(s.dirty(id)).toBe(true);
    for (const id of [ids.trashedChild, ids.trashedGrandchild, ids.sibling, ids.otherSpacePage, ids.foreign]) {
      expect(s.untouched(id)).toBe(true);
    }
    for (const id of [ids.root, ids.child, ids.grandchild]) expect(s.updatedAt(id)).toBe(LONG_AGO.getTime());
  });

  it("markSubtreeDirty with the wrong tenant or space marks nothing", async () => {
    await prisma.$transaction((tx) => markSubtreeDirty(tx, { tenantId: tenantB, spaceId: ids.spaceA, rootPageId: ids.root }));
    await prisma.$transaction((tx) => markSubtreeDirty(tx, { tenantId: tenantA, spaceId: ids.spaceA2, rootPageId: ids.root }));
    const s = await state();
    for (const id of Object.values(ids).filter((id) => id !== ids.spaceA && id !== ids.spaceA2 && id !== ids.spaceB)) {
      expect(s.untouched(id)).toBe(true);
    }
  });

  it("markSpaceDirty marks every live page of the space and nothing in other spaces or tenants", async () => {
    await prisma.$transaction((tx) => markSpaceDirty(tx, { tenantId: tenantA, spaceId: ids.spaceA }));
    const s = await state();
    for (const id of [ids.root, ids.child, ids.grandchild, ids.sibling]) expect(s.dirty(id)).toBe(true);
    for (const id of [ids.trashedChild, ids.otherSpacePage, ids.foreign]) expect(s.untouched(id)).toBe(true);
  });

  it("rolls back with the caller's transaction (same-transaction guarantee)", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await markPageDirty(tx, { tenantId: tenantA, pageIds: [ids.root] });
        throw new Error("abort save");
      }),
    ).rejects.toThrow("abort save");
    expect((await state()).untouched(ids.root)).toBe(true);
  });
});
