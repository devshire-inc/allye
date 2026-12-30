import {
  PAT_SCOPES,
  PAT_SCOPE_ALIASES,
  normalizeScope,
  normalizeScopeList,
  parseStoredScopes,
  isLegacyScopeState,
  scopeCovers,
} from "../../../../access/pat/pat-scopes.js";

describe("pat-scopes", () => {
  it("lists read and write for each resource plus read:agent_runs", () => {
    const resources = ["memories", "projects", "kb", "skills", "todos", "api-catalog", "teams"];
    for (const resource of resources) {
      expect(PAT_SCOPES).toContain(`read:${resource}`);
      expect(PAT_SCOPES).toContain(`write:${resource}`);
    }
    expect(PAT_SCOPES).toContain("read:agent_runs");
    expect(PAT_SCOPES).not.toContain("write:agent_runs");
    expect(PAT_SCOPES.some((s) => s.includes("modes"))).toBe(false);
    expect(PAT_SCOPES).toHaveLength(resources.length * 2 + 1);
  });

  it("maps agent_runs:read to read:agent_runs", () => {
    expect(PAT_SCOPE_ALIASES["agent_runs:read"]).toBe("read:agent_runs");
  });

  describe("normalizeScope", () => {
    it("returns canonical scopes unchanged and resolves aliases", () => {
      expect(normalizeScope("read:memories")).toBe("read:memories");
      expect(normalizeScope("agent_runs:read")).toBe("read:agent_runs");
    });

    it("returns null for unknown and removed scopes", () => {
      expect(normalizeScope("read:modes")).toBeNull();
      expect(normalizeScope("write:modes")).toBeNull();
      expect(normalizeScope("admin")).toBeNull();
      expect(normalizeScope("")).toBeNull();
      expect(normalizeScope("write:agent_runs")).toBeNull();
    });
  });

  describe("scopeCovers", () => {
    it("write covers read of the same resource", () => {
      expect(scopeCovers(["write:projects"], "read:projects")).toBe(true);
      expect(scopeCovers(["write:projects"], "write:projects")).toBe(true);
    });

    it("read does not cover write and resources do not cross", () => {
      expect(scopeCovers(["read:projects"], "write:projects")).toBe(false);
      expect(scopeCovers(["write:kb"], "read:projects")).toBe(false);
    });

    it("normalizes aliases on the granted side and the required side", () => {
      expect(scopeCovers(["agent_runs:read"], "read:agent_runs")).toBe(true);
      expect(scopeCovers(["read:agent_runs"], "agent_runs:read")).toBe(true);
    });

    it("never covers with unknown scopes or an unknown requirement", () => {
      expect(scopeCovers(["write:modes"], "read:modes")).toBe(false);
      expect(scopeCovers(["read:memories"], "read:nothing")).toBe(false);
      expect(scopeCovers([], "read:memories")).toBe(false);
    });
  });

  describe("normalizeScopeList", () => {
    it("normalizes aliases and removes duplicates keeping order", () => {
      expect(
        normalizeScopeList(["agent_runs:read", "read:memories", "read:agent_runs", "read:memories"]),
      ).toEqual({ scopes: ["read:agent_runs", "read:memories"], invalid: [] });
    });

    it("reports unknown entries without dropping them silently", () => {
      expect(normalizeScopeList(["read:memories", "read:modes"])).toEqual({
        scopes: ["read:memories"],
        invalid: ["read:modes"],
      });
    });

    it("does not add read when write is given", () => {
      expect(normalizeScopeList(["write:todos"]).scopes).toEqual(["write:todos"]);
    });
  });
});

