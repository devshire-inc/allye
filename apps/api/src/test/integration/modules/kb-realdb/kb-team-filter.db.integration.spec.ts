import { randomUUID } from "node:crypto";
import { PrismaService } from "../../../../database/prisma.service.js";
import type { KbSearchHit, KbSearchResult } from "../../../../modules/kb/kb.contract.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";
import { readableSpaceIds } from "../../../../modules/kb/policy/readable-space-ids.js";
import { ReindexService } from "../../../../modules/kb/search/reindex.service.js";
import { KbSearchInput, KbSearchService } from "../../../../modules/kb/search/search.service.js";
import { KbSpacesRepository } from "../../../../modules/kb/spaces/kb-spaces.repository.js";
import { KbSpaceItem, KbSpacesService } from "../../../../modules/kb/spaces/kb-spaces.service.js";
import { KB_INVALID_INPUT_EXAMPLES } from "../../../unit/modules/kb/contract-examples.source.js";
import { describeKbDb as describeDb } from "./kb-db.harness.js";
import { createKbSearchFixture } from "./kb-search.fixture.js";

// The fixture is built through the real services (a few hundred statements) on a shared CI database.
jest.setTimeout(120_000);

/**
 * The explicit `team_id` read filter of `GET /kb/spaces` and `GET /kb/search` on a real PostgreSQL
 * (ALY-155 AC-01, AC-02, AC-03, AC-04, AC-07, plus AC-05 and the AC-06 malformed 422). ciOnly: skipped
 * locally without OAUTH_DATABASE_URL; db-required.spec.ts fails the CI run when the database is missing,
 * so in CI this file always executes. A skipped run of this file is never evidence.
 *
 * Fixture: the ALY-43 ACL fixture (kb-search.fixture.ts) as is, with its own random tenants. In tenant T,
 * team A owns P1, P2 (archived, readable), P4 (space soft-deleted) and P5; team B owns P3; the dead team
 * owns P6 (its team stays live here: only kb-search.spec deletes it, after indexing). personalA belongs to
 * memberA; c1, c1c and ct are company pages (ct is NOT trashed in this file). The caller in teams A and B
 * is memberA with both teams, built here and never added to the fixture's USERS (kb-search.spec iterates
 * USERS). Pages are reindexed through the real chunk writer before any search (kb-search.spec pattern).
 *
 * Seams: `KbSpacesService.list(principal, { teamId })` and `KbSearchService.search(principal, { team_id })`,
 * the values the controllers pass through unchanged (proven by the HTTP suites of ALY-155.1 and .2). A
 * service call that resolves is the route's 200; a rejection carries the HTTP status and body.
 * Expectations come from the fixture layout and from plain Prisma reads (project key -> team), never from
 * the SQL under test; every narrowed answer is also checked against the same call without `team_id`
 * (relational: never wider, only other teams' project spaces removed).
 */
