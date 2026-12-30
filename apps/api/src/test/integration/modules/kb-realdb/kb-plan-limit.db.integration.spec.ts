import { randomUUID } from "node:crypto";
import { LoggerService } from "../../../../common/logging/logger.service.js";
import { PlanLimitsService } from "../../../../common/plan-limits/plan-limits.service.js";
import { PlanUsageRepository } from "../../../../common/plan-limits/plan-usage.repository.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KbAttachmentCopier } from "../../../../modules/kb/attachments/attachment-copy.js";
import { KbAttachmentQuota } from "../../../../modules/kb/attachments/attachment-quota.js";
import { KbAttachmentsRepository } from "../../../../modules/kb/attachments/attachments.repository.js";
import { kbObjectKey } from "../../../../modules/kb/attachments/kb-object-storage.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { KbCopyService } from "../../../../modules/kb/pages/copy.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import { KbCaptureService } from "../../../../modules/kb/personal/capture.service.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbTrashRepository } from "../../../../modules/kb/trash/kb-trash.repository.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { FakeStorage } from "../../../unit/modules/kb/attachments/fakes.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * ALY-342 AC-10, AC-11 and AC-17 for knowledge base pages on a real PostgreSQL, with the real services and a plan of
 * 5 pages. ciOnly: skipped without OAUTH_DATABASE_URL. Only the object storage is a fake.
 */
