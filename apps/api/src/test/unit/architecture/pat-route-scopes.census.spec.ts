import "reflect-metadata";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionContext } from "@nestjs/common";
import { AppModule } from "../../../app.module.js";
import { PAT_SCOPES } from "../../../access/pat/pat-scopes.js";
import { PAT_ROUTE_RULES, classifyAll, resolvePatRule, routeKeyFor } from "../../../access/pat/pat-route-scopes.js";
import { registeredRouteFor } from "../../../access/permissions/mcp-delegation-routes.js";
import {
  authGuardRoutes,
  buildInventory,
  collectControllers,
  handlersOf,
  tableKeyDiff,
  type RouteInventoryEntry,
} from "../../support/route-census.js";
import { METHOD_METADATA } from "@nestjs/common/constants";
import { GUARDS_METADATA } from "@nestjs/common/constants";

/**
 * ALY-213.3 (AC-05, AC-06, BR-02, BR-03, BR-05, D-02, D-04): every AuthGuard route of the live AppModule has exactly one
 * PAT scope rule, no rule lacks a route, and the deny / any-pat classes are exactly what D-02 says.
 */
const controllers = collectControllers(AppModule);
const live = buildInventory(controllers);
const liveKeys = authGuardRoutes(live);
const approved: RouteInventoryEntry[] = JSON.parse(readFileSync(join(__dirname, "../../fixtures/route-inventory.json"), "utf8"));

const DENY_SEGMENTS = [
  "access-groups", "audit", "organization", "storage", "users", "user-settings", "user-llm-providers",
  "events", "activity-events", "auth", "hook-credentials", "hook-pairings", "agent-runs", "members", "account",
];
// ALY-257 AC-16: the events page may carry crew-step texts, which a PAT never gets: denied outright.
const DENY_EXTRA = ["GET /api/kb/settings/embeddings", "PUT /api/kb/settings/embeddings", "GET /api/access/invite-codes", "GET /api/live/runs/:id/events", "POST /api/live/requests", "POST /api/live/requests/:id/ack", "POST /api/live/requests/:id/cancel", "POST /api/live/requests/:id/decision", "GET /api/live/requests/:id/wait", "GET /api/live/runs/:id/requests", "GET /api/live/push/vapid-key", "POST /api/live/push/subscriptions", "DELETE /api/live/push/subscriptions"];
const segmentOf = (key: string) => key.split(" ")[1].split("/")[2];

