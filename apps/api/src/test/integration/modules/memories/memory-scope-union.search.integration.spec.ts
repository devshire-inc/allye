import request from "supertest";
import {
  ALL_FIXTURES,
  createMemoryScopeTestApp,
  fixtureContent,
  identityWithNoTeams,
  identityWithTeam1,
  identityWithoutTeam,
  MemoryFixtureRow,
  MemoryScopeTestHarness,
  mPersonalA,
  mPersonalAPref,
  mPersonalB,
  mTeam1,
  mTeam2,
  mTeamOther,
  TEAM_1,
  TEAM_2,
  TEAM_OTHER,
  USER_A,
} from "./memory-scope.harness.js";

/**
 * TEMA-2120 (story TEMA-2017) — proves the personal+team union search
 * (TEMA-2011) closes bug b7909e73 "Memory requires team_id but should
 * be per-user not per-team". Scenarios 1-4.
 *
 * Full HTTP path: route → ValidationPipe → MemoriesController →
 * SmartMemoryService → EmbeddingsRepository (production SQL), with the
 * union predicate re-applied over fixtures at the Prisma boundary so
 * leakage assertions are behavioral.
 */
describe("POST /memories/search — personal+team union (TEMA-2011 / bug b7909e73)", () => {
  let h: MemoryScopeTestHarness;

  const search = (body: Record<string, unknown>) =>
    request(h.app.getHttpServer()).post("/memories/search").send(body);

  const hitIds = (res: request.Response): string[] =>
    res.body.data.map((r: { id: string }) => r.id);

  beforeAll(async () => {
    // mTeamOther belongs to a team USER_A is NOT a member of (team C).
    h = await createMemoryScopeTestApp([...ALL_FIXTURES, mTeamOther]);
  });

  afterAll(async () => {
    await h.app.close();
  });

  describe("scenario 1 — personal memories are ALWAYS visible", () => {
    it("returns the user's personal memory when a team is active", async () => {
      h.identity.current = identityWithTeam1();

      const res = await search({ query: "project context" }).expect(201);

      expect(hitIds(res)).toContain(mPersonalA.id);
    });

    it("returns the user's personal memory when NO team is active", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await search({ query: "project context" }).expect(201);

      expect(hitIds(res)).toContain(mPersonalA.id);
    });
  });

  describe("scenario 2 — multi-team user without active team: personal + all their teams (ALY-24 AC-01)", () => {
    it("responds 201 with personal memories plus team memories of every team of the caller (never the old 422)", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await search({ query: "project context" });

      expect(res.status).not.toBe(422);
      expect(res.status).toBe(201);
      expect(hitIds(res).sort()).toEqual(
        [mPersonalA.id, mPersonalAPref.id, mTeam1.id, mTeam2.id].sort(),
      );
    });

    it("never returns another user's personal memory nor a memory of a team the caller is not in", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await search({ query: "project context" }).expect(201);

      expect(hitIds(res)).not.toContain(mPersonalB.id);
      expect(hitIds(res)).not.toContain(mTeamOther.id);
    });

    it("binds all the caller teams as one array for the team branch of the union, in one candidate query plus one shared-predicate hydration", async () => {
      h.identity.current = identityWithoutTeam();

      await search({ query: "project context" }).expect(201);

      expect(h.queryText(0)).toContain("team_id = ANY(");
      expect(h.queryValues(0)[0]).toBe(USER_A);
      expect(h.queryValues(0)[1]).toEqual([TEAM_1, TEAM_2]);
      expect(h.queryValues(1)[2]).toEqual([TEAM_1, TEAM_2]);
      expect(h.prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it("a caller with no team memberships gets their personal memories only, without error (AC-04)", async () => {
      h.identity.current = identityWithNoTeams();

      const res = await search({ query: "project context" }).expect(201);

      expect(hitIds(res).sort()).toEqual(
        [mPersonalA.id, mPersonalAPref.id].sort(),
      );
      expect(h.queryValues(0)[1]).toEqual([]);
    });
  });

  describe("scenario 3 — active team: union without leakage", () => {
    it("returns exactly personal-of-user + team-of-active-team", async () => {
      h.identity.current = identityWithTeam1();

      const res = await search({ query: "project context" }).expect(201);

      expect(hitIds(res).sort()).toEqual(
        [mPersonalA.id, mPersonalAPref.id, mTeam1.id].sort(),
      );
    });

    it("never leaks another user's personal memory nor another team's memory", async () => {
      h.identity.current = identityWithTeam1();

      const res = await search({ query: "project context" }).expect(201);

      expect(hitIds(res)).not.toContain(mPersonalB.id);
      expect(hitIds(res)).not.toContain(mTeam2.id);
      expect(hitIds(res)).not.toContain(mTeamOther.id);
    });

    it("generates the union predicate SQL (would fail on the old raw user_id filter)", async () => {
      h.identity.current = identityWithTeam1();

      await search({ query: "project context" }).expect(201);

      const sql = h.queryText(0);
      expect(sql).toContain("scope = 'personal'");
      expect(sql).toContain("scope = 'team'");
      expect(sql).toContain("user_id =");
      expect(sql).toContain("team_id =");
      expect(sql).toContain("OR");
      expect(h.queryValues(0)).toContain(USER_A);
      expect(h.queryValues(0)[1]).toEqual([TEAM_1]);
    });

    it("binds the query vector as a parameter with a ::vector cast (ALY-36.22, AC-30)", async () => {
      h.identity.current = identityWithTeam1();

      await search({ query: "project context" }).expect(201);

      const sql = h.queryText(0);
      expect(sql).toMatch(/\?::vector/);
      expect(sql).not.toMatch(/'\[[-\d]/);
      const vectors = h.queryVectors(0);
      expect(vectors.length).toBeGreaterThanOrEqual(1);
      expect(vectors.every((v) => v.split(",").length === 768)).toBe(true);
    });
  });

  describe("scenario 4 — sector and scope filters within the union", () => {
    beforeEach(() => {
      h.identity.current = identityWithTeam1();
    });

    it("sector filter narrows the union (sector=decisions → team decision only)", async () => {
      const res = await search({
        query: "project context",
        sector: "decisions",
      }).expect(201);

      expect(hitIds(res)).toEqual([mTeam1.id]);
      // [caller, teams, tenant (shared fragment, ALY-36.17), sector, ...]
      expect(h.queryValues(0)[3]).toBe("decisions");
    });

    it("scope=personal degrades the SQL to personal-only (team bind forced to an empty set)", async () => {
      const res = await search({
        query: "project context",
        scope: "personal",
      }).expect(201);

      expect(hitIds(res).sort()).toEqual(
        [mPersonalA.id, mPersonalAPref.id].sort(),
      );
      expect(h.queryValues(0)[1]).toEqual([]);
    });

    it("scope=personal without a header stays personal-only for a multi-team caller (AC-03)", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await search({
        query: "project context",
        scope: "personal",
      }).expect(201);

      expect(hitIds(res).sort()).toEqual(
        [mPersonalA.id, mPersonalAPref.id].sort(),
      );
      expect(h.queryValues(0)[1]).toEqual([]);
    });

    it("scope=team keeps only team hits out of the union", async () => {
      const res = await search({
        query: "project context",
        scope: "team",
      }).expect(201);

      expect(hitIds(res)).toEqual([mTeam1.id]);
    });

    it("scope=team WITHOUT an active team returns team memories of all the caller teams, no personal (AC-03)", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await search({
        query: "project context",
        scope: "team",
      }).expect(201);

      expect(hitIds(res).sort()).toEqual([mTeam1.id, mTeam2.id].sort());
      expect(h.queryValues(0)[1]).toEqual([TEAM_1, TEAM_2]);
    });

    it("scope=team for a caller with no teams short-circuits to [] before any I/O", async () => {
      h.identity.current = identityWithNoTeams();

      const res = await search({
        query: "project context",
        scope: "team",
      }).expect(201);

      expect(res.body.data).toEqual([]);
      expect(h.embedSpy).not.toHaveBeenCalled();
      expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe("ALY-24.2 — content hydration and related neighbours follow BR-02 (AC-05, D-02, D-16)", () => {
    /** Caller-owned team memory of a team the caller is NOT in. */
    const mOwnTeamOther: MemoryFixtureRow = {
      id: "3f000000-0000-4000-8000-000000000007",
      title: "Own memory in a team outside the visible set",
      tags: ["knowledge"],
      sector: "knowledge",
      scope: "team",
      user_id: USER_A,
      team_id: TEAM_OTHER,
      similarity: 0.7,
    };
    /** Caller-owned orphan team memory (team_id null). */
    const mOrphanA: MemoryFixtureRow = {
      id: "3f000000-0000-4000-8000-000000000008",
      title: "Orphan team memory",
      tags: ["knowledge"],
      sector: "knowledge",
      scope: "team",
      user_id: USER_A,
      team_id: null,
      similarity: 0.7,
    };
    /** Caller-owned team-1 memory (visible). */
    const mOwnTeam1: MemoryFixtureRow = {
      id: "3f000000-0000-4000-8000-000000000009",
      title: "Own memory in team 1",
      tags: ["knowledge"],
      sector: "knowledge",
      scope: "team",
      user_id: USER_A,
      team_id: TEAM_1,
      similarity: 0.7,
    };
    let h2: MemoryScopeTestHarness;
    const search2 = (body: Record<string, unknown>) =>
      request(h2.app.getHttpServer()).post("/memories/search").send(body);
    const neighbour = (hitId: string, peer: MemoryFixtureRow) => ({
      hit_id: hitId,
      relation_id: `rel-${peer.id}`,
      relation_type: "extends",
      strength: 0.9,
      direction: "outgoing" as const,
      peer_id: peer.id,
      peer_title: peer.title,
    });

    beforeAll(async () => {
      h2 = await createMemoryScopeTestApp([
        ...ALL_FIXTURES,
        mTeamOther,
        mOwnTeamOther,
        mOrphanA,
        mOwnTeam1,
      ]);
    });

    afterAll(async () => {
      await h2.app.close();
    });

    beforeEach(() => {
      h2.prisma.$queryRaw.mockClear();
      h2.fixtureState.neighbourRows = [];
    });

    it.each([
      ["without a team header", identityWithoutTeam],
      ["with header team 1", identityWithTeam1],
    ])(
      "returns the content of a teammate's team-1 memory %s",
      async (_label, identity) => {
        h2.identity.current = identity();

        const res = await search2({
          query: "project context",
          return_content: true,
        }).expect(201);

        const byId = new Map<string, string>(
          res.body.data.map((r: { id: string; content: string }) => [r.id, r.content]),
        );
        expect(byId.get(mTeam1.id)).toBe(fixtureContent(mTeam1));
        expect(byId.get(mPersonalA.id)).toBe(fixtureContent(mPersonalA));
        for (const [id, content] of byId) {
          expect(content).toBe(fixtureContent({ id }));
        }
        // call 0 = the vector query, call 1 = the shared-predicate hydration
        expect(h2.prisma.$queryRaw).toHaveBeenCalledTimes(2);
      },
    );

    it("never hydrates memories outside BR-02 (another user's personal, team outside the set, orphan)", async () => {
      h2.identity.current = identityWithoutTeam();

      const res = await search2({
        query: "project context",
        return_content: true,
      }).expect(201);

      const ids = hitIds(res);
      for (const hidden of [mPersonalB, mTeamOther, mOwnTeamOther, mOrphanA]) {
        expect(ids).not.toContain(hidden.id);
      }
      // hydration binds: [ids, userId, visibleTeamIds, tenantId]
      expect(h2.queryValues(1).slice(1)).toEqual([USER_A, [TEAM_1, TEAM_2], expect.any(String)]);
      expect(h2.queryText(1)).toContain("m.tenant_id");
    });

    it("scope=personal hydrates with the personal branch only", async () => {
      h2.identity.current = identityWithoutTeam();

      await search2({
        query: "project context",
        scope: "personal",
        return_content: true,
      }).expect(201);

      expect(h2.queryValues(1).slice(1)).toEqual([USER_A, [], expect.any(String)]);
    });

    it("enrich_with_graph keeps only related neighbours visible under BR-02", async () => {
      h2.identity.current = identityWithoutTeam();
      h2.fixtureState.neighbourRows = [
        neighbour(mTeam1.id, mPersonalA),
        neighbour(mTeam1.id, mOwnTeamOther),
        neighbour(mTeam1.id, mOrphanA),
      ];

      const res = await search2({
        query: "project context",
        enrich_with_graph: true,
      }).expect(201);

      const hit = res.body.data.find((r: { id: string }) => r.id === mTeam1.id);
      expect(hit.relatedMemories.map((m: { id: string }) => m.id)).toEqual([
        mPersonalA.id,
      ]);
    });

    it("enrich_with_graph with scope=team drops personal neighbours", async () => {
      h2.identity.current = identityWithoutTeam();
      h2.fixtureState.neighbourRows = [
        neighbour(mTeam1.id, mPersonalA),
        neighbour(mTeam1.id, mOwnTeam1),
        neighbour(mTeam1.id, mOwnTeamOther),
      ];

      const res = await search2({
        query: "project context",
        scope: "team",
        enrich_with_graph: true,
      }).expect(201);

      const hit = res.body.data.find((r: { id: string }) => r.id === mTeam1.id);
      expect(hit.relatedMemories.map((m: { id: string }) => m.id)).toEqual([
        mOwnTeam1.id,
      ]);
    });
  });
});
