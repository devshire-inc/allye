import "reflect-metadata";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppModule } from "../../../app.module.js";
import {
  TEAM_HEADER_QUERY_ROUTES,
  TEAM_HEADER_ROUTE_CLASSES,
  teamHeaderClassFor,
} from "../../../access/permissions/team-header-route-classes.js";
import {
  authGuardRoutes,
  buildInventory,
  collectControllers,
  tableKeyDiff,
  type RouteInventoryEntry,
} from "../../support/route-census.js";

/**
 * ALY-222.3 (AC-07, BR-03, D-05): every AuthGuard route of the live AppModule has exactly one team-header class,
 * no row lacks a route, and the header set is the closed set of D-01 (amended 2026-10-25: kb and comments ignore the header).
 */
const live = buildInventory(collectControllers(AppModule));
const liveKeys = authGuardRoutes(live);
const approved: RouteInventoryEntry[] = JSON.parse(readFileSync(join(__dirname, "../../fixtures/route-inventory.json"), "utf8"));

const HEADER_PATTERNS = [
  /^\S+ \/api\/memories(\/|$)/,
  /^POST \/api\/embeddings\/index\/memories$/,
  /^\S+ \/api\/skills(\/|$)/,
  /^\S+ \/api\/api-catalog(\/|$)/,
  /^GET \/api\/events\/stream$/,
];

describe("team header route class census (ALY-222.3)", () => {
  it("AC-07 every AuthGuard route has a class and no row lacks a route", () => {
    expect(tableKeyDiff(Object.keys(TEAM_HEADER_ROUTE_CLASSES), liveKeys)).toEqual({ missing: [], stale: [] });
  });

  it("the live AuthGuard route count equals the approved inventory", () => {
    const approvedCount = new Set(approved.filter((e) => e.guards.includes("AuthGuard")).map((e) => e.key)).size;
    expect(liveKeys.length).toBe(approvedCount);
    expect(Object.keys(TEAM_HEADER_ROUTE_CLASSES).length).toBe(approvedCount);
  });

  it("the table is frozen and every value is a valid class", () => {
    expect(Object.isFrozen(TEAM_HEADER_ROUTE_CLASSES)).toBe(true);
    for (const value of Object.values(TEAM_HEADER_ROUTE_CLASSES)) expect(["header", "ignores-header"]).toContain(value);
  });

  it("the query-routes set is exactly GET /api/events/stream and that row is class header", () => {
    expect([...TEAM_HEADER_QUERY_ROUTES]).toEqual(["GET /api/events/stream"]);
    for (const key of TEAM_HEADER_QUERY_ROUTES) {
      expect(Object.keys(TEAM_HEADER_ROUTE_CLASSES)).toContain(key);
      expect(TEAM_HEADER_ROUTE_CLASSES[key]).toBe("header");
    }
  });

  it("D-01 the header set is exactly memories, skills, api-catalog and the events stream (kb and comments ignore the header)", () => {
    const expected = liveKeys.filter((k) => HEADER_PATTERNS.some((p) => p.test(k))).sort();
    const actual = Object.entries(TEAM_HEADER_ROUTE_CLASSES).filter(([, c]) => c === "header").map(([k]) => k).sort();
    expect(actual).toEqual(expected);
    expect(actual.length).toBeGreaterThan(0);
  });

  it("teamHeaderClassFor resolves a row, normalizes HEAD and trailing slash, and is undefined without a row", () => {
    expect(teamHeaderClassFor("GET", "/api/events/stream")).toBe("header");
    expect(teamHeaderClassFor("head", "/api/events/stream/")).toBe("header");
    expect(teamHeaderClassFor("GET", "/api/events/poll")).toBe("ignores-header");
    expect(teamHeaderClassFor("GET", "/api/nope")).toBeUndefined();
    expect(teamHeaderClassFor("GET", "/api/constructor")).toBeUndefined();
  });

  describe("red fixtures", () => {
    it("reports a route without a row", () => {
      expect(tableKeyDiff(["GET /api/a"], ["GET /api/a", "POST /api/b"])).toEqual({ missing: ["POST /api/b"], stale: [] });
    });
    it("reports a row without a route", () => {
      expect(tableKeyDiff(["GET /api/a", "GET /api/gone"], ["GET /api/a"])).toEqual({ missing: [], stale: ["GET /api/gone"] });
    });
  });
});
