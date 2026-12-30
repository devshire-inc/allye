import { randomUUID } from "node:crypto";
import { PrismaService } from "../../../../database/prisma.service.js";
import { generateShortId } from "../../../../modules/kb/domain/short-id.js";
import type { KbSearchResult } from "../../../../modules/kb/kb.contract.js";
import { KbPagesRepository } from "../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../modules/kb/pages/kb-pages.service.js";
import { canRead } from "../../../../modules/kb/policy/kb-policy.js";
import { readableSpaceIds } from "../../../../modules/kb/policy/readable-space-ids.js";
import { KbChunksRepository } from "../../../../modules/kb/search/infrastructure/kb-chunks.repository.js";
import { KbSearchQueryTooComplexError, KbSearchRepository } from "../../../../modules/kb/search/infrastructure/kb-search.repository.js";
import { REINDEX_LIMITS, ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbSearchInput, KbSearchService } from "../../../../modules/kb/search/search.service.js";
import { KbTrashService } from "../../../../modules/kb/trash/trash.service.js";
import { KbVersionsService } from "../../../../modules/kb/versions/kb-versions.service.js";
import { describeKbDb as describeDb } from "./kb-db.harness.js";
import { createKbSearchFixture } from "./kb-search.fixture.js";
import type { Fix, UserKey } from "./kb-search.fixture.js";

// The fixture is built through the real services (a few hundred statements) on a shared CI database.
jest.setTimeout(120_000);

/**
 * Full-text search on a real PostgreSQL (ciOnly: skipped without OAUTH_DATABASE_URL; ALY-43.10).
 * Anchors: AC-05 (ACL inside the SQL), AC-06 (scopes), AC-11 (chunk constraints), AC-24 (labels and the
 * personal opt-in), D-30, plus the real-database subset of AC-02/AC-03 (reindex) and the search guard
 * probes of ALY-43.3.
 *
 * Chunks come from the REAL path: pages are created by KbPagesService (the core marks them dirty), then
 * ReindexService writes the chunks (ALY-43.2) and KbSearchService reads them (ALY-43.3). Raw chunk
 * inserts exist only for constraint and empty-tsv tests.
 *
 * Differential design: every page carries ONE unique token (searched alone, so any extra hit is a leak)
 * and a token common to all pages (the exhaustive listing: 14 pages in tenant T, fewer elsewhere, the limit cap is
 * 20). For every (user, page) pair the expectation comes from the PURE policy (`canRead` over a
 * descriptor read with plain Prisma queries), independent of the SQL under test; `readableSpaceIds` is
 * cross checked against it too. The unscoped test seam (`searchUnscopedForDifferential`) proves every
 * live page has chunks, so a missing hit can only be the ACL.
 *
 * Isolation: every tenant is a random id owned by this file; cleanup is DELETE only (never TRUNCATE) and
 * sets `kb.purge` with set_config(..., true) in the same transaction for the spaces. Chunks go with their
 * page (FK cascade, itself proven below). Timing (NFR-01) is advisory: logged, never asserted.
 */