describeDb("kb team_id filter on PostgreSQL: spaces listing and search (ALY-155 AC-01..AC-07)", () => {
  const fx = createKbSearchFixture();
  const { COMMON, T, team, project, projectKey, space, principals, fix, allPages } = fx;
  let prisma: PrismaService;
  let reindex: ReindexService;
  let search: KbSearchService;
  let spaces: KbSpacesService;
  /** Project key -> owning team, read with plain Prisma (independent of the SQL under test). */
  let teamOfProjectKey: Map<string, string>;

  /** A member of teams A and B: memberA (documentation_items:select, owner of personalA) with both teams. */
  const multi: KbPrincipal = { ...principals.memberA, teamIds: [team.a, team.b] };
  /** Team A only: team B is a team it is not a member of. */
  const memberA = principals.memberA;
  /** projects:manage and documentation_items:manage, member of no team: reads every live project space. */
  const admin = principals.admin;
  /** Team B only, no personal space. */
  const editorB = principals.editorB;
  /** A well-formed id of no team at all: must behave exactly like a foreign team. */
  const unknownTeam = randomUUID();
  const callers: Record<string, KbPrincipal> = { multi, memberA, editorB, admin };

  const sorted = (ids: Iterable<string>): string[] => [...ids].sort();
  const uniq = (ids: string[]): string[] => sorted(new Set(ids));
  const pages = (...keys: string[]): string[] => sorted(keys.map((k) => fix[k].id));

  const list = (principal: KbPrincipal, options: { teamId?: unknown } = {}): Promise<KbSpaceItem[]> => spaces.list(principal, options);
  const spaceIds = (items: KbSpaceItem[]): string[] => sorted(items.map((i) => i.id));
  const find = (principal: KbPrincipal, input: KbSearchInput): Promise<KbSearchResult> => search.search(principal, input);
  const hitIds = (result: KbSearchResult): string[] => uniq(result.items.map((i) => i.id));

  const isMember = (principal: KbPrincipal, teamId: string): boolean =>
    principal.teamIds.some((id) => id.toLowerCase() === teamId.toLowerCase());
  /**
   * The relational rule (BR-01, BR-02): company and personal rows are never narrowed; a project row stays
   * only when `team_id` is a team of the caller's membership AND the project belongs to it. A team the
   * caller is not in removes every project row, `projects:manage` included.
   */
  const keeps = (principal: KbPrincipal, teamId: string, kind: string, projectKeyOfRow: string | null): boolean =>
    kind !== "project" ||
    (isMember(principal, teamId) && projectKeyOfRow !== null && teamOfProjectKey.get(projectKeyOfRow) === teamId.toLowerCase());
  const keepsHit = (principal: KbPrincipal, teamId: string) => (hit: KbSearchHit) => keeps(principal, teamId, hit.space_kind, hit.space_key);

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

  beforeAll(async () => {
    await fx.setup();
    ({ prisma, reindex, search } = fx.services());
    spaces = new KbSpacesService(prisma, new KbSpacesRepository(prisma));
    // the real chunk writer over every fixture page (each was marked dirty by mkPage), before any search
    for (const f of allPages()) {
      const result = await reindex.reindexPage(f.tenantId, f.id);
      expect({ key: f.key, status: result.status }).toEqual({ key: f.key, status: "indexed" });
    }
    const projects = await prisma.project.findMany({ where: { tenant_id: T }, select: { key: true, team_id: true } });
    teamOfProjectKey = new Map(projects.map((p) => [p.key, p.team_id]));
    // the layout the expectations below rely on
    expect(teamOfProjectKey.get(projectKey.p1)).toBe(team.a);
    expect(teamOfProjectKey.get(projectKey.p3)).toBe(team.b);
  }, 240_000);

  afterAll(() => fx.teardown(), 180_000);

  // ---------------------------------------------------------------------------------------------
  // GET /kb/spaces
  // ---------------------------------------------------------------------------------------------
  describe("GET /kb/spaces (KbSpacesService.list)", () => {
    it("AC-01: a member of teams A and B with team_id=A lists the company space, its personal space and A's project spaces, and none of B's", async () => {
      const items = await list(multi, { teamId: team.a });
      expect(spaceIds(items)).toEqual(sorted([space.company, space.personalA, space.p1, space.p2, space.p5]));
      expect(items.some((i) => i.id === space.p3)).toBe(false);
      const projectRows = items.filter((i) => i.space_kind === "project");
      expect(projectRows.length).toBe(3);
      for (const row of projectRows) expect({ key: row.project_key, team: teamOfProjectKey.get(row.project_key ?? "") }).toEqual({ key: row.project_key, team: team.a });
      expect(sorted(items.filter((i) => i.space_kind !== "project").map((i) => i.space_kind))).toEqual(["company", "personal"]);
      // team B alone, symmetric: company, personal and P3 only
      expect(spaceIds(await list(multi, { teamId: team.b }))).toEqual(sorted([space.company, space.personalA, space.p3]));
      // membership is compared case-insensitively and the SQL receives the stored id: the same rows
      expect(await list(multi, { teamId: team.a.toUpperCase() })).toEqual(items);
    });

    it("AC-02: the same user without team_id lists the spaces of A and B as today (the unchanged read ACL)", async () => {
      // The X-Team-Id half of AC-02 is proven at the HTTP level by kb-spaces.http.integration.spec.ts (ALY-155.1,
      // real controller and KbPrincipalService: the header never narrows, no filter reaches the service). The
      // fixture principals here are plain KbPrincipal values: they cannot carry a header, and the principal is
      // membership only (D-05), so no header can reach this seam.
      const items = await list(multi);
      expect(spaceIds(items)).toEqual(sorted([space.company, space.personalA, space.p1, space.p2, space.p3, space.p5]));
      // "as today": exactly the readable set of the unchanged ACL
      expect(spaceIds(items)).toEqual(sorted(await readableSpaceIds(prisma, multi)));
      // the absent forms are no filter (BR-09)
      for (const absent of [undefined, null, ""]) {
        expect({ absent, items: await list(multi, { teamId: absent }) }).toEqual({ absent, items });
      }
    });

    it("AC-03: a team_id the caller is not a member of (a projects:manage reader included, or a random UUID) lists only company and personal spaces and resolves (200)", async () => {
      // non-vacuous: without the filter these callers do read project spaces
      expect(spaceIds(await list(memberA))).toEqual(sorted([space.company, space.personalA, space.p1, space.p2, space.p5]));
      expect(spaceIds(await list(admin))).toEqual(sorted([space.company, space.p1, space.p2, space.p3, space.p5, space.p6]));
      const cases: Array<{ label: string; who: KbPrincipal; teamId: string; want: string[] }> = [
        { label: "memberA (team A only), team B", who: memberA, teamId: team.b, want: [space.company, space.personalA] },
        { label: "memberA (team A only), unknown team", who: memberA, teamId: unknownTeam, want: [space.company, space.personalA] },
        { label: "member of A and B, unknown team", who: multi, teamId: unknownTeam, want: [space.company, space.personalA] },
        { label: "projects:manage admin, team A", who: admin, teamId: team.a, want: [space.company] },
        { label: "projects:manage admin, team B", who: admin, teamId: team.b, want: [space.company] },
        { label: "projects:manage admin, unknown team", who: admin, teamId: unknownTeam, want: [space.company] },
      ];
      for (const c of cases) {
        const items = await list(c.who, { teamId: c.teamId });
        expect({ label: c.label, ids: spaceIds(items) }).toEqual({ label: c.label, ids: sorted(c.want) });
        expect({ label: c.label, project: items.some((i) => i.space_kind === "project") }).toEqual({ label: c.label, project: false });
      }
      // a foreign team and an unknown team are indistinguishable (no existence oracle)
      expect(await list(memberA, { teamId: team.b })).toEqual(await list(memberA, { teamId: unknownTeam }));
      expect(await list(admin, { teamId: team.a })).toEqual(await list(admin, { teamId: unknownTeam }));
    });

    it("AC-01/AC-03 relational: for every caller and team, the filtered listing is the unfiltered one minus the project spaces of other teams, never wider", async () => {
      let removed = 0;
      for (const [who, principal] of Object.entries(callers)) {
        const all = await list(principal);
        for (const teamId of [team.a, team.b, team.dead, unknownTeam]) {
          const got = await list(principal, { teamId });
          const want = all.filter((i) => keeps(principal, teamId, i.space_kind, i.project_key));
          removed += all.length - want.length;
          expect({ who, teamId, items: got }).toEqual({ who, teamId, items: want });
        }
      }
      expect(removed).toBeGreaterThan(10); // the rule is not vacuous over this fixture
    });
  });

  // ---------------------------------------------------------------------------------------------
  // GET /kb/search
  // ---------------------------------------------------------------------------------------------
  describe("GET /kb/search (KbSearchService.search)", () => {
    it("AC-04: q with team_id=A and include_personal=true returns hits only from the company space, the caller's personal space and A's project spaces, never from B's", async () => {
      // non-vacuous: without team_id the same query reaches company, personal, A and B
      const all = await find(multi, { q: COMMON, limit: "20", include_personal: "true" });
      expect(hitIds(all)).toEqual(pages("c1", "c1c", "ct", "p1", "p1c", "p2", "p3", "p5", "pa", "pac"));
      const narrowed = await find(multi, { q: COMMON, limit: "20", include_personal: "true", team_id: team.a });
      expect(hitIds(narrowed)).toEqual(pages("c1", "c1c", "ct", "p1", "p1c", "p2", "p5", "pa", "pac"));
      expect(narrowed.items.some((h) => h.id === fix.p3.id || h.space_key === projectKey.p3)).toBe(false);
      expect(sorted(new Set(narrowed.items.map((h) => h.space_kind)))).toEqual(["company", "personal", "project"]);
      for (const hit of narrowed.items.filter((h) => h.space_kind === "project")) {
        expect({ id: hit.id, team: teamOfProjectKey.get(hit.space_key) }).toEqual({ id: hit.id, team: team.a });
      }
      // B's page by its unique token: found without team_id, never with team_id=A
      expect(hitIds(await find(multi, { q: fix.p3.token, include_personal: "true" }))).toEqual([fix.p3.id]);
      expect(hitIds(await find(multi, { q: fix.p3.token, include_personal: "true", team_id: team.a }))).toEqual([]);
      // the personal opt-in still decides personal hits: without it, none
      expect(hitIds(await find(multi, { q: COMMON, limit: "20", team_id: team.a }))).toEqual(pages("c1", "c1c", "ct", "p1", "p1c", "p2", "p5"));
      // a team the caller is not in: company and personal only (BR-02), also for projects:manage
      expect(hitIds(await find(memberA, { q: COMMON, limit: "20", include_personal: "true", team_id: team.b }))).toEqual(pages("c1", "c1c", "ct", "pa", "pac"));
      expect(hitIds(await find(admin, { q: COMMON, limit: "20", include_personal: "true", team_id: team.a }))).toEqual(pages("c1", "c1c", "ct"));
      expect(hitIds(await find(multi, { q: COMMON, limit: "20", include_personal: "true", team_id: unknownTeam }))).toEqual(pages("c1", "c1c", "ct", "pa", "pac"));
    });

    it("AC-04 relational: for every caller and team, the filtered hits are the unfiltered ones minus the project hits of other teams, never wider", async () => {
      let removed = 0;
      for (const [who, principal] of Object.entries(callers)) {
        const all = await find(principal, { q: COMMON, limit: "20", include_personal: "true" });
        for (const teamId of [team.a, team.b, team.dead, unknownTeam]) {
          const got = await find(principal, { q: COMMON, limit: "20", include_personal: "true", team_id: teamId });
          const want = uniq(all.items.filter(keepsHit(principal, teamId)).map((h) => h.id));
          removed += hitIds(all).length - want.length;
          expect({ who, teamId, ids: hitIds(got) }).toEqual({ who, teamId, ids: want });
        }
      }
      expect(removed).toBeGreaterThan(10);
    });

    it("AC-07: space_kind=project with team_id=A searches only A's project spaces", async () => {
      expect(hitIds(await find(multi, { q: COMMON, limit: "20", space_kind: "project" }))).toEqual(pages("p1", "p1c", "p2", "p3", "p5"));
      const onlyA = await find(multi, { q: COMMON, limit: "20", space_kind: "project", team_id: team.a });
      expect(hitIds(onlyA)).toEqual(pages("p1", "p1c", "p2", "p5"));
      for (const hit of onlyA.items) {
        expect({ id: hit.id, kind: hit.space_kind, team: teamOfProjectKey.get(hit.space_key) }).toEqual({ id: hit.id, kind: "project", team: team.a });
      }
      // the personal opt-in does not widen space_kind=project
      expect(hitIds(await find(multi, { q: COMMON, limit: "20", space_kind: "project", team_id: team.a, include_personal: "true" }))).toEqual(
        pages("p1", "p1c", "p2", "p5"),
      );
      expect(hitIds(await find(multi, { q: COMMON, limit: "20", space_kind: "project", team_id: team.b }))).toEqual(pages("p3"));
      // a team the caller is not in: no project space at all, a 200 with no hits (BR-02), projects:manage included
      expect(hitIds(await find(memberA, { q: COMMON, limit: "20", space_kind: "project", team_id: team.b }))).toEqual([]);
      expect(hitIds(await find(admin, { q: COMMON, limit: "20", space_kind: "project", team_id: team.a }))).toEqual([]);
      expect(hitIds(await find(admin, { q: COMMON, limit: "20", space_kind: "project", team_id: unknownTeam }))).toEqual([]);
    });

    it("AC-07 edge: space_kind=company or personal with team_id is unchanged (only project spaces are narrowed)", async () => {
      for (const kind of ["company", "personal"]) {
        const without = hitIds(await find(multi, { q: COMMON, limit: "20", space_kind: kind }));
        expect(without.length).toBeGreaterThan(0);
        for (const teamId of [team.a, team.b, unknownTeam]) {
          expect({ kind, teamId, ids: hitIds(await find(multi, { q: COMMON, limit: "20", space_kind: kind, team_id: teamId })) }).toEqual({
            kind,
            teamId,
            ids: without,
          });
        }
      }
    });

    it("AC-05: an explicit project=<key of B> (and every other explicit scope) with team_id=A returns B's hits for a caller who can read it", async () => {
      for (const params of [
        { project: projectKey.p3 },
        { project: project.p3 },
        { space: space.p3 },
        { space: projectKey.p3 },
        { under_page: fix.p3.id },
      ] as KbSearchInput[]) {
        const without = await find(multi, { q: COMMON, limit: "20", ...params });
        const withTeam = await find(multi, { q: COMMON, limit: "20", ...params, team_id: team.a });
        expect({ params, ids: hitIds(withTeam) }).toEqual({ params, ids: [fix.p3.id] });
        expect({ params, ids: hitIds(withTeam) }).toEqual({ params, ids: hitIds(without) });
      }
    });

    it("AC-05: an explicit project the caller cannot read is KB_NOT_FOUND with team_id exactly as without it", async () => {
      const unknownProject = await failure(find(memberA, { q: COMMON, project: randomUUID() }));
      expect(unknownProject.status).toBe(404);
      expect(unknownProject.body).toMatchObject({ code: "KB_NOT_FOUND" });
      for (const params of [
        { project: projectKey.p3 },
        { project: project.p3 },
        { space: space.p3 },
        { under_page: fix.p3.id },
      ] as KbSearchInput[]) {
        const without = await failure(find(memberA, { q: COMMON, ...params }));
        expect({ params, result: without }).toEqual({ params, result: unknownProject });
        for (const teamId of [team.a, team.b, unknownTeam]) {
          expect({ params, teamId, result: await failure(find(memberA, { q: COMMON, ...params, team_id: teamId })) }).toEqual({
            params,
            teamId,
            result: without,
          });
        }
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // malformed team_id on both reads
  // ---------------------------------------------------------------------------------------------
  describe("malformed team_id (AC-06, BR-04)", () => {
    it("AC-06: a malformed team_id is 422 KB_INVALID_CONTENT on GET /kb/spaces and GET /kb/search, before any scope is resolved", async () => {
      for (const bad of ["not-a-uuid", `${team.a}x`, ` ${team.a}`, [team.a, team.b], { id: team.a }, 42] as unknown[]) {
        const spacesRefused = await failure(list(multi, { teamId: bad }));
        expect({ bad, refused: spacesRefused }).toEqual({ bad, refused: { status: 422, body: KB_INVALID_INPUT_EXAMPLES.listSpaces.team_id } });
        const searchRefused = await failure(find(multi, { q: COMMON, team_id: bad }));
        expect({ bad, refused: searchRefused }).toEqual({ bad, refused: { status: 422, body: KB_INVALID_INPUT_EXAMPLES.search.team_id } });
        // validated with the other parameters: an unreadable explicit scope is still the 422, not a 404
        expect({ bad, refused: await failure(find(memberA, { q: COMMON, project: projectKey.p3, team_id: bad })) }).toEqual({
          bad,
          refused: searchRefused,
        });
      }
    });
  });
});
