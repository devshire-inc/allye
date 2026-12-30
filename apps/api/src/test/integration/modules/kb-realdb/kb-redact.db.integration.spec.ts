import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../modules/kb/pages/save-hooks.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { KbVersionsRepository } from "../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService, runWithSessionRetry } from "../../../../modules/kb/versions/kb-versions.service.js";
import { KbRedactRepository } from "../../../../modules/kb/versions/redact.repository.js";
import { KbRedactService, REDACTION_PLACEHOLDER } from "../../../../modules/kb/versions/redact.service.js";
import { linkTargetsStub } from "../../../unit/modules/kb/links/link-targets-stub.js";
import { REDACTION_PLACEHOLDER as PLACEHOLDER } from "../../../../modules/kb/content-guard/redaction-placeholder.js";
import { describeKbDb as describeDb, relaxedLimitsConfig, relaxedRateLimiter } from "./kb-db.harness.js";

/**
 * String redaction (ALY-42.20, AC-25, D-125) on a real PostgreSQL (CI only: skipped without
 * OAUTH_DATABASE_URL). Cleanup uses DELETE; spaces need `kb.purge` set with set_config(..., true).
 */
describeDb("kb redaction on PostgreSQL (AC-25)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let versions: KbVersionsService;
  let pagesService: KbPagesService;
  let redact: KbRedactService;
  const tenant = randomUUID();
  const spaceId = randomUUID();
  const otherSpaceId = randomUUID();
  const actorA = randomUUID();
  const actorB = randomUUID();
  // Redaction exists for strings the content guard does NOT classify (the guard rejects `sk-...`
  // tokens at create time): an ordinary hyphenated phrase, same shape as the other needles below.
  const SECRET = "amber-falcon-lantern-42";
  const principal: KbPrincipal = {
    userId: actorA, tenantId: tenant, teamIds: [], permissions: new Set(["documentation_items:manage"]), active: true,
  };
  const as = (userId: string) => buildSourceContext({ user: { userId, tenantId: tenant, teamIds: [] } });

  const newPage = async (title: string, content_md: string) =>
    (await pagesService.create(principal, as(actorA), { space: spaceId, title, content_md } as never)).id;
  const save = (pageId: string, userId: string, title: string, contentMd: string) =>
    runWithSessionRetry(() =>
      pagesRepository.transaction((tx) =>
        versions.applySave(tx, { tenantId: tenant, pageId, source: as(userId), title, contentMd }),
      ),
    );
  const addChunk = (pageId: string, text: string) =>
    prisma.$executeRaw`
      INSERT INTO kb_chunks (id, tenant_id, space_id, page_id, ordinal, breadcrumb, text, content_hash, page_revision)
      VALUES (${randomUUID()}, ${tenant}, ${spaceId}, ${pageId}, 0, 'Page', ${text}, ${"a".repeat(64)}, 1)`;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    pagesRepository = new KbPagesRepository(prisma);
    const versionsRepository = new KbVersionsRepository(prisma);
    const hooks = new KbSaveHookRegistry();
    const resolver = new KbPageResolver(pagesRepository);
    versions = new KbVersionsService(versionsRepository, pagesRepository, resolver, hooks, { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    pagesService = new KbPagesService(pagesRepository, resolver, hooks, { withMissionRef: async (s: unknown) => s } as never, undefined, linkTargetsStub, relaxedRateLimiter(), relaxedLimitsConfig());
    redact = new KbRedactService(versionsRepository, versions, pagesRepository, resolver, new KbRedactRepository(prisma), linkTargetsStub, relaxedRateLimiter());
    await prisma.kbSpace.create({ data: { id: spaceId, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: otherSpaceId, tenant_id: tenant, kind: "personal", owner_user_id: randomUUID() } });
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

  it("replaces the string in the page and every version, deletes the chunks and logs the new hash", async () => {
    const id = await newPage(`Keys ${SECRET}`, `# Keys\n\nfirst ${SECRET}\n`);
    await save(id, actorB, "Keys", `second ${SECRET} and ${SECRET}\n`);
    await save(id, actorA, "Keys", `third ${SECRET}\n`); // open row
    await addChunk(id, `chunk with ${SECRET} inside`);
    const before = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    const rowsBefore = await prisma.kbPageVersion.findMany({ where: { page_id: id }, orderBy: { version: "asc" } });
    expect(rowsBefore.every((r) => r.redacted_at === null)).toBe(true);

    const result = await redact.redact(principal, as(actorA), id, { text: SECRET });
    expect(result).toEqual({ versions_changed: 3, page_changed: true, copies: [] });

    const rows = await prisma.kbPageVersion.findMany({ where: { page_id: id }, orderBy: { version: "asc" } });
    for (const r of rows) {
      expect(r.content_md).not.toContain(SECRET);
      expect(r.title).not.toContain(SECRET);
      expect(r.redacted_at).not.toBeNull();
      expect(r.closed_at).not.toBeNull();
    }
    expect(rows[1].content_md).toBe(`second ${REDACTION_PLACEHOLDER} and ${REDACTION_PLACEHOLDER}\n`);
    const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    expect(page.content_md).toBe(`third ${REDACTION_PLACEHOLDER}\n`);
    expect(page.version).toBe(before.version);
    expect(page.revision).toBe(before.revision + 1);
    expect(page.index_dirty_at).not.toBeNull();

    // the revision log holds only the hash of the new current revision
    const log = await prisma.kbPageRevision.findMany({ where: { page_id: id } });
    expect(log).toEqual([expect.objectContaining({ revision: page.revision, content_sha256: contentSha256(page.content_md) })]);

    // chunks gone: a full-text query for the string returns no row of the page
    const hits = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM kb_chunks
       WHERE page_id = ${id} AND tsv @@ plainto_tsquery('simple', ${SECRET})`;
    expect(hits[0].n).toBe(0);
    expect(await prisma.kbChunk.count({ where: { page_id: id } })).toBe(0);

    const events = await prisma.kbPageEvent.findMany({ where: { page_id: id, type: "redacted" } });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("stamps a strictly newer redacted_at on a row redacted a second time", async () => {
    const id = await newPage("Twice", "alpha one-secret-value-1 and one-other-secret-2\n");
    await save(id, actorB, "Twice", "beta\n");
    await redact.redact(principal, as(actorA), id, { text: "one-secret-value-1" });
    const first = (await prisma.kbPageVersion.findFirstOrThrow({ where: { page_id: id, version: 1 } })).redacted_at!;
    await redact.redact(principal, as(actorA), id, { text: "one-other-secret-2" });
    const second = (await prisma.kbPageVersion.findFirstOrThrow({ where: { page_id: id, version: 1 } })).redacted_at!;
    expect(second.getTime()).toBeGreaterThan(first.getTime());
  });

  it("a string found nowhere changes nothing and writes no event", async () => {
    const id = await newPage("Clean", "nothing to see here\n");
    const before = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
    const result = await redact.redact(principal, as(actorA), id, { text: "absent-string-value" });
    expect(result).toMatchObject({ versions_changed: 0, page_changed: false });
    expect(await prisma.kbPage.findUniqueOrThrow({ where: { id } })).toMatchObject({ revision: before.revision });
    expect(await prisma.kbPageEvent.count({ where: { page_id: id, type: "redacted" } })).toBe(0);
  });

  it("a restore after the redaction is refused (version.redacted); the page never regains the string", async () => {
    const id = await newPage("Race", `old ${SECRET}\n`);
    await save(id, actorB, "Race", "newer text\n");
    await redact.redact(principal, as(actorA), id, { text: SECRET });
    const e: any = await versions.restoreVersion(principal, as(actorA), id, "1").catch((x) => x);
    expect(e.getStatus()).toBe(422);
    expect(e.getResponse().details.rule).toBe("version.redacted");
    expect((await prisma.kbPage.findUniqueOrThrow({ where: { id } })).content_md).not.toContain(SECRET);
  });

  it("a restore racing a redaction ends with no string in the page, whichever wins", async () => {
    for (let i = 0; i < 4; i += 1) {
      const needle = `race-secret-value-${i}-xxxx`;
      const id = await newPage(`R${i}`, `old ${needle}\n`);
      await save(id, actorB, `R${i}`, "newer text\n");
      const [restored] = await Promise.allSettled([
        versions.restoreVersion(principal, as(actorA), id, "1"),
        redact.redact(principal, as(actorA), id, { text: needle }),
      ]);
      void restored;
      const page = await prisma.kbPage.findUniqueOrThrow({ where: { id } });
      const rows = await prisma.kbPageVersion.findMany({ where: { page_id: id } });
      // if the restore won, the redaction ran after it and cleaned page and rows; if it lost, it was refused
      expect(page.content_md).not.toContain(needle);
      for (const r of rows) expect(r.content_md).not.toContain(needle);
    }
  }, 60_000);

  it("lists readable copies (copied_from chain) and omits copies the caller cannot read", async () => {
    const source = await newPage("Source", `src ${SECRET}\n`);
    const copyId = await newPage("Copy", "copy\n");
    const copyOfCopy = await newPage("Copy of copy", "copy2\n");
    const hidden = randomUUID();
    await prisma.kbPage.create({
      data: {
        id: hidden, tenant_id: tenant, space_id: otherSpaceId, position: "a0", short_id: "Hq7Xp3mQ9a", title: "hidden",
        content_md: "c", version: 1, revision: 1, created_by: actorA, updated_by: actorA,
      },
    });
    for (const [page, from] of [[copyId, source], [copyOfCopy, copyId], [hidden, source]] as const) {
      await prisma.kbPageEvent.create({
        data: { id: randomUUID(), tenant_id: tenant, page_id: page, type: "copied_from", actor_id: actorA, source: "human", related_page_id: from },
      });
    }
    const result = await redact.redact(principal, as(actorA), source, { text: SECRET });
    expect(result.copies.map((c) => c.id).sort()).toEqual([copyId, copyOfCopy].sort());
  });
  const savePage = (pageId: string, userId: string, input: Record<string, unknown>) =>
    versions.savePage({ ...principal, userId }, as(userId), pageId, input as never);
  const pageOf = (id: string) => prisma.kbPage.findUniqueOrThrow({ where: { id } });

  it("a title change also deletes the chunks of a CHILD page (breadcrumb) and marks the subtree dirty", async () => {
    const parent = await newPage(`Parent ${SECRET}`, "parent body\n");
    const child = (await pagesService.create(principal, as(actorA), { space: spaceId, parent, title: "Child", content_md: "child body\n" } as never)).id;
    await addChunk(child, "child body");
    await prisma.$executeRaw`UPDATE kb_chunks SET breadcrumb = ${`Parent ${SECRET} > Child`} WHERE page_id = ${child}`;
    await prisma.kbPage.update({ where: { id: child }, data: { index_dirty_at: null } });
    await redact.redact(principal, as(actorA), parent, { text: SECRET });
    const hits = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM kb_chunks
       WHERE page_id = ${child} AND tsv @@ plainto_tsquery('simple', ${SECRET})`;
    expect(hits[0].n).toBe(0);
    expect(await prisma.kbChunk.count({ where: { page_id: child } })).toBe(0);
    expect((await pageOf(child)).index_dirty_at).not.toBeNull();
  });

  it("a save after the redaction succeeds, including when a whole link target was redacted", async () => {
    const url = "https://host.example/very/secret-path";
    const id = await newPage("Links", `See [doc](${url}).\n`);
    await redact.redact(principal, as(actorA), id, { text: url });
    const page = await pageOf(id);
    expect(page.content_md).toBe(`See [doc](${PLACEHOLDER}).\n`);
    const saved = await savePage(id, actorA, { content_md: `${page.content_md}\nmore\n`, base_revision: page.revision });
    expect(saved.revision).toBe(page.revision + 1);
    expect(await prisma.kbLink.count({ where: { source_page_id: id } })).toBe(0);
  });

  it("a stale save against a revision older than the redaction answers KB_STALE_REVISION with the redacted body", async () => {
    const id = await newPage("Stale", `old ${SECRET}\n`);
    const old = await pageOf(id);
    await redact.redact(principal, as(actorA), id, { text: SECRET });
    const e: any = await savePage(id, actorB, {
      content_md: `mine ${SECRET}\n`, base_revision: old.revision, base_md: `old ${SECRET}\n`,
    }).catch((x) => x);
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse().code).toBe("KB_STALE_REVISION");
    expect(JSON.stringify(e.getResponse().details)).not.toContain(SECRET);
    expect(e.getResponse().details.content_md).toBe(`old ${PLACEHOLDER}\n`);
  });

  it("history-only redaction keeps the revision, and a save with base_revision = current succeeds", async () => {
    const id = await newPage("History", `hist ${SECRET}\n`);
    await save(id, actorB, "History", "clean now\n");
    const before = await pageOf(id);
    const result = await redact.redact(principal, as(actorA), id, { text: SECRET });
    expect(result).toMatchObject({ versions_changed: 1, page_changed: false });
    const after = await pageOf(id);
    expect(after.revision).toBe(before.revision);
    const saved = await savePage(id, actorA, { content_md: "clean again\n", base_revision: after.revision });
    expect(saved.revision).toBe(after.revision + 1);
  });

  it("a save racing a redaction ends clean of the string; two redactions by two callers both finish", async () => {
    const id = await newPage("Concurrent", `base ${SECRET}\n`);
    const p = await pageOf(id);
    const outcomes = await Promise.allSettled([
      savePage(id, actorB, { content_md: `base ${SECRET}\nappended\n`, base_revision: p.revision, base_md: p.content_md }),
      redact.redact(principal, as(actorA), id, { text: SECRET }),
    ]);
    expect(outcomes[1].status).toBe("fulfilled");
    const page = await pageOf(id);
    // the redaction either ran first (the save was then stale or merged) or after (it cleaned the saved text)
    expect(page.content_md).not.toContain(SECRET);
    for (const r of await prisma.kbPageVersion.findMany({ where: { page_id: id } })) expect(r.content_md).not.toContain(SECRET);

    const id2 = await newPage("Twice at once", `two ${SECRET}\n`);
    const second = { ...principal, userId: actorB };
    const both = await Promise.allSettled([
      redact.redact(principal, as(actorA), id2, { text: SECRET }),
      redact.redact(second, as(actorB), id2, { text: SECRET }),
    ]);
    expect(both.every((o) => o.status === "fulfilled")).toBe(true);
    expect((await pageOf(id2)).content_md).toBe(`two ${PLACEHOLDER}\n`);
  }, 60_000);

  it("redacts a trashed page (writers with delete) without a trashed-guard failure", async () => {
    const id = await newPage("Trashed", `gone ${SECRET}\n`);
    await prisma.kbPage.update({ where: { id }, data: { deleted_at: new Date(), deleted_by: actorA, delete_batch_id: randomUUID() } });
    const result = await redact.redact(principal, as(actorA), id, { text: SECRET });
    expect(result).toMatchObject({ versions_changed: 1, page_changed: true });
    expect((await pageOf(id)).content_md).toBe(`gone ${PLACEHOLDER}\n`);
  });
});