describe("getPatRequireScopes", () => {
  const original = process.env.PAT_REQUIRE_SCOPES;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const env = require("../../../../config/environments.js") as typeof import("../../../../config/environments.js");

  afterEach(() => {
    if (original === undefined) delete process.env.PAT_REQUIRE_SCOPES;
    else process.env.PAT_REQUIRE_SCOPES = original;
    jest.restoreAllMocks();
  });

  it("is true when unset or blank and honours true/false", () => {
    delete process.env.PAT_REQUIRE_SCOPES;
    expect(env.getPatRequireScopes()).toBe(true);
    process.env.PAT_REQUIRE_SCOPES = "  ";
    expect(env.getPatRequireScopes()).toBe(true);
    process.env.PAT_REQUIRE_SCOPES = " TRUE ";
    expect(env.getPatRequireScopes()).toBe(true);
    process.env.PAT_REQUIRE_SCOPES = "false";
    expect(env.getPatRequireScopes()).toBe(false);
  });

  it("fails closed to true on an invalid value and warns once", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation();
    env.resetPatRequireScopesWarning();
    process.env.PAT_REQUIRE_SCOPES = "maybe";
    expect(env.getPatRequireScopes()).toBe(true);
    expect(env.getPatRequireScopes()).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("parseStoredScopes", () => {
  it.each([
    ["malformed JSON", "not json"],
    ["an object", "{}"],
    ["null text", "null"],
    ["a number", "5"],
    ["undefined", undefined],
    ["null", null],
    ["a parsed object", { a: 1 }],
  ])("is malformed for %s", (_label, raw) => {
    expect(parseStoredScopes(raw)).toEqual({ kind: "malformed" });
  });

  it.each([
    ["empty array", "[]"],
    ["unknown only", '["bogus"]'],
    ["removed modes", '["read:modes"]'],
    ["non-string entries", "[1,null]"],
  ])("is ok with no recognized scope for %s", (_label, raw) => {
    expect(parseStoredScopes(raw)).toEqual({ kind: "ok", scopes: [], recognized: false });
  });

  it("normalizes the alias", () => {
    expect(parseStoredScopes('["agent_runs:read"]')).toEqual({ kind: "ok", scopes: ["read:agent_runs"], recognized: true });
  });

  it("ignores unknown extras when one scope is recognized, and dedupes", () => {
    expect(parseStoredScopes('["read:kb","bogus","read:kb"]')).toEqual({ kind: "ok", scopes: ["read:kb"], recognized: true });
  });

  it("accepts an already parsed array", () => {
    expect(parseStoredScopes(["write:todos", "agent_runs:read", "read:agent_runs"])).toEqual({
      kind: "ok",
      scopes: ["write:todos", "read:agent_runs"],
      recognized: true,
    });
  });

  it("isLegacyScopeState is true only for ok with nothing recognized", () => {
    expect(isLegacyScopeState(parseStoredScopes("[]"))).toBe(true);
    expect(isLegacyScopeState(parseStoredScopes('["bogus"]'))).toBe(true);
    expect(isLegacyScopeState(parseStoredScopes("x"))).toBe(false);
    expect(isLegacyScopeState(parseStoredScopes('["read:kb"]'))).toBe(false);
  });
});

describe("getPatLegacyFullAccessUntil", () => {
  const original = process.env.PAT_LEGACY_FULL_ACCESS_UNTIL;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const env = require("../../../../config/environments.js") as typeof import("../../../../config/environments.js");

  afterEach(() => {
    if (original === undefined) delete process.env.PAT_LEGACY_FULL_ACCESS_UNTIL;
    else process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = original;
    jest.restoreAllMocks();
  });

  it("is null when unset or blank", () => {
    delete process.env.PAT_LEGACY_FULL_ACCESS_UNTIL;
    expect(env.getPatLegacyFullAccessUntil()).toBeNull();
    process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = "   ";
    expect(env.getPatLegacyFullAccessUntil()).toBeNull();
  });

  it("parses an ISO 8601 date", () => {
    process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = " 2026-12-01T00:00:00Z ";
    expect(env.getPatLegacyFullAccessUntil()?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("is null on an unparseable value and warns once", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation();
    env.resetPatLegacyFullAccessUntilWarning();
    process.env.PAT_LEGACY_FULL_ACCESS_UNTIL = "next tuesday";
    expect(env.getPatLegacyFullAccessUntil()).toBeNull();
    expect(env.getPatLegacyFullAccessUntil()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