describe("PAT route scope table census (ALY-213.3)", () => {
  it("AC-06 every AuthGuard route has a rule and no rule lacks a route", () => {
    const diff = tableKeyDiff(Object.keys(PAT_ROUTE_RULES), liveKeys);
    expect(diff).toEqual({ missing: [], stale: [] });
  });

  it("the live AuthGuard route count equals the approved inventory", () => {
    const approvedCount = new Set(approved.filter((e) => e.guards.includes("AuthGuard")).map((e) => e.key)).size;
    expect(liveKeys.length).toBe(approvedCount);
    expect(Object.keys(PAT_ROUTE_RULES).length).toBe(approvedCount);
    expect(classifyAll().map((r) => r.key)).toEqual(Object.keys(PAT_ROUTE_RULES).sort());
  });

  it("every scope value is a canonical PAT scope, read: for safe routes and write: for mutations except read-by-meaning POSTs", () => {
    const readPosts = new Set<string>();
    for (const [key, rule] of Object.entries(PAT_ROUTE_RULES)) {
      if (rule.class !== "scope") continue;
      expect(PAT_SCOPES).toContain(rule.scope);
      const method = key.split(" ")[0];
      if (method !== "GET" && rule.scope.startsWith("read:")) readPosts.add(key);
      if (method === "GET") expect(rule.scope.startsWith("read:")).toBe(true);
      if (method !== "GET" && method !== "POST") expect(rule.scope.startsWith("write:")).toBe(true);
    }
    expect([...readPosts].sort()).toEqual([
      "POST /api/embeddings/search",
      "POST /api/memories/search",
      "POST /api/project-apps/resolve",
      "POST /api/skills/:id/releases/:releaseId/artifact/compatibility",
      "POST /api/skills/:id/releases/:releaseId/compatibility",
      "POST /api/skills/validate",
      "POST /api/specs/validate",
    ]);
  });

  it("BR-02 the search POSTs are read-class and the plain creates are write-class", () => {
    expect(PAT_ROUTE_RULES["POST /api/memories/search"]).toEqual({ class: "scope", scope: "read:memories" });
    expect(PAT_ROUTE_RULES["POST /api/embeddings/search"]).toEqual({ class: "scope", scope: "read:memories" });
    expect(PAT_ROUTE_RULES["POST /api/memories/save"]).toEqual({ class: "scope", scope: "write:memories" });
    expect(PAT_ROUTE_RULES["POST /api/embeddings/generate"]).toEqual({ class: "scope", scope: "write:memories" });
    expect(PAT_ROUTE_RULES["POST /api/embeddings/generate/batch"]).toEqual({ class: "scope", scope: "write:memories" });
    expect(PAT_ROUTE_RULES["POST /api/skills/import/list"]).toEqual({ class: "scope", scope: "write:skills" });
    expect(PAT_ROUTE_RULES["POST /api/skills/:id/distributions/export"]).toEqual({ class: "scope", scope: "write:skills" });
    expect(PAT_ROUTE_RULES["GET /api/members"]).toEqual({ class: "deny" });
    expect(PAT_ROUTE_RULES["GET /api/kb/settings/embeddings"]).toEqual({ class: "deny" });
    expect(PAT_ROUTE_RULES["PUT /api/kb/settings/embeddings"]).toEqual({ class: "deny" });
    expect(Object.isFrozen(PAT_ROUTE_RULES)).toBe(true);
    for (const e of live.filter((x) => x.skillDistributionToken)) {
      expect(PAT_ROUTE_RULES[e.key]).toEqual({ class: "scope", scope: "write:skills" });
    }
  });

  it("D-02 the any-pat set is exactly GET /auth/profile and GET /skills/export/merged", () => {
    const anyPat = Object.entries(PAT_ROUTE_RULES).filter(([, r]) => r.class === "any-pat").map(([k]) => k).sort();
    expect(anyPat).toEqual(["GET /api/auth/profile", "GET /api/skills/export/merged"]);
  });

  it("D-02 / BR-03 the deny set is exactly the denied segments minus the any-pat routes, plus nothing else", () => {
    const denied = Object.entries(PAT_ROUTE_RULES).filter(([, r]) => r.class === "deny").map(([k]) => k);
    expect(denied.filter((k) => !DENY_SEGMENTS.includes(segmentOf(k)) && !DENY_EXTRA.includes(k))).toEqual([]);
    const expected = liveKeys.filter((k) => (DENY_SEGMENTS.includes(segmentOf(k)) && k !== "GET /api/auth/profile") || DENY_EXTRA.includes(k));
    expect(denied.sort()).toEqual(expected.sort());
  });

  it("AC-04 GET /api/live is the only read:agent_runs route", () => {
    const agentRuns = Object.entries(PAT_ROUTE_RULES).filter(([, r]) => r.class === "scope" && r.scope === "read:agent_runs");
    expect(agentRuns.map(([k]) => k)).toEqual(["GET /api/live"]);
  });

  describe("red fixtures", () => {
    it("reports a route without a rule", () => {
      expect(tableKeyDiff(["GET /api/a"], ["GET /api/a", "POST /api/b"])).toEqual({ missing: ["POST /api/b"], stale: [] });
    });
    it("reports a rule without a route", () => {
      expect(tableKeyDiff(["GET /api/a", "GET /api/gone"], ["GET /api/a"])).toEqual({ missing: [], stale: ["GET /api/gone"] });
    });
    it("reports both directions together and passes on equality", () => {
      expect(tableKeyDiff(["GET /api/x"], ["GET /api/y"])).toEqual({ missing: ["GET /api/y"], stale: ["GET /api/x"] });
      expect(tableKeyDiff(["GET /api/a"], ["GET /api/a"])).toEqual({ missing: [], stale: [] });
    });
  });

  describe("equivalence with the guard's key computation (registeredRouteFor + routeKeyFor)", () => {
    const contextFor = (ctrl: Function, fn: Function) =>
      ({ getClass: () => ctrl, getHandler: () => fn }) as unknown as ExecutionContext;

    const authGuarded = controllers.flatMap((ctrl) =>
      handlersOf(ctrl)
        .filter(({ fn }) => Reflect.getMetadata(METHOD_METADATA, fn) !== undefined)
        .filter(({ fn }) => {
          const guards = [
            ...((Reflect.getMetadata(GUARDS_METADATA, ctrl) as unknown[] | undefined) ?? []),
            ...((Reflect.getMetadata(GUARDS_METADATA, fn) as unknown[] | undefined) ?? []),
          ];
          return guards.some((g) => (typeof g === "function" ? g.name : g?.constructor?.name) === "AuthGuard");
        })
        .map(({ name, fn }) => ({ ctrl, name, fn })),
    );

    it("every AuthGuard handler yields a non-null registered route (no array or multiple paths)", () => {
      const nulls = authGuarded.filter(({ ctrl, fn }) => registeredRouteFor(contextFor(ctrl, fn)) === null).map((h) => `${h.ctrl.name}.${h.name}`);
      expect(nulls).toEqual([]);
    });

    it("the computed key of every AuthGuard handler resolves to a rule", () => {
      const unresolved: string[] = [];
      for (const { ctrl, name, fn } of authGuarded) {
        const route = registeredRouteFor(contextFor(ctrl, fn));
        if (!route || !resolvePatRule(route.method, route.route)) unresolved.push(`${ctrl.name}.${name}`);
      }
      expect(unresolved).toEqual([]);
      expect(new Set(authGuarded.map(({ ctrl, fn }) => { const r = registeredRouteFor(contextFor(ctrl, fn))!; return routeKeyFor(r.method, r.route); }))).toEqual(new Set(liveKeys));
    });

    it("resolves real handlers to the expected classes", () => {
      const find = (ctrlName: string, handler: string) => authGuarded.find((h) => h.ctrl.name === ctrlName && h.name === handler)!;
      const rule = (ctrlName: string, handler: string) => {
        const h = find(ctrlName, handler);
        const r = registeredRouteFor(contextFor(h.ctrl, h.fn))!;
        return resolvePatRule(r.method, r.route);
      };
      expect(rule("MemoriesController", "search")).toEqual({ class: "scope", scope: "read:memories" });
      expect(rule("SkillsController", "exportMerged")).toEqual({ class: "any-pat" });
      expect(rule("UsersController", "list")).toEqual({ class: "deny" });
      expect(rule("LiveController", "read")).toEqual({ class: "scope", scope: "read:agent_runs" });
      expect(rule("LiveController", "readEvents")).toEqual({ class: "deny" });
    });
  });
});
