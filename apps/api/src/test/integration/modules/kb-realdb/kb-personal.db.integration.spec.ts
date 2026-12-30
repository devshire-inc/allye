import { randomUUID } from "node:crypto";
import { HttpException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KbAttachmentCopier } from "../../../../modules/kb/attachments/attachment-copy.js";
import { KbAttachmentQuota } from "../../../../modules/kb/attachments/attachment-quota.js";
import { KbAttachmentsRepository } from "../../../../modules/kb/attachments/attachments.repository.js";
import { kbObjectKey } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbCopyService } from "../../../../modules/kb/pages/copy.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbCaptureService, KB_INBOX_TITLE } from "../../../../modules/kb/personal/capture.service.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbRedactRepository } from "../../../../modules/kb/versions/redact.repository.js";
import { FakeStorage, Trace } from "../../../unit/modules/kb/attachments/fakes.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { describeKbDb as describeDb, fixturePosition, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * Personal Inbox capture and copy to space on a real PostgreSQL (ciOnly: skipped without
 * OAUTH_DATABASE_URL). Cleanup uses DELETE (never TRUNCATE); spaces need `kb.purge` set with
 * set_config(..., true). The CI database may come from `prisma db push` (no partial unique indexes), so
 * the assertions rely on the space-tree lock and the tenant lock, not on those indexes.
 */
/** The optional workspace cap as an operator sets it (ALY-342 D-10). */
const CAP = 5 * 1024 ** 3;

