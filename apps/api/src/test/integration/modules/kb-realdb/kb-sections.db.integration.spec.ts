import { randomUUID } from "node:crypto";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { HttpException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { KbContentValidationGate } from "../../../../modules/kb/content/content-validation-gate.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbSectionsService } from "../../../../modules/kb/sections/kb-sections.service.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * Section writes on a real PostgreSQL (ciOnly: skipped without OAUTH_DATABASE_URL): the splice is
 * written through the session engine (page row, version row, revision-log row in one transaction),
 * a stale base is never merged, and two concurrent writes on the same base serialize on the page
 * lock so exactly one lands.
 */
describeDb("kb section writes on PostgreSQL (AC-20, AC-21)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let sections: KbSectionsService;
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
  const PAGE = "# Guide\n\nintro\n\n## Setup\n\nsetup text\n\n## Usage\n\nusage text\n";
  const SETUP = "## Setup\n\nsetup text\n\n";

  const newPage = async () => (await pagesService.create(principal, web, { space: spaceId, title: "Page", content_md: PAGE } as never)).id;
  const codeOf = (e: unknown) => ((e as HttpException).getResponse() as { code: string }).code;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    const pagesRepository = new KbPagesRepository(prisma);
    const hooks = new KbSaveHookRegistry();
    const resolver = new KbPageResolver(pagesRepository);
    const missionRefs = { withMissionRef: async (s: unknown) => s } as never;
    const gate = new KbContentValidationGate();
    const versions = new KbVersionsService(new KbVersionsRepository(prisma), pagesRepository, resolver, hooks, missionRefs, gate, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    sections = new KbSectionsService(versions, pagesRepository, resolver, missionRefs, gate, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    pagesService = new KbPagesService(pagesRepository, resolver, hooks, missionRefs, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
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

  it("replace splices the section, bumps the revision once and logs the hash of the spliced page", async () => {
    const id = await newPage();
    const read = await sections.readSection(principal, id, { path: ["Guide", "Setup"] });
    expect(read.text).toBe(SETUP);
    const result = await sections.writeSection(principal, web, id, {
      path: ["Guide", "Setup"], mode: "replace", text: "new setup\n", base_revision: 1, base_section_sha256: read.section_sha256,
    });
    expect(result).toMatchObject({ id, revision: 2 });
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    const expected = PAGE.replace(SETUP, "## Setup\n\nnew setup\n\n");
    expect(page.content_md).toBe(expected);
    const log = await prisma.kbPageRevision.findMany({ where: { page_id: id }, orderBy: { revision: "asc" } });
    expect(log[log.length - 1]).toMatchObject({ revision: 2, content_sha256: contentSha256(expected) });
    const versionRows = await prisma.kbPageVersion.findMany({ where: { page_id: id } });
    expect(versionRows).toHaveLength(1); // same session: the open version row is updated
  });

  it("two concurrent writes on the same base: one lands, the other is KB_STALE_REVISION", async () => {
    const id = await newPage();
    const write = (text: string) =>
      sections.writeSection(principal, web, id, { path: ["Guide", "Usage"], mode: "append", text, base_revision: 1 });
    const results = await Promise.allSettled([write("one"), write("two")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(codeOf(rejected.reason)).toBe("KB_STALE_REVISION");
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page.revision).toBe(2);
  });

  it("a stale base is never merged and writes nothing", async () => {
    const id = await newPage();
    await sections.writeSection(principal, web, id, { path: ["Guide"], mode: "append", text: "tail", base_revision: 1 });
    const stale = await sections
      .writeSection(principal, web, id, { path: ["Guide", "Usage"], mode: "append", text: "x", base_revision: 1 })
      .catch((e: unknown) => e);
    expect(codeOf(stale)).toBe("KB_STALE_REVISION");
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page.revision).toBe(2);
  });
});
