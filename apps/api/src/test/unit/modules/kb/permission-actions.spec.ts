import { KB_ROUTES, KB_ROUTE_LIST, KbRouteName } from "../../../../modules/kb/kb.contract.js";
import { KB_PURGE_SESSION_MESSAGE } from "../../../../modules/kb/trash/trash-purge.controller.js";
import { AuthzApp, AuthzRequest, AuthzResponse, buildAuthzApp, DocsetKey, KB_AUTHZ_TRASH_BATCH_ID, PRINCIPALS, PrincipalDef, Scenario, SCENARIOS } from "./authz-harness.js";
import { AUTHZ_ROWS as CORE_ROWS } from "./authz-rows/core.js";
import { AUTHZ_ROWS as PURGE_ACTIVITY_ROWS } from "./authz-rows/kb-purge-activity.js";
import { AUTHZ_ROWS as SEARCH_ROWS } from "./authz-rows/search.js";
import { AUTHZ_ROWS as SETTINGS_ROWS } from "./authz-rows/settings.js";
import { TargetRefs } from "./authz-rows/row-contract.js";

/**
 * ALY-42.15, AC-45: the documentation_items action table, route by route.
 *
 *   select                  -> read   (page, history, diff, outline, links, signed reads; search, space activity)
 *   insert or update        -> write  (create, save, move, attach, restore, copy, section write, presence)
 *   delete                  -> delete (delete, redact, purge of a trashed batch, which also needs write;
 *                                      the retention sweeper purges expired trash without a route)
 *   a role without select   -> nothing in company and project spaces
 *   own, non-orphaned personal space -> everything, whatever the role holds
 *
 * (1) a single table pins the class of EVERY route of KB_ROUTES (a new route fails until it gets a
 * class), (2) the table agrees with the matrix rows, (3) the real services enforce the class: every
 * representative route is called through the HTTP stack for every subset of the four actions, in a
 * company space and in a project space (principal holding the highest project role), and in the
 * caller's own personal space.
 * The pure-policy exhaustive matrix is kb-role-matrix.spec.ts; this one proves the routes.
 */

jest.setTimeout(30000);

const AUTHZ_ROWS = [...CORE_ROWS, ...SEARCH_ROWS, ...SETTINGS_ROWS, ...PURGE_ACTIVITY_ROWS];

type ActionClass = "select" | "insertOrUpdate" | "delete" | "adminOnly" | "ownPersonal" | "listFiltered";

const ROUTE_CLASS: Record<KbRouteName, ActionClass> = {
  listSpaces: "listFiltered", // returns only readable spaces, each with its capabilities
  tree: "select",
  spaceActivity: "select",
  createPage: "insertOrUpdate",
  resolvePage: "select",
  getPage: "select",
  savePage: "insertOrUpdate",
  movePage: "insertOrUpdate",
  deletePage: "delete",
  restorePage: "insertOrUpdate",
  listTrash: "insertOrUpdate",
  purgePage: "delete", // delete AND write: without write a trashed page is not found (ALY-158 BR-02)
  copyPage: "insertOrUpdate", // read on the source, write on the target
  capture: "ownPersonal",
  usage: "adminOnly",
  embeddingsSetting: "adminOnly", // tenant settings (ALY-48 AC-05)
  updateEmbeddingsSetting: "adminOnly",
  closeSession: "select",
  presence: "insertOrUpdate",
  listVersions: "select",
  getVersion: "select",
  diffVersions: "select",
  restoreVersion: "insertOrUpdate",
  redact: "delete",
  outline: "select",
  readSection: "select",
  writeSection: "insertOrUpdate",
  backlinks: "select",
  specPages: "select", // filtered by the viewer's read of both ends
  search: "select", // read class (D-18); results filtered by the readable spaces in SQL
  uploadUrl: "insertOrUpdate",
  completeUpload: "insertOrUpdate",
  attachmentUrl: "select",
  signAttachments: "select",
  deleteAttachment: "insertOrUpdate",
};

const ACTIONS = ["select", "insert", "update", "delete"] as const;
const SUBSETS: string[][] = [];
for (let mask = 0; mask < 1 << ACTIONS.length; mask++) SUBSETS.push(ACTIONS.filter((_, i) => mask & (1 << i)));
const key = (subset: string[]): DocsetKey => (subset.length === 0 ? "none" : subset.join("+"));

