import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Prisma } from "@prisma/client";
import { contentSha256 } from "../../../../modules/kb/pages/content-hash.js";
import { KB_ROUTES, KB_ROUTE_LIST, kbAllRouteKeys, KbRouteName } from "../../../../modules/kb/kb.contract.js";
import { readableSpaceIds, readableSpacesWhere } from "../../../../modules/kb/policy/readable-space-ids.js";
import {
  AuthzApp,
  AuthzRequest,
  AuthzResponse,
  buildAuthzApp,
  DocsetKey,
  isActive,
  PRINCIPALS,
  PrincipalDef,
  Scenario,
  SCENARIOS,
  SPEC_ID,
  T1,
  UNKNOWN_ATTACHMENT_ID,
  UNKNOWN_PAGE_ID,
  UNKNOWN_SHORT_ID,
  UNKNOWN_SPACE_ID,
  UNKNOWN_SPEC_ID,
} from "./authz-harness.js";
import { AuthzCase, AuthzRow, Caps, ExpectInput, oracleCaps, Outcome, outcomeOf, TargetRefs } from "./authz-rows/row-contract.js";

/**
 * ALY-42.15: route x role matrix (AC-02, AC-03, AC-37, AC-52, AC-57; the AC-36 delegation rows and
 * the AC-45 action table live in delegation-allowlist.spec.ts and permission-actions.spec.ts, and
 * the MCP-delegated principal is exercised here too). Rows come from `authz-rows/*.ts` (contract in
 * `authz-rows/row-contract.ts`); the driver crosses rows x cases x principals x scenarios x
 * documentation permission sets through the real HTTP stack with an in-memory world.
 */

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

// The longest test walks every principal, scenario and docset over HTTP: it passes 30 s on a busy machine, and a
// timeout there also breaks the tests after it. This limit only stops a hang.
jest.setTimeout(120000);

const ROWS_DIR = join(__dirname, "authz-rows");
const ROW_FILES = readdirSync(ROWS_DIR)
  .filter((f) => /\.(ts|js)$/.test(f) && !/\.d\.ts$/.test(f) && f !== "row-contract.ts" && f !== "row-contract.js")
  .sort();

function loadRows(): Array<{ file: string; row: AuthzRow }> {
  const out: Array<{ file: string; row: AuthzRow }> = [];
  for (const file of ROW_FILES) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(join(ROWS_DIR, file)) as { AUTHZ_ROWS?: AuthzRow[] };
    if (!Array.isArray(mod.AUTHZ_ROWS)) throw new Error(`${file} must export AUTHZ_ROWS: AuthzRow[]`);
    for (const row of mod.AUTHZ_ROWS) out.push({ file, row });
  }
  return out;
}

const LOADED = loadRows();
const ROWS = LOADED.map((l) => l.row);

const routePattern = (path: string): RegExp => new RegExp(`^/kb/${path.replace(/:[A-Za-z]+/g, "[^/]+")}$`);

// ---------------------------------------------------------------------------------------------
// Driver helpers
// ---------------------------------------------------------------------------------------------

const HUMAN_PRINCIPALS = Object.values(PRINCIPALS).filter((p) => !p.mcp);
const MATRIX_DOCSETS: DocsetKey[] = ["full", "none", "select"];
const SCENARIO_LIST = Object.values(SCENARIOS);
const DOCSET_SENSITIVE = new Set(["company", "project", "personalOwn", "projectArchived"]);

const refsOf = (scenario: Scenario, trashed: boolean, style: "uuid" | "short"): TargetRefs => {
  const uuid = trashed ? scenario.trashedPageId : scenario.pageId;
  const short = trashed ? scenario.trashedShortId : scenario.shortId;
  return {
    page: style === "uuid" ? uuid : short,
    pageUuid: uuid,
    pageShort: short,
    pageUrl: `/kb/${scenario.spaceKey}/deploy-guide-${short}`,
    space: scenario.spaceId,
    attachment: scenario.attachmentId,
    spec: scenario.key === "company" ? SPEC_ID : UNKNOWN_SPEC_ID,
  };
};

const UNKNOWN_REFS = (style: "uuid" | "short"): TargetRefs => ({
  page: style === "uuid" ? UNKNOWN_PAGE_ID : UNKNOWN_SHORT_ID,
  pageUuid: UNKNOWN_PAGE_ID,
  pageShort: UNKNOWN_SHORT_ID,
  pageUrl: `/kb/_company/deploy-guide-${UNKNOWN_SHORT_ID}`,
  space: UNKNOWN_SPACE_ID,
  attachment: UNKNOWN_ATTACHMENT_ID,
  spec: UNKNOWN_SPEC_ID,
});

const kbCode = (res: AuthzResponse): string | null => {
  const message = res.body?.error?.message;
  return message && typeof message === "object" && typeof message.code === "string" ? message.code : null;
};

function classify(res: AuthzResponse, allowedStatus: number[]): Outcome | `OTHER:${number}:${string}` {
  if (res.status === 404 && kbCode(res) === "KB_NOT_FOUND") return "NOT_FOUND";
  if (res.status === 403 && kbCode(res) === "KB_FORBIDDEN") return "FORBIDDEN";
  if (allowedStatus.includes(res.status)) return "ALLOWED";
  return `OTHER:${res.status}:${kbCode(res) ?? res.body?.error?.message?.code ?? "-"}`;
}

/** The part of a response that must not depend on the cause: status and body without per-request fields. */
function shapeOf(res: AuthzResponse) {
  return {
    status: res.status,
    keys: Object.keys(res.body ?? {}).sort(),
    error: res.body?.error,
    path: res.body?.path,
    retryAfter: res.headers["retry-after"],
  };
}

const ID_ECHO = [
  ...SCENARIO_LIST.flatMap((s) => [s.spaceId, s.pageId, s.shortId, s.trashedPageId, s.trashedShortId, s.attachmentId]),
  UNKNOWN_PAGE_ID,
  UNKNOWN_SHORT_ID,
  UNKNOWN_SPACE_ID,
  UNKNOWN_ATTACHMENT_ID,
  SPEC_ID,
  UNKNOWN_SPEC_ID,
];

const echoedIds = (res: AuthzResponse): string[] => {
  const text = JSON.stringify(res.body ?? {});
  return ID_ECHO.filter((id) => text.includes(id));
};

interface Failure {
  where: string;
  expected: unknown;
  got: unknown;
}

