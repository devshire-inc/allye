import {
  MemoryAccessPolicy,
  MemoryVisibilityScope,
  buildVisibilityFragment,
} from "../../../../modules/memories/domain/memory-access.policy";

const row = (o: Partial<Record<string, unknown>> = {}) => ({
  user_id: "author",
  scope: "team",
  team_id: "t1",
  tenant_id: "ten1",
  invalidated_at: null as Date | null,
  ...o,
});
const scope = (o: Partial<MemoryVisibilityScope> = {}): MemoryVisibilityScope => ({
  userId: "me",
  tenantId: "ten1",
  teamIds: ["t1"],
  ...o,
});

describe("buildVisibilityFragment", () => {
  it("binds every value and inlines none", () => {
    const f = buildVisibilityFragment("me'; DROP", ["t1", "t2"], "ten1");
    expect(f.sql).not.toContain("DROP");
    expect(f.sql).not.toContain("t1");
    expect(f.values).toEqual(
      expect.arrayContaining(["me'; DROP", ["t1", "t2"], "ten1"]),
    );
  });
  it("uses the default alias m and a custom alias", () => {
    expect(buildVisibilityFragment("u", [], "ten1").sql).toContain("m.user_id");
    expect(buildVisibilityFragment("u", [], "ten1", "mem").sql).toContain(
      "mem.user_id",
    );
  });
  it("rejects an unsafe alias", () => {
    expect(() => buildVisibilityFragment("u", [], "ten1", "m; --")).toThrow();
  });
  it("never turns an empty team set into team_id IS NULL", () => {
    const f = buildVisibilityFragment("u", [], "ten1");
    expect(f.sql).not.toMatch(/team_id\s+IS\s+NULL/i);
    expect(f.sql).toContain("team_id IS NOT NULL");
  });
  it("always binds the organization and refuses an empty one (ALY-331 BR-01)", () => {
    const f = buildVisibilityFragment("u", [], "ten1");
    expect(f.sql).toContain("AND m.tenant_id = ?");
    expect(f.values).toContain("ten1");
    for (const none of [null, ""]) {
      expect(() => buildVisibilityFragment("u", [], none)).toThrow("organization");
    }
  });
  it("wraps the whole predicate in one outer pair of parentheses", () => {
    for (const opts of [{}, { includeInvalidated: true }]) {
      for (const tenant of ["ten1", "ten2"]) {
        const sql = buildVisibilityFragment("u", ["t1"], tenant, "m", opts).sql;
        expect(sql.startsWith("(")).toBe(true);
        expect(sql.endsWith(")")).toBe(true);
        // the opening paren matches the final one (not two sibling groups)
        let depth = 0;
        let closedAt = -1;
        for (let i = 0; i < sql.length; i++) {
          if (sql[i] === "(") depth++;
          if (sql[i] === ")") depth--;
          if (depth === 0) {
            closedAt = i;
            break;
          }
        }
        expect(closedAt).toBe(sql.length - 1);
      }
    }
  });
  it("filters invalidated rows unless opted in", () => {
    expect(buildVisibilityFragment("u", [], "ten1").sql).toContain(
      "invalidated_at IS NULL",
    );
    expect(
      buildVisibilityFragment("u", [], "ten1", "m", { includeInvalidated: true })
        .sql,
    ).not.toContain("invalidated_at");
  });
});

describe("buildVisibilityFragment hideForeignArchived (ALY-36.5)", () => {
  it("is off by default: no archived clause", () => {
    expect(buildVisibilityFragment("u", ["t1"], "ten1").sql).not.toContain(
      "archived_at",
    );
  });
  it("hides another author's archived row but keeps the caller's own, bound", () => {
    const f = buildVisibilityFragment("me'; DROP", ["t1"], "ten1", "peer", {
      hideForeignArchived: true,
    });
    expect(f.sql).toContain(
      "(peer.archived_at IS NULL OR peer.user_id = ",
    );
    expect(f.sql).not.toContain("DROP");
    expect(f.values.filter((v) => v === "me'; DROP")).toHaveLength(2);
  });
  it("keeps one outer pair of parentheses with every option combination", () => {
    for (const includeInvalidated of [false, true]) {
      const sql = buildVisibilityFragment("u", ["t1"], "ten1", "m", {
        includeInvalidated,
        hideForeignArchived: true,
      }).sql;
      let depth = 0;
      let closedAt = -1;
      for (let i = 0; i < sql.length; i++) {
        if (sql[i] === "(") depth++;
        if (sql[i] === ")" && --depth === 0 && closedAt < 0) closedAt = i;
      }
      expect(closedAt).toBe(sql.length - 1);
    }
  });
  it("canRead mirrors it: foreign archived hidden, own archived readable", () => {
    const policy = new MemoryAccessPolicy();
    const archived = new Date();
    expect(
      policy.canRead(scope(), row({ archived_at: archived }), { hideForeignArchived: true }),
    ).toBe(false);
    expect(
      policy.canRead(scope(), row({ user_id: "me", archived_at: archived }), { hideForeignArchived: true }),
    ).toBe(true);
    expect(policy.canRead(scope(), row({ archived_at: archived }))).toBe(true);
  });
});

describe("MemoryAccessPolicy", () => {
  const p = new MemoryAccessPolicy();
  it("reads own personal", () => {
    expect(p.canRead(scope(), row({ scope: "personal", user_id: "me", team_id: null }))).toBe(true);
  });
  it("denies another user's personal", () => {
    expect(p.canRead(scope(), row({ scope: "personal" }))).toBe(false);
  });
  it("reads teammate team memory", () => {
    expect(p.canRead(scope(), row())).toBe(true);
  });
  it("denies team memory of another team, NULL team, and empty team set", () => {
    expect(p.canRead(scope(), row({ team_id: "t9" }))).toBe(false);
    expect(p.canRead(scope(), row({ team_id: null }))).toBe(false);
    expect(p.canRead(scope({ teamIds: [] }), row({ team_id: null }))).toBe(false);
  });
  it("denies another organization, and everything without an organization (ALY-331 BR-01)", () => {
    expect(p.canRead(scope(), row({ tenant_id: "other" }))).toBe(false);
    for (const none of [null, ""]) {
      expect(p.canRead(scope({ tenantId: none }), row({ tenant_id: "other" }))).toBe(false);
      expect(p.canRead(scope({ tenantId: none }), row({ tenant_id: none }))).toBe(false);
    }
  });
  it("denies invalidated unless opted in", () => {
    const r = row({ invalidated_at: new Date() });
    expect(p.canRead(scope(), r)).toBe(false);
    expect(p.canRead(scope(), r, { includeInvalidated: true })).toBe(true);
  });
  it("isAuthor is user_id equality with no admin override", () => {
    expect(p.isAuthor("author", { user_id: "author" })).toBe(true);
    expect(p.isAuthor("me", { user_id: "author" })).toBe(false);
  });
});
