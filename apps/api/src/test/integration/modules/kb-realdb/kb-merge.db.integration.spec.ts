import { randomUUID } from "node:crypto";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { HttpException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { shutdownValidationPool } from "../../../../modules/kb/content-guard/index.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService, REVISION_LOG_KEEP } from "../../../../modules/kb/versions/kb-versions.service.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * Iterations of the concurrent stale saves test: env KB_MERGE_REPEAT (default 1, at most 200). ALY-54 AC-01
 * runs it 50 times under CPU load on the CI database image (ALY-54.15).
 */
function mergeRepeat(): number {
  const raw = Number(process.env.KB_MERGE_REPEAT ?? "1");
  return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 200) : 1;
}

/** Why a save was rejected, for the test log (AC-02 diagnosis): status, code, limit or rule and the message, never content. */
function rejectionOf(reason: unknown): Record<string, unknown> {
  if (reason instanceof HttpException) {
    const response = reason.getResponse();
    const body = (typeof response === "object" && response !== null ? response : {}) as {
      code?: unknown;
      message?: unknown;
      details?: { limit?: unknown; rule?: unknown };
    };
    return {
      status: reason.getStatus(),
      code: body.code,
      limit: body.details?.limit,
      rule: body.details?.rule,
      message: typeof body.message === "string" ? body.message : reason.message,
    };
  }
  const error = reason as { name?: unknown; code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  // a driver message ends with the database's reason; its first lines are the call site
  const message = typeof error?.message === "string" ? error.message.trim().split("\n").pop()?.slice(0, 200) : undefined;
  return { name: error?.name, code: error?.code, sqlState: error?.meta?.code, message };
}

/**
 * Revision log and block merge on a real PostgreSQL (ciOnly: skipped without OAUTH_DATABASE_URL):
 * the log row is written in the save transaction, the last 50 revisions are kept, a stale save
 * merges or conflicts, and two concurrent stale saves are serialized by the page lock.
 */
describeDb("kb revision log and merge on PostgreSQL (AC-11 to AC-15, AC-60)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let service: KbVersionsService;
  let pagesService: KbPagesService;
  const tenant = randomUUID();
  const spaceId = randomUUID();
  const actor = randomUUID();
  const principal: KbPrincipal = {
    userId: actor,
    tenantId: tenant,
    teamIds: [],
    permissions: new Set(["documentation_items:manage"]),
    active: true,
  };
  const web = buildSourceContext({ user: { userId: actor, tenantId: tenant, teamIds: [] } });
  const doc = (...blocks: string[]) => `${blocks.join("\n\n")}\n`;

  const newPage = async (content_md: string) =>
    (await pagesService.create(principal, web, { space: spaceId, title: "Page", content_md } as never)).id;
  const save = (pageId: string, body: Record<string, unknown>) => service.savePage(principal, web, pageId, body);
  const logOf = (pageId: string) => prisma.kbPageRevision.findMany({ where: { page_id: pageId }, orderBy: { revision: "asc" } });

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    const pagesRepository = new KbPagesRepository(prisma);
    const hooks = new KbSaveHookRegistry();
    const resolver = new KbPageResolver(pagesRepository);
    service = new KbVersionsService(new KbVersionsRepository(prisma), pagesRepository, resolver, hooks, { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    pagesService = new KbPagesService(pagesRepository, resolver, hooks, { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: tenant } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: tenant } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: tenant } });
    });
    await moduleRef?.close();
  }, 120_000);

  it("every save writes its revision-log row in the same transaction and the log keeps the last 50", async () => {
    const id = await newPage(doc("r1"));
    for (let i = 2; i <= REVISION_LOG_KEEP + 5; i += 1) {
      await save(id, { base_revision: i - 1, content_md: doc(`r${i}`) });
    }
    const log = await logOf(id);
    expect(log).toHaveLength(REVISION_LOG_KEEP);
    expect(log[log.length - 1]).toMatchObject({ revision: REVISION_LOG_KEEP + 5, content_sha256: contentSha256(doc(`r${REVISION_LOG_KEEP + 5}`)) });
    expect(log[0].revision).toBe(6);
  });

  it("merges a stale save into the current content and records the merged hash", async () => {
    const base = doc("A", "B", "C");
    const id = await newPage(base);
    await save(id, { base_revision: 1, content_md: doc("A", "B", "C-theirs") });
    const result = await save(id, { base_revision: 1, base_md: base, content_md: doc("A-mine", "B", "C") });
    expect(result).toMatchObject({ merged: true, revision: 3 });
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page.content_md).toBe(doc("A-mine", "B", "C-theirs"));
    const log = await logOf(id);
    expect(log.map((r) => r.revision)).toEqual([1, 2, 3]);
    expect(log[2].content_sha256).toBe(contentSha256(doc("A-mine", "B", "C-theirs")));
  });

  it("answers a conflict and a stale revision without writing anything", async () => {
    const base = doc("A", "B");
    const id = await newPage(base);
    await save(id, { base_revision: 1, content_md: doc("A-theirs", "B") });
    const conflict = await save(id, { base_revision: 1, base_md: base, content_md: doc("A-mine", "B") }).catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(HttpException);
    expect(((conflict as HttpException).getResponse() as { code: string }).code).toBe("KB_BLOCK_CONFLICT");
    const stale = await save(id, { base_revision: 1, content_md: "x" }).catch((e: unknown) => e);
    expect(((stale as HttpException).getResponse() as { code: string }).code).toBe("KB_STALE_REVISION");
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page.revision).toBe(2);
    expect(await logOf(id)).toHaveLength(2);
  });

  it("two concurrent stale saves of different blocks both land (serialized by the page lock; KB_MERGE_REPEAT iterations)", async () => {
    const repeat = mergeRepeat();
    const merged = doc("A-1", "B-2", "C", "D-theirs");
    const failures: Array<Record<string, unknown>> = [];
    for (let iteration = 1; iteration <= repeat; iteration += 1) {
      const base = doc("A", "B", "C", "D");
      const id = await newPage(base);
      await save(id, { base_revision: 1, content_md: doc("A", "B", "C", "D-theirs") });
      // the setup warmed the validation pool: reset it so the concurrent pair itself boots cold workers (ALY-54 D-01)
      await shutdownValidationPool();
      const results = await Promise.allSettled([
        save(id, { base_revision: 1, base_md: base, content_md: doc("A-1", "B", "C", "D") }),
        save(id, { base_revision: 1, base_md: base, content_md: doc("A", "B-2", "C", "D") }),
      ]);
      results.forEach((result, index) => {
        if (result.status !== "rejected") return;
        const rejection = { iteration, save: index + 1, ...rejectionOf(result.reason) };
        console.error(`[kb-merge] concurrent stale save rejected: ${JSON.stringify(rejection)}`);
        failures.push(rejection);
      });
      const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
      if (page.content_md !== merged || page.revision !== 4) {
        failures.push({ iteration, revision: page.revision, bothChangesLanded: page.content_md === merged });
      }
    }
    const failed = new Set(failures.map((f) => f.iteration)).size;
    console.info(`[kb-merge] concurrent stale saves: ${repeat - failed}/${repeat} iterations landed both saves`);
    expect(failures).toEqual([]);
  }, 60_000 + mergeRepeat() * 20_000);
});
