import request from "supertest";
import { MemoriesRepository } from "../../../../modules/memories/infrastructure/memories.repository.js";
import {
  createMemoryScopeTestApp,
  identityWithTeam1,
  identityWithoutTeam,
  MemoryScopeTestHarness,
  TEAM_1,
  TEAM_2,
  TEAM_OTHER,
  TENANT_ID,
  USER_A,
} from "./memory-scope.harness.js";

/**
 * TEMA-2120 (story TEMA-2017) — proves the graceful save fallback
 * (TEMA-2111, decision locked 2026-06-25): a team-scoped sector saved
 * without a usable active team degrades to personal — /save NEVER fails
 * because of scope. The old 422 TEAM_SELECTION_REQUIRED behavior was
 * abandoned and must not be asserted anywhere. Scenarios 5-6.
 *
 * TeamRequiredInterceptor (the component that emits the 422 on other
 * routes) is registered in the test app, so the "no 422" assertions
 * exercise the real /memories exemption rather than its absence.
 */
describe("POST /memories/save — graceful scope fallback (TEMA-2111 / bug b7909e73)", () => {
  // The real Nest application and HTTP pipeline can exceed Jest's default
  // timeout when the coverage job runs the complete suite concurrently.
  jest.setTimeout(30_000);
  let h: MemoryScopeTestHarness;

  const save = (body: Record<string, unknown>) =>
    request(h.app.getHttpServer()).post("/memories/save").send(body);

  const saveBody = {
    title: "Architecture decision",
    content: "We chose the personal+team union for memory search.",
    tags: ["decision", "architecture"],
    sector: "decisions",
  };

  // ALY-36.11: the row is written by the raw INSERT that also carries the vector.
  // (the app is shared by the tests, so the latest insert is this test's)
  const createdData = () => h.fixtureState.inserts[h.fixtureState.inserts.length - 1];

  beforeAll(async () => {
    h = await createMemoryScopeTestApp();
  });

  afterAll(async () => {
    await h.app.close();
  });

  describe("scenario 5 — team sector WITHOUT active team → personal fallback, never 422", () => {
    it("multi-team user without X-Team-Id: 201, scope=personal, team_id=null", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await save(saveBody);

      expect(res.status).not.toBe(422);
      expect(res.status).toBe(201);
      expect(res.body.data.action).toBe("created");
      expect(res.body.data.sector).toBe("decisions");
      expect(res.body.data.scope).toBe("personal");
      expect(createdData()).toMatchObject({
        user_id: USER_A,
        tenant_id: TENANT_ID,
        scope: "personal",
        team_id: null,
      });
    });

    it("active team outside the user's memberships also degrades to personal (defense in depth)", async () => {
      h.identity.current = {
        ...identityWithoutTeam(),
        teamId: TEAM_2,
        teamIds: [TEAM_1],
      };

      const res = await save(saveBody).expect(201);

      expect(res.body.data.scope).toBe("personal");
      expect(createdData()).toMatchObject({ scope: "personal", team_id: null });
    });

    it("sector inferred from tags (no explicit sector) degrades the same way", async () => {
      h.identity.current = identityWithoutTeam();

      const { sector: _omitted, ...bodyWithoutSector } = saveBody;
      const res = await save(bodyWithoutSector).expect(201);

      expect(res.body.data.sector).toBe("decisions");
      expect(res.body.data.scope).toBe("personal");
      expect(createdData()).toMatchObject({ scope: "personal", team_id: null });
    });
  });

  describe("AC-26 — warnings on the save response", () => {
    it("a downgraded team-sector save returns TEAM_SCOPE_DOWNGRADED with a fixed message", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await save(saveBody).expect(201);

      expect(res.body.data.scope).toBe("personal");
      expect(res.body.data.warnings).toEqual([
        { code: "TEAM_SCOPE_DOWNGRADED", message: expect.any(String) },
      ]);
    });

    it("a save with a usable team omits the warnings key", async () => {
      h.identity.current = identityWithTeam1();

      const res = await save(saveBody).expect(201);

      expect(res.body.data).not.toHaveProperty("warnings");
    });

    it("a personal sector never warns about the team", async () => {
      h.identity.current = identityWithoutTeam();

      const res = await save({ ...saveBody, sector: "preferences", tags: ["preference"] }).expect(201);

      expect(res.body.data).not.toHaveProperty("warnings");
    });

    it("an ignored foreign team header adds TEAM_HEADER_IGNORED, after the downgrade warning when both apply", async () => {
      h.identity.current = { ...identityWithoutTeam(), rejectedTeamId: TEAM_OTHER };

      const res = await save(saveBody).expect(201);

      expect(res.body.data.warnings.map((w: { code: string }) => w.code)).toEqual([
        "TEAM_SCOPE_DOWNGRADED",
        "TEAM_HEADER_IGNORED",
      ]);
      expect(JSON.stringify(res.body.data.warnings)).not.toContain(TEAM_OTHER);
    });

    it("a retry with the same bad header returns the same warnings", async () => {
      h.identity.current = { ...identityWithoutTeam(), rejectedTeamId: TEAM_OTHER };

      const first = await save(saveBody).expect(201);
      const second = await save(saveBody).expect(201);

      expect(second.body.data.warnings).toEqual(first.body.data.warnings);
    });

    describe("a twin noop (the save found its own identical row)", () => {
      const twinNoop = () =>
        jest.spyOn(h.app.get(MemoriesRepository), "createUnlessExactDuplicate").mockResolvedValueOnce({
          memory: { id: "twin-1", title: saveBody.title } as any,
          deduplicated: true,
        } as any);

      afterEach(() => jest.restoreAllMocks());

      it("still carries TEAM_HEADER_IGNORED when the header was rejected", async () => {
        h.identity.current = { ...identityWithTeam1(), rejectedTeamId: TEAM_OTHER };
        twinNoop();

        const res = await save(saveBody).expect(201);

        expect(res.body.data.action).toBe("noop");
        expect(res.body.data.warnings).toEqual([
          { code: "TEAM_HEADER_IGNORED", message: expect.any(String) },
        ]);
      });

      // Chosen behaviour (documented in ALY-36.20): TEAM_SCOPE_DOWNGRADED is returned only
      // when THIS call created a personal row. A noop on the twin of a previously
      // downgraded save does not repeat it.
      it("does not repeat TEAM_SCOPE_DOWNGRADED for the twin of a previously downgraded save", async () => {
        h.identity.current = identityWithoutTeam();
        twinNoop();

        const res = await save(saveBody).expect(201);

        expect(res.body.data.action).toBe("noop");
        expect(res.body.data).not.toHaveProperty("warnings");
      });
    });

    it("an ignored header with a single-team default still saves in that team, with only TEAM_HEADER_IGNORED", async () => {
      h.identity.current = { ...identityWithTeam1(), rejectedTeamId: TEAM_OTHER };

      const res = await save(saveBody).expect(201);

      expect(res.body.data.scope).toBe("team");
      expect(res.body.data.warnings.map((w: { code: string }) => w.code)).toEqual(["TEAM_HEADER_IGNORED"]);
    });
  });

  describe("scenario 6 — team sector WITH active team → scope=team", () => {
    it("201 with scope=team and team_id set to the active team", async () => {
      h.identity.current = identityWithTeam1();

      const res = await save(saveBody).expect(201);

      expect(res.body.data.action).toBe("created");
      expect(res.body.data.sector).toBe("decisions");
      expect(res.body.data.scope).toBe("team");
      expect(createdData()).toMatchObject({
        user_id: USER_A,
        tenant_id: TENANT_ID,
        scope: "team",
        team_id: TEAM_1,
      });
    });

    it("personal sector stays personal even with an active team (preferences → pinned)", async () => {
      h.identity.current = identityWithTeam1();

      const res = await save({
        ...saveBody,
        sector: "preferences",
        tags: ["preference"],
      }).expect(201);

      expect(res.body.data.scope).toBe("personal");
      expect(createdData()).toMatchObject({
        scope: "personal",
        team_id: null,
        pinned: true,
      });
    });

    it("save dedup sees the same personal+team union as the search", async () => {
      h.identity.current = identityWithTeam1();

      await save(saveBody).expect(201);

      // First $queryRaw of the save flow is the dedup query
      // (searchSimilarMemories) — same union predicate and binds.
      const sql = h.queryText(0);
      expect(sql).toContain("scope = 'personal'");
      expect(sql).toContain("scope = 'team'");
      expect(h.queryValues(0)[0]).toBe(USER_A);
      // ALY-223.2: the team set is bound as one array for team_id = ANY(...).
      expect(h.queryValues(0)[1]).toEqual([TEAM_1]);
    });
  });
});