const refsOf = (s: Scenario, trashed = false): TargetRefs => ({
  page: trashed ? s.trashedPageId : s.pageId,
  pageUuid: s.pageId,
  pageShort: s.shortId,
  pageUrl: `/kb/${s.spaceKey}/deploy-guide-${s.shortId}`,
  space: s.spaceId,
  attachment: s.attachmentId,
  spec: "00000000-0000-4000-8000-000000007001",
});

// Representative routes per class (the matrix covers every route; here the point is the action table).
const REPRESENTATIVES: Record<"select" | "insertOrUpdate" | "delete", string[]> = {
  select: ["tree", "getPage", "resolvePage", "listVersions", "getVersion", "diffVersions", "outline", "readSection", "backlinks", "closeSession", "attachmentUrl", "signAttachments", "search", "spaceActivity"],
  insertOrUpdate: ["createPage", "savePage", "movePage", "writeSection", "restoreVersion", "uploadUrl", "completeUpload", "deleteAttachment", "presence", "listTrash", "restorePage", "copyPage"],
  delete: ["deletePage", "redact"],
};

type Expected = "ALLOWED" | "NOT_FOUND" | "FORBIDDEN";
const outcome = (klass: "select" | "insertOrUpdate" | "delete", held: string[]): Expected => {
  const has = (a: string) => held.includes(a);
  if (!has("select")) return "NOT_FOUND";
  if (klass === "select") return "ALLOWED";
  if (klass === "insertOrUpdate") return has("insert") || has("update") ? "ALLOWED" : "FORBIDDEN";
  return has("delete") ? "ALLOWED" : "FORBIDDEN";
};