describeDb("kb capture and copy on PostgreSQL (AC-58, AC-59)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pages: KbPagesService;
  let capture: KbCaptureService;
  let copy: KbCopyService;
  let storage: FakeStorage;
  const trace: Trace = { events: [], inTx: false };
  const tenant = randomUUID();
  const admin = randomUUID();
  const owner = randomUUID();
  const companySpace = randomUUID();
  const otherSpace = randomUUID();
  const sourceId = randomUUID();

  const principalOf = (userId: string, perms = ["documentation_items:manage"]): KbPrincipal => ({
    userId,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(perms),
    active: true,
  });
  const as = (userId: string) => buildSourceContext({ user: { userId, tenantId: tenant, teamIds: [] } });

  const seedAttachment = async (pageId: string, id: string, size = 1000) => {
    const key = kbObjectKey({ tenantId: tenant, pageId }, "ready", id);
    storage.put(key, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png");
    await prisma.kbAttachment.create({
      data: {
        id, tenant_id: tenant, page_id: pageId, storage_key: key, filename: "a.png", mime_type: "image/png",
        size_bytes: size, sha256: "a".repeat(64), status: "ready", created_by: admin, width: 4, height: 4,
      },
    });
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    storage = new FakeStorage(trace);
    const repository = new KbPagesRepository(prisma);
    const resolver = new KbPageResolver(repository);
    const gate = new KbContentValidationGate();
    const rates = relaxedRateLimiter();
    const limits = new KbLimitsConfig({ get: (name: string) => (name === "KB_LIMIT_TENANT_ATTACHMENT_BYTES" ? CAP : undefined) } as never);
    pages = new KbPagesService(
      repository,
      resolver,
      new KbSaveHookRegistry(),
      { withMissionRef: async (s: unknown) => s } as never,
      gate,
      linkTargetsStub,
      rates,
      limits,
    );
    const attachments = new KbAttachmentsRepository(prisma);
    const copier = new KbAttachmentCopier(resolver, attachments, new KbAttachmentQuota(attachments, limits), storage, gate, limits);
    copy = new KbCopyService(pages, resolver, repository, copier, rates);
    capture = new KbCaptureService(pages, repository);

    const plan = await prisma.plan.upsert({
      where: { name: "kb-personal-db-test-plan" },
      update: {},
      create: { name: "kb-personal-db-test-plan", type: "free" },
    });
    await prisma.tenant.create({ data: { id: tenant, user_id: admin, name: "kb personal", type: "enterprise", plan_id: plan.id } });
    await prisma.kbSpace.create({ data: { id: companySpace, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: otherSpace, tenant_id: tenant, kind: "personal", owner_user_id: randomUUID() } });
    await prisma.kbPage.create({
      data: {
        id: sourceId, tenant_id: tenant, space_id: companySpace, position: "a0", short_id: "per0000001", title: "Source",
        content_md: "# Source\n", created_by: admin, updated_by: admin,
      },
    });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbAttachment.deleteMany({ where: { tenant_id: tenant } });
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: tenant } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: tenant, parent_id: { not: null } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: tenant } });
    });
    await prisma.tenant.deleteMany({ where: { id: tenant } });
    await shutdownValidationPool();
    await moduleRef?.close();
  }, 120_000);

  it("concurrent captures of one member end with one personal space and one Inbox holding every note", async () => {
    const results = [
      ...(await Promise.all([0, 1].map((i) => capture.capture(principalOf(owner, []), as(owner), { title: `n${i}`, content_md: `c${i}` })))),
      ...(await Promise.all([2, 3].map((i) => capture.capture(principalOf(owner, []), as(owner), { title: `n${i}`, content_md: `c${i}` })))),
    ];
    const spaces = await prisma.kbSpace.findMany({ where: { tenant_id: tenant, kind: "personal", owner_user_id: owner } });
    expect(spaces).toHaveLength(1);
    const inboxes = await prisma.kbPage.findMany({ where: { space_id: spaces[0].id, title: KB_INBOX_TITLE, parent_id: null } });
    expect(inboxes).toHaveLength(1);
    expect(spaces[0].inbox_page_id).toBe(inboxes[0].id);
    for (const r of results) {
      const note = await prisma.kbPage.findUniqueOrThrow({ where: { id: r.id } });
      expect(note.parent_id).toBe(inboxes[0].id);
    }
    expect(await prisma.kbPageEvent.count({ where: { page_id: inboxes[0].id, type: "created" } })).toBe(1);
  }, 60_000);

  it("recreates the Inbox when it was trashed and when it was purged", async () => {
    const member = randomUUID();
    const first = await capture.capture(principalOf(member, []), as(member), { content_md: "one" });
    const space = await prisma.kbSpace.findFirstOrThrow({ where: { tenant_id: tenant, kind: "personal", owner_user_id: member } });
    const oldInbox = space.inbox_page_id!;
    await prisma.kbPage.update({ where: { id: oldInbox }, data: { deleted_at: new Date() } });
    const second = await capture.capture(principalOf(member, []), as(member), { content_md: "two" });
    const afterTrash = (await prisma.kbSpace.findUniqueOrThrow({ where: { id: space.id } })).inbox_page_id!;
    expect(afterTrash).not.toBe(oldInbox);
    expect((await prisma.kbPage.findUniqueOrThrow({ where: { id: second.id } })).parent_id).toBe(afterTrash);
    expect((await prisma.kbPage.findUniqueOrThrow({ where: { id: first.id } })).parent_id).toBe(oldInbox);

    // purge: the page delete trigger clears the reference
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbPageEvent.deleteMany({ where: { page_id: { in: [afterTrash, second.id] } } });
      await tx.kbPageVersion.deleteMany({ where: { page_id: { in: [afterTrash, second.id] } } });
      await tx.kbPageRevision.deleteMany({ where: { page_id: { in: [afterTrash, second.id] } } });
      await tx.kbPage.deleteMany({ where: { id: { in: [second.id, afterTrash] } } });
    });
    expect((await prisma.kbSpace.findUniqueOrThrow({ where: { id: space.id } })).inbox_page_id).toBeNull();
    const third = await capture.capture(principalOf(member, []), as(member), { content_md: "three" });
    const afterPurge = (await prisma.kbSpace.findUniqueOrThrow({ where: { id: space.id } })).inbox_page_id!;
    expect(afterPurge).not.toBe(afterTrash);
    expect((await prisma.kbPage.findUniqueOrThrow({ where: { id: third.id } })).parent_id).toBe(afterPurge);
  }, 60_000);

  it("a captured note is refused for an orphaned personal space (KB_NOT_FOUND)", async () => {
    const departed = randomUUID();
    await capture.capture(principalOf(departed, []), as(departed), { content_md: "hello" });
    await prisma.kbSpace.updateMany({ where: { tenant_id: tenant, kind: "personal", owner_user_id: departed }, data: { orphaned_at: new Date() } });
    await expect(capture.capture(principalOf(departed, []), as(departed), { content_md: "again" })).rejects.toMatchObject({ status: 404 });
  }, 60_000);

  it("copy duplicates attachments as own rows, rewrites ids, records copied_from and survives the source purge", async () => {
    const a = randomUUID();
    const b = randomUUID();
    await seedAttachment(sourceId, a, 1500);
    await seedAttachment(sourceId, b, 2500);
    await prisma.kbPage.update({
      where: { id: sourceId },
      data: { content_md: `# Source\n\n![a](kb-attachment:${a})\n\n![b](kb-attachment:${b})\n` },
    });
    const out = await copy.copy(principalOf(admin), as(admin), sourceId, { space: companySpace });
    const copied = await prisma.kbPage.findUniqueOrThrow({ where: { id: out.id } });
    expect(copied.content_md).not.toContain(a);
    expect(copied.content_md).not.toContain(b);
    const rows = await prisma.kbAttachment.findMany({ where: { page_id: out.id } });
    expect(rows).toHaveLength(2);
    expect(rows.reduce((n, r) => n + r.size_bytes, 0)).toBe(4000);
    for (const row of rows) {
      expect(row.status).toBe("ready");
      expect(row.storage_key).toBe(kbObjectKey({ tenantId: tenant, pageId: out.id }, "ready", row.id));
      expect(copied.content_md).toContain(`kb-attachment:${row.id}`);
      expect(storage.objects.has(row.storage_key!)).toBe(true);
    }
    const event = await prisma.kbPageEvent.findFirstOrThrow({ where: { page_id: out.id, type: "copied_from" } });
    expect(event.related_page_id).toBe(sourceId);
    expect(copied.index_dirty_at).not.toBeNull();

    // purge of the source rows and objects leaves the copy intact
    await prisma.kbAttachment.deleteMany({ where: { id: { in: [a, b] } } });
    expect(await prisma.kbAttachment.count({ where: { page_id: out.id } })).toBe(2);
  }, 60_000);

  it("the tenant lock serializes parallel copies: room for exactly one duplicated attachment set", async () => {
    const src = randomUUID();
    await prisma.kbPage.create({
      data: { id: src, tenant_id: tenant, space_id: companySpace, position: fixturePosition("per-quota"), short_id: "per0000002", title: "Quota", created_by: admin, updated_by: admin },
    });
    const att = randomUUID();
    await seedAttachment(src, att, 1_000);
    await prisma.kbPage.update({ where: { id: src }, data: { content_md: `![x](kb-attachment:${att})` } });
    const used = await prisma.kbAttachment.aggregate({ where: { tenant_id: tenant }, _sum: { size_bytes: true } });
    const cap = CAP;
    const room = 1_500; // one copy of 1,000 bytes fits, two do not
    let fill = cap - (used._sum.size_bytes ?? 0) - room;
    expect(fill).toBeGreaterThan(0);
    while (fill > 0) {
      const size = Math.min(fill, 2_000_000_000); // size_bytes is a 32-bit column
      fill -= size;
      await prisma.kbAttachment.create({
        data: {
          id: randomUUID(), tenant_id: tenant, page_id: src, storage_key: `kb/${tenant}/${src}/ready/${randomUUID()}`, filename: "f",
          mime_type: "text/plain", size_bytes: size, sha256: "c".repeat(64), status: "ready", created_by: admin,
        },
      });
    }
    const users = Array.from({ length: 4 }, () => randomUUID());
    const results = await Promise.allSettled(users.map((u) => copy.copy(principalOf(u), as(u), src, { space: companySpace })));
    const ok = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(ok.length).toBeLessThanOrEqual(1); // never two: the room holds one duplicated set
    for (const r of rejected) {
      // a refusal is a kb error: the quota, or the (tolerated) space contention; anything else is a failure
      expect(r.reason).toBeInstanceOf(HttpException);
      const details = (r.reason as HttpException).getResponse() as { details?: { limit?: string } };
      expect(["tenant_attachment_storage", "space_write_contention"]).toContain(details.details?.limit);
    }
    // the refused copies left neither pending rows nor objects of a page that does not exist
    const pageIds = new Set((await prisma.kbPage.findMany({ where: { tenant_id: tenant }, select: { id: true } })).map((p) => p.id));
    const leaked = [...storage.objects.keys()].filter((key) => !pageIds.has(key.split("/")[2] ?? ""));
    expect(leaked).toEqual([]);
    expect(await prisma.kbAttachment.count({ where: { tenant_id: tenant, status: "pending" } })).toBe(0);
  }, 90_000);

  it("the copied_from chain lists copies and copies of copies for the redaction of the source", async () => {
    const root = await pages.create(principalOf(admin), as(admin), { space: companySpace, title: "Root", content_md: "root" } as never);
    const first = await copy.copy(principalOf(admin), as(admin), root.id, { space: companySpace });
    const second = await copy.copy(principalOf(admin), as(admin), first.id, { space: companySpace });
    const listed = await new KbRedactRepository(prisma).listReadableCopies(principalOf(admin), root.id, 50);
    expect(listed.map((c) => c.id).sort()).toEqual([first.id, second.id].sort());
  }, 60_000);

  it("a read of a copy carries copied_from only for a caller who can read the live source (ALY-54 AC-06)", async () => {
    // A company source copied into a member's personal space.
    const member = randomUUID();
    const source = await pages.create(principalOf(admin), as(admin), { space: companySpace, title: "Release runbook", content_md: "steps" } as never);
    const copied = await copy.copy(principalOf(member), as(member), source.id, { space: "~me" });
    const read = await pages.get(principalOf(member), copied.id);
    expect(read.copied_from).toEqual({ short_id: source.short_id, url_path: `/kb/_company/release-runbook-${source.short_id}` });
    expect(Object.keys(read.copied_from!).sort()).toEqual(["short_id", "url_path"]);
    const byPath = await pages.resolveByPath(principalOf(member), copied.url_path);
    expect(byPath.copied_from).toEqual(read.copied_from);

    // The owner still reads the copy without documentation rights, but no longer the source: key absent.
    const noDocRead = await pages.get(principalOf(member, []), copied.id);
    expect("copied_from" in noDocRead).toBe(false);

    // A source in another user's personal space is never shown to a reader of the copy.
    const author = randomUUID();
    const notes = await pages.create(principalOf(author), as(author), { space: "~me", title: "My notes", content_md: "mine" } as never);
    const shared = await copy.copy(principalOf(author), as(author), notes.id, { space: companySpace });
    expect((await pages.get(principalOf(author), shared.id)).copied_from).toEqual({
      short_id: notes.short_id,
      url_path: `/kb/~me/my-notes-${notes.short_id}`,
    });
    expect("copied_from" in (await pages.get(principalOf(admin), shared.id))).toBe(false);

    // Several copied_from events: the latest one names the source.
    const later = await pages.create(principalOf(admin), as(admin), { space: companySpace, title: "Later source", content_md: "x" } as never);
    await prisma.kbPageEvent.create({
      data: {
        id: randomUUID(), tenant_id: tenant, page_id: copied.id, type: "copied_from", actor_id: member, source: "human",
        related_page_id: later.id, version: 1, at: new Date(Date.now() + 60_000),
      },
    });
    expect((await pages.get(principalOf(member), copied.id)).copied_from?.short_id).toBe(later.short_id);

    // A trashed source, then a purged one: key absent.
    await prisma.kbPage.update({ where: { id: later.id }, data: { deleted_at: new Date() } });
    expect("copied_from" in (await pages.get(principalOf(member), copied.id))).toBe(false);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbPageEvent.deleteMany({ where: { page_id: later.id } });
      await tx.kbPageVersion.deleteMany({ where: { page_id: later.id } });
      await tx.kbPageRevision.deleteMany({ where: { page_id: later.id } });
      await tx.kbPage.deleteMany({ where: { id: later.id } });
    });
    const afterPurge = await pages.get(principalOf(member), copied.id);
    expect("copied_from" in afterPurge).toBe(false);
    expect(afterPurge.id).toBe(copied.id);
  }, 60_000);
});