describeDb("plan limit of knowledge base pages (ALY-342)", () => {
  const LIMIT = 5;
  const prisma = new PrismaService();
  const limits = new PlanLimitsService(prisma);
  const storage = new FakeStorage({ events: [], inTx: false });
  const repository = new KbPagesRepository(prisma);
  const resolver = new KbPageResolver(repository);
  const gate = new KbContentValidationGate();
  const rates = relaxedRateLimiter();
  const hooks = new KbSaveHookRegistry();
  const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
  const pages = new KbPagesService(repository, resolver, hooks, missionRefs, gate, linkTargetsStub, rates, relaxedLimitsConfig(), limits);
  const trash = new KbTrashService(repository, new KbTrashRepository(prisma), resolver, hooks, rates, relaxedLimitsConfig(), limits);
  const attachments = new KbAttachmentsRepository(prisma);
  const quota = new KbAttachmentQuota(attachments, undefined, limits);
  const copies = new KbCopyService(pages, resolver, repository, new KbAttachmentCopier(resolver, attachments, quota, storage, gate, relaxedLimitsConfig()), rates);
  const captures = new KbCaptureService(pages, repository);

  let tenant: string;
  let person: string;
  let space: string;
  let planId: string;

  const principal = (): KbPrincipal => ({ userId: person, tenantId: tenant, teamIds: [], permissions: new Set(["documentation_items:manage"]), active: true });
  const source = () => buildSourceContext({ user: { userId: person, tenantId: tenant, teamIds: [] } });
  const create = (over: Record<string, unknown> = {}) => pages.create(principal(), source(), { space, title: "Page", ...over } as never);
  const createMany = async (n: number) => {
    for (let i = 0; i < n; i += 1) await create();
  };
  /** Holds the plan lock until both creations wait for it, so they meet for certain. */
  const together = async (...creations: Array<() => Promise<unknown>>) => {
    let answers: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await prisma.$transaction(async (tx) => {
      await new PlanUsageRepository().lock(tx, tenant, "max_kb_pages");
      answers = Promise.allSettled(creations.map((create) => create()));
      let waiting = 0;
      for (let tries = 0; waiting < creations.length && tries < 150; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const [row] = await tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        waiting = row.n;
      }
      expect(waiting).toBe(creations.length);
    });
    return answers!;
  };
  const live = () => prisma.kbPage.count({ where: { tenant_id: tenant, deleted_at: null } });
  const refused = (current: number, requested?: number) => ({
    status: 403,
    response: { code: "PLAN_LIMIT_REACHED", details: { feature: "max_kb_pages", limit: LIMIT, current, ...(requested ? { requested } : {}) } },
  });

  beforeEach(async () => {
    jest.spyOn(LoggerService, "logInfo").mockImplementation(() => undefined);
    [tenant, person] = [randomUUID(), randomUUID()];
    planId = (await prisma.plan.create({ data: { name: `kb pages ${tenant}`, type: "free", plan_features: { create: { feature_name: "max_kb_pages", limit_value: LIMIT } } } })).id;
    const email = `${person}@example.invalid`;
    await prisma.user.create({ data: { id: person, email, name: "P", type: "enterprise" } });
    await prisma.tenant.create({ data: { id: tenant, user_id: person, name: "kb plan", type: "enterprise", plan_id: planId } });
    await prisma.tenantUser.create({ data: { tenant_id: tenant, user_id: person, email, name: "P", status: "active" } });
    space = (await prisma.kbSpace.create({ data: { tenant_id: tenant, kind: "company" } })).id;
  });

  afterEach(async () => {
    const mine = { where: { tenant_id: tenant } };
    await prisma.kbAttachment.deleteMany(mine);
    await prisma.kbPageEvent.deleteMany(mine);
    await prisma.kbPage.deleteMany({ where: { tenant_id: tenant, parent_id: { not: null } } });
    await prisma.kbPage.deleteMany(mine);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany(mine);
    });
    await prisma.tenantUser.deleteMany(mine);
    await prisma.tenant.delete({ where: { id: tenant } });
    await prisma.user.delete({ where: { id: person } });
    await prisma.planFeature.deleteMany({ where: { plan_id: planId } });
    await prisma.plan.delete({ where: { id: planId } });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await shutdownValidationPool();
    await prisma.$disconnect();
  });

  it("AC-10: at the limit a create, a copy and a capture are refused and leave no page, version or copied file", async () => {
    const original = await create();
    const file = randomUUID();
    const key = kbObjectKey({ tenantId: tenant, pageId: original.id }, "ready", file);
    storage.put(key, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png");
    await prisma.kbAttachment.create({
      data: { id: file, tenant_id: tenant, page_id: original.id, storage_key: key, filename: "a.png", mime_type: "image/png", size_bytes: 1000, sha256: "a".repeat(64), status: "ready", created_by: person, width: 4, height: 4 },
    });
    await prisma.kbPage.update({ where: { id: original.id }, data: { content_md: `![a](kb-attachment:${file})\n` } });
    await createMany(LIMIT - 1);
    const objects = [...storage.objects.keys()];
    const versions = await prisma.kbPageVersion.count({ where: { tenant_id: tenant } });

    await expect(create()).rejects.toMatchObject(refused(LIMIT));
    await expect(copies.copy(principal(), source(), original.id, { space })).rejects.toMatchObject(refused(LIMIT));
    await expect(captures.capture(principal(), source(), { content_md: "note" })).rejects.toMatchObject(refused(LIMIT, 2));

    expect(await prisma.kbPage.count({ where: { tenant_id: tenant } })).toBe(LIMIT);
    expect(await prisma.kbPageVersion.count({ where: { tenant_id: tenant } })).toBe(versions);
    expect(await prisma.kbAttachment.count({ where: { tenant_id: tenant } })).toBe(1);
    expect([...storage.objects.keys()]).toEqual(objects);
  });

  it("the first note needs a place for the Inbox too, a later one only its own", async () => {
    await createMany(LIMIT - 1);
    await expect(captures.capture(principal(), source(), { content_md: "one" })).rejects.toMatchObject(refused(LIMIT - 1, 2));
    expect(await live()).toBe(LIMIT - 1);

    await prisma.kbPage.updateMany({ where: { tenant_id: tenant }, data: { deleted_at: new Date() } });
    await createMany(LIMIT - 3);
    await captures.capture(principal(), source(), { content_md: "one" });
    await captures.capture(principal(), source(), { content_md: "two" });
    expect(await live()).toBe(LIMIT);
  });

  it("AC-11: a trashed group comes back only when all of it fits", async () => {
    const top = await create();
    await create({ parent: top.id });
    await create({ parent: top.id });
    expect((await trash.delete(principal(), source(), top.id)).deleted_count).toBe(3);
    await createMany(LIMIT - 2);

    await expect(trash.restore(principal(), source(), top.id)).rejects.toMatchObject(refused(LIMIT - 2, 3));
    expect(await prisma.kbPage.count({ where: { tenant_id: tenant, deleted_at: { not: null } } })).toBe(3);

    const extra = await prisma.kbPage.findFirstOrThrow({ where: { tenant_id: tenant, deleted_at: null } });
    await trash.delete(principal(), source(), extra.id);
    await trash.restore(principal(), source(), top.id);
    expect(await live()).toBe(LIMIT);
  });

  it("AC-17: of two pages for the last place, in two spaces, exactly one is created", async () => {
    await createMany(LIMIT - 1);
    // the personal space has its own tree lock, so only the plan lock can decide
    const answers = await together(() => create(), () => create({ space: "~me" }));

    expect(answers.map((a) => a.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(answers.find((a) => a.status === "rejected")).toMatchObject({ reason: refused(LIMIT) });
    expect(await live()).toBe(LIMIT);
  });
});