describeDb("kb full-text search on PostgreSQL (AC-05, AC-06, AC-11, AC-24, D-30)", () => {
  const fx = createKbSearchFixture();
  const {
    run, COMMON, T, T2, TG, FAIR, U, team, project, projectKey, space, fairSpace, USERS, principals, tgAdmin,
    spaceKeyOfFixture, fix, tenantPages, allPages, sourceOf, nextPosition, mkPage, fixtureSpaceIds, descriptors, visible,
    chunkCount, chunkRows, dirtyText, markDirty, edit, section,
  } = fx;
  let prisma: PrismaService;
  let pagesRepository: KbPagesRepository;
  let pagesService: KbPagesService;
  let versions: KbVersionsService;
  let trash: KbTrashService;
  let chunksRepository: KbChunksRepository;
  let reindex: ReindexService;
  let searchRepository: KbSearchRepository;
  let search: KbSearchService;

  const find = (user: UserKey, input: KbSearchInput): Promise<KbSearchResult> => search.search(principals[user], input);
  const idsOf = (result: KbSearchResult): string[] => result.items.map((i) => i.id);
  const sorted = (ids: Iterable<string>): string[] => [...ids].sort();
  const uniq = (ids: string[]): string[] => sorted(new Set(ids));

  /** The rejection of a call as status plus body, or a failure when it resolved. */
  async function failure(promise: Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    try {
      await promise;
    } catch (error) {
      const http = error as { getStatus?: () => number; getResponse?: () => unknown };
      return { status: http.getStatus?.() ?? -1, body: (http.getResponse?.() ?? {}) as Record<string, unknown> };
    }
    throw new Error("expected a rejection but the call resolved");
  }
  const notFound = async (promise: Promise<unknown>) => {
    const refused = await failure(promise);
    expect(refused.status).toBe(404);
    expect(refused.body).toMatchObject({ code: "KB_NOT_FOUND" });
  };

  /** A database error by its message or SQLSTATE (Prisma's raw error carries both). */
  const rejected = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e ?? new Error("empty rejection"),
    );
    expect(error).toBeDefined();
    expect(String((error as { message?: unknown }).message ?? error)).toMatch(pattern);
  };


  // ---------------------------------------------------------------------------------------------
  // fixture
  // ---------------------------------------------------------------------------------------------
  beforeAll(async () => {
    await fx.setup();
    ({ prisma, pagesRepository, pagesService, versions, trash, chunksRepository, reindex, searchRepository, search } = fx.services());
  }, 240_000);

  afterAll(() => fx.teardown(), 180_000);

  // ---------------------------------------------------------------------------------------------
  // A. chunks through the real path, then the ACL differential (AC-05, AC-24, D-30)
  // ---------------------------------------------------------------------------------------------
  describe("A. ACL differential over every user x page", () => {
    it("a page is indexable only once the core has marked it; the reindex service then writes its chunks; a trashed page is marked by its delete and keeps its chunks until the next reindex (or the purge cascade)", async () => {
      // documents the real behavior: a fresh page with an open editing session is NOT dirty (the core marks on
      // session close only), so a reindex of it is "clean" and writes nothing; the mark makes it indexable
      const open = await pagesService.create(
        tgAdmin,
        sourceOf(TG, U.tgAdmin),
        { space: space.tg, title: "Open session", content_md: `${COMMON} opensession body` } as never,
      );
      expect(await dirtyText(open.id)).toBeNull();
      expect((await reindex.reindexPage(TG, open.id)).status).toBe("clean");
      expect(await chunkCount(open.id)).toBe(0);
      await markDirty(TG, open.id);
      expect((await reindex.reindexPage(TG, open.id)).status).toBe("indexed");
      expect(await chunkCount(open.id)).toBeGreaterThanOrEqual(1);
      // the fixture pages were marked by mkPage (the session close the core would do)
      for (const f of allPages()) expect(await dirtyText(f.id)).not.toBeNull();
      for (const f of allPages()) {
        const result = await reindex.reindexPage(f.tenantId, f.id);
        expect({ key: f.key, status: result.status }).toEqual({ key: f.key, status: "indexed" });
        expect(result.inserted).toBeGreaterThanOrEqual(1);
        expect(await dirtyText(f.id)).toBeNull();
        expect(await chunkCount(f.id)).toBeGreaterThanOrEqual(1);
      }
      // states that must be set AFTER indexing so the chunks exist and only the SQL rules can exclude them:
      // a deleted project (live space, indexed page) and a deleted team
      await prisma.project.update({ where: { id: project.p5 }, data: { deleted_at: new Date() } });
      await prisma.team.update({ where: { id: team.dead }, data: { deleted_at: new Date() } });
      // trash AFTER indexing: the delete marks the page dirty (ALY-54 AC-05) but its chunks stay until a reindex
      // tick (none runs on it before section G), so only the live-page join of the SQL can exclude it
      await trash.delete(principals.admin, sourceOf(T, U.admin), fix.ct.id);
      fix.ct.trashed = true;
      expect(await dirtyText(fix.ct.id)).not.toBeNull();
      expect(await chunkCount(fix.ct.id)).toBeGreaterThanOrEqual(1);
    });

    it("the unscoped seam holds the chunks of every live page of the tenant and nothing of another tenant, trashed page or deleted space", async () => {
      const found = await search.searchUnscopedForDifferential(T, COMMON, { limit: 20 });
      const liveKeys = ["c1", "c1c", "p1", "p1c", "p2", "p3", "p5", "p6", "pa", "pac", "po", "pzero"];
      expect(uniq(found.map((h) => h.id))).toEqual(sorted(liveKeys.map((k) => fix[k].id)));
      expect(found.some((h) => h.id === fix.ct.id || h.id === fix.p4.id)).toBe(false);
      expect(found.some((h) => tenantPages(T2).some((f) => f.id === h.id))).toBe(false);
      for (const f of tenantPages(T)) {
        const hits = await search.searchUnscopedForDifferential(T, f.token);
        expect(hits.map((h) => h.id)).toEqual(liveKeys.some((k) => fix[k].id === f.id) ? [f.id] : []);
      }
      // a token of another tenant is not found, whatever the seam is asked
      expect(await search.searchUnscopedForDifferential(T, fix.t2c.token)).toEqual([]);
    });

    it("the SQL readable set equals the pure policy for every user and fixture space (parity cross check)", async () => {
      const d = await descriptors();
      for (const user of USERS) {
        const fromSql = new Set(await readableSpaceIds(prisma, principals[user]));
        for (const id of fixtureSpaceIds()) {
          expect({ user, id, readable: fromSql.has(id) }).toEqual({ user, id, readable: canRead(principals[user], d.get(id)!) });
        }
      }
    });

    it("for EVERY user x page, with and without the personal opt-in, a hit exists iff the policy lets the user read the page", async () => {
      const d = await descriptors();
      const mismatches: string[] = [];
      let positives = 0;
      let negatives = 0;
      const startedAt = Date.now();
      for (const user of USERS) {
        for (const f of allPages()) {
          for (const optIn of [false, true]) {
            const result = await find(user, { q: f.token, include_personal: optIn ? "true" : "false" });
            const got = result.items.some((i) => i.id === f.id);
            const want = visible(d, user, f, optIn);
            if (want) positives += 1;
            else negatives += 1;
            if (got !== want) mismatches.push(`${user} x ${f.key} optIn=${optIn}: got ${got}, want ${want}`);
            // the unique token matches ONE page: any other hit is a leak
            for (const item of result.items) if (item.id !== f.id) mismatches.push(`${user} x ${f.key}: extra hit ${item.id}`);
            if (got && want) {
              const descriptor = d.get(f.spaceId)!;
              const hit = result.items.find((i) => i.id === f.id)!;
              if (hit.space_kind !== descriptor.kind) mismatches.push(`${user} x ${f.key}: label ${hit.space_kind}`);
              if (hit.space_key !== spaceKeyOfFixture(f.spaceId)) mismatches.push(`${user} x ${f.key}: space_key ${hit.space_key}`);
            }
          }
        }
      }
      // advisory only (NFR-01): never asserted
      console.info(`[advisory] ${USERS.length * allPages().length * 2} unique-token searches in ${Date.now() - startedAt} ms`);
      expect(mismatches).toEqual([]);
      // the matrix is not vacuous: both outcomes happen many times
      expect(positives).toBeGreaterThan(20);
      expect(negatives).toBeGreaterThan(20);
    });

    it("the exhaustive listing of every user equals the policy set, per opt-in; another tenant and the trash never appear", async () => {
      const d = await descriptors();
      for (const user of USERS) {
        for (const optIn of [false, true]) {
          const result = await find(user, { q: COMMON, limit: "20", include_personal: optIn ? "true" : "false" });
          const want = tenantPages(principals[user].tenantId)
            .filter((f) => visible(d, user, f, optIn))
            .map((f) => f.id);
          expect({ user, optIn, ids: uniq(idsOf(result)) }).toEqual({ user, optIn, ids: sorted(want) });
        }
      }
      // concrete anchors of the matrix (archived stays readable, trash and deleted space never)
      const memberA = uniq(idsOf(await find("memberA", { q: COMMON, limit: "20" })));
      expect(memberA).toEqual(sorted(["c1", "c1c", "p1", "p1c", "p2"].map((k) => fix[k].id)));
      const outsider = uniq(idsOf(await find("outsider", { q: COMMON, limit: "20", include_personal: "true" })));
      expect(outsider).toEqual(sorted(["c1", "c1c"].map((k) => fix[k].id)));
      // literal sets derived from the policy table, not from results. The deleted project (p5), the
      // project of a deleted team (p6), the deleted space (p4), the trashed page (ct) and every personal
      // page of another owner are in nobody's set.
      const literal = async (user: UserKey, optIn: boolean) =>
        uniq(idsOf(await find(user, { q: COMMON, limit: "20", include_personal: optIn ? "true" : "false" })));
      const ids = (...keys: string[]) => sorted(keys.map((k) => fix[k].id));
      expect(await literal("admin", true)).toEqual(ids("c1", "c1c", "p1", "p1c", "p2", "p3"));
      expect(await literal("editorB", true)).toEqual(ids("c1", "c1c", "p3"));
      expect(await literal("orphanOwner", true)).toEqual(ids("c1", "c1c"));
      expect(await literal("memberA", true)).toEqual(ids("c1", "c1c", "p1", "p1c", "p2", "pa", "pac"));
      expect(await literal("noSelect", true)).toEqual([]); // member of team A, no documentation_items:select
      expect(await literal("projectsOnly", true)).toEqual([]); // projects:manage alone opens no kb space
      expect(await literal("inactive", true)).toEqual([]); // inactive membership reads nothing
      expect(await literal("zeroPerm", false)).toEqual([]); // personal needs the opt-in...
      expect(await literal("zeroPerm", true)).toEqual(ids("pzero")); // ...and no module permission (D-07)
      expect(await literal("t2foreign", true)).toEqual(sorted([fix.t2c.id]));
      expect(await literal("t2admin", true)).toEqual(sorted([fix.t2c.id, fix.t2p.id, fix.t2k.id]));
    });

    it("cross-tenant: users of one tenant never get a page of the other, in both directions", async () => {
      const t2Ids = new Set(tenantPages(T2).map((f) => f.id));
      const tIds = new Set(tenantPages(T).map((f) => f.id));
      for (const user of ["admin", "memberA", "editorB", "outsider"] as UserKey[]) {
        const result = await find(user, { q: COMMON, limit: "20", include_personal: "true" });
        expect(idsOf(result).some((id) => t2Ids.has(id))).toBe(false);
        expect(idsOf(await find(user, { q: fix.t2c.token })).length).toBe(0);
        expect(idsOf(await find(user, { q: fix.t2p.token })).length).toBe(0);
        expect(idsOf(await find(user, { q: fix.t2k.token })).length).toBe(0);
      }
      const own = await find("t2admin", { q: COMMON, limit: "20" });
      expect(uniq(idsOf(own))).toEqual(sorted(tenantPages(T2).map((f) => f.id)));
      expect(idsOf(own).some((id) => tIds.has(id))).toBe(false);
      for (const f of tenantPages(T)) expect(idsOf(await find("t2admin", { q: f.token, include_personal: "true" }))).toEqual([]);
      // a foreign scope id is KB_NOT_FOUND, never an empty answer that confirms existence
      await notFound(find("admin", { q: COMMON, space: space.t2Company }));
      await notFound(find("admin", { q: COMMON, under_page: fix.t2c.id }));
      await notFound(find("admin", { q: COMMON, project: project.t2 }));
      await notFound(find("t2admin", { q: COMMON, space: space.company }));
    });

    it("the same project key in two tenants: every scope form answers only from the caller's own tenant, or KB_NOT_FOUND", async () => {
      // kb_pages.short_id is UNIQUE across tenants (kb_pages_short_id_key), so a short id cannot collide;
      // a T2 caller using a short id of T must simply not find it.
      const shortOf = async (id: string) => (await prisma.kbPage.findUniqueOrThrow({ where: { id } })).short_id;
      const ids = (...keys: string[]) => sorted(keys.map((k) => fix[k].id));
      for (const params of [{ space: projectKey.p1 }, { project: projectKey.p1 }] as KbSearchInput[]) {
        expect({ params, ids: uniq(idsOf(await find("t2admin", { q: COMMON, limit: "20", ...params }))) }).toEqual({ params, ids: ids("t2k") });
        expect({ params, ids: uniq(idsOf(await find("admin", { q: COMMON, limit: "20", ...params }))) }).toEqual({ params, ids: ids("p1", "p1c") });
      }
      expect(uniq(idsOf(await find("t2admin", { q: COMMON, limit: "20", space: "_company" })))).toEqual(ids("t2c"));
      expect(uniq(idsOf(await find("admin", { q: COMMON, limit: "20", space: "_company" })))).toEqual(ids("c1", "c1c"));
      // short ids: resolved inside the caller's tenant only
      expect(uniq(idsOf(await find("admin", { q: COMMON, limit: "20", under_page: await shortOf(fix.c1.id) })))).toEqual(ids("c1", "c1c"));
      await notFound(find("t2admin", { q: COMMON, under_page: await shortOf(fix.c1.id) }));
      await notFound(find("t2admin", { q: COMMON, under_page: await shortOf(fix.p1.id) }));
      // a T2 principal that carries a team id of T: reads T2's company space only, nothing of T
      expect(uniq(idsOf(await find("t2foreign", { q: COMMON, limit: "20", include_personal: "true" })))).toEqual(ids("t2c"));
      await notFound(find("t2foreign", { q: COMMON, project: projectKey.p1 })); // T2's project of that key: not a member
      await notFound(find("t2foreign", { q: COMMON, space: space.p1 })); // T's space id
      await notFound(find("t2foreign", { q: COMMON, under_page: fix.p1.id }));
    });

    it("the statement defends itself: over-broad spaceIds (every fixture space of both tenants) still return exactly the policy set", async () => {
      const d = await descriptors();
      for (const user of USERS) {
        for (const optIn of [false, true]) {
          const rows = await searchRepository.search({
            tenantId: principals[user].tenantId,
            text: COMMON,
            limit: 20,
            spaceIds: fixtureSpaceIds(),
            principal: principals[user],
            spaceKind: null,
            includePersonal: optIn,
            subtreeRootId: null,
          });
          const want = tenantPages(principals[user].tenantId)
            .filter((f) => visible(d, user, f, optIn))
            .map((f) => f.id);
          expect({ user, optIn, ids: uniq(rows.map((r) => r.pageId)) }).toEqual({ user, optIn, ids: sorted(want) });
        }
      }
    });

    it("title and stale come from the live page row: an edit without reindex shows the new title and stale=true, the reindex clears it", async () => {
      const token = `tkstale${run}`;
      const page = await mkPage("stale", TG, tgAdmin, space.tg, { title: "Stale before", content: `${token} original body` });
      expect((await reindex.reindexPage(TG, page.id)).status).toBe("indexed");
      const hitOf = async () => (await search.search(tgAdmin, { q: token })).items.find((i) => i.id === page.id);
      expect(await hitOf()).toMatchObject({ title: "Stale before", stale: false });

      const revisionBefore = (await prisma.kbPage.findUniqueOrThrow({ where: { id: page.id } })).revision;
      await edit(TG, page.id, "Stale after", `${token} edited body`);
      expect((await prisma.kbPage.findUniqueOrThrow({ where: { id: page.id } })).revision).toBeGreaterThan(revisionBefore);
      const stale = await hitOf();
      expect(stale).toMatchObject({ title: "Stale after", stale: true });
      expect(stale!.snippet).toContain("original");

      expect((await reindex.reindexPage(TG, page.id)).status).toBe("indexed");
      const fresh = await hitOf();
      expect(fresh).toMatchObject({ title: "Stale after", stale: false });
      expect(fresh!.snippet).toContain("edited");
    });
  });

  // ---------------------------------------------------------------------------------------------
  // B. personal opt-in (AC-05, AC-24, D-07)
  // ---------------------------------------------------------------------------------------------
  describe("B. personal opt-in", () => {
    const hitIds = (r: KbSearchResult) => uniq(idsOf(r));

    it("an unscoped search never returns a personal hit; each of the three opt-in forms returns the caller's own page", async () => {
      expect(hitIds(await find("memberA", { q: fix.pa.token }))).toEqual([]);
      expect(hitIds(await find("memberA", { q: fix.pa.token, include_personal: "false" }))).toEqual([]);
      for (const form of [{ include_personal: "true" }, { space: "~me" }, { space_kind: "personal" }]) {
        const result = await find("memberA", { q: fix.pa.token, ...form });
        expect({ form, ids: hitIds(result) }).toEqual({ form, ids: [fix.pa.id] });
        expect(result.items[0]).toMatchObject({ space_kind: "personal", space_key: "~me" });
      }
    });

    it("the own personal space by UUID, or an under_page of an own personal page, resolves but returns no hit WITHOUT an opt-in (empty 200)", async () => {
      expect(await find("memberA", { q: COMMON, space: space.personalA })).toEqual({ items: [] });
      expect(await find("memberA", { q: COMMON, under_page: fix.pa.id })).toEqual({ items: [] });
      expect(hitIds(await find("memberA", { q: COMMON, space: space.personalA, include_personal: "true" }))).toEqual(
        sorted([fix.pa.id, fix.pac.id]),
      );
      expect(hitIds(await find("memberA", { q: COMMON, under_page: fix.pa.id, include_personal: "true" }))).toEqual(
        sorted([fix.pa.id, fix.pac.id]),
      );
    });

    it("another user's personal space or page is KB_NOT_FOUND, in every form (admin and a peer member alike)", async () => {
      for (const user of ["admin", "editorB", "outsider"] as UserKey[]) {
        await notFound(find(user, { q: COMMON, space: space.personalA }));
        await notFound(find(user, { q: COMMON, space: space.personalA, include_personal: "true" }));
        await notFound(find(user, { q: COMMON, under_page: fix.pa.id, include_personal: "true" }));
        await notFound(find(user, { q: COMMON, under_page: fix.pac.id }));
      }
      // the same body as an id that does not exist
      const unknown = await failure(find("admin", { q: COMMON, space: randomUUID() }));
      const foreign = await failure(find("admin", { q: COMMON, space: space.personalA }));
      expect(foreign).toEqual(unknown);
    });

    it("space_kind=personal (My notes) returns only the caller's own pages; nothing for a caller without a personal space", async () => {
      expect(hitIds(await find("memberA", { q: COMMON, space_kind: "personal", limit: "20" }))).toEqual(sorted([fix.pa.id, fix.pac.id]));
      for (const user of ["admin", "editorB", "outsider"] as UserKey[]) {
        expect(hitIds(await find(user, { q: COMMON, space_kind: "personal", limit: "20" }))).toEqual([]);
        expect(hitIds(await find(user, { q: COMMON, space: "~me" }))).toEqual([]);
      }
      // an orphaned personal space is never readable again, not even by its former owner
      expect(hitIds(await find("orphanOwner", { q: COMMON, space_kind: "personal", limit: "20" }))).toEqual([]);
      expect(hitIds(await find("orphanOwner", { q: fix.po.token, include_personal: "true" }))).toEqual([]);
      await notFound(find("orphanOwner", { q: COMMON, space: "~me" }));
      await notFound(find("orphanOwner", { q: COMMON, space: space.personalO }));
    });
  });

  // ---------------------------------------------------------------------------------------------
  // C. scopes (AC-06)
  // ---------------------------------------------------------------------------------------------
  describe("C. scopes are subsets of the unscoped readable results; unreadable or foreign ids are KB_NOT_FOUND", () => {
    interface ScopeCase {
      label: string;
      params: KbSearchInput;
      /** Every space (and page) the scope names: all must be readable, else KB_NOT_FOUND. */
      needs: Array<{ space: string; page?: Fix }>;
      /** Does the scope pass the personal opt-in (include_personal, space_kind=personal, space=~me)? */
      optIn: boolean;
      include: (f: Fix) => boolean;
    }
    const inSpace = (id: string) => (f: Fix) => f.spaceId === id;
    const keys = (...ks: string[]) => (f: Fix) => ks.some((k) => fix[k].id === f.id);
    const scopeCases = (): ScopeCase[] => [
      { label: "space id company", params: { space: space.company }, needs: [{ space: space.company }], optIn: false, include: inSpace(space.company) },
      { label: "space id p1", params: { space: space.p1 }, needs: [{ space: space.p1 }], optIn: false, include: inSpace(space.p1) },
      { label: "space id p2 (archived project)", params: { space: space.p2 }, needs: [{ space: space.p2 }], optIn: false, include: inSpace(space.p2) },
      { label: "space id p3", params: { space: space.p3 }, needs: [{ space: space.p3 }], optIn: false, include: inSpace(space.p3) },
      { label: "space id p4 (deleted space)", params: { space: space.p4 }, needs: [{ space: space.p4 }], optIn: false, include: inSpace(space.p4) },
      { label: "space id personal A, no opt-in", params: { space: space.personalA }, needs: [{ space: space.personalA }], optIn: false, include: inSpace(space.personalA) },
      {
        label: "space id personal A, include_personal",
        params: { space: space.personalA, include_personal: "true" },
        needs: [{ space: space.personalA }],
        optIn: true,
        include: inSpace(space.personalA),
      },
      { label: "space id orphaned personal", params: { space: space.personalO, include_personal: "true" }, needs: [{ space: space.personalO }], optIn: true, include: inSpace(space.personalO) },
      { label: "space key _company", params: { space: "_company" }, needs: [{ space: space.company }], optIn: false, include: inSpace(space.company) },
      { label: "space key P1", params: { space: projectKey.p1 }, needs: [{ space: space.p1 }], optIn: false, include: inSpace(space.p1) },
      { label: "space key P3", params: { space: projectKey.p3 }, needs: [{ space: space.p3 }], optIn: false, include: inSpace(space.p3) },
      { label: "project key P1", params: { project: projectKey.p1 }, needs: [{ space: space.p1 }], optIn: false, include: inSpace(space.p1) },
      { label: "project id P3", params: { project: project.p3 }, needs: [{ space: space.p3 }], optIn: false, include: inSpace(space.p3) },
      { label: "project key P2 (archived)", params: { project: projectKey.p2 }, needs: [{ space: space.p2 }], optIn: false, include: inSpace(space.p2) },
      { label: "project key P5 (deleted project)", params: { project: projectKey.p5 }, needs: [{ space: space.p5 }], optIn: false, include: inSpace(space.p5) },
      { label: "space id p6 (team deleted)", params: { space: space.p6 }, needs: [{ space: space.p6 }], optIn: false, include: inSpace(space.p6) },
      { label: "project key P4 (deleted space)", params: { project: projectKey.p4 }, needs: [{ space: space.p4 }], optIn: false, include: inSpace(space.p4) },
      { label: "space_kind company", params: { space_kind: "company" }, needs: [], optIn: false, include: (f) => f.spaceId === space.company || f.spaceId === space.t2Company },
      {
        label: "space_kind project",
        params: { space_kind: "project" },
        needs: [],
        optIn: false,
        include: (f) => ([space.p1, space.p2, space.p3, space.p4, space.p5, space.p6, space.t2Project, space.t2k] as string[]).includes(f.spaceId),
      },
      { label: "space_kind personal", params: { space_kind: "personal" }, needs: [], optIn: true, include: (f) => ([space.personalA, space.personalO] as string[]).includes(f.spaceId) },
      { label: "under_page c1", params: { under_page: fix.c1.id }, needs: [{ space: space.company, page: fix.c1 }], optIn: false, include: keys("c1", "c1c") },
      { label: "under_page c1c (leaf)", params: { under_page: fix.c1c.id }, needs: [{ space: space.company, page: fix.c1c }], optIn: false, include: keys("c1c") },
      { label: "under_page p1", params: { under_page: fix.p1.id }, needs: [{ space: space.p1, page: fix.p1 }], optIn: false, include: keys("p1", "p1c") },
      { label: "under_page trashed page", params: { under_page: fix.ct.id }, needs: [{ space: space.company, page: fix.ct }], optIn: false, include: keys("ct") },
      { label: "under_page personal page, no opt-in", params: { under_page: fix.pa.id }, needs: [{ space: space.personalA, page: fix.pa }], optIn: false, include: keys("pa", "pac") },
      {
        label: "under_page personal page, include_personal",
        params: { under_page: fix.pa.id, include_personal: "true" },
        needs: [{ space: space.personalA, page: fix.pa }],
        optIn: true,
        include: keys("pa", "pac"),
      },
      {
        label: "space p1 + project P1 (same space)",
        params: { space: space.p1, project: projectKey.p1 },
        needs: [{ space: space.p1 }],
        optIn: false,
        include: inSpace(space.p1),
      },
      {
        label: "space p1 + under_page c1 (disjoint)",
        params: { space: space.p1, under_page: fix.c1.id },
        needs: [{ space: space.p1 }, { space: space.company, page: fix.c1 }],
        optIn: false,
        include: () => false,
      },
      {
        label: "space company + space_kind project (disjoint)",
        params: { space: space.company, space_kind: "project" },
        needs: [{ space: space.company }],
        optIn: false,
        include: () => false,
      },
    ];

    it("every scope form, for four users: the exact policy subset, or KB_NOT_FOUND when any named space or page is unreadable", async () => {
      const d = await descriptors();
      const problems: string[] = [];
      let notFounds = 0;
      let answers = 0;
      for (const user of ["admin", "memberA", "editorB", "outsider"] as UserKey[]) {
        for (const c of scopeCases()) {
          const unreadable = c.needs.some(
            (n) => !canRead(principals[user], d.get(n.space)!) || (n.page !== undefined && n.page.trashed),
          );
          const call = find(user, { q: COMMON, limit: "20", ...c.params });
          if (unreadable) {
            const refused = await failure(call);
            notFounds += 1;
            if (refused.status !== 404 || (refused.body as { code?: string }).code !== "KB_NOT_FOUND") {
              problems.push(`${user} / ${c.label}: expected KB_NOT_FOUND, got ${refused.status}`);
            }
            continue;
          }
          const result = await call;
          answers += 1;
          const got = uniq(idsOf(result));
          const want = sorted(tenantPages(T).filter((f) => c.include(f) && visible(d, user, f, c.optIn)).map((f) => f.id));
          if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${user} / ${c.label}: got ${got.length} ids, want ${want.length}`);
          // AC-06: a subset of what the same user gets unscoped with the same opt-in
          const unscoped = new Set(
            idsOf(await find(user, { q: COMMON, limit: "20", ...(c.optIn ? { include_personal: "true" } : {}) })),
          );
          for (const id of got) if (!unscoped.has(id)) problems.push(`${user} / ${c.label}: ${id} is not in the unscoped readable set`);
        }
      }
      expect(problems).toEqual([]);
      expect(notFounds).toBeGreaterThan(10);
      expect(answers).toBeGreaterThan(20);
    });

    it("unknown ids of every scope form are KB_NOT_FOUND with one body; malformed values are a 422, never a 500", async () => {
      const unknown = await failure(find("admin", { q: COMMON, space: randomUUID() }));
      expect(unknown.status).toBe(404);
      for (const params of [
        { space: randomUUID() },
        { project: randomUUID() },
        { under_page: randomUUID() },
        { space: "NoSuchKey" },
        { project: "NOSUCH" },
        { under_page: "nosuchpage" },
      ] as KbSearchInput[]) {
        expect({ params, result: await failure(find("admin", { q: COMMON, ...params })) }).toEqual({ params, result: unknown });
      }
      for (const params of [{ space_kind: "team" }, { include_personal: "yes" }, { limit: "0" }] as KbSearchInput[]) {
        expect((await failure(find("admin", { q: COMMON, ...params }))).status).toBe(422);
      }
    });

    it("a trashed page is excluded even though its chunks still exist, and under_page of a trashed page is KB_NOT_FOUND for its writer", async () => {
      expect(await chunkCount(fix.ct.id)).toBeGreaterThanOrEqual(1);
      expect(idsOf(await find("admin", { q: fix.ct.token }))).toEqual([]);
      expect(idsOf(await find("admin", { q: COMMON, limit: "20" })).includes(fix.ct.id)).toBe(false);
      await notFound(find("admin", { q: COMMON, under_page: fix.ct.id }));
    });

    it("an archived project stays searchable (policy: readable), a deleted space and its page never are", async () => {
      expect(idsOf(await find("memberA", { q: fix.p2.token }))).toEqual([fix.p2.id]);
      expect(idsOf(await find("admin", { q: fix.p4.token }))).toEqual([]);
      expect((await search.searchUnscopedForDifferential(T, fix.p4.token)).length).toBe(0);
      await notFound(find("admin", { q: COMMON, space: space.p4 }));
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D. chunk constraints (AC-11)
  // ---------------------------------------------------------------------------------------------
  describe("D. chunk constraints", () => {
    const insertChunk = (over: { tenantId: string; spaceId: string; pageId: string; ordinal: number }) =>
      prisma.$executeRaw`
        INSERT INTO kb_chunks (id, tenant_id, space_id, page_id, ordinal, heading_path, breadcrumb, text, content_hash, page_revision)
        VALUES (${randomUUID()}, ${over.tenantId}, ${over.spaceId}, ${over.pageId}, ${over.ordinal}::int, ARRAY[]::text[],
                'constraint probe', 'constraint probe text', ${"a".repeat(64)}, 1)`;

    it("the trigger refuses a change of the space of a page that has chunks (restrict_violation); nothing changes", async () => {
      const page = fix.c1;
      expect(await chunkCount(page.id)).toBeGreaterThanOrEqual(1);
      await rejected(
        prisma.$executeRaw`UPDATE kb_pages SET space_id = ${space.p1} WHERE id = ${page.id}`,
        /space_id is immutable|23001|restrict_violation/i,
      );
      const after = await prisma.kbPage.findUniqueOrThrow({ where: { id: page.id } });
      expect(after.space_id).toBe(space.company);
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM kb_chunks WHERE page_id = ${page.id} AND space_id <> ${space.company}`;
      expect(rows[0].n).toBe(0);
    });

    it("the composite foreign key refuses a chunk whose (page, space) or (page, tenant) pair does not match its page", async () => {
      const page = fix.c1;
      const fkPattern = /23503|foreign key|kb_chunks_page_id_tenant_id_space_id_fkey/i;
      await rejected(insertChunk({ tenantId: T, spaceId: space.p1, pageId: page.id, ordinal: 900 }), fkPattern);
      await rejected(insertChunk({ tenantId: T2, spaceId: space.company, pageId: page.id, ordinal: 901 }), fkPattern);
      await rejected(insertChunk({ tenantId: T, spaceId: space.company, pageId: randomUUID(), ordinal: 902 }), fkPattern);
      // control: the matching triple is accepted, and (page_id, ordinal) stays unique
      await expect(insertChunk({ tenantId: T, spaceId: space.company, pageId: page.id, ordinal: 903 })).resolves.toBe(1);
      await rejected(insertChunk({ tenantId: T, spaceId: space.company, pageId: page.id, ordinal: 903 }), /23505|duplicate key|already exists|unique/i);
      await prisma.$executeRaw`DELETE FROM kb_chunks WHERE page_id = ${page.id} AND ordinal = 903`;
    });

    it("deleting a page cascades its chunks", async () => {
      const page = await mkPage("cascade", TG, tgAdmin, space.tg, { title: "Cascade page" });
      expect((await reindex.reindexPage(TG, page.id)).status).toBe("indexed");
      expect(await chunkCount(page.id)).toBeGreaterThanOrEqual(1);
      await prisma.kbPageEvent.deleteMany({ where: { page_id: page.id } });
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
        await tx.kbPage.delete({ where: { id: page.id } });
      });
      expect(await chunkCount(page.id)).toBe(0);
      delete fix.cascade;
    });
  });

  // ---------------------------------------------------------------------------------------------
  // E. search guard probes on real Postgres
  // ---------------------------------------------------------------------------------------------
  describe("E. search guard probe table", () => {
    const w = (s: string) => `${s}${run}`;
    const pa = w("pxa");
    const pb = w("pxb");
    const pz = w("pxz");
    let X: Fix;
    let Y: Fix;
    let Z: Fix;
    let emptyChunkId: string;

    /** The repository directly: the service answers many of these before any SQL, the statement must hold on its own. */
    const probe = async (text: string): Promise<string[]> =>
      uniq(
        (
          await searchRepository.search({
            tenantId: TG,
            text,
            limit: 20,
            spaceIds: [space.tg],
            principal: tgAdmin,
            spaceKind: null,
            includePersonal: false,
            subtreeRootId: null,
          })
        ).map((r) => r.pageId),
      );

    beforeAll(async () => {
      X = await mkPage("probex", TG, tgAdmin, space.tg, { title: "Probe X", content: `${pa} ${pb}` });
      Y = await mkPage("probey", TG, tgAdmin, space.tg, { title: "Probe Y", content: `${pa}` });
      Z = await mkPage("probez", TG, tgAdmin, space.tg, { title: "Probe Z", content: `${pz}` });
      for (const f of [X, Y, Z]) expect((await reindex.reindexPage(TG, f.id)).status).toBe("indexed");
      // a chunk whose generated tsv is empty (punctuation only), written by hand: reindex would never keep it
      emptyChunkId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO kb_chunks (id, tenant_id, space_id, page_id, ordinal, heading_path, breadcrumb, text, content_hash, page_revision)
        VALUES (${emptyChunkId}, ${TG}, ${space.tg}, ${Y.id}, 99, ARRAY[]::text[], '-', '!!!', ${"b".repeat(64)},
                (SELECT revision FROM kb_pages WHERE id = ${Y.id}))`;
    }, 120_000);

    it("the empty-tsv chunk really has an empty tsvector, and an unguarded negation would match it (the probes are meaningful)", async () => {
      const empty = await prisma.$queryRaw<Array<{ n: number }>>`SELECT length(tsv)::int AS n FROM kb_chunks WHERE id = ${emptyChunkId}`;
      expect(empty[0].n).toBe(0);
      const unguarded = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM kb_chunks
         WHERE id = ${emptyChunkId} AND tsv @@ websearch_to_tsquery('simple', ${`-${pa}`})`;
      expect(unguarded[0].n).toBe(1);
    });

    it("positive operators and phrases behave as specified", async () => {
      expect(await probe(pa)).toEqual(sorted([X.id, Y.id]));
      expect(await probe(`${pa} -${pb}`)).toEqual([Y.id]);
      expect(await probe(`"${pa} ${pb}"`)).toEqual([X.id]);
      expect(await probe(`${pa} or ${pz}`)).toEqual(sorted([X.id, Y.id, Z.id]));
      expect(await probe(`${pa} ${pb}`)).toEqual([X.id]);
    });

    const matchEverythingClasses: Array<[string, (a: string, b: string) => string]> = [
      ["negation only", (a: string) => `-${a}`],
      ["negation then or", (a: string, b: string) => `-${a} or ${b}`],
      ["or then negation", (a: string, b: string) => `${a} or -${b}`],
      ["negated phrase", (a: string, b: string) => `-"${a} ${b}"`],
      ["two negations", (a: string, b: string) => `-${a} -${b}`],
      ["punctuation only", () => "!!! ??? ..."],
      ["empty quotes", () => '""'],
      ["blank", () => "   "],
    ];
    it.each(matchEverythingClasses)("a match-everything or empty class (%s) returns nothing, never every chunk, empty-tsv chunk included", async (_name, build) => {
      expect(await probe(build(pa, pb))).toEqual([]);
    });

    it("the same classes through the service are an empty 200 with no hit", async () => {
      for (const q of [`-${pa}`, `-${pa} or ${pb}`, `${pa} or -${pb}`, `-"${pa} ${pb}"`, "!!! ???", '""', "-"]) {
        expect({ q, items: (await search.search(tgAdmin, { q })).items }).toEqual({ q, items: [] });
      }
      expect(uniq(idsOf(await search.search(tgAdmin, { q: `${pa} -${pb}` })))).toEqual([Y.id]);
    });

    it("the empty-tsv chunk never matches a positive term either", async () => {
      const rows = await searchRepository.search({
        tenantId: TG,
        text: pa,
        limit: 20,
        spaceIds: [space.tg],
        principal: tgAdmin,
        spaceKind: null,
        includePersonal: false,
        subtreeRootId: null,
      });
      expect(rows.length).toBeGreaterThanOrEqual(2);
      expect(rows.some((r) => r.snippet === "!!!")).toBe(false);
    });

    it("above 128 tsquery nodes the statement refuses (specific error), at 127 it runs; the service answers the specific 422", async () => {
      const words = (n: number) => Array.from({ length: n }, (_, i) => w(`q${i}x`));
      // n AND-ed terms compile to 2n-1 nodes: 64 terms are 127 nodes, 65 terms are 129
      await expect(probe(words(64).join(" "))).resolves.toEqual([]);
      await expect(probe(words(65).join(" "))).rejects.toBeInstanceOf(KbSearchQueryTooComplexError);
      // through the service: a quoted phrase counts as one term, so only the node count can refuse it
      const phrase = (n: number) => `"${Array.from({ length: n }, (_, i) => `w${i}`).join(" ")}"`;
      expect((await search.search(tgAdmin, { q: phrase(64) })).items).toEqual([]);
      const refused = await failure(search.search(tgAdmin, { q: phrase(65) }));
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "search.invalid_input" } });
      // the term cap is the cheap pre-filter of the service
      const many = await failure(search.search(tgAdmin, { q: Array.from({ length: 33 }, (_, i) => `t${i}`).join(" ") }));
      expect(many.status).toBe(422);
      expect(many.body).toMatchObject({ code: "KB_INVALID_CONTENT", details: { rule: "search.invalid_input" } });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // F. index presence
  // ---------------------------------------------------------------------------------------------
  describe("F. indexes", () => {
    it("kb_chunks_tsv_idx exists, is valid and is a GIN index", async () => {
      const rows = await prisma.$queryRaw<Array<{ valid: boolean; ready: boolean; method: string }>>`
        SELECT i.indisvalid AS valid, i.indisready AS ready, am.amname AS method
          FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
          JOIN pg_am am ON am.oid = c.relam
         WHERE c.relname = 'kb_chunks_tsv_idx' AND i.indrelid = 'public.kb_chunks'::regclass`;
      expect(rows).toEqual([{ valid: true, ready: true, method: "gin" }]);
      const named = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'kb_chunks_tsv_idx'`;
      expect(named[0].n).toBe(1);
    });

    it("kb_chunks_tenant_tsv_idx exists and is valid when btree_gin is available (skipped with a message otherwise)", async () => {
      const rows = await prisma.$queryRaw<Array<{ valid: boolean; ready: boolean; method: string }>>`
        SELECT i.indisvalid AS valid, i.indisready AS ready, am.amname AS method
          FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
          JOIN pg_am am ON am.oid = c.relam
         WHERE c.relname = 'kb_chunks_tenant_tsv_idx' AND i.indrelid = 'public.kb_chunks'::regclass`;
      if (rows.length === 0) {
        const ext = await prisma.$queryRaw<Array<{ installed: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gin') AS installed`;
        if (!ext[0].installed) {
          console.warn("kb_chunks_tenant_tsv_idx not asserted: the btree_gin extension is not installed on this database (optional harness step)");
          return;
        }
      }
      expect(rows).toEqual([{ valid: true, ready: true, method: "gin" }]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // G. reindex behavior on a real database (AC-02, AC-03; carry list of ALY-43.2)
  // ---------------------------------------------------------------------------------------------
  describe("G. reindex", () => {
    it("a rerun on unchanged content changes no chunk row (same ids, same xmin) and clears the flag", async () => {
      const content = section("One", "first section body words") + section("Two", "second section body words") + section("Three", "third section body words");
      const page = await mkPage("g1", TG, tgAdmin, space.tg, { title: "G one", content });
      expect(await reindex.reindexPage(TG, page.id)).toMatchObject({ status: "indexed", inserted: 3, deleted: 0, moved: 0 });
      const before = await chunkRows(page.id);
      expect(before).toHaveLength(3);
      expect(before.map((r) => r.ordinal)).toEqual([0, 1, 2]);

      await markDirty(TG, page.id);
      expect(await dirtyText(page.id)).not.toBeNull();
      expect(await reindex.reindexPage(TG, page.id)).toMatchObject({ status: "indexed", inserted: 0, deleted: 0, moved: 0, revisionTouched: 0, unchanged: 3 });
      expect(await chunkRows(page.id)).toEqual(before);
      expect(await dirtyText(page.id)).toBeNull();
    });

    it("a section inserted on top, a middle section removed and duplicated sections keep working under UNIQUE(page_id, ordinal), ids kept", async () => {
      const title = "G shift";
      const s = (n: string) => section(n, `${n.toLowerCase()} body words`);
      const page = await mkPage("g2", TG, tgAdmin, space.tg, { title, content: s("One") + s("Two") + s("Three") });
      await reindex.reindexPage(TG, page.id);
      const idOf = async () => new Map((await chunkRows(page.id)).map((r) => [r.heading, r.id]));
      const original = await idOf();
      expect([...original.keys()].sort()).toEqual(["One", "Three", "Two"]);

      // a new section on top shifts every ordinal
      await edit(TG, page.id, title, s("Zero") + s("One") + s("Two") + s("Three"));
      expect(await reindex.reindexPage(TG, page.id)).toMatchObject({ status: "indexed", inserted: 1, deleted: 0, moved: 3 });
      let rows = await chunkRows(page.id);
      expect(rows.map((r) => [r.ordinal, r.heading])).toEqual([[0, "Zero"], [1, "One"], [2, "Two"], [3, "Three"]]);
      for (const name of ["One", "Two", "Three"]) expect(rows.find((r) => r.heading === name)!.id).toBe(original.get(name));

      // a middle section removed: one delete, the tail moves up, the ordinals stay dense
      await edit(TG, page.id, title, s("Zero") + s("One") + s("Three"));
      expect(await reindex.reindexPage(TG, page.id)).toMatchObject({ status: "indexed", inserted: 0, deleted: 1, moved: 1 });
      rows = await chunkRows(page.id);
      expect(rows.map((r) => [r.ordinal, r.heading])).toEqual([[0, "Zero"], [1, "One"], [2, "Three"]]);
      expect(rows.find((r) => r.heading === "Three")!.id).toBe(original.get("Three"));

      // duplicated sections share one hash: matched as a multiset, never a unique violation
      const duplicate = s("Dup") + s("Dup") + s("Other");
      await edit(TG, page.id, title, duplicate);
      expect((await reindex.reindexPage(TG, page.id)).status).toBe("indexed");
      rows = await chunkRows(page.id);
      expect(rows.map((r) => [r.ordinal, r.heading])).toEqual([[0, "Dup"], [1, "Dup"], [2, "Other"]]);
      const settled = await chunkRows(page.id);
      await markDirty(TG, page.id);
      expect(await reindex.reindexPage(TG, page.id)).toMatchObject({ status: "indexed", inserted: 0, deleted: 0, moved: 0 });
      expect(await chunkRows(page.id)).toEqual(settled);
      await edit(TG, page.id, title, s("Dup") + s("Other"));
      expect(await reindex.reindexPage(TG, page.id)).toMatchObject({ status: "indexed", deleted: 1, inserted: 0 });
      expect((await chunkRows(page.id)).map((r) => [r.ordinal, r.heading])).toEqual([[0, "Dup"], [1, "Other"]]);
    });

    it("compare-and-clear: a mark that arrives after the read leaves the page dirty (statement level and end to end)", async () => {
      const page = await mkPage("g3", TG, tgAdmin, space.tg, { title: "G cas", content: section("Only", "cas body words") });
      const revision = (await prisma.kbPage.findUniqueOrThrow({ where: { id: page.id } })).revision;
      // explicit, different timestamps: no reliance on clock resolution between two marks
      await prisma.kbPage.update({ where: { id: page.id }, data: { index_dirty_at: new Date(Date.UTC(2001, 0, 1)) } });
      const first = await dirtyText(page.id);
      expect(first).toMatch(/^2001-01-01/);
      await markDirty(TG, page.id);
      const second = await dirtyText(page.id);
      expect(second).not.toBe(first);
      const args = { tenantId: TG, pageId: page.id, revision };
      // the stale value that was read does not clear the newer mark; the current one does
      expect(await chunksRepository.clearDirty(prisma, { ...args, dirtyAt: first as string })).toBe(false);
      expect(await dirtyText(page.id)).toBe(second);
      expect(await chunksRepository.clearDirty(prisma, { ...args, dirtyAt: second as string })).toBe(true);
      expect(await dirtyText(page.id)).toBeNull();

      // end to end: the page is marked again BETWEEN the read and the locked write
      await prisma.kbPage.update({ where: { id: page.id }, data: { index_dirty_at: new Date(Date.UTC(2002, 0, 1)) } });
      const original = chunksRepository.ancestorTitles.bind(chunksRepository);
      const remark = jest.spyOn(chunksRepository, "ancestorTitles").mockImplementationOnce(async (...a) => {
        await markDirty(TG, page.id);
        return original(...a);
      });
      try {
        const marked = await dirtyText(page.id);
        expect(marked).toMatch(/^2002-01-01/);
        expect(await reindex.reindexPage(TG, page.id)).toMatchObject({ status: "superseded", inserted: 0 });
        expect(remark).toHaveBeenCalledTimes(1);
        expect(await chunkCount(page.id)).toBe(0);
        const after = await dirtyText(page.id);
        expect(after).not.toBeNull();
        expect(after).not.toBe(marked);
      } finally {
        remark.mockRestore();
      }
      // the next tick converges
      expect((await reindex.reindexPage(TG, page.id)).status).toBe("indexed");
      expect(await dirtyText(page.id)).toBeNull();
      expect(await chunkCount(page.id)).toBe(1);
    });

    it("a trashed page loses its chunks and its flag at the next reindex; restore marks it and the next reindex brings them back", async () => {
      // the trashed page of the ACL fixture: chunks still present, already marked dirty by its delete (ALY-54
      // AC-05), so the next reindex drops them without any other mark
      expect(await chunkCount(fix.ct.id)).toBeGreaterThanOrEqual(1);
      expect(await dirtyText(fix.ct.id)).not.toBeNull();
      const result = await reindex.reindexPage(T, fix.ct.id);
      expect(result.status).toBe("trashed");
      expect(result.deleted).toBeGreaterThanOrEqual(1);
      expect(await chunkCount(fix.ct.id)).toBe(0);
      expect(await dirtyText(fix.ct.id)).toBeNull();
      expect(await search.searchUnscopedForDifferential(T, fix.ct.token)).toEqual([]);

      const page = await mkPage("g4", TG, tgAdmin, space.tg, { title: "G trash", content: section("Only", "trash body words") });
      await reindex.reindexPage(TG, page.id);
      expect(await chunkCount(page.id)).toBe(1);
      await trash.delete(tgAdmin, sourceOf(TG, U.tgAdmin), page.id);
      expect(await dirtyText(page.id)).not.toBeNull(); // the delete marks it (ALY-54 AC-05); restore marks it again
      expect((await reindex.reindexPage(TG, page.id)).status).toBe("trashed");
      expect(await chunkCount(page.id)).toBe(0);
      await trash.restore(tgAdmin, sourceOf(TG, U.tgAdmin), page.id);
      expect(await dirtyText(page.id)).not.toBeNull();
      expect((await reindex.reindexPage(TG, page.id)).status).toBe("indexed");
      expect(await chunkCount(page.id)).toBe(1);
    });

    it("backoff selection: attempts 0 now, backoff elapsed or not, the attempts cap, and a re-mark resets", async () => {
      const mk = (key: string) => mkPage(key, TG, tgAdmin, space.tg, { title: `Backoff ${key}` });
      const [a0, a3old, a3new, a8, a7cap, a7recent] = [
        await mk("b0"), await mk("b3old"), await mk("b3new"), await mk("b8"), await mk("b7cap"), await mk("b7recent"),
      ];
      const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
      const set = (f: Fix, attempts: number, last: Date | null) =>
        prisma.kbPage.update({ where: { id: f.id }, data: { index_attempts: attempts, index_last_attempt_at: last } });
      await set(a0, 0, null);
      await set(a3old, 3, ago(200)); // backoff 30 * 2^2 = 120 s: elapsed
      await set(a3new, 3, ago(10)); // not elapsed
      await set(a8, REINDEX_LIMITS.maxAttempts, ago(36_000)); // at the cap: never again
      await set(a7cap, 7, ago(7_200)); // 30 * 2^6 = 1920 s: elapsed
      await set(a7recent, 7, ago(1_000)); // 1920 s: not elapsed
      const selected = async (): Promise<Set<string>> => {
        const all = await chunksRepository.listCandidates(prisma, { ...REINDEX_LIMITS, perTenant: 10_000, perTick: 100_000 });
        return new Set(all.filter((c) => c.tenantId === TG).map((c) => c.pageId));
      };
      let now = await selected();
      expect([a0, a3old, a3new, a8, a7cap, a7recent].map((f) => now.has(f.id))).toEqual([true, true, false, false, true, false]);

      await markDirty(TG, a8.id, a3new.id); // the core marks again: attempts reset to 0
      now = await selected();
      expect(now.has(a8.id)).toBe(true);
      expect(now.has(a3new.id)).toBe(true);
      const reset = await prisma.kbPage.findUniqueOrThrow({ where: { id: a8.id } });
      expect(reset.index_attempts).toBe(0);
    });

    it("fairness: at most 5 per tenant and 20 per tick, interleaved across tenants (5 tenants x 8 dirty pages)", async () => {
      const ids: string[][] = [];
      for (let t = 0; t < FAIR.length; t += 1) {
        ids.push([]);
        for (let i = 0; i < 8; i += 1) {
          const id = randomUUID();
          ids[t].push(id);
          await prisma.kbPage.create({
            data: {
              id,
              tenant_id: FAIR[t],
              space_id: fairSpace[t],
              position: nextPosition(),
              short_id: generateShortId(),
              title: `Fair ${t}-${i}`,
              content_md: `${COMMON} fair ${t} ${i} body`,
              created_by: U.owner,
              updated_by: U.owner,
              // year 2000: older than anything another worker marks, distinct per page and tenant
              index_dirty_at: new Date(Date.UTC(2000, 0, 1, 0, 0, i * 10 + t)),
            },
          });
        }
      }
      const mine = new Set<string>(FAIR);
      const opts = { ...REINDEX_LIMITS, perTenant: REINDEX_LIMITS.perTenant, perTick: 100_000 };

      // per tenant: exactly the 5 oldest, in age order
      const wide = (await chunksRepository.listCandidates(prisma, opts)).filter((c) => mine.has(c.tenantId));
      for (let t = 0; t < FAIR.length; t += 1) {
        expect(wide.filter((c) => c.tenantId === FAIR[t]).map((c) => c.pageId)).toEqual(ids[t].slice(0, 5));
      }
      // a tick of 5 is one page of each tenant: the oldest of every tenant, tenants interleaved
      const narrow = await chunksRepository.listCandidates(prisma, { ...REINDEX_LIMITS, perTenant: 5, perTick: 5 });
      expect(narrow.map((c) => c.pageId)).toEqual(FAIR.map((_, t) => ids[t][0]));

      // the real limits: 20 per tick, never more than 5 of one tenant, and the first five are five tenants
      const tick = await prisma.$transaction((tx) => reindex.selectBatch(tx));
      expect(tick).toHaveLength(REINDEX_LIMITS.perTick);
      expect(new Set(tick.slice(0, 5).map((c) => c.tenantId))).toEqual(mine);
      for (const tenantId of FAIR) expect(tick.filter((c) => c.tenantId === tenantId).length).toBeLessThanOrEqual(REINDEX_LIMITS.perTenant);

      // the writer processes a selected batch (only the pages of this file)
      const batch = wide;
      expect(batch).toHaveLength(25);
      const outcome = await reindex.processBatch(batch);
      expect(outcome).toMatchObject({ selected: 25, failed: 0, busy: 0, unindexable: 0 });
      expect(outcome.indexed + outcome.deferred).toBe(25);
      for (const c of batch.slice(0, 5)) {
        // pages that were not deferred are clean and indexed
        if ((await dirtyText(c.pageId)) === null) expect(await chunkCount(c.pageId)).toBeGreaterThanOrEqual(1);
      }
    });
  });
});
