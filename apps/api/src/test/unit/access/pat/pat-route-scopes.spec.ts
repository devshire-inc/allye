import { PAT_ROUTE_RULES, resolvePatRule, routeKeyFor } from "../../../../access/pat/pat-route-scopes.js";

describe("routeKeyFor (ALY-213.3 D-04)", () => {
  it("normalizes HEAD to GET and upper-cases the method", () => {
    expect(routeKeyFor("HEAD", "/api/projects")).toBe("GET /api/projects");
    expect(routeKeyFor("get", "/api/projects")).toBe("GET /api/projects");
    expect(routeKeyFor("POST", "/api/projects")).toBe("POST /api/projects");
  });

  it("drops a trailing slash but keeps the path otherwise", () => {
    expect(routeKeyFor("GET", "/api/projects/")).toBe("GET /api/projects");
    expect(routeKeyFor("GET", "/api/projects/:id")).toBe("GET /api/projects/:id");
  });
});

describe("resolvePatRule (BR-02, BR-03, BR-05)", () => {
  it("maps reads and mutations of a resource to read: and write: scopes", () => {
    expect(resolvePatRule("GET", "/api/specs")).toEqual({ class: "scope", scope: "read:projects" });
    expect(resolvePatRule("HEAD", "/api/specs")).toEqual({ class: "scope", scope: "read:projects" });
    expect(resolvePatRule("POST", "/api/specs")).toEqual({ class: "scope", scope: "write:projects" });
    expect(resolvePatRule("DELETE", "/api/todo-items/:id")).toEqual({ class: "scope", scope: "write:todos" });
  });

  it("classifies read-only POSTs by meaning", () => {
    expect(resolvePatRule("POST", "/api/memories/search")).toEqual({ class: "scope", scope: "read:memories" });
    expect(resolvePatRule("POST", "/api/embeddings/search")).toEqual({ class: "scope", scope: "read:memories" });
    expect(resolvePatRule("POST", "/api/memories/save")).toEqual({ class: "scope", scope: "write:memories" });
  });

  it("denies administration surfaces and allows the two any-pat routes", () => {
    expect(resolvePatRule("GET", "/api/users")).toEqual({ class: "deny" });
    expect(resolvePatRule("GET", "/api/auth/profile")).toEqual({ class: "any-pat" });
    expect(resolvePatRule("PATCH", "/api/auth/profile")).toEqual({ class: "deny" });
  });

  it("returns undefined for an unknown route and for inherited property names", () => {
    expect(resolvePatRule("GET", "/api/nope")).toBeUndefined();
    expect(resolvePatRule("GET", "constructor")).toBeUndefined();
    expect(Object.keys(PAT_ROUTE_RULES).length).toBeGreaterThan(0);
  });
});

describe("Detailed Live setting is session-only (ALY-257.4 AC-11, D-22)", () => {
  it("denies PATs on GET and PATCH /api/user-settings", () => {
    expect(resolvePatRule("GET", "/api/user-settings")).toEqual({ class: "deny" });
    expect(resolvePatRule("PATCH", "/api/user-settings")).toEqual({ class: "deny" });
  });
});

describe("Live events page is session-only (ALY-257.7 AC-11, AC-16, D-08)", () => {
  it("denies PATs on GET /api/live/runs/:id/events while GET /api/live keeps its read:agent_runs scope", () => {
    expect(resolvePatRule("GET", "/api/live/runs/:id/events")).toEqual({ class: "deny" });
    expect(resolvePatRule("GET", "/api/live")).toEqual({ class: "scope", scope: "read:agent_runs" });
  });
});
