import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KbAttachmentsRepository } from "../../../../modules/kb/attachments/attachments.repository.js";
import { kbObjectKey } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { KbAttachmentOrphanSweeper } from "../../../../modules/kb/attachments/orphans.sweeper.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { KbSweeperLock } from "../../../../modules/kb/sweepers/sweeper-lock.js";
import { FakeStorage, Trace } from "../../../unit/modules/kb/attachments/fakes.js";
import { describeKbDb as describeDb, fixturePosition } from "./kb-db.harness.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/**
 * Orphan sweep on a real PostgreSQL (CI only, skipped without OAUTH_DATABASE_URL): the SQL prefilter
 * (age, live page, page not edited and no version saved within 30 days), the reference decision by the
 * guard's extractor over the current content and every version of the attachment's OWN page, the
 * 1 h / 2 h / 30 day boundaries, the trashed-page rule and tenant isolation. Every sweep is
 * restricted to this test's tenants so rows of a shared database are never touched.
 */
describeDb("kb attachment orphan sweeper on PostgreSQL (AC-33)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let storage: FakeStorage;
  let sweeper: KbAttachmentOrphanSweeper;
  const trace: Trace = { events: [], inTx: false };
  const tenant = randomUUID();
  const tenant2 = randomUUID();
  const user = randomUUID();
  const space = randomUUID();
  const space2 = randomUUID();
  const pageA = randomUUID(); // live page with versions
  const pageB = randomUUID(); // another live page of the same space (never consulted for A's attachments)
  const pageTrashed = randomUUID();
  const pageEdited = randomUUID(); // edited yesterday: nothing on it is swept
  const pageSession = randomUUID(); // old page, but a version was saved yesterday (open coalesced session)
  const pageT2 = randomUUID();
  const id = {
    inCurrent: randomUUID(),
    inVersion: randomUUID(),
    unreferenced: randomUUID(),
    unreferencedYoung: randomUUID(),
    mentionedOnlyByOtherPage: randomUUID(),
    encodedRef: randomUUID(),
    editedYesterday: randomUUID(),
    sessionYesterday: randomUUID(),
    onTrashedPage: randomUUID(),
    otherTenant: randomUUID(),
  };

  const ready = (attachmentId: string, pageId: string, tenantId: string, ageMs: number) => ({
    id: attachmentId, tenant_id: tenantId, page_id: pageId, storage_key: kbObjectKey({ tenantId, pageId }, "ready", attachmentId),
    filename: "f.txt", mime_type: "text/plain", size_bytes: 10, sha256: "a".repeat(64), status: "ready" as const, created_by: user,
    created_at: new Date(Date.now() - ageMs),
  });
  const pending = (attachmentId: string, pageId: string, ageMs: number) => ({
    id: attachmentId, tenant_id: tenant, page_id: pageId, staging_key: kbObjectKey({ tenantId: tenant, pageId }, "staging", attachmentId),
    filename: "f.txt", mime_type: "text/plain", size_bytes: 10, status: "pending" as const, created_by: user,
    token_expires_at: new Date(Date.now() - ageMs + 15 * 60_000), created_at: new Date(Date.now() - ageMs),
  });

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    storage = new FakeStorage(trace);
    sweeper = new KbAttachmentOrphanSweeper(new KbSweeperLock(prisma), new KbAttachmentsRepository(prisma), storage, new KbContentValidationGate());
    await prisma.kbSpace.create({ data: { id: space, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: space2, tenant_id: tenant2, kind: "company" } });
    const page = (pid: string, tenantId: string, spaceId: string, short: string, content: string, deleted: Date | null = null) =>
      prisma.kbPage.create({
        data: {
          id: pid, tenant_id: tenantId, space_id: spaceId, position: fixturePosition(short), short_id: short, title: "p", content_md: content,
          created_by: user, updated_by: user, deleted_at: deleted,
        },
      });
    await page(pageA, tenant, space, "orp0000001", `see ![a](kb-attachment:${id.inCurrent}) and [b](kb%2Dattachment:${id.encodedRef.replace(/-/g, "%2D")})`);
    await page(pageB, tenant, space, "orp0000002", `other page links ![x](kb-attachment:${id.mentionedOnlyByOtherPage})`);
    await page(pageTrashed, tenant, space, "orp0000003", "", new Date());
    await page(pageT2, tenant2, space2, "orp0000004", "");
    await page(pageEdited, tenant, space, "orp0000005", "no references");
    await page(pageSession, tenant, space, "orp0000006", "the reference was removed yesterday");
    // pages count as not edited for 40 days, except the one edited yesterday
    await prisma.$executeRaw`UPDATE kb_pages SET updated_at = now() - interval '40 days' WHERE tenant_id IN (${tenant}, ${tenant2}) AND id <> ${pageEdited}`;
    await prisma.$executeRaw`UPDATE kb_pages SET updated_at = now() - interval '1 day' WHERE id = ${pageEdited}`;
    await prisma.kbPageVersion.create({
      data: {
        tenant_id: tenant, page_id: pageA, version: 1, title: "p", content_md: `old ![v](kb-attachment:${id.inVersion})`, source: "human",
        actor_id: user, started_at: new Date(Date.now() - 40 * DAY), last_save_at: new Date(Date.now() - 40 * DAY),
      },
    });
    await prisma.kbPageVersion.create({
      data: {
        tenant_id: tenant, page_id: pageSession, version: 1, title: "p", content_md: `![s](kb-attachment:${id.sessionYesterday})`,
        source: "human", actor_id: user, started_at: new Date(Date.now() - DAY), last_save_at: new Date(Date.now() - DAY),
      },
    });
    await prisma.kbAttachment.createMany({
      data: [
        ready(id.inCurrent, pageA, tenant, 40 * DAY),
        ready(id.inVersion, pageA, tenant, 40 * DAY),
        ready(id.unreferenced, pageA, tenant, 31 * DAY),
        ready(id.unreferencedYoung, pageA, tenant, 29 * DAY),
        ready(id.mentionedOnlyByOtherPage, pageA, tenant, 40 * DAY),
        ready(id.encodedRef, pageA, tenant, 40 * DAY),
        ready(id.editedYesterday, pageEdited, tenant, 40 * DAY),
        ready(id.sessionYesterday, pageSession, tenant, 40 * DAY),
        ready(id.onTrashedPage, pageTrashed, tenant, 40 * DAY),
        ready(id.otherTenant, pageT2, tenant2, 40 * DAY),
      ],
    });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbAttachment.deleteMany({ where: { tenant_id: { in: [tenant, tenant2] } } });
    // version rows go with their pages (the delete guard allows the cascade of a page delete)
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: [tenant, tenant2] } } });
    await shutdownValidationPool();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: [tenant, tenant2] } } });
    });
    await moduleRef?.close();
  }, 120_000);

  const exists = async (attachmentId: string) => (await prisma.kbAttachment.findUnique({ where: { id: attachmentId } })) !== null;

  it("30 days: deletes only ready rows of a live page that neither the current content nor any version of that page mentions", async () => {
    for (const [attachmentId, pageId] of [[id.unreferenced, pageA], [id.inCurrent, pageA]] as const) {
      storage.put(kbObjectKey({ tenantId: tenant, pageId }, "ready", attachmentId), new Uint8Array([1]));
    }
    const summary = await sweeper.runOnce({ tenantIds: [tenant] });
    expect(summary.orphans).toBe(2);
    expect(await exists(id.unreferenced)).toBe(false);
    // a mention on ANOTHER page protects nothing: only the attachment's own page and its versions count
    expect(await exists(id.mentionedOnlyByOtherPage)).toBe(false);
    expect(storage.objects.has(kbObjectKey({ tenantId: tenant, pageId: pageA }, "ready", id.unreferenced))).toBe(false);
    // kept: referenced by the current content, by a version, by an encoded reference the guard accepts
    expect(await exists(id.inCurrent)).toBe(true);
    expect(await exists(id.inVersion)).toBe(true);
    expect(await exists(id.encodedRef)).toBe(true);
    // kept: the page was edited yesterday, or a version was saved yesterday (open session), whatever they say now
    expect(await exists(id.editedYesterday)).toBe(true);
    expect(await exists(id.sessionYesterday)).toBe(true);
    // kept: younger than 30 days
    expect(await exists(id.unreferencedYoung)).toBe(true);
    // kept: page in the trash (restorable); other tenant out of scope
    expect(await exists(id.onTrashedPage)).toBe(true);
    expect(await exists(id.otherTenant)).toBe(true);
  }, 60_000);

  it("the rows of another tenant are only swept when that tenant is in scope", async () => {
    const summary = await sweeper.runOnce({ tenantIds: [tenant2] });
    expect(summary.orphans).toBe(1);
    expect(await exists(id.otherTenant)).toBe(false);
  });

  it("pending: objects at 1 h, row only past 2 h; younger rows are untouched; ready rows lose a stray staging object", async () => {
    const young = randomUUID();
    const ninety = randomUUID();
    const oneFifty = randomUUID();
    const readyWithStray = randomUUID();
    await prisma.kbAttachment.createMany({
      data: [
        pending(young, pageA, 30 * 60_000),
        pending(ninety, pageA, 90 * 60_000),
        pending(oneFifty, pageA, 150 * 60_000),
        ready(readyWithStray, pageA, tenant, 2 * HOUR),
      ],
    });
    const scope = { tenantId: tenant, pageId: pageA };
    for (const attachmentId of [young, ninety, oneFifty, readyWithStray]) storage.put(kbObjectKey(scope, "staging", attachmentId), new Uint8Array([1]));
    storage.put(kbObjectKey(scope, "ready", readyWithStray), new Uint8Array([2]));
    const summary = await sweeper.runOnce({ tenantIds: [tenant] });
    expect(summary.pendingRows).toBe(1);
    expect(await exists(young)).toBe(true);
    expect(await exists(ninety)).toBe(true); // 1 h < age < 2 h: tombstone semantics keep the row
    expect(await exists(oneFifty)).toBe(false);
    expect(storage.objects.has(kbObjectKey(scope, "staging", young))).toBe(true);
    expect(storage.objects.has(kbObjectKey(scope, "staging", ninety))).toBe(false);
    expect(storage.objects.has(kbObjectKey(scope, "staging", oneFifty))).toBe(false);
    expect(storage.objects.has(kbObjectKey(scope, "staging", readyWithStray))).toBe(false);
    expect(storage.objects.has(kbObjectKey(scope, "ready", readyWithStray))).toBe(true);
    expect(await exists(readyWithStray)).toBe(true);
  }, 60_000);
});