describe("documentation_items action table over the kb routes (AC-45)", () => {
  let h: AuthzApp;
  beforeAll(async () => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    h = await buildAuthzApp();
  });
  afterAll(async () => {
    await h.close();
    jest.restoreAllMocks();
  });

  const classify = (res: AuthzResponse): Expected | string => {
    const code = res.body?.error?.message?.code;
    if (res.status === 404 && code === "KB_NOT_FOUND") return "NOT_FOUND";
    if (res.status === 403 && code === "KB_FORBIDDEN") return "FORBIDDEN";
    return res.status === 200 || res.status === 201 ? "ALLOWED" : `OTHER:${res.status}:${code ?? "-"}`;
  };

  describe("the class of every route, in one table", () => {
    it("names a class for exactly the routes of KB_ROUTES", () => {
      expect(Object.keys(ROUTE_CLASS).sort()).toEqual(KB_ROUTE_LIST.map((r) => r.name).sort());
    });

    it("agrees with the capability class of every matrix row (read, write, delete, special)", () => {
      const mapping: Record<string, ActionClass[]> = {
        read: ["select", "listFiltered"],
        write: ["insertOrUpdate"],
        delete: ["delete"],
        list: ["listFiltered"],
        admin: ["adminOnly"],
        ownPersonal: ["ownPersonal"],
      };
      const problems = AUTHZ_ROWS.filter((row) => !mapping[row.capability]!.includes(ROUTE_CLASS[row.route])).map((row) => `${row.route}: row ${row.capability}, table ${ROUTE_CLASS[row.route]}`);
      expect(problems).toEqual([]);
    });

    it("every route has its representative or a dedicated test below (nothing is forgotten)", () => {
      const represented = new Set(Object.values(REPRESENTATIVES).flat());
      const special: KbRouteName[] = [
        "listSpaces", "capture", "usage", "specPages", "embeddingsSetting", "updateEmbeddingsSetting",
        "purgePage", // delete AND write, in the order of ALY-158 BR-02: dedicated tests below
      ];
      const missing = KB_ROUTE_LIST.map((r) => r.name).filter((n) => !represented.has(n) && !special.includes(n as KbRouteName));
      expect(missing).toEqual([]);
      for (const name of represented) expect(KB_ROUTES).toHaveProperty(name);
    });
  });

  const rowOf = (name: string) => AUTHZ_ROWS.find((r) => r.route === name)!;
  const caseOf = (name: string, label?: RegExp) => {
    const row = rowOf(name);
    return label ? row.cases.find((c) => label.test(c.label))! : row.cases[0]!;
  };
  const requestFor = (name: string, s: Scenario): { req: AuthzRequest; trashed: boolean } => {
    // Restore is exercised on a trashed page, the copy into the page's own space (target needs write).
    if (name === "restorePage") return { req: caseOf(name, /restore a trashed/).build(refsOf(s, true)), trashed: true };
    if (name === "copyPage") return { req: caseOf(name, /into the space/).build(refsOf(s)), trashed: false };
    if (name === "createPage") return { req: caseOf(name, /root page/).build(refsOf(s)), trashed: false };
    return { req: caseOf(name).build(refsOf(s)), trashed: false };
  };

  const principalFor: Record<"company" | "project", PrincipalDef> = {
    // The highest rights outside the module table: tenant administrator (company) and project administrator (project),
    // so only documentation_items varies the outcome.
    company: PRINCIPALS.tenantAdmin!,
    project: PRINCIPALS.projectAdmin!,
  };

  describe.each([["company" as const], ["project" as const]])("%s space", (space) => {
    const scenario = SCENARIOS[space];
    describe.each(Object.entries(REPRESENTATIVES) as Array<["select" | "insertOrUpdate" | "delete", string[]]>)("class %s", (klass, routes) => {
      it.each(routes.map((r) => [r] as const))("%s over every subset of select, insert, update, delete", async (route) => {
        const failures: unknown[] = [];
        for (const subset of SUBSETS) {
          const { req } = requestFor(route, scenario);
          const got = classify(await h.call(principalFor[space].key, key(subset), req));
          // A trashed page is invisible to a caller who cannot write (AC-22): restore answers NOT_FOUND to a reader, not FORBIDDEN.
          const natural = outcome(klass, subset);
          const want = route === "restorePage" && natural === "FORBIDDEN" ? "NOT_FOUND" : natural;
          if (got !== want) failures.push({ route, held: subset, want, got });
        }
        expect(failures).toEqual([]);
      });
    });

    it("documentation_items:manage covers every action; a role without select receives nothing, whatever else it holds", async () => {
      for (const klass of ["select", "insertOrUpdate", "delete"] as const) {
        for (const route of REPRESENTATIVES[klass]) {
          const { req } = requestFor(route, scenario);
          expect({ route, got: classify(await h.call(principalFor[space].key, "manage", req)) }).toEqual({ route, got: "ALLOWED" });
          expect({ route, got: classify(await h.call(principalFor[space].key, "insert+update+delete", req)) }).toEqual({ route, got: "NOT_FOUND" });
        }
      }
    });
  });

  describe("project roles still bound the action table (the intersection)", () => {
    it("a member without edit rights stays read-only with every action held; an editor cannot delete", async () => {
      const s = SCENARIOS.project;
      const all = "select+insert+update+delete";
      for (const route of REPRESENTATIVES.insertOrUpdate.filter((r) => r !== "copyPage")) {
        const got = classify(await h.call("memberNoEdit", all, requestFor(route, s).req));
        expect({ route, got }).toEqual({ route, got: route === "restorePage" ? "NOT_FOUND" : "FORBIDDEN" });
      }
      for (const route of REPRESENTATIVES.delete) {
        expect({ route, got: classify(await h.call("editor", all, requestFor(route, s).req)) }).toEqual({ route, got: "FORBIDDEN" });
      }
      for (const route of REPRESENTATIVES.insertOrUpdate) {
        expect({ route, got: classify(await h.call("editor", all, requestFor(route, s).req)) }).toEqual({ route, got: "ALLOWED" });
      }
    });

    it("in the company space only a tenant administrator writes, however many actions the role holds", async () => {
      const s = SCENARIOS.company;
      const all = "select+insert+update+delete";
      for (const who of ["editor", "projectAdmin", "memberNoEdit", "tenantMemberNotInProject"]) {
        for (const route of ["createPage", "savePage", "movePage"]) {
          expect({ who, route, got: classify(await h.call(who, all, requestFor(route, s).req)) }).toEqual({ who, route, got: "FORBIDDEN" });
        }
        expect({ who, got: classify(await h.call(who, all, requestFor("getPage", s).req)) }).toEqual({ who, got: "ALLOWED" });
      }
    });
  });

  describe("personal spaces ignore the module permissions (own and non-orphaned only)", () => {
    const own = SCENARIOS.personalOwn;
    const all = [...REPRESENTATIVES.select, ...REPRESENTATIVES.insertOrUpdate, ...REPRESENTATIVES.delete];

    it("the owner holds every class over every subset, with no module permission at all included", async () => {
      const failures: unknown[] = [];
      for (const subset of SUBSETS) {
        for (const route of all) {
          if (route === "restorePage" || route === "copyPage") continue; // dedicated cases below
          const got = classify(await h.call("personalOwner", key(subset), requestFor(route, own).req));
          if (got !== "ALLOWED") failures.push({ route, held: subset, got });
        }
        const restored = classify(await h.call("personalOwner", key(subset), requestFor("restorePage", own).req));
        const copied = classify(await h.call("personalOwner", key(subset), requestFor("copyPage", own).req));
        if (restored !== "ALLOWED" || copied !== "ALLOWED") failures.push({ held: subset, restored, copied });
      }
      expect(failures).toEqual([]);
    });

    it("anyone else, a tenant administrator and a documentation manager included, gets NOT_FOUND on every route", async () => {
      const failures: unknown[] = [];
      for (const who of ["tenantAdmin", "projectAdmin", "editor", "tenantMemberNotInProject", "otherTenantUser"]) {
        for (const docset of ["manage", "full", "none"]) {
          for (const route of all) {
            const got = classify(await h.call(who, docset, requestFor(route, own).req));
            if (got !== "NOT_FOUND") failures.push({ who, docset, route, got });
          }
        }
      }
      expect(failures).toEqual([]);
    });

    it("an orphaned personal space is closed to its owner on every route, whatever the role holds", async () => {
      const failures: unknown[] = [];
      for (const docset of ["manage", "full", "none"]) {
        for (const route of all) {
          const got = classify(await h.call("orphanedOwner", docset, requestFor(route, SCENARIOS.personalOrphaned).req));
          if (got !== "NOT_FOUND") failures.push({ docset, route, got });
        }
      }
      expect(failures).toEqual([]);
    });
  });

  describe("special classes", () => {
    it("usage needs the tenant administrator standing (documentation_items:manage or projects:manage), never a plain action set", async () => {
      const req = caseOf("usage").build(refsOf(SCENARIOS.company));
      for (const subset of SUBSETS) {
        expect({ held: subset, got: classify(await h.call("editor", key(subset), req)) }).toEqual({ held: subset, got: "FORBIDDEN" });
      }
      expect(classify(await h.call("editor", "manage", req))).toBe("ALLOWED");
      expect(classify(await h.call("tenantAdmin", "none", req))).toBe("ALLOWED");
    });

    it("capture is personal access: allowed with no module permission, refused for an inactive member", async () => {
      const req = caseOf("capture").build(refsOf(SCENARIOS.company));
      for (const subset of SUBSETS) {
        expect({ held: subset, got: classify(await h.call("tenantMemberNotInProject", key(subset), req)) }).toEqual({ held: subset, got: "ALLOWED" });
      }
      expect(classify(await h.call("outsider", "manage", req))).toBe("NOT_FOUND");
    });

    it("spaces are listed by select: no select, no company or project space; the personal space stays", async () => {
      const req = caseOf("listSpaces").build(refsOf(SCENARIOS.company));
      for (const subset of SUBSETS) {
        const res = await h.call("editor", key(subset), req);
        const kinds = res.body.data.items.map((i: { space_kind: string }) => i.space_kind).sort();
        expect({ held: subset, kinds }).toEqual({ held: subset, kinds: subset.includes("select") ? ["company", "project", "project"] : [] }); // the live and the archived project
        for (const item of res.body.data.items) {
          const held = subset;
          const write = held.includes("select") && (held.includes("insert") || held.includes("update"));
          expect(item.capabilities).toEqual({
            read: true,
            // an editor is no tenant administrator: the company space is read-only; an archived project refuses writes (AC-04)
            write: item.space_kind === "project" && !item.archived ? write : false,
            delete: false,
          });
        }
      }
      const owner = await h.call("personalOwner", "none", req);
      expect(owner.body.data.items.map((i: { space_kind: string }) => i.space_kind)).toEqual(["personal"]);
    });
  });

  describe("purgePage: delete AND write, in the fixed order of ALY-158 BR-02", () => {
    // A trashed page exists only for a caller who can write: delete without write is NOT_FOUND, never FORBIDDEN.
    // A caller who can write and delete purges a trashed batch root and meets "not in the trash" on a live page.
    const want = (held: string[], trashed: boolean): Expected => {
      const has = (a: string) => held.includes(a);
      if (!has("select") || !(has("insert") || has("update"))) return "NOT_FOUND";
      if (!has("delete")) return "FORBIDDEN";
      return trashed ? "ALLOWED" : "NOT_FOUND";
    };
    const purgeOf = (s: Scenario, trashed: boolean) => caseOf("purgePage", trashed ? /trashed batch root/ : /not in the trash/).build(refsOf(s, trashed));

    it.each([["company" as const], ["project" as const]])("%s space: a trashed and a live page over every subset of select, insert, update, delete", async (space) => {
      const scenario = SCENARIOS[space];
      const failures: unknown[] = [];
      for (const trashed of [true, false]) {
        for (const subset of SUBSETS) {
          const res = await h.call(principalFor[space].key, key(subset), purgeOf(scenario, trashed));
          const got = classify(res);
          if (got !== want(subset, trashed)) failures.push({ trashed, held: subset, want: want(subset, trashed), got });
          if (got === "ALLOWED") {
            expect(res.body.data).toEqual({ id: scenario.trashedPageId, delete_batch_id: KB_AUTHZ_TRASH_BATCH_ID, purged_count: 1, remaining: false });
          }
        }
      }
      expect(failures).toEqual([]);
    });

    it("the five capability sets of AC-03 answer literally, on a trashed and on a live page", async () => {
      const sets: Array<[string, DocsetKey, Expected, Expected]> = [
        ["no access", "none", "NOT_FOUND", "NOT_FOUND"],
        ["read-only", "select", "NOT_FOUND", "NOT_FOUND"],
        ["writer", "select+update", "FORBIDDEN", "FORBIDDEN"],
        ["delete without write", "select+delete", "NOT_FOUND", "NOT_FOUND"],
        ["writer with delete", "select+update+delete", "ALLOWED", "NOT_FOUND"],
      ];
      for (const space of ["company", "project"] as const) {
        for (const [label, docset, trashed, live] of sets) {
          const who = principalFor[space].key;
          const got = {
            trashed: classify(await h.call(who, docset, purgeOf(SCENARIOS[space], true))),
            live: classify(await h.call(who, docset, purgeOf(SCENARIOS[space], false))),
          };
          expect({ space, label, ...got }).toEqual({ space, label, trashed, live });
        }
      }
    });

    it("a personal access token is KB_FORBIDDEN with the session message before any lookup, even for a caller who may purge", async () => {
      const req = caseOf("purgePage", /personal access token/).build(refsOf(SCENARIOS.company, true));
      expect(req.headers).toEqual({ "x-test-pat": "1" });
      h.lookups.length = 0;
      const res = await h.call("tenantAdmin", "full", req);
      expect({ status: res.status, error: res.body.error.message }).toEqual({ status: 403, error: { code: "KB_FORBIDDEN", message: KB_PURGE_SESSION_MESSAGE } });
      expect(KB_PURGE_SESSION_MESSAGE).toMatch(/signed-in browser session/);
      // No repository was asked anything: no page lookup and no delete.
      expect(h.lookups).toEqual([]);
      // The refusal is the token, not the rights: the same request from a browser session purges.
      const session: AuthzRequest = { ...req, headers: undefined };
      expect(classify(await h.call("tenantAdmin", "full", session))).toBe("ALLOWED");
      expect(h.lookups.map((l) => l.method)).toContain("trash.deletePages");
    });
  });
});
