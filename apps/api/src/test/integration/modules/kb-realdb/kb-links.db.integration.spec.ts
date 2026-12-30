import { randomUUID } from "node:crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { DatabaseModule } from "../../../../database/database.module.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { generateShortId } from "../../../../modules/kb/domain/short-id.js";
import { KB_LIMITS } from "../../../../modules/kb/limits/kb-limits.js";
import { KbLinksRepository } from "../../../../modules/kb/links/kb-links.repository.js";
import { KbLinksService } from "../../../../modules/kb/links/kb-links.service.js";
import { KbPageResolver } from "../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { recordMetric, timeMsAsync } from "../../../test-metrics.js";
import { describeKbDb as describeDb, fixturePosition } from "./kb-db.harness.js";

/**
 * Link rows, backlinks and the spec-side list on a real PostgreSQL (CI only: skipped without
 * OAUTH_DATABASE_URL). Covers the SQL that the unit specs only pin as text: the diff of
 * `replaceLinks` (idempotent, skips trashed, self and foreign targets), the viewer filter on BOTH
 * ends (personal spaces of other users, orphaned spaces, projects of another team, trashed pages),
 * keyset paging AFTER the filter, the snippet window and the cascade of a page delete.
 */
describeDb("kb links on PostgreSQL (AC-28, AC-29, AC-53, D-17)", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let links: KbLinksRepository;
  let service: KbLinksService;
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const teamA = randomUUID();
  const teamB = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const owner = randomUUID();
  const viewerId = randomUUID();
  const otherUser = randomUUID();
  const companySpace = randomUUID();
  const spaceA = randomUUID();
  const spaceB = randomUUID();
  const mineSpace = randomUUID();
  const theirsSpace = randomUUID();
  const otherTenantSpace = randomUUID();
  const run = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
  const keyA = `KA${run}`;
  const keyB = `KB${run}`;
  const specA = randomUUID();
  const specB = randomUUID();
  /** Specs of the snippet cost cases (ALY-54): 50 large '@'-free pages, and 5 pages of dense near-miss mentions. */
  const specP = randomUUID();
  const specN = randomUUID();
  /**
   * The product's only bound on a link read: the database cancels a statement after 5 s
   * (READ_STATEMENT_TIMEOUT_MS of kb-links.repository.ts). Printed as the metric target, never asserted.
   */
  const READ_BUDGET_MS = 5_000;

  const viewer: KbPrincipal = {
    userId: viewerId,
    tenantId: tenant,
    teamIds: [teamA],
    permissions: new Set(["documentation_items:select", "projects:select"]),
    active: true,
  };
  const caller = { tenantId: tenant, userId: viewerId };
  const load = (p: KbPrincipal) => async () => p;

  const pageIds: Record<string, string> = {};
  const shorts: Record<string, string> = {};

  async function addPage(name: string, spaceId: string, tenantId: string, content: string, over: { deleted?: boolean; title?: string } = {}) {
    const id = randomUUID();
    const shortId = generateShortId();
    pageIds[name] = id;
    shorts[name] = shortId;
    await prisma.kbPage.create({
      data: {
        id,
        tenant_id: tenantId,
        space_id: spaceId,
        position: fixturePosition(id.slice(0, 8)),
        short_id: shortId,
        title: over.title ?? name,
        content_md: content,
        created_by: owner,
        updated_by: owner,
        deleted_at: over.deleted ? new Date() : null,
      },
    });
    return id;
  }

  /** Reads everything of the tenant except other users' personal spaces: the "full rights" author of the diff tests. */
  const manager: KbPrincipal = {
    userId: viewerId,
    tenantId: tenant,
    teamIds: [teamA],
    permissions: new Set(["documentation_items:manage", "projects:manage"]),
    active: true,
  };
  const write = (source: string, pagesTo: string[], specsTo: string[] = [], author: KbPrincipal = manager) =>
    prisma.$transaction((tx) =>
      links.replaceLinks(tx as never, {
        tenantId: tenant,
        sourcePageId: pageIds[source],
        pageIds: pagesTo.map((n) => pageIds[n] ?? n),
        specIds: specsTo,
        author,
      }),
    );
  const rowsOf = (source: string) => prisma.kbLink.findMany({ where: { source_page_id: pageIds[source] } });

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    links = new KbLinksRepository(prisma);
    service = new KbLinksService(new KbPageResolver(new KbPagesRepository(prisma)), links);
    const plan = await prisma.plan.upsert({
      where: { name: "kb-links-db-test-plan" },
      update: {},
      create: { name: "kb-links-db-test-plan", type: "free" },
    });
    await prisma.user.create({ data: { id: owner, email: `kb-links-${run}@example.invalid`, name: "owner", type: "enterprise" } });
    await prisma.tenant.create({ data: { id: tenant, user_id: owner, name: "kb links", type: "enterprise", plan_id: plan.id } });
    await prisma.tenant.create({ data: { id: otherTenant, user_id: owner, name: "kb links other", type: "enterprise", plan_id: plan.id } });
    await prisma.team.create({ data: { id: teamA, tenant_id: tenant, name: "links team A", prefix: `LA${run.slice(0, 4)}` } });
    await prisma.team.create({ data: { id: teamB, tenant_id: tenant, name: "links team B", prefix: `LB${run.slice(0, 4)}` } });
    await prisma.project.create({ data: { id: projectA, tenant_id: tenant, team_id: teamA, name: "links A", key: keyA, created_by: owner } });
    await prisma.project.create({ data: { id: projectB, tenant_id: tenant, team_id: teamB, name: "links B", key: keyB, created_by: owner } });
    await prisma.spec.create({
      data: { id: specA, tenant_id: tenant, project_id: projectA, key: `${keyA}-1`, title: "Spec A", owner_id: owner, created_by: owner },
    });
    await prisma.spec.create({
      data: { id: specB, tenant_id: tenant, project_id: projectB, key: `${keyB}-1`, title: "Spec B", owner_id: owner, created_by: owner },
    });
    await prisma.kbSpace.create({ data: { id: companySpace, tenant_id: tenant, kind: "company" } });
    await prisma.kbSpace.create({ data: { id: spaceA, tenant_id: tenant, kind: "project", project_id: projectA } });
    await prisma.kbSpace.create({ data: { id: spaceB, tenant_id: tenant, kind: "project", project_id: projectB } });
    await prisma.kbSpace.create({ data: { id: mineSpace, tenant_id: tenant, kind: "personal", owner_user_id: viewerId } });
    await prisma.kbSpace.create({ data: { id: theirsSpace, tenant_id: tenant, kind: "personal", owner_user_id: otherUser } });
    await prisma.kbSpace.create({ data: { id: otherTenantSpace, tenant_id: otherTenant, kind: "company" } });

    await addPage("target", companySpace, tenant, "# Target\n");
    await addPage("target2", companySpace, tenant, "# Target two\n");
    await addPage("foreignTarget", otherTenantSpace, otherTenant, "# Foreign\n");
    const long = "word ".repeat(120);
    await addPage("srcCompany", companySpace, tenant, `${long}\n\nsee [target](kb-page:${shorts.target}) for the details\n\n${long}\n`, { title: "Company note" });
    await addPage("srcA", spaceA, tenant, `Project A links [target](kb-page:${shorts.target}) @${keyA}-1.\n`, { title: "Project A note" });
    await addPage("srcMine", mineSpace, tenant, `Mine [target](kb-page:${shorts.target}) @${keyA}-1.\n`, { title: "My note" });
    await addPage("srcTheirs", theirsSpace, tenant, `Theirs [target](kb-page:${shorts.target}) @${keyA}-1.\n`, { title: "Other personal" });
    await addPage("srcB", spaceB, tenant, `Project B [target](kb-page:${shorts.target}) @${keyB}-1.\n`, { title: "Project B note" });
    await addPage("srcTrashed", companySpace, tenant, `Trashed [target](kb-page:${shorts.target})\n`, { title: "Trashed note", deleted: true });
    await addPage("trashedTarget", companySpace, tenant, "# Gone\n", { deleted: true });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    const tenants = [tenant, otherTenant];
    await prisma.kbLink.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPageEvent.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.kbPage.deleteMany({ where: { tenant_id: { in: tenants } } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: { tenant_id: { in: tenants } } });
    });
    await prisma.spec.deleteMany({ where: { id: { in: [specA, specB, specP, specN] } } });
    await prisma.project.deleteMany({ where: { id: { in: [projectA, projectB] } } });
    await prisma.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    await prisma.user.deleteMany({ where: { id: owner } });
    await moduleRef?.close();
  }, 120_000);

  describe("replaceLinks (the hook statement)", () => {
    it("inserts, diffs and is idempotent; skips itself, trashed, missing and other-tenant targets without failing", async () => {
      await write("srcCompany", ["target", "target2", "srcCompany", "trashedTarget", "foreignTarget", randomUUID()], [specA]);
      let rows = await rowsOf("srcCompany");
      expect(rows.filter((r) => r.target_page_id).map((r) => r.target_page_id).sort()).toEqual([pageIds.target, pageIds.target2].sort());
      expect(rows.filter((r) => r.target_spec_id).map((r) => r.target_spec_id)).toEqual([specA]);
      const ids = rows.map((r) => r.id).sort();

      // same input again: same rows, same ids (nothing deleted and re-inserted)
      await write("srcCompany", ["target", "target2"], [specA]);
      rows = await rowsOf("srcCompany");
      expect(rows.map((r) => r.id).sort()).toEqual(ids);

      // a link removed from the text disappears; the rest stays
      await write("srcCompany", ["target"], []);
      rows = await rowsOf("srcCompany");
      expect(rows.map((r) => [r.target_page_id, r.target_spec_id])).toEqual([[pageIds.target, null]]);

      // an empty set clears the page
      await write("srcCompany", [], []);
      expect(await rowsOf("srcCompany")).toHaveLength(0);
    });

    it("deleting the target page removes the rows pointing at it (cascade)", async () => {
      await write("srcA", ["target2"]);
      expect(await rowsOf("srcA")).toHaveLength(1);
      await prisma.kbLink.deleteMany({ where: { target_page_id: pageIds.target2 } });
      expect(await rowsOf("srcA")).toHaveLength(0);
    });
  });

  describe("the diff only removes what the author can see", () => {
    const targetsOf = async (source: string) =>
      (await rowsOf(source)).map((r) => r.target_page_id ?? r.target_spec_id).sort();

    it("a save by an author who cannot read a target keeps that row; one who can read it removes it", async () => {
      await write("srcCompany", ["target"], [specA]);
      const noDocs: KbPrincipal = { ...viewer, permissions: new Set(["projects:select"]) }; // cannot read the company space
      await write("srcCompany", [], [], noDocs);
      expect((await targetsOf("srcCompany")).length).toBeGreaterThanOrEqual(1);
      expect(await targetsOf("srcCompany")).toContain(pageIds.target);
      // the same save by an author who reads both ends removes both
      await write("srcCompany", [], [], viewer);
      expect(await rowsOf("srcCompany")).toHaveLength(0);
    });

    it("another team's spec row survives an author of a different team and goes for a manager", async () => {
      await write("srcB", [], [specB]);
      await write("srcB", [], [], viewer); // team A only: spec B is unreadable
      expect((await rowsOf("srcB")).map((r) => r.target_spec_id)).toEqual([specB]);
      await write("srcB", [], [], manager);
      expect(await rowsOf("srcB")).toHaveLength(0);
    });

    it("an author without projects read cannot remove spec rows", async () => {
      await write("srcA", [], [specA]);
      const noProjects: KbPrincipal = { ...viewer, permissions: new Set(["documentation_items:select"]) };
      await write("srcA", [], [], noProjects);
      expect((await rowsOf("srcA")).map((r) => r.target_spec_id)).toEqual([specA]);
      await write("srcA", [], [], viewer);
      expect(await rowsOf("srcA")).toHaveLength(0);
    });

    it("a trashed target keeps its inbound row through a save of the source; restoring it brings the backlink back without a re-save", async () => {
      await write("srcMine", ["target2"]);
      await prisma.kbPage.update({ where: { id: pageIds.target2 }, data: { deleted_at: new Date() } });
      // the source is saved again (target no longer in the text AND trashed): the row stays
      await write("srcMine", [], [], viewer);
      expect(await rowsOf("srcMine")).toHaveLength(1);
      await prisma.kbPage.update({ where: { id: pageIds.target2 }, data: { deleted_at: null } });
      const back = await service.backlinks(caller, load(viewer), shorts.target2);
      expect(back.items.map((i) => i.title)).toEqual(["My note"]);
      await write("srcMine", [], [], viewer); // now readable and unwanted: removed
      expect(await rowsOf("srcMine")).toHaveLength(0);
    });

    it("replaceLinks racing a delete of the target never fails the foreign key and leaves no dangling row", async () => {
      const victim = await addPage("victim", companySpace, tenant, "# Victim\n");
      const settled = await Promise.allSettled([write("srcCompany", ["victim"]), prisma.kbPage.delete({ where: { id: victim } })]);
      expect(settled[0].status).toBe("fulfilled");
      expect(await prisma.kbLink.count({ where: { target_page_id: victim } })).toBe(0);
      await write("srcCompany", []);
    });
  });

  describe("resolution as the author", () => {
    it("resolves only live pages of readable spaces and only specs of the author's teams", async () => {
      const got = await links.resolvePageIds(viewer, [
        shorts.target, shorts.srcMine, shorts.srcTheirs, shorts.srcB, shorts.trashedTarget, shorts.foreignTarget, "Zq4Rt8Wn2c",
      ]);
      expect(new Set(got)).toEqual(new Set([pageIds.target, pageIds.srcMine]));
      const specs = await links.resolveSpecIds(viewer, [`${keyA}-1`, `${keyB}-1`, "NOPE-1"]);
      expect(specs).toEqual([specA]);
      const manager: KbPrincipal = { ...viewer, permissions: new Set(["documentation_items:select", "projects:manage"]) };
      const all = await links.resolveSpecIds(manager, [`${keyA}-1`, `${keyB}-1`]);
      expect(new Set(all)).toEqual(new Set([specA, specB]));
      const otherTenantViewer: KbPrincipal = { ...viewer, tenantId: otherTenant, teamIds: [] };
      expect(await links.resolvePageIds(otherTenantViewer, [shorts.target])).toEqual([]);
      expect(await links.resolveSpecIds(otherTenantViewer, [`${keyA}-1`])).toEqual([]);
    });
  });

  describe("backlinks and spec pages are filtered by the viewer on both ends in SQL", () => {
    beforeAll(async () => {
      for (const name of ["srcCompany", "srcA", "srcMine", "srcTheirs", "srcB", "srcTrashed"]) {
        await write(name, ["target"], name === "srcB" ? [specB] : [specA]);
      }
      // distinct update times: the keyset order is updated_at DESC, id DESC
      const base = Date.parse("2026-10-01T10:00:00.000Z");
      let step = 0;
      for (const name of ["srcCompany", "srcA", "srcMine", "srcTheirs", "srcB", "srcTrashed"]) {
        await prisma.kbPage.update({ where: { id: pageIds[name] }, data: { updated_at: new Date(base + step * 60_000) } });
        step += 1;
      }
    });

    const titles = async (p: KbPrincipal, ref: string, input = {}) =>
      (await service.backlinks({ tenantId: p.tenantId, userId: p.userId }, load(p), ref, input)).items.map((i) => i.title);

    it("shows company, project and own personal sources; never another user's personal page, another team's project or a trashed page", async () => {
      expect(await titles(viewer, shorts.target)).toEqual(["My note", "Project A note", "Company note"]);
    });

    it("the answer carries short_id, url_path and space_kind of each source", async () => {
      const out = await service.backlinks(caller, load(viewer), shorts.target);
      const byTitle = Object.fromEntries(out.items.map((i) => [i.title, i]));
      expect(byTitle["My note"]).toMatchObject({ space_kind: "personal", url_path: expect.stringMatching(/^\/kb\/~me\/my-note-/), short_id: shorts.srcMine });
      expect(byTitle["Project A note"]).toMatchObject({ space_kind: "project", url_path: `/kb/${keyA}/project-a-note-${shorts.srcA}` });
      expect(byTitle["Company note"]).toMatchObject({ space_kind: "company", url_path: `/kb/_company/company-note-${shorts.srcCompany}` });
    });

    it("pages after the filter with a keyset cursor: every page is full and no filtered row shows up", async () => {
      const first = await service.backlinks(caller, load(viewer), shorts.target, { limit: 2 });
      expect(first.items.map((i) => i.title)).toEqual(["My note", "Project A note"]);
      expect(first.next_cursor).not.toBeNull();
      const second = await service.backlinks(caller, load(viewer), shorts.target, { limit: 2, cursor: first.next_cursor });
      expect(second.items.map((i) => i.title)).toEqual(["Company note"]);
      expect(second.next_cursor).toBeNull();
    });

    it("the snippet is a window of at most 160 characters around the link, never the whole page", async () => {
      const out = await service.backlinks(caller, load(viewer), shorts.target);
      const company = out.items.find((i) => i.title === "Company note")!;
      expect(company.snippet.length).toBeLessThanOrEqual(160);
      expect(company.snippet).toContain(`kb-page:${shorts.target}`);
      expect(company.snippet).not.toMatch(/\s{2,}/);
    });

    it("keyset paging breaks ties on identical updated_at by id across a page boundary (limit 1)", async () => {
      const same = new Date("2026-10-02T10:00:00.000Z");
      await prisma.kbPage.updateMany({
        where: { id: { in: [pageIds.srcCompany, pageIds.srcA, pageIds.srcMine] } },
        data: { updated_at: same },
      });
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 5; i += 1) {
        const out = await service.backlinks(caller, load(viewer), shorts.target, { limit: 1, cursor });
        seen.push(...out.items.map((item) => item.id));
        if (out.next_cursor === null) break;
        cursor = out.next_cursor;
      }
      expect(seen).toHaveLength(3);
      expect(new Set(seen).size).toBe(3);
      // restore distinct times for the following tests
      const base = Date.parse("2026-10-01T10:00:00.000Z");
      let step = 0;
      for (const name of ["srcCompany", "srcA", "srcMine"]) {
        await prisma.kbPage.update({ where: { id: pageIds[name] }, data: { updated_at: new Date(base + step * 60_000) } });
        step += 1;
      }
    });

    it("an upper-cased scheme (not found by the literal search) still answers a bounded snippet from the start of the page", async () => {
      await addPage("srcUpper", companySpace, tenant, `${"intro ".repeat(80)}\n\n[x](KB-PAGE:${shorts.target})\n`, { title: "Upper note" });
      await write("srcUpper", ["target"]);
      const out = await service.backlinks(caller, load(viewer), shorts.target, { limit: 50 });
      const upper = out.items.find((i) => i.title === "Upper note")!;
      expect(upper.snippet.length).toBeGreaterThan(0);
      expect(upper.snippet.length).toBeLessThanOrEqual(160);
      await write("srcUpper", []);
    });

    it("an orphaned personal space disappears from the viewer's backlinks", async () => {
      await prisma.kbSpace.update({ where: { id: mineSpace }, data: { orphaned_at: new Date() } });
      expect(await titles(viewer, shorts.target)).toEqual(["Project A note", "Company note"]);
      // un-orphaning is the audited support runbook (trigger kb_spaces_guard_update): the flag is transaction local
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('kb.support_unorphan', 'on', true)`;
        await tx.kbSpace.update({ where: { id: mineSpace }, data: { orphaned_at: null } });
      });
    });

    it("a project or team that was deleted hides its pages", async () => {
      await prisma.project.update({ where: { id: projectA }, data: { deleted_at: new Date() } });
      expect(await titles(viewer, shorts.target)).toEqual(["My note", "Company note"]);
      await prisma.project.update({ where: { id: projectA }, data: { deleted_at: null } });
    });

    it("a caller who cannot read the company space sees nothing for a target in it (404 at the resolver)", async () => {
      const noDocs: KbPrincipal = { ...viewer, permissions: new Set(["projects:select"]) };
      await expect(service.backlinks(caller, load(noDocs), shorts.target)).rejects.toMatchObject({ status: 404 });
      // and the repository itself filters the target's space too
      expect(await links.listBacklinks(noDocs, { targetPageId: pageIds.target, targetShortId: shorts.target, after: null, limit: 10 })).toEqual([]);
    });

    it("another tenant's caller never sees the rows", async () => {
      const stranger: KbPrincipal = { ...viewer, tenantId: otherTenant, userId: randomUUID(), teamIds: [] };
      expect(await links.listBacklinks(stranger, { targetPageId: pageIds.target, targetShortId: shorts.target, after: null, limit: 10 })).toEqual([]);
    });

    it("spec pages: the viewer's readable sources of a spec of its team; a spec of another team is not found", async () => {
      const out = await service.specPages(caller, load(viewer), `${keyA}-1`);
      expect(out.spec_id).toBe(specA);
      expect(out.items.map((i) => i.title)).toEqual(["My note", "Project A note", "Company note"]);
      await expect(service.specPages(caller, load(viewer), `${keyB}-1`)).rejects.toMatchObject({ status: 404 });
      // a spec's pages never include another user's personal page, even for a manager
      const manager: KbPrincipal = { ...viewer, permissions: new Set(["documentation_items:manage", "projects:manage"]) };
      const forManager = await service.specPages(caller, load(manager), `${keyA}-1`);
      expect(forManager.items.map((i) => i.title)).not.toContain("Other personal");
      const bPages = await service.specPages(caller, load(manager), `${keyB}-1`);
      expect(bPages.items.map((i) => i.title)).toEqual(["Project B note"]);
    });

    it("spec pages carry a snippet of at most 160 characters around the first real @KEY mention (ALY-54 AC-08)", async () => {
      const key = `${keyA}-1`;
      // decoys first: a longer key with the same prefix, a task key, a URL path and an e-mail-like word
      const decoys = `@${key}2 later, @${key}.3 task, https://x.example/@${key} and mail@${key} ${"pad ".repeat(30)}`;
      await addPage("srcBoundary", companySpace, tenant, `${decoys}\n\n  The   rollout of\n@${key} is decided here.\n`, { title: "Boundary note" });
      await write("srcBoundary", [], [specA]);
      try {
        const byKey = await service.specPages(caller, load(viewer), key);
        const byId = await service.specPages(caller, load(viewer), specA);
        for (const out of [byKey, byId]) {
          const boundary = out.items.find((i) => i.title === "Boundary note")!;
          expect(boundary.snippet.length).toBeLessThanOrEqual(160);
          expect(boundary.snippet).toContain(`The rollout of @${key} is decided here.`);
          expect(boundary.snippet).not.toContain(`@${key}2`);
          expect(boundary.snippet).not.toMatch(/\s{2,}/);
        }
        // a mention near the start: the window starts at the page start
        const mine = byKey.items.find((i) => i.title === "Project A note")!;
        expect(mine.snippet).toBe(`Project A links [target](kb-page:${shorts.target}) @${key}.`);
        // a page linked to the spec without the mention in its text: a bounded window from the start of the page
        const company = byKey.items.find((i) => i.title === "Company note")!;
        expect(company.snippet.length).toBeGreaterThan(0);
        expect(company.snippet.length).toBeLessThanOrEqual(160);
      } finally {
        await write("srcBoundary", []);
      }
    });

    it("pins the window: it starts 60 characters before the FIRST mention (1-based), and a page without one answers its start", async () => {
      const key = `${keyA}-1`;
      // no whitespace runs and no edge whitespace inside the expected windows: the collapse is a no-op there
      const exact = `${"abcdefghi,".repeat(10)}@${key} is the decision ${"z".repeat(200)}`;
      const first = `first @${key} decision ${"q".repeat(400)} second @${key} decision`;
      const none = `No mention in this page. ${"y".repeat(300)}`;
      await addPage("srcExact", companySpace, tenant, exact, { title: "Exact note" });
      await addPage("srcFirst", companySpace, tenant, first, { title: "First note" });
      await addPage("srcNone", companySpace, tenant, none, { title: "None note" });
      for (const name of ["srcExact", "srcFirst", "srcNone"]) await write(name, [], [specA]);
      try {
        const out = await service.specPages(caller, load(viewer), key, { limit: 50 });
        const snippetOf = (title: string) => out.items.find((i) => i.title === title)!.snippet;
        // the mention starts at 1-based position 101: the window is characters 41..200 (0-based slice 40..200)
        expect(exact.indexOf(`@${key}`)).toBe(100);
        expect(snippetOf("Exact note")).toBe(exact.slice(40, 200));
        // two valid mentions far apart: the window is around the first one
        expect(snippetOf("First note")).toBe(first.slice(0, 160));
        expect(snippetOf("First note")).not.toContain("second");
        // no mention: exactly the start of the page
        expect(snippetOf("None note")).toBe(none.slice(0, 160));
      } finally {
        for (const name of ["srcExact", "srcFirst", "srcNone"]) await write(name, []);
      }
    });

    it("50 sources at the content cap with '@'-free filler (mention at the very end, or none): the only bound is the product's 5 s read budget; the duration is recorded, nothing wall-clock is asserted", async () => {
      const key = `${keyA}-2`;
      await prisma.spec.create({
        data: { id: specP, tenant_id: tenant, project_id: projectA, key, title: "Spec P", owner_id: owner, created_by: owner },
      });
      const cap = KB_LIMITS.contentChars;
      const filler = "lorem ipsum dolor sit amet ".repeat(Math.ceil(cap / 27) + 1);
      const tail = `\n\nDecided in @${key}.`;
      const withMention = filler.slice(0, cap - tail.length) + tail;
      const withoutMention = filler.slice(0, cap);
      expect(withMention.length).toBe(cap);
      const ids: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        const mention = i % 2 === 0;
        ids.push(await addPage(`large${i}`, companySpace, tenant, mention ? withMention : withoutMention, { title: `Large ${mention ? "with" : "without"} ${i}` }));
      }
      await prisma.kbLink.createMany({ data: ids.map((id) => ({ tenant_id: tenant, source_page_id: id, target_spec_id: specP })) });

      const { result: out, ms } = await timeMsAsync(() => service.specPages(caller, load(viewer), key, { limit: 50 }));
      recordMetric("kb.links.spec-pages.snippet.50-pages-at-cap", ms, "ms", {
        target: READ_BUDGET_MS,
        context: { pages: 50, contentChars: cap, withMention: 25, nearMissesPerPage: 0 },
      });
      expect(out.items).toHaveLength(50);
      expect(out.next_cursor).toBeNull();
      for (const item of out.items) {
        expect(item.snippet.length).toBeLessThanOrEqual(160);
        if (item.title.startsWith("Large with ")) expect(item.snippet.endsWith(`Decided in @${key}.`)).toBe(true);
        else expect(item.snippet).toBe(withoutMention.slice(0, 160));
      }
    }, 180_000);

    it("5 sources dense with near-miss mentions (@KEYx, @KEY2), the real mention last: the only bound is the product's 5 s read budget; the duration is recorded, nothing wall-clock is asserted", async () => {
      const key = `${keyA}-3`;
      await prisma.spec.create({
        data: { id: specN, tenant_id: tenant, project_id: projectA, key, title: "Spec N", owner_id: owner, created_by: owner },
      });
      // Every near miss reaches the pattern's lookahead (the only uncached DFA step): estimated at most
      // ~5 us each on a slow runner, over 2 scans (search + match) of 5 pages x 10,000 near misses
      // = ~0.5 s for the statement, a 10x margin under the 5 s read budget.
      const pages = 5;
      const nearMissesPerPage = 10_000;
      const filler = ` @${key}x @${key}2 `.repeat(nearMissesPerPage / 2);
      const content = `${filler}\n\nDecided in @${key}.`;
      expect(content.length).toBeLessThanOrEqual(KB_LIMITS.contentChars);
      const ids: string[] = [];
      for (let i = 0; i < pages; i += 1) {
        ids.push(await addPage(`nearMiss${i}`, companySpace, tenant, content, { title: `Near miss ${i}` }));
      }
      await prisma.kbLink.createMany({ data: ids.map((id) => ({ tenant_id: tenant, source_page_id: id, target_spec_id: specN })) });

      const { result: out, ms } = await timeMsAsync(() => service.specPages(caller, load(viewer), key, { limit: 50 }));
      recordMetric("kb.links.spec-pages.snippet.near-miss-dense", ms, "ms", {
        target: READ_BUDGET_MS,
        context: { pages, nearMissesPerPage, contentChars: content.length },
      });
      expect(out.items).toHaveLength(pages);
      for (const item of out.items) {
        expect(item.snippet.length).toBeLessThanOrEqual(160);
        expect(item.snippet.endsWith(`Decided in @${key}.`)).toBe(true);
      }
    }, 120_000);

    it("spec pages are filtered by the viewer's read on BOTH ends in the repository SQL (source space and spec)", async () => {
      // a readable source (company space) that also links another team's spec
      await write("srcCompany", ["target"], [specA, specB]);
      try {
        const list = (p: KbPrincipal, specId: string, specKey: string) =>
          links.listSpecPages(p, { specId, specKey, after: null, limit: 50 });
        // spec end: the viewer (team A) never reads spec B, even through a readable source page
        expect(await list(viewer, specB, `${keyB}-1`)).toEqual([]);
        // a caller without any projects read never reads a spec row
        const noProjects: KbPrincipal = { ...viewer, permissions: new Set(["documentation_items:select"]) };
        expect(await list(noProjects, specA, `${keyA}-1`)).toEqual([]);
        // source end: another user's personal page and another team's project page never show
        const forManager = (await list(manager, specB, `${keyB}-1`)).map((r) => r.title);
        expect(forManager.sort()).toEqual(["Company note", "Project B note"]);
        const forViewer = (await list(viewer, specA, `${keyA}-1`)).map((r) => r.title);
        expect(forViewer).not.toContain("Other personal");
        for (const row of await list(viewer, specA, `${keyA}-1`)) expect(row.snippet.length).toBeLessThanOrEqual(160);
      } finally {
        await write("srcCompany", ["target"], [specA]);
      }
    });
  });
});
