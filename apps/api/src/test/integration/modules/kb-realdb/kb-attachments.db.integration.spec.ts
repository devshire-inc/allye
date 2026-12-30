import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KbAttachmentQuota } from "../../../../modules/kb/attachments/attachment-quota.js";
import { AttachmentsPurgeContributor } from "../../../../modules/kb/attachments/attachments-purge.contributor.js";
import { KbAttachmentsRepository } from "../../../../modules/kb/attachments/attachments.repository.js";
import { KbAttachmentsService } from "../../../../modules/kb/attachments/attachments.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { builtinPurgeContributors } from "../../../../modules/kb/trash/builtin-purge-contributors.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { FakeStorage, Trace } from "../../../unit/modules/kb/attachments/fakes.js";
import { KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { describeKbDb as describeDb } from "./kb-db.harness.js";

/**
 * Attachment quota and purge on a real PostgreSQL (ciOnly: skipped without OAUTH_DATABASE_URL).
 * The tenant advisory lock must make concurrent upload requests see each other's pending rows: with
 * room for exactly one, N parallel requests produce exactly one reservation.
 */
/** The optional workspace cap as an operator sets it (ALY-342 D-10). */
const CAP = 5 * 1024 ** 3;

describeDb("kb attachments on PostgreSQL (AC-30, D-126, AC-24)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  const tenant = randomUUID();
  const owner = randomUUID();
  const spaceId = randomUUID();
  const personalSpaceId = randomUUID();
  const pageId = randomUUID();
  const personalPageId = randomUUID();
  const tenant2 = randomUUID();
  const space2 = randomUUID();
  const page2 = randomUUID();
  const principal = (userId: string): KbPrincipal => ({
    userId, tenantId: tenant, teamIds: [], permissions: new Set(["documentation_items:manage"]), active: true,
  });
  const trace: Trace = { events: [], inTx: false };
  let storage: FakeStorage;
  let service: KbAttachmentsService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    storage = new FakeStorage(trace);
    const repo = new KbAttachmentsRepository(prisma);
    service = new KbAttachmentsService(new KbPageResolver(new KbPagesRepository(prisma)), repo, new KbAttachmentQuota(repo, new KbLimitsConfig({ get: (name: string) => (name === "KB_LIMIT_TENANT_ATTACHMENT_BYTES" ? CAP : undefined) } as never)), storage);
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: personalSpaceId, tenant_id: tenant, kind: "personal", owner_user_id: owner } });
    for (const [id, space, short] of [[pageId, spaceId, "att0000001"], [personalPageId, personalSpaceId, "att0000002"]] as const) {
      await prisma.kbPage.create({
        data: { id, tenant_id: tenant, space_id: space, position: "a0", short_id: short, title: "p", created_by: owner, updated_by: owner },
      });
    }
    await prisma.kbSpace.create({ data: { id: space2, tenant_id: tenant2, kind: "company" } });
    await prisma.kbPage.create({
      data: { id: page2, tenant_id: tenant2, space_id: space2, position: "a0", short_id: "att0000003", title: "p", created_by: owner, updated_by: owner },
    });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbAttachment.deleteMany({ where: { tenant_id: { in: [tenant, tenant2] } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: [tenant, tenant2] } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: [tenant, tenant2] } } });
    });
    await moduleRef?.close();
  }, 120_000);

  it("the tenant lock serializes parallel reservations: room for one means exactly one", async () => {
    const size = 1000;
    const cap = CAP;
    // fill the tenant to cap - size with one ready row on the page (other users' personal rows count the same)
    await prisma.kbAttachment.create({
      data: {
        id: randomUUID(), tenant_id: tenant, page_id: pageId, storage_key: `kb/${tenant}/${pageId}/ready/x`, filename: "f",
        mime_type: "text/plain", size_bytes: 2_000_000_000, sha256: "a".repeat(64), status: "ready", created_by: owner,
      },
    });
    // size_bytes is a 32-bit INTEGER column: the rest of the cap is stored as rows below 2^31 each
    const rest = cap - 2_000_000_000 - size;
    const half = Math.floor(rest / 2);
    for (const [n, bytes] of [[1, half], [2, rest - half]] as const) {
      await prisma.kbAttachment.create({
        data: {
          id: randomUUID(), tenant_id: tenant, page_id: personalPageId, storage_key: `kb/${tenant}/${personalPageId}/ready/y${n}`, filename: "f",
          mime_type: "text/plain", size_bytes: bytes, sha256: "b".repeat(64), status: "ready", created_by: owner,
        },
      });
    }
    const users = Array.from({ length: 6 }, () => randomUUID());
    const results = await Promise.allSettled(
      users.map((u) =>
        service.requestUpload({ tenantId: tenant, userId: u }, async () => principal(u), pageId, {
          filename: "a.txt", mime_type: "text/plain", size_bytes: size,
        }),
      ),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(5);
    for (const r of rejected) expect(r.reason.getResponse().details.limit).toBe("tenant_attachment_storage");
    const pending = await prisma.kbAttachment.count({ where: { tenant_id: tenant, status: "pending" } });
    expect(pending).toBe(1);
  }, 60_000);

  it("reserve self-cleans stale pending rows of the page, keeps young tombstones and enforces the creator cap", async () => {
    const principal2 = (userId: string): KbPrincipal => ({ ...principal(userId), tenantId: tenant2 });
    const pending = (over: Record<string, unknown>) => ({
      id: randomUUID(), tenant_id: tenant2, page_id: page2, staging_key: `kb/${tenant2}/${page2}/staging/${randomUUID()}`, filename: "f",
      mime_type: "text/plain", size_bytes: 10, status: "pending" as const, created_by: owner, ...over,
    });
    const stale = pending({ created_at: new Date(Date.now() - 3 * 3600_000), token_expires_at: new Date(Date.now() - 2 * 3600_000) });
    const tomb = pending({ created_at: new Date(Date.now() - 30 * 60_000), token_expires_at: new Date(Date.now() - 10 * 60_000) });
    await prisma.kbAttachment.createMany({ data: [stale, tomb] });
    const res = await service.requestUpload({ tenantId: tenant2, userId: owner }, async () => principal2(owner), page2, {
      filename: "a.txt", mime_type: "text/plain", size_bytes: 5,
    });
    expect(res.attachment_id).toBeTruthy();
    expect(await prisma.kbAttachment.findUnique({ where: { id: stale.id } })).toBeNull();
    expect(await prisma.kbAttachment.findUnique({ where: { id: tomb.id } })).not.toBeNull();
    // tenant wide: a stale row on another page of the same tenant is cleaned by a reserve on page B,
    // and another tenant's stale rows are never touched
    const pageB = randomUUID();
    await prisma.kbPage.create({
      data: { id: pageB, tenant_id: tenant2, space_id: space2, position: "a1", short_id: "att0000004", title: "b", created_by: owner, updated_by: owner },
    });
    const staleOtherPage = pending({ page_id: pageB, staging_key: `kb/${tenant2}/${pageB}/staging/x`, created_at: new Date(Date.now() - 3 * 3600_000), token_expires_at: new Date(Date.now() - 2 * 3600_000) });
    const staleOtherTenant = {
      ...pending({ created_at: new Date(Date.now() - 3 * 3600_000), token_expires_at: new Date(Date.now() - 2 * 3600_000) }),
      tenant_id: tenant, page_id: pageId, staging_key: `kb/${tenant}/${pageId}/staging/y`,
    };
    await prisma.kbAttachment.createMany({ data: [staleOtherPage, staleOtherTenant] });
    await service.requestUpload({ tenantId: tenant2, userId: owner }, async () => principal2(owner), page2, {
      filename: "c.txt", mime_type: "text/plain", size_bytes: 5,
    });
    expect(await prisma.kbAttachment.findUnique({ where: { id: staleOtherPage.id } })).toBeNull();
    expect(await prisma.kbAttachment.findUnique({ where: { id: staleOtherTenant.id } })).not.toBeNull();
    // creator cap: 100 MiB of pending rows younger than the token lifetime
    await prisma.kbAttachment.create({ data: pending({ size_bytes: 100 * 1024 * 1024 - 100, created_at: new Date() }) });
    const e = await service
      .requestUpload({ tenantId: tenant2, userId: owner }, async () => principal2(owner), page2, { filename: "b.txt", mime_type: "text/plain", size_bytes: 1000 })
      .then(() => null, (err) => err);
    expect(e.getResponse().details.limit).toBe("pending_attachment_bytes");
  }, 60_000);

  it("the purge contributor deletes the rows (the NO ACTION foreign key no longer blocks the page delete) and returns the keys", async () => {
    const contributor = new AttachmentsPurgeContributor(storage);
    // every page of the two tenants: earlier tests added pages (page2, a second page of tenant2) and
    // rows on them; the contributor only deletes the rows of the pages it is given
    const pages = (await prisma.kbPage.findMany({ where: { tenant_id: { in: [tenant, tenant2] } }, select: { id: true } })).map((p) => p.id);
    expect(pages).toEqual(expect.arrayContaining([pageId, personalPageId]));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      for (const c of builtinPurgeContributors()) await c.purge(tx, pages);
      await contributor.purge(tx, pages);
      await tx.kbPage.deleteMany({ where: { id: { in: pages } } });
    });
    expect(await prisma.kbAttachment.count({ where: { tenant_id: { in: [tenant, tenant2] } } })).toBe(0);
    expect(await prisma.kbPage.count({ where: { id: { in: pages } } })).toBe(0);
    await contributor.afterCommit(pages);
  }, 60_000);
});