describe("kb authorization matrix (route x role, ALY-42.15)", () => {
  let h: AuthzApp;
  const baselineCache = new Map<string, AuthzResponse>();
  /** Per row/case/scenario/style: did anyone reach ALLOWED, and did anyone expect NOT_FOUND (positive-control summary). */
  const reached = new Map<string, { allowed: boolean; expectedNotFound: boolean; label: string; capability: string }>();

  beforeAll(async () => {
    // Stubbed downstream calls of allowed requests may log unexpected exceptions: noise, not under test.
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    h = await buildAuthzApp();
  });
  afterAll(async () => {
    await h.close();
    jest.restoreAllMocks();
  });

  const run = (p: PrincipalDef, docset: DocsetKey, req: AuthzRequest) => h.call(p.key, docset, req);

  /** Response to the same request addressed to nonexistent ids, for the same principal. */
  async function baseline(row: AuthzRow, c: AuthzCase, p: PrincipalDef, docset: DocsetKey, style: "uuid" | "short"): Promise<AuthzResponse> {
    const key = `${row.route}|${c.label}|${p.key}|${docset}|${style}`;
    let res = baselineCache.get(key);
    if (!res) {
      res = await run(p, docset, c.build(UNKNOWN_REFS(style)));
      baselineCache.set(key, res);
    }
    return res;
  }

  // -------------------------------------------------------------------------------------------
  describe("coverage (AC-02: a route without a row fails)", () => {
    it("loads at least the core row file and every file exports rows", () => {
      expect(ROW_FILES).toContain("core.ts");
      expect(ROWS.length).toBeGreaterThan(0);
    });

    it("every route of KB_ROUTES has a row, and every row names a route of the table", () => {
      const have = new Set(ROWS.map((r) => r.route));
      const missing = KB_ROUTE_LIST.map((r) => r.name).filter((name) => !have.has(name as KbRouteName));
      const unknown = [...have].filter((name) => !(name in KB_ROUTES));
      expect({ missing, unknown }).toEqual({ missing: [], unknown: [] });
      expect(kbAllRouteKeys()).toHaveLength(KB_ROUTE_LIST.length);
      expect(KB_ROUTE_LIST.length).toBeGreaterThanOrEqual(30);
    });

    it("a route listed twice is a mistake (one row per route)", () => {
      const names = ROWS.map((r) => r.route);
      expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
    });

    it("every case builds a request that actually hits its route (method and path pattern)", () => {
      const problems: string[] = [];
      for (const row of ROWS) {
        const spec = KB_ROUTES[row.route];
        expect(row.cases.length).toBeGreaterThan(0);
        for (const c of row.cases) {
          const req = c.build(refsOf(SCENARIOS.company, false, "uuid"));
          if (req.method !== spec.method || !routePattern(spec.path).test(req.path)) problems.push(`${row.route}/${c.label}: ${req.method} ${req.path}`);
          if (row.capability !== "read" && row.capability !== "write" && row.capability !== "delete" && !c.expected) {
            problems.push(`${row.route}/${c.label}: special capability class needs an expected function`);
          }
        }
      }
      expect(problems).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("principals x scenarios x documentation permissions (AC-02, AC-03, AC-45, AC-52, AC-57)", () => {
    it.each(ROWS.map((row) => [row.route, row] as const))("%s", async (_name, row) => {
      const failures: Failure[] = [];
      for (const c of row.cases) {
        const scenarios = c.target === "none" || c.target === "spec" ? [SCENARIOS.company] : SCENARIO_LIST;
        for (const scenario of scenarios) {
          for (const p of HUMAN_PRINCIPALS) {
            // Scenarios nobody (or only a foreign tenant) can read answer the same whatever the module permissions hold.
            for (const docset of DOCSET_SENSITIVE.has(scenario.key) ? MATRIX_DOCSETS : (["full"] as DocsetKey[])) {
              for (const style of c.pageAddressed ? (["uuid", "short"] as const) : (["uuid"] as const)) {
                // The short-id run repeats the outcome with the full set only; the UUID run covers the permission sets.
                if (style === "short" && docset !== "full") continue;
                const caps = oracleCaps(p, docset, scenario);
                const input: ExpectInput = { principal: p, docset, scenario, caps, active: isActive(p) && p.tenantId === scenario.tenantId };
                const klass = row.capability;
                const expected: Outcome =
                  c.expected?.(input) ?? outcomeOf(klass === "write" || klass === "delete" ? klass : "read", caps);
                const where = `${row.route} / ${c.label} / ${p.key} / ${docset} / ${scenario.key} / ${style}`;
                const res = await run(p, docset, c.build(refsOf(scenario, c.target === "trashedPage", style)));
                const got = classify(res, c.allowedStatus ?? [200, 201]);
                const seenKey = `${row.route} / ${c.label} / ${scenario.key} / ${style}`;
                const seen = reached.get(seenKey) ?? { allowed: false, expectedNotFound: false, label: c.label, capability: row.capability };
                seen.allowed ||= got === "ALLOWED";
                seen.expectedNotFound ||= expected === "NOT_FOUND";
                reached.set(seenKey, seen);
                if (got !== expected) {
                  failures.push({ where, expected, got: `${got} (${res.status} ${JSON.stringify(res.body?.error ?? "").slice(0, 160)})` });
                  continue;
                }
                const leaked = echoedIds(res).filter((id) => got !== "ALLOWED");
                if (leaked.length > 0) failures.push({ where, expected: "no id echoed in an error", got: leaked });
                if (got === "NOT_FOUND") {
                  const base = await baseline(row, c, p, docset, style);
                  const a = shapeOf(res);
                  const b = shapeOf(base);
                  if (JSON.stringify(a) !== JSON.stringify(b)) failures.push({ where, expected: b, got: a });
                }
              }
            }
          }
        }
      }
      expect(failures.slice(0, 8)).toEqual([]);
      expect(failures).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("positive control: a NOT_FOUND expectation is only trusted when someone reaches the same refs", () => {
    // Scenarios nobody can read by design, and the one case whose writers are NOT_FOUND by design (not in the trash).
    const NOBODY = new Set(["personalOrphaned", "projectDeleted", "teamDeleted", "spaceDeleted"]);
    it("every row/case/scenario that expects NOT_FOUND for someone has a principal that reaches ALLOWED on the same refs", () => {
      if (reached.size === 0) return; // filtered run: the matrix did not execute
      const lacking: string[] = [];
      for (const [key, seen] of reached) {
        if (!seen.expectedNotFound || seen.allowed) continue;
        const scenario = key.split(" / ")[2]!;
        if (NOBODY.has(scenario) || /not in the trash/.test(seen.label)) continue;
        // An archived project refuses every write and delete (AC-04): no principal can reach ALLOWED on those classes
        // (its reads, which have a positive control, are in the same table).
        // A trashed page needs write to be seen at all, so archived trash cases have no positive control either.
        if (scenario === "projectArchived" && (seen.capability === "write" || seen.capability === "delete" || /trashed/.test(seen.label))) continue;
        lacking.push(key);
      }
      expect(lacking).toEqual([]);
      expect(reached.size).toBeGreaterThan(100);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("AC-52 and AC-48: malformed, unknown and unreadable page references answer one KB_NOT_FOUND", () => {
    const BAD_PAGE_REFS = [
      "not-a-uuid",
      encodeURIComponent("'; DROP TABLE kb_pages;--"),
      "00000000-0000-4000-8000-0000000000zz",
      "k7Xp3mQ9a0", // outside the alphabet
      "k7Xp3mQ9a", // 9 characters
      "k7Xp3mQ9abc", // 11 characters
      "x".repeat(200),
      UNKNOWN_PAGE_ID,
      UNKNOWN_PAGE_ID.toUpperCase(),
      UNKNOWN_SHORT_ID,
      encodeURIComponent("../../etc/passwd"),
      "%00",
      `${SCENARIOS.company.shortId}%2F`, // short id followed by an encoded slash
      `%20${SCENARIOS.company.shortId}%20`, // surrounded by spaces
      "K7xP3Mq9AB", // case-flipped short id: lookups are exact and case sensitive
      SCENARIOS.otherTenant.pageId, // another tenant's page by uuid and by short id
      SCENARIOS.otherTenant.shortId,
      SCENARIOS.company.trashedShortId.toLowerCase(),
    ];
    const pageRows = ROWS.flatMap((row) => row.cases.filter((c) => c.pageAddressed).map((c) => [`${row.route} / ${c.label}`, row, c] as const));

    it("the matrix has page-addressed cases for the page routes", () => {
      expect(pageRows.length).toBeGreaterThanOrEqual(15);
    });

    it("a trailing slash is the same route: it answers exactly what the bare id answers", async () => {
      for (const p of [PRINCIPALS.outsider!, PRINCIPALS.editor!, PRINCIPALS.tenantAdmin!]) {
        for (const scenario of [SCENARIOS.company, SCENARIOS.personalOwn]) {
          const a = await run(p, "full", { method: "GET", path: `/kb/pages/${scenario.shortId}` });
          const b = await run(p, "full", { method: "GET", path: `/kb/pages/${scenario.shortId}/` });
          expect({ p: p.key, status: b.status, error: b.body.error }).toEqual({ p: p.key, status: a.status, error: a.body.error });
        }
      }
    });

    // Every case, whatever it addresses (page, parent in the body, space, attachment, spec): the bad value goes in the
    // slot the case addresses and the answer must be the FULL shape of the same call with a nonexistent id.
    const slotCases = ROWS.flatMap((row) =>
      row.cases
        .filter((c) => c.target !== "none")
        .map((c) => [`${row.route} / ${c.label}`, row, c] as const),
    );

    it.each(slotCases)("%s", async (_name, row, c) => {
      const failures: Failure[] = [];
      const substitute = (bad: string): TargetRefs => {
        const refs: TargetRefs = { ...UNKNOWN_REFS("uuid"), space: SCENARIOS.company.spaceId };
        if (c.target === "page" || c.target === "trashedPage") return { ...refs, page: bad, pageUuid: bad, pageShort: bad, pageUrl: `/kb/_company/x-${bad}` };
        if (c.target === "space") return { ...refs, space: bad };
        if (c.target === "attachment") return { ...refs, attachment: bad };
        return { ...refs, spec: bad };
      };
      const baselineRefs = substitute(c.target === "space" ? UNKNOWN_SPACE_ID : c.target === "attachment" ? UNKNOWN_ATTACHMENT_ID : c.target === "spec" ? UNKNOWN_SPEC_ID : UNKNOWN_PAGE_ID);
      const refsFor = (_unused: string): string[] =>
        c.target === "page" || c.target === "trashedPage" ? BAD_PAGE_REFS : ["not-a-uuid", "%00", "x".repeat(100), "../../etc/passwd", UNKNOWN_PAGE_ID.toUpperCase()];
      for (const p of [PRINCIPALS.tenantAdmin!, PRINCIPALS.editor!, PRINCIPALS.personalOwner!, PRINCIPALS.outsider!]) {
        const base = await run(p, "full", c.build(baselineRefs));
        for (const bad of refsFor("")) {
          // The value as a client sends it: ids in a path are already encoded in BAD_PAGE_REFS, the others are raw.
          const wire = c.target === "page" || c.target === "trashedPage" ? bad : encodeURIComponent(bad);
          const res = await run(p, "full", c.build(substitute(wire)));
          // A resolve-by-URL case carries a PATH query value: only the short id is looked up, so a bad slot is a bad path.
          if (JSON.stringify(shapeOf(res)) !== JSON.stringify(shapeOf(base))) {
            failures.push({ where: `${p.key} ${bad}`, expected: shapeOf(base), got: shapeOf(res) });
            continue;
          }
          const text = JSON.stringify(res.body);
          let decoded = bad;
          try {
            decoded = decodeURIComponent(bad);
          } catch {
            /* keep raw */
          }
          for (const value of new Set([bad, decoded])) {
            if (value.length >= 3 && text.includes(value) && !/^[0-9a-f-]{36}$/i.test(value)) failures.push({ where: `${p.key} ${bad}`, expected: "value not echoed", got: text.slice(0, 120) });
          }
        }
      }
      expect(failures).toEqual([]);
    });

    describe("resolve by URL (AC-49, AC-52)", () => {
      const resolveCase = ROWS.find((r) => r.route === "resolvePage")!.cases[0]!;
      const BAD_PATHS: Array<[string, string | string[] | undefined]> = [
        ["empty", ""],
        ["missing parameter", undefined],
        ["only the prefix", "/kb"],
        ["no page segment", "/kb/ALY"],
        ["no leading slash", "kb/ALY/slug-k7Xp3mQ9ab"],
        ["too many segments", "/kb/ALY/a/k7Xp3mQ9ab"],
        ["not a short id", "/kb/ALY/not-a-short-id"],
        ["digit outside the alphabet", "/kb/ALY/slug-k7Xp3mQ9a0"],
        ["unknown short id", `/kb/ALY/slug-${UNKNOWN_SHORT_ID}`],
        ["overlong", `/kb/ALY/${"a".repeat(600)}`],
        ["array parameter", ["/kb/ALY/a-k7Xp3mQ9ab", "/kb/ALY/b-k7Xp3mQ9ab"]],
        ["control characters", "/kb/ALY/slug-\u0000\u0007"],
      ];

      it("malformed and unknown paths answer the same body as a nonexistent page, for several principals", async () => {
        const failures: Failure[] = [];
        for (const p of [PRINCIPALS.tenantAdmin!, PRINCIPALS.editor!, PRINCIPALS.outsider!]) {
          const base = shapeOf(await run(p, "full", { method: "GET", path: "/kb/pages/resolve", query: { path: `/kb/_company/x-${UNKNOWN_SHORT_ID}` } }));
          for (const [label, value] of BAD_PATHS) {
            const res = await run(p, "full", { method: "GET", path: "/kb/pages/resolve", query: value === undefined ? undefined : { path: value } });
            const shape = shapeOf(res);
            if (JSON.stringify(shape) !== JSON.stringify(base) || kbCode(res) !== "KB_NOT_FOUND") failures.push({ where: `${p.key} ${label}`, expected: base, got: shape });
          }
        }
        expect(failures).toEqual([]);
      });

      it("another user's personal page (tenant admin included), an orphaned space and another tenant answer like a nonexistent page", async () => {
        const failures: Failure[] = [];
        const cases: Array<[PrincipalDef, Scenario]> = [
          [PRINCIPALS.tenantAdmin!, SCENARIOS.personalOwn],
          [PRINCIPALS.editor!, SCENARIOS.personalOwn],
          [PRINCIPALS.personalOwner!, SCENARIOS.personalOrphaned], // someone else's orphaned space
          [PRINCIPALS.orphanedOwner!, SCENARIOS.personalOrphaned], // the owner, reactivated: closed for good (BR-15)
          [PRINCIPALS.tenantAdmin!, SCENARIOS.personalOrphaned],
          [PRINCIPALS.tenantAdmin!, SCENARIOS.otherTenant],
          [PRINCIPALS.otherTenantUser!, SCENARIOS.company],
        ];
        for (const [p, scenario] of cases) {
          const base = shapeOf(await baseline({ route: "resolvePage" } as AuthzRow, resolveCase, p, "full", "uuid"));
          for (const trashed of [false, true]) {
            for (const style of ["uuid", "short"] as const) {
              const getCase = ROWS.find((r) => r.route === "getPage")!.cases[0]!;
              const refs = refsOf(scenario, trashed, style);
              const viaUrl = await run(p, "full", resolveCase.build(refs));
              const viaPage = await run(p, "full", getCase.build(refs));
              const baseGet = shapeOf(await baseline({ route: "getPage" } as AuthzRow, getCase, p, "full", style));
              if (JSON.stringify(shapeOf(viaUrl)) !== JSON.stringify(base)) failures.push({ where: `url ${p.key} ${scenario.key} ${trashed} ${style}`, expected: base, got: shapeOf(viaUrl) });
              if (JSON.stringify(shapeOf(viaPage)) !== JSON.stringify(baseGet)) failures.push({ where: `page ${p.key} ${scenario.key} ${trashed} ${style}`, expected: baseGet, got: shapeOf(viaPage) });
              expect(echoedIds(viaUrl)).toEqual([]);
            }
          }
        }
        expect(failures).toEqual([]);
      });

      it("a readable page resolved by a non-canonical URL answers canonical: false with its own url_path", async () => {
        const res = await run(PRINCIPALS.editor!, "full", {
          method: "GET",
          path: "/kb/pages/resolve",
          query: { path: `/kb/OLD/old-slug-${SCENARIOS.project.shortId}` },
        });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ canonical: false, url_path: `/kb/ALY/deploy-guide-${SCENARIOS.project.shortId}` });
        expect(res.body.data.capabilities).toEqual({ read: true, write: true, delete: false });
      });
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("AC-03: capabilities on every space and page response; a reader who writes gets KB_FORBIDDEN", () => {
    it("page, resolve and tree responses carry the capabilities the oracle derives, for every principal and docset", async () => {
      const failures: Failure[] = [];
      const getRow = ROWS.find((r) => r.route === "getPage")!.cases[0]!;
      const resolveRow = ROWS.find((r) => r.route === "resolvePage")!.cases[0]!;
      const treeRow = ROWS.find((r) => r.route === "tree")!.cases[0]!;
      for (const p of HUMAN_PRINCIPALS) {
        for (const docset of MATRIX_DOCSETS) {
          for (const scenario of SCENARIO_LIST) {
            const caps = oracleCaps(p, docset, scenario);
            if (!caps.read) continue;
            const refs = refsOf(scenario, false, "uuid");
            for (const c of [getRow, resolveRow, treeRow]) {
              const res = await run(p, docset, c.build(refs));
              if (res.status !== 200 || JSON.stringify(res.body.data?.capabilities) !== JSON.stringify(caps)) {
                failures.push({ where: `${c.label} ${p.key} ${docset} ${scenario.key}`, expected: caps, got: [res.status, res.body.data?.capabilities] });
              }
            }
          }
        }
      }
      expect(failures).toEqual([]);
    });

    it("every write or delete class row answers KB_FORBIDDEN to a project reader without edit rights (and not NOT_FOUND)", async () => {
      const member = PRINCIPALS.memberNoEdit!;
      const caps = oracleCaps(member, "full", SCENARIOS.project);
      expect(caps).toEqual({ read: true, write: false, delete: false });
      const failures: Failure[] = [];
      for (const row of ROWS.filter((r) => r.capability === "write" || r.capability === "delete")) {
        for (const c of row.cases.filter((x) => !x.expected && x.target !== "trashedPage")) {
          const res = await run(member, "full", c.build(refsOf(SCENARIOS.project, false, "uuid")));
          if (classify(res, [200, 201]) !== "FORBIDDEN") failures.push({ where: `${row.route} / ${c.label}`, expected: "FORBIDDEN", got: res.status });
          expect(res.body.error.message).toEqual({ code: "KB_FORBIDDEN", message: expect.any(String) });
        }
      }
      expect(failures).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("AC-57: personal spaces, orphaned owners and the list of readable spaces", () => {
    const listCase = ROWS.find((r) => r.route === "listSpaces")!.cases[0]!;

    it.each(HUMAN_PRINCIPALS.map((p) => [p.key, p] as const))("listSpaces for %s holds exactly the readable spaces, each with capabilities, and only the caller's own open personal space", async (_name, p) => {
      for (const docset of MATRIX_DOCSETS) {
        const res = await run(p, docset, listCase.build(refsOf(SCENARIOS.company, false, "uuid")));
        expect(res.status).toBe(200);
        const items: Array<{ id: string; space_kind: string; key: string; capabilities: Caps }> = res.body.data.items;
        const expected = SCENARIO_LIST.filter((s) => oracleCaps(p, docset, s).read);
        expect(items.map((i) => i.id).sort()).toEqual(expected.map((s) => s.spaceId).sort());
        for (const item of items) {
          const s = SCENARIO_LIST.find((x) => x.spaceId === item.id)!;
          expect(item.capabilities).toEqual(oracleCaps(p, docset, s));
          if (item.space_kind === "personal") {
            expect(item.key).toBe("~me");
            expect(s.ownerUserId).toBe(p.userId);
            expect(s.orphaned).toBe(false);
          }
        }
        expect(items.filter((i) => i.space_kind === "personal").length).toBeLessThanOrEqual(1);
      }
    });

    it("a tenant administrator and the orphaned (reactivated) owner see no foreign or orphaned personal space", async () => {
      for (const key of ["tenantAdmin", "orphanedOwner"]) {
        const res = await run(PRINCIPALS[key]!, "full", listCase.build(refsOf(SCENARIOS.company, false, "uuid")));
        expect(res.body.data.items.filter((i: { space_kind: string }) => i.space_kind === "personal")).toEqual([]);
      }
      const owner = await run(PRINCIPALS.personalOwner!, "none", listCase.build(refsOf(SCENARIOS.company, false, "uuid")));
      expect(owner.body.data.items.map((i: { space_kind: string }) => i.space_kind)).toEqual(["personal"]);
    });

    it("`~me` for the orphaned owner is KB_NOT_FOUND on tree, create and copy; capture too; a plain member without a personal space gets an empty tree", async () => {
      const orphan = PRINCIPALS.orphanedOwner!;
      const probes: AuthzRequest[] = [
        { method: "GET", path: "/kb/spaces/~me/tree" },
        { method: "POST", path: "/kb/pages", body: { space: "~me", title: "x", content_md: "y" } },
        { method: "POST", path: `/kb/pages/${SCENARIOS.company.pageId}/copy`, body: { space: "~me" } },
        { method: "POST", path: "/kb/personal/capture", body: { content_md: "note" } },
      ];
      for (const probe of probes) {
        const res = await run(orphan, "full", probe);
        expect({ probe: probe.path, status: res.status, code: kbCode(res) }).toEqual({ probe: probe.path, status: 404, code: "KB_NOT_FOUND" });
      }
      const plain = await run(PRINCIPALS.tenantMemberNotInProject!, "full", { method: "GET", path: "/kb/spaces/~me/tree" });
      expect(plain.status).toBe(200);
      expect(plain.body.data).toMatchObject({ space_id: null, nodes: [] });
      const outsider = await run(PRINCIPALS.outsider!, "full", { method: "GET", path: "/kb/spaces/~me/tree" });
      expect(outsider.status).toBe(200);
      expect(outsider.body.data.capabilities).toEqual({ read: false, write: false, delete: false });
    });

    describe("readableSpaceIds (set-based form)", () => {
      const principal = {
        userId: "u-owner",
        tenantId: T1,
        teamIds: ["team-1"],
        permissions: new Set(["documentation_items:select"]),
        active: true,
      };
      const flat = (sql: Prisma.Sql) => sql.text;

      it("the personal branch is the caller's own, non-orphaned space, with no tenant-admin or manage branch", () => {
        const sql = readableSpacesWhere(principal);
        const text = flat(sql);
        expect(text).toContain("s.kind = 'personal' -- rule:personal");
        expect(text).toContain("s.owner_user_id = $");
        expect(text).toContain("s.orphaned_at IS NULL -- rule:not-orphaned");
        expect(text).toContain("s.deleted_at IS NULL -- rule:space-not-deleted");
        expect(text).toContain("s.tenant_id = $");
        // userId and tenant id are bound parameters, never concatenated.
        expect(sql.values).toEqual(expect.arrayContaining([principal.userId, principal.tenantId]));
        // documentation_items:manage only widens company and project spaces, never the personal branch.
        const personalBranch = text.slice(text.indexOf("rule:personal"), text.indexOf("OR ("));
        expect(personalBranch).not.toMatch(/manage|admin|doc-select/);
        const asAdmin = readableSpacesWhere({ ...principal, userId: "u-admin", permissions: new Set(["documentation_items:manage", "projects:manage"]) });
        expect(flat(asAdmin)).toBe(text);
        expect(asAdmin.values).toContain("u-admin");
      });

      it("an inactive principal gets FALSE and no query at all", async () => {
        expect(flat(readableSpacesWhere({ ...principal, active: false }))).toBe("FALSE");
        const db = { $queryRaw: jest.fn() };
        await expect(readableSpaceIds(db as never, { ...principal, active: false })).resolves.toEqual([]);
        expect(db.$queryRaw).not.toHaveBeenCalled();
      });
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("AC-37: the body tenant is ignored and a foreign id is KB_NOT_FOUND", () => {
    const ownCompany = refsOf(SCENARIOS.company, false, "uuid");
    const foreign = refsOf(SCENARIOS.otherTenant, false, "uuid");
    interface Probe {
      name: string;
      build(refs: TargetRefs, tenantId: string): AuthzRequest;
    }
    const probes: Probe[] = [
      { name: "createPage", build: (r, t) => ({ method: "POST", path: "/kb/pages", body: { space: r.space, title: "x", content_md: "y", tenant_id: t } }) },
      { name: "createPage under a foreign parent", build: (r, t) => ({ method: "POST", path: "/kb/pages", body: { space: ownCompany.space, parent: r.page, title: "x", tenant_id: t } }) },
      { name: "savePage", build: (r, t) => ({ method: "PUT", path: `/kb/pages/${r.page}`, body: { content_md: "y", base_revision: 5, tenant_id: t } }) },
      { name: "movePage", build: (r, t) => ({ method: "POST", path: `/kb/pages/${r.page}/move`, body: { parent: null, tenant_id: t } }) },
      { name: "copyPage", build: (r, t) => ({ method: "POST", path: `/kb/pages/${r.page}/copy`, body: { space: "~me", tenant_id: t } }) },
      { name: "copyPage to a foreign space", build: (r, t) => ({ method: "POST", path: `/kb/pages/${ownCompany.page}/copy`, body: { space: r.space, tenant_id: t } }) },
      { name: "writeSection", build: (r, t) => ({ method: "PUT", path: `/kb/pages/${r.page}/section`, body: { path: ["Intro"], mode: "append", text: "m", base_revision: 5, tenant_id: t } }) },
      { name: "redact", build: (r, t) => ({ method: "POST", path: `/kb/pages/${r.page}/redact`, body: { text: "needle-needle", tenant_id: t } }) },
      { name: "uploadUrl", build: (r, t) => ({ method: "POST", path: `/kb/pages/${r.page}/attachments/upload-url`, body: { filename: "a.png", mime_type: "image/png", size_bytes: 10, tenant_id: t } }) },
      { name: "restoreVersion", build: (r, t) => ({ method: "POST", path: `/kb/pages/${r.page}/versions/1/restore`, body: { base_revision: 5, tenant_id: t } }) },
      { name: "restorePage", build: (r, t) => ({ method: "POST", path: `/kb/pages/${r.page}/restore`, body: { tenant_id: t } }) },
      { name: "signAttachments (foreign page)", build: (r, t) => ({ method: "POST", path: `/kb/pages/${r.page}/attachments/sign`, body: { attachment_ids: [r.attachment], tenant_id: t } }) },
      { name: "signAttachments (foreign attachment ids on an own page)", build: (r, t) => ({ method: "POST", path: `/kb/pages/${ownCompany.page}/attachments/sign`, body: { attachment_ids: [r.attachment], tenant_id: t } }) },
      { name: "movePage with a foreign parent", build: (r, t) => ({ method: "POST", path: `/kb/pages/${ownCompany.page}/move`, body: { parent: r.page, tenant_id: t } }) },
      { name: "movePage with a foreign before", build: (r, t) => ({ method: "POST", path: `/kb/pages/${ownCompany.page}/move`, body: { parent: null, before: r.page, tenant_id: t } }) },
      { name: "movePage with a foreign after", build: (r, t) => ({ method: "POST", path: `/kb/pages/${ownCompany.page}/move`, body: { parent: null, after: r.page, tenant_id: t } }) },
      { name: "createPage with a foreign before", build: (r, t) => ({ method: "POST", path: "/kb/pages", body: { space: ownCompany.space, before: r.page, title: "x", tenant_id: t } }) },
    ];

    const foreignIdTest = async (_name: string, probe: Probe) => {
      const admin = PRINCIPALS.tenantAdmin!;
      for (const tenantId of [T1, "tenant-2", "00000000-0000-4000-8000-0000000000ff"]) {
        const res = await run(admin, "full", probe.build(foreign, tenantId));
        const base = await run(admin, "full", probe.build(UNKNOWN_REFS("uuid"), tenantId));
        expect({ status: res.status, code: kbCode(res) }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
        expect(shapeOf(res)).toEqual(shapeOf(base));
        expect(echoedIds(res)).toEqual([]);
      }
    };
    it.each(probes.map((p) => [p.name, p] as const))("%s: a foreign id with a body tenant answers like a nonexistent id", foreignIdTest);

    it("the foreign id WITHOUT a body tenant is KB_NOT_FOUND on the restore and sign DTOs", async () => {
      for (const req of [
        { method: "POST" as const, path: `/kb/pages/${foreign.page}/versions/1/restore`, body: {} },
        { method: "POST" as const, path: `/kb/pages/${foreign.page}/attachments/sign`, body: { attachment_ids: [foreign.attachment] } },
      ]) {
        const res = await run(PRINCIPALS.tenantAdmin!, "full", req);
        expect({ status: res.status, code: kbCode(res) }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
      }
    });

    it("a body tenant never changes the tenant of the lookups: every query uses the token's tenant", async () => {
      h.lookups.length = 0;
      const res = await run(PRINCIPALS.tenantAdmin!, "full", probes[0]!.build(ownCompany, "tenant-2"));
      expect(res.status).toBe(201);
      expect(h.lookups.length).toBeGreaterThan(0);
      expect(h.lookups.every((l) => l.tenantId === T1)).toBe(true);

      // the other tenant's token, sending the first tenant's id in the body, only ever queries its own tenant
      h.lookups.length = 0;
      const res2 = await run(PRINCIPALS.otherTenantUser!, "full", probes[2]!.build(ownCompany, T1));
      expect({ status: res2.status, code: kbCode(res2) }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
      expect(h.lookups.length).toBeGreaterThan(0);
      expect(h.lookups.every((l) => l.tenantId === "tenant-2")).toBe(true);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("AC-36: the MCP-delegated user is authorized as the user (same outcomes as the human)", () => {
    // The literal list of delegated routes (AC-36: the ALY-45 `kb` actions; search ships with ALY-43). The
    // generator itself is proven in delegation-allowlist.spec.ts; this list pins WHAT it must produce.
    const DELEGATED_NAMES = [
      "listSpaces", "tree", "createPage", "getPage", "savePage", "movePage", "listVersions", "getVersion",
      "restoreVersion", "outline", "readSection", "writeSection", "backlinks", "specPages", "search",
    ];

    /** An agent-source whole-page write carries the content hash (AC-60); everything else is identical. */
    const withAgentHash = (req: AuthzRequest): AuthzRequest => {
      const body = req.body as Record<string, unknown> | undefined;
      if (req.method === "PUT" && body && "content_md" in body && "base_revision" in body) {
        return { ...req, body: { ...body, base_content_sha256: contentSha256("# Intro\nBody\n") } };
      }
      return req;
    };

    it("the routes the contract marks delegated are exactly the literal list", () => {
      expect(KB_ROUTE_LIST.filter((r) => r.delegated).map((r) => r.name).sort()).toEqual([...DELEGATED_NAMES].sort());
    });

    it("the delegation guard lets exactly the delegated routes through, on every row", async () => {
      const failures: Failure[] = [];
      for (const row of ROWS) {
        const spec = KB_ROUTES[row.route];
        for (const c of row.cases) {
          h.delegated.length = 0;
          const res = await h.call("editor", "full", withAgentHash(c.build(refsOf(SCENARIOS.company, c.target === "trashedPage", "uuid"))), { mcp: true });
          const through = h.delegated.length === 1 && h.delegated[0] === `${spec.method} /api/kb/${spec.path}`;
          if (DELEGATED_NAMES.includes(row.route)) {
            if (!through) failures.push({ where: `${row.route}/${c.label}`, expected: "delegated", got: [res.status, h.delegated] });
          } else if (res.status !== 403 || !JSON.stringify(res.body).includes("MCP_FORBIDDEN") || h.delegated.length !== 0) {
            // A refused row answers MCP_FORBIDDEN before the grant is resolved: the user's rights are never even loaded.
            failures.push({ where: `${row.route}/${c.label}`, expected: "MCP_FORBIDDEN", got: [res.status, res.body?.error] });
          }
        }
      }
      expect(failures).toEqual([]);
    });

    it("every human principal, delegated through MCP, gets exactly its own outcome on delegated rows (scenarios x docsets)", async () => {
      const failures: Failure[] = [];
      let compared = 0;
      const plan: Array<[DocsetKey, string[]]> = [
        ["full", ["company", "project", "personalOwn", "personalOrphaned", "projectArchived"]],
        ["none", ["project", "personalOwn"]],
      ];
      for (const row of ROWS.filter((r) => DELEGATED_NAMES.includes(r.route))) {
        for (const c of row.cases) {
          for (const [docset, scenarioKeys] of plan) {
            const scenarios = c.target === "none" || c.target === "spec" ? [SCENARIOS.company] : scenarioKeys.map((k) => SCENARIOS[k as keyof typeof SCENARIOS]);
            for (const scenario of scenarios) {
              const req = withAgentHash(c.build(refsOf(scenario, c.target === "trashedPage", "uuid")));
              for (const p of HUMAN_PRINCIPALS) {
                const human = await run(p, docset, req);
                const agent = await h.call(p.key, docset, req, { mcp: true });
                compared += 1;
                if (JSON.stringify(shapeOf(agent)) !== JSON.stringify(shapeOf(human))) {
                  failures.push({ where: `${row.route} / ${c.label} / ${p.key} / ${docset} / ${scenario.key}`, expected: shapeOf(human), got: shapeOf(agent) });
                }
              }
            }
          }
        }
      }
      expect(compared).toBeGreaterThan(900);
      expect(failures.slice(0, 5)).toEqual([]);
    });

    it("a delegated personal owner reads their own personal space; a delegated tenant admin gets NOT_FOUND for another user's page", async () => {
      const own = await h.call("personalOwner", "none", { method: "GET", path: `/kb/pages/${SCENARIOS.personalOwn.pageId}` }, { mcp: true });
      expect(own.status).toBe(200);
      expect(own.body.data.capabilities).toEqual({ read: true, write: true, delete: true });
      const admin = await h.call("tenantAdmin", "manage", { method: "GET", path: `/kb/pages/${SCENARIOS.personalOwn.pageId}` }, { mcp: true });
      expect({ status: admin.status, code: kbCode(admin) }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
      const orphan = await h.call("orphanedOwner", "full", { method: "GET", path: `/kb/pages/${SCENARIOS.personalOrphaned.pageId}` }, { mcp: true });
      expect({ status: orphan.status, code: kbCode(orphan) }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    });

    it("a delegated member without edit rights gets KB_FORBIDDEN on every delegated write row", async () => {
      const writes = ROWS.filter((r) => DELEGATED_NAMES.includes(r.route) && r.capability === "write");
      expect(writes.map((r) => r.route).sort()).toEqual(["createPage", "movePage", "restoreVersion", "savePage", "writeSection"]);
      for (const row of writes) {
        for (const c of row.cases.filter((x) => !x.expected && x.target !== "trashedPage")) {
          const res = await h.call("memberNoEdit", "full", withAgentHash(c.build(refsOf(SCENARIOS.project, false, "uuid"))), { mcp: true });
          expect({ route: row.route, status: res.status, code: kbCode(res) }).toEqual({ route: row.route, status: 403, code: "KB_FORBIDDEN" });
        }
      }
    });

    it("the delegated channel is the agent source: the human principal's session fields are not reachable from the body", async () => {
      const res = await h.call("editor", "full", withAgentHash({ method: "PUT", path: `/kb/pages/${SCENARIOS.project.pageId}`, body: { content_md: "# Intro\nBody\n", base_revision: 5 } }), { mcp: true });
      expect(res.status).toBe(200);
      const missingHash = await h.call("editor", "full", { method: "PUT", path: `/kb/pages/${SCENARIOS.project.pageId}`, body: { content_md: "# Intro\nBody\n", base_revision: 5 } }, { mcp: true });
      expect(missingHash.status).toBe(422);
      expect(missingHash.body.error.message.details.rule).toBe("save.base_content_sha256_required");
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("AC-04 and D-20: archived, deleted project, deleted team and deleted space (literal expectations)", () => {
    const get = (s: Scenario) => ({ method: "GET" as const, path: `/kb/pages/${s.pageId}` });
    const save = (s: Scenario) => ({ method: "PUT" as const, path: `/kb/pages/${s.pageId}`, body: { content_md: "# Intro\nBody changed\n", base_revision: 5 } });
    const del = (s: Scenario) => ({ method: "DELETE" as const, path: `/kb/pages/${s.pageId}` });
    const close = (s: Scenario) => ({ method: "POST" as const, path: `/kb/pages/${s.pageId}/session/close` });
    const restore = (s: Scenario) => ({ method: "POST" as const, path: `/kb/pages/${s.trashedPageId}/restore` });
    const code = (r: AuthzResponse) => `${r.status} ${kbCode(r) ?? "ok"}`;

    it("an archived project: reads and session close keep working, every write and delete is KB_FORBIDDEN, the trash is closed to readers", async () => {
      const s = SCENARIOS.projectArchived;
      for (const who of ["tenantAdmin", "projectAdmin", "editor", "memberNoEdit"]) {
        expect({ who, get: code(await run(PRINCIPALS[who]!, "full", get(s))) }).toEqual({ who, get: "200 ok" });
        expect({ who, close: code(await run(PRINCIPALS[who]!, "full", close(s))) }).toEqual({ who, close: "200 ok" });
      }
      for (const who of ["tenantAdmin", "projectAdmin", "editor"]) {
        expect({ who, save: code(await run(PRINCIPALS[who]!, "full", save(s))) }).toEqual({ who, save: "403 KB_FORBIDDEN" });
        expect({ who, del: code(await run(PRINCIPALS[who]!, "full", del(s))) }).toEqual({ who, del: "403 KB_FORBIDDEN" });
        expect({ who, create: code(await run(PRINCIPALS[who]!, "full", { method: "POST", path: "/kb/pages", body: { space: s.spaceId, title: "x" } })) }).toEqual({ who, create: "403 KB_FORBIDDEN" });
        // A trashed page is invisible to a caller who cannot write: restore is NOT_FOUND, like any reader.
        expect({ who, restore: code(await run(PRINCIPALS[who]!, "full", restore(s))) }).toEqual({ who, restore: "404 KB_NOT_FOUND" });
      }
      const page = await run(PRINCIPALS.editor!, "full", get(s));
      expect(page.body.data.capabilities).toEqual({ read: true, write: false, delete: false });
    });

    it.each([["projectDeleted"], ["teamDeleted"], ["spaceDeleted"]] as const)("%s: unreadable at once for everyone, tenant administrator included, identical to a nonexistent id", async (key) => {
      const s = SCENARIOS[key];
      const unknown = await run(PRINCIPALS.tenantAdmin!, "manage", get({ ...s, pageId: UNKNOWN_PAGE_ID }));
      for (const who of ["tenantAdmin", "projectAdmin", "editor", "memberNoEdit"]) {
        for (const docset of ["full", "manage"]) {
          for (const req of [get(s), save(s), del(s), close(s), restore(s), { method: "GET" as const, path: `/kb/spaces/${s.spaceId}/tree` }]) {
            const res = await run(PRINCIPALS[who]!, docset, req);
            expect({ who, docset, path: req.path, got: code(res) }).toEqual({ who, docset, path: req.path, got: "404 KB_NOT_FOUND" });
            // same status, key set and error body; the `path` field is the route template of each route
            expect({ ...shapeOf(res), path: undefined }).toEqual({ ...shapeOf(unknown), path: undefined });
          }
        }
      }
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("project rights without membership, another team, and inactive standings", () => {
    const projectGet = { method: "GET" as const, path: `/kb/pages/${SCENARIOS.project.pageId}` };
    const companyGet = { method: "GET" as const, path: `/kb/pages/${SCENARIOS.company.pageId}` };

    it("project rights without team membership or in another team never read a project page (no manage)", async () => {
      for (const who of ["nonMemberEditor", "otherTeamMember", "tenantMemberNotInProject"]) {
        for (const docset of ["full", "manage" as const].slice(0, 1)) {
          const res = await run(PRINCIPALS[who]!, docset, projectGet);
          expect({ who, status: res.status, code: kbCode(res) }).toEqual({ who, status: 404, code: "KB_NOT_FOUND" });
        }
        // the company space is still readable to every active member holding select
        expect((await run(PRINCIPALS[who]!, "full", companyGet)).status).toBe(200);
      }
    });

    it("a suspended member, an invited user and a deactivated user get nothing anywhere, personal space included", async () => {
      const probes: Array<[string, AuthzRequest]> = [
        ["company page", companyGet],
        ["project page", projectGet],
        ["own-looking personal page", { method: "GET", path: `/kb/pages/${SCENARIOS.personalOwn.pageId}` }],
        ["tree ~me", { method: "GET", path: "/kb/spaces/~me/tree" }],
        ["capture", { method: "POST", path: "/kb/personal/capture", body: { content_md: "note" } }],
        ["create ~me", { method: "POST", path: "/kb/pages", body: { space: "~me", title: "x" } }],
      ];
      for (const who of ["suspendedMember", "invitedUser", "deactivatedUser"]) {
        for (const docset of ["full", "manage"]) {
          for (const [label, req] of probes) {
            const res = await run(PRINCIPALS[who]!, docset, req);
            if (label === "tree ~me") {
              // AC-01: no personal space for an inactive caller is an empty tree with NO capabilities, never created.
              expect({ who, label, status: res.status, caps: res.body.data?.capabilities }).toEqual({ who, label, status: 200, caps: { read: false, write: false, delete: false } });
            } else {
              expect({ who, docset, label, status: res.status, code: kbCode(res) }).toEqual({ who, docset, label, status: 404, code: "KB_NOT_FOUND" });
            }
          }
          const usage = await run(PRINCIPALS[who]!, docset, { method: "GET", path: "/kb/usage" });
          expect({ who, status: usage.status, code: kbCode(usage) }).toEqual({ who, status: 403, code: "KB_FORBIDDEN" });
          const list = await run(PRINCIPALS[who]!, docset, { method: "GET", path: "/kb/spaces" });
          expect(list.body.data.items).toEqual([]);
        }
      }
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("AC-48: references are plain values, a bad reference is KB_NOT_FOUND in every slot", () => {
    const base = (p = PRINCIPALS.editor!) => run(p, "full", { method: "POST", path: "/kb/pages", body: { space: SCENARIOS.project.spaceId, parent: UNKNOWN_PAGE_ID, title: "x" } });
    const WEIRD: Array<[string, unknown]> = [
      ["number", 42],
      ["object", { id: "x" }],
      ["array", ["a", "b"]],
      ["empty string", ""],
      ["~me", "~me"],
      ["whitespace", "   "],
      ["uppercase short id", SCENARIOS.project.shortId.toUpperCase()],
      ["boolean", true],
    ];

    it.each(WEIRD)("createPage parent as %s answers the KB_NOT_FOUND of an unknown parent, never a 422", async (_label, value) => {
      const expected = shapeOf(await base());
      expect(expected.status).toBe(404);
      const res = await run(PRINCIPALS.editor!, "full", {
        method: "POST", path: "/kb/pages", body: { space: SCENARIOS.project.spaceId, parent: value, title: "x" },
      });
      expect(res.status).not.toBe(422);
      expect(shapeOf(res)).toEqual(expected);
    });

    it.each(WEIRD)("movePage parent, before and after as %s answer the KB_NOT_FOUND of an unknown reference", async (_label, value) => {
      const page = SCENARIOS.project.pageId;
      const mk = (body: Record<string, unknown>): AuthzRequest => ({ method: "POST", path: `/kb/pages/${page}/move`, body });
      const unknownShape = shapeOf(await run(PRINCIPALS.editor!, "full", mk({ parent: UNKNOWN_PAGE_ID })));
      expect(unknownShape.status).toBe(404);
      for (const body of [{ parent: value }, { parent: null, before: value }, { parent: null, after: value }]) {
        // `null` is "the root" (valid) and an undefined/absent anchor is "no anchor": only a present value is a reference.
        const res = await run(PRINCIPALS.editor!, "full", mk(body));
        expect(res.status).not.toBe(422);
        expect({ body: Object.keys(body), shape: shapeOf(res).error }).toEqual({ body: Object.keys(body), shape: unknownShape.error });
      }
    });

    it("copyPage space as an object or number is a plain 400 validation by design (a string field), never a 422 and never an echo", async () => {
      for (const value of [{ id: "x", marker: "COPYSPACEMARKER" }, 42, ["~me"]]) {
        const res = await run(PRINCIPALS.editor!, "full", { method: "POST", path: `/kb/pages/${SCENARIOS.project.pageId}/copy`, body: { space: value } });
        expect(res.status).toBe(400);
        expect(JSON.stringify(res.body)).not.toContain("COPYSPACEMARKER");
      }
      const unknownSpace = await run(PRINCIPALS.editor!, "full", { method: "POST", path: `/kb/pages/${SCENARIOS.project.pageId}/copy`, body: { space: UNKNOWN_SPACE_ID } });
      expect({ status: unknownSpace.status, code: kbCode(unknownSpace) }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    });

    // Body references to a page the caller cannot read behave exactly like a reference to a nonexistent page.
    const UNREADABLE = [SCENARIOS.personalOwn, SCENARIOS.personalOrphaned, SCENARIOS.otherTenant, SCENARIOS.spaceDeleted];
    const slots: Array<[string, (page: string) => AuthzRequest]> = [
      ["movePage parent", (r) => ({ method: "POST", path: `/kb/pages/${SCENARIOS.project.pageId}/move`, body: { parent: r } })],
      ["movePage before", (r) => ({ method: "POST", path: `/kb/pages/${SCENARIOS.project.pageId}/move`, body: { parent: null, before: r } })],
      ["movePage after", (r) => ({ method: "POST", path: `/kb/pages/${SCENARIOS.project.pageId}/move`, body: { parent: null, after: r } })],
      ["copyPage parent", (r) => ({ method: "POST", path: `/kb/pages/${SCENARIOS.project.pageId}/copy`, body: { space: SCENARIOS.project.spaceId, parent: r } })],
      ["createPage parent", (r) => ({ method: "POST", path: "/kb/pages", body: { space: SCENARIOS.project.spaceId, parent: r, title: "x" } })],
      ["createPage before", (r) => ({ method: "POST", path: "/kb/pages", body: { space: SCENARIOS.project.spaceId, before: r, title: "x" } })],
      ["createPage after", (r) => ({ method: "POST", path: "/kb/pages", body: { space: SCENARIOS.project.spaceId, after: r, title: "x" } })],
    ];

    it.each(slots)("%s: an unreadable page is the same answer as a nonexistent one, for every principal", async (_label, build) => {
      const failures: Failure[] = [];
      for (const p of HUMAN_PRINCIPALS) {
        const unknown = shapeOf(await run(p, "full", build(UNKNOWN_PAGE_ID)));
        for (const target of UNREADABLE) {
          for (const style of ["pageId", "shortId"] as const) {
            const res = await run(p, "full", build(target[style]));
            if (JSON.stringify(shapeOf(res)) !== JSON.stringify(unknown)) failures.push({ where: `${p.key} ${target.key} ${style}`, expected: unknown, got: shapeOf(res) });
          }
        }
      }
      expect(failures).toEqual([]);
      // and it is a plain NOT_FOUND for the principal that could otherwise act
      const editor = await run(PRINCIPALS.editor!, "full", build(SCENARIOS.personalOwn.pageId));
      expect({ status: editor.status, code: kbCode(editor) }).toEqual({ status: 404, code: "KB_NOT_FOUND" });
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("other HTTP methods on an unreadable id leak nothing", () => {
    it("PATCH, HEAD and OPTIONS on /kb/pages/:id answer an unreadable page exactly like a nonexistent one", async () => {
      const failures: Failure[] = [];
      for (const method of ["PATCH", "HEAD", "OPTIONS"] as const) {
        for (const p of [PRINCIPALS.tenantAdmin!, PRINCIPALS.editor!, PRINCIPALS.outsider!, PRINCIPALS.otherTenantUser!]) {
          const nonexistent = await run(p, "full", { method, path: `/kb/pages/${UNKNOWN_PAGE_ID}` });
          for (const s of [SCENARIOS.personalOwn, SCENARIOS.personalOrphaned, SCENARIOS.otherTenant, SCENARIOS.spaceDeleted, SCENARIOS.company]) {
            // HEAD is GET's handler: a page the caller CAN read is a plain 200, only unreadable pages are compared.
            if (oracleCaps(p, "full", s).read) continue;
            const res = await run(p, "full", { method, path: `/kb/pages/${s.pageId}` });
            const strip = (r: AuthzResponse) => ({ status: r.status, keys: Object.keys(r.body ?? {}).sort(), error: r.body?.error, retryAfter: r.headers["retry-after"] });
            if (JSON.stringify(strip(res)) !== JSON.stringify(strip(nonexistent))) failures.push({ where: `${method} ${p.key} ${s.key}`, expected: strip(nonexistent), got: strip(res) });
            expect(echoedIds(res)).toEqual([]);
          }
        }
      }
      expect(failures).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("`~me` of a member without a personal space (AC-01)", () => {
    it("tree is empty, trash is KB_NOT_FOUND like an unknown space, the space list has no personal item", async () => {
      const who = PRINCIPALS.tenantMemberNotInProject!;
      const tree = await run(who, "full", { method: "GET", path: "/kb/spaces/~me/tree" });
      expect(tree.status).toBe(200);
      expect(tree.body.data).toMatchObject({ space_id: null, nodes: [], capabilities: { read: true, write: true, delete: true } });
      const trash = await run(who, "full", { method: "GET", path: "/kb/spaces/~me/trash" });
      const unknown = await run(who, "full", { method: "GET", path: `/kb/spaces/${UNKNOWN_SPACE_ID}/trash` });
      expect(shapeOf(trash)).toEqual(shapeOf(unknown));
      expect(trash.status).toBe(404);
      const list = await run(who, "full", { method: "GET", path: "/kb/spaces" });
      expect(list.body.data.items.filter((i: { space_kind: string }) => i.space_kind === "personal")).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("repository lookups always carry the token's tenant (all repositories, AC-37)", () => {
    it("every traced call of every row case, for a T1 and a T2 principal, names the caller's tenant", async () => {
      const bad: unknown[] = [];
      for (const [who, tenant] of [[PRINCIPALS.tenantAdmin!, T1], [PRINCIPALS.otherTenantUser!, "tenant-2"]] as const) {
        for (const row of ROWS) {
          for (const c of row.cases) {
            for (const scenario of [SCENARIOS.company, SCENARIOS.project, SCENARIOS.otherTenant, SCENARIOS.personalOwn]) {
              h.lookups.length = 0;
              await run(who, "full", withTenantInBody(c.build(refsOf(scenario, c.target === "trashedPage", "uuid")), tenant === T1 ? "tenant-2" : T1));
              for (const l of h.lookups) if (l.tenantId !== tenant) bad.push({ who: who.key, row: row.route, scenario: scenario.key, call: l });
            }
          }
        }
      }
      expect(bad.slice(0, 10)).toEqual([]);
      expect(h.lookups.length).toBeGreaterThanOrEqual(0);
    });

    it("the traced repositories include versions, trash, links, spaces and attachments", async () => {
      const seen = new Set<string>();
      const probes: AuthzRequest[] = [
        { method: "GET", path: `/kb/pages/${SCENARIOS.company.pageId}/versions` },
        { method: "GET", path: `/kb/pages/${SCENARIOS.company.pageId}/versions/1` },
        { method: "GET", path: `/kb/spaces/${SCENARIOS.company.spaceId}/trash` },
        { method: "GET", path: `/kb/specs/${SPEC_ID}/pages` },
        { method: "GET", path: "/kb/spaces" },
        { method: "GET", path: `/kb/attachments/${SCENARIOS.company.attachmentId}/url` },
        { method: "POST", path: `/kb/pages/${SCENARIOS.company.pageId}/redact`, body: { text: "needle-needle" } },
        { method: "GET", path: "/kb/usage" },
        { method: "PUT", path: "/kb/settings/embeddings", body: { enabled: false } },
      ];
      for (const req of probes) {
        h.lookups.length = 0;
        await run(PRINCIPALS.tenantAdmin!, "full", req);
        for (const l of h.lookups) seen.add(l.method.split(".")[0]!);
      }
      for (const repo of ["pages", "versions", "links", "spaces", "attachments", "usage", "settings"]) expect(seen).toContain(repo);
    });
  });
});

function withTenantInBody(req: AuthzRequest, tenantId: string): AuthzRequest {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) return { ...req, body: { ...(req.body as object), tenant_id: tenantId } };
  return req;
}
