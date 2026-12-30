import { readFileSync } from "fs";
import { join } from "path";
import * as ts from "typescript";
import { LIVE_DECISION_TEXT_KEYS, LIVE_STALE_TEXT_PREDICATE, LIVE_TEXT_COLUMNS } from "../../../modules/live/infrastructure/live-requests.repository.js";

/**
 * ALY-268.5 pins for the Live requests SQL and clocks (D-17, NFR-01, AC-16). Static scan, no DB.
 *  1. Every raw SQL literal of the repository is in a method that either names tenant_id (and user_id where the method takes
 *     the user), or is one of the reviewed system-wide sweeper statements below.
 *  2. The sweeper and the repository read no JavaScript wall clock: time is the database clock (SQL now()).
 *  3. The service reads no wall clock either (its only clock is performance.now() for the wait loop and the absence window).
 */
const LIVE = join(__dirname, "..", "..", "..", "modules", "live");
const REPOSITORY = join(LIVE, "infrastructure", "live-requests.repository.ts");

/** Methods whose statements are system-wide by design (sweeper selection / backstop). Each needs a reason. */
const SYSTEM_WIDE: Record<string, string> = {
  listExpiredPending: "sweeper selection of pending rows past expires_at; the transition that follows names tenant and id",
  listUnackedAnswered: "sweeper selection of answered rows past the undelivered deadline; the transition that follows names tenant and id",
  nullStaleTexts: "AC-24 backstop: nulls texts of any row older than 24 h, tenant-agnostic by purpose",
  hasRecentPushSuccess: "ALY-268.3: push subscriptions are per user (no tenant column); the user id is the predicate",
  withUserOpenLock: "ALY-268.3: advisory lock statement; the lock key is built from the tenant and user ids",
  "<module>": "shared SQL fragments (DB_NOW, COLUMNS); every statement that splices them is checked by its own method",
  stripStaleDecisionTexts: "Backstop: strips typed decision text of any row older than 24 h, tenant-agnostic by purpose",
  lockDetailedLive: "ALY-268.7 user_settings is per user (no tenant column); the user id is the predicate, same statements as the ingest lock",
  listPendingTextOwners: "sweeper selection of (tenant, user) pairs holding pending texts; nullPendingTexts then names both",
};

function sqlByMethod(text: string): Map<string, string[]> {
  const file = ts.createSourceFile("r.ts", text, ts.ScriptTarget.Latest, true);
  const out = new Map<string, string[]>();
  const enclosing = (node: ts.Node): string => {
    for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) if (ts.isMethodDeclaration(cur)) return cur.name.getText(file);
    return "<module>";
  };
  const visit = (node: ts.Node) => {
    if (ts.isTaggedTemplateExpression(node) && /(^|\.)sql$/.test(node.tag.getText(file))) {
      const lit = node.template;
      const body = ts.isNoSubstitutionTemplateLiteral(lit) ? lit.text : lit.head.text + lit.templateSpans.map((s) => s.literal.text).join(" ");
      const name = enclosing(node);
      // substitutions that are SQL fragments (DB_NOW) are kept by name so the clock pins can see them
      const spliced = ts.isNoSubstitutionTemplateLiteral(lit) ? "" : lit.templateSpans.map((s) => s.expression.getText(file)).join(" ");
      out.set(name, [...(out.get(name) ?? []), `${body.replace(/--[^\n]*/g, " ")} ${spliced}`]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

describe("Live requests SQL and clock pins (ALY-268.5)", () => {
  const sql = sqlByMethod(readFileSync(REPOSITORY, "utf8"));

  it("scans the repository (guards against an empty scan)", () => {
    expect(sql.size).toBeGreaterThan(10);
    for (const name of Object.keys(SYSTEM_WIDE)) expect(sql.has(name)).toBe(true);
    for (const reason of Object.values(SYSTEM_WIDE)) expect(reason.length).toBeGreaterThanOrEqual(20);
  });

  it("every statement outside the reviewed system-wide list names tenant_id", () => {
    // Per method: its statements together name tenant_id (a guard fragment of the same method does not need its own).
    const offenders = [...sql.entries()].filter(([name, lits]) => !(name in SYSTEM_WIDE) && !/tenant_id/.test(lits.join(" "))).map(([n]) => n);
    expect(offenders).toEqual([]);
  });

  it("the new per-owner statements name tenant_id and user_id", () => {
    for (const name of ["findPendingByRun", "nullPendingTexts", "findForWait"]) {
      const text = (sql.get(name) ?? []).join(" ");
      expect(text).toMatch(/tenant_id/);
      if (name !== "findForWait") expect(text).toMatch(/user_id/);
    }
  });

  it("ALY-268.13: the session-hash lookup names tenant, user, credential and the hash, is open-only, ordered and bounded", () => {
    const text = (sql.get("findOpenRunBySession") ?? []).join(" ");
    for (const re of [/tenant_id = /, /user_id = /, /hook_credential_id = /, /client_session_hash = /, /ended_at IS NULL/, /ORDER BY last_event_at DESC, id DESC LIMIT 1/]) {
      expect(text).toMatch(re);
    }
  });

  it("the sweeper selection and the expiry statements use the database clock", () => {
    for (const name of ["listExpiredPending", "listUnackedAnswered", "nullStaleTexts", "findForWait"]) {
      expect((sql.get(name) ?? []).join(" ")).toMatch(/\$\{DB_NOW\}|DB_NOW/);
    }
    // the transition's expiry guards are database-clock fragments
    expect(readFileSync(REPOSITORY, "utf8")).toMatch(/pastExpiryGuard = args\.requirePastExpiry \? Prisma\.sql`AND expires_at <= \$\{DB_NOW\}`/);
  });

  it.each([
    ["sweeper", join(LIVE, "requests", "requests.sweeper.ts")],
    ["service", join(LIVE, "requests", "requests.service.ts")],
    ["repository", REPOSITORY],
  ])("the %s reads no JavaScript wall clock", (_n, file) => {
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(code).not.toMatch(/Date\.now\s*\(|new Date\s*\(\s*\)/);
  });

  it("the sweeper deletes nothing of Live requests (retention is the security-definer function); its one delete is the push retention (ALY-274.4)", () => {
    const code = readFileSync(join(LIVE, "requests", "requests.sweeper.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
      .replace(/\bpush\.deleteStale\(/g, "");
    expect(code).not.toMatch(/DELETE\s+FROM|retentionDelete|\.delete\w*\(/i);
  });

  it("the 24 h backstops are bounded and use the partial index predicate", () => {
    const repo = readFileSync(REPOSITORY, "utf8");
    const migration = readFileSync(join(__dirname, "../../../../db/migrations/202610301200_live_requests/00_schema.sql"), "utf8");
    // the repository predicate and the index predicate are the same expression
    expect(repo).toContain(`(phrase IS NOT NULL OR questions IS NOT NULL OR jsonb_exists(decision, 'message') OR decision::text LIKE '%"other"%')`);
    expect(migration).toContain(`WHERE "phrase" IS NOT NULL OR "questions" IS NOT NULL OR jsonb_exists("decision", 'message') OR "decision"::text LIKE '%"other"%';`);
    for (const name of ["nullStaleTexts", "stripStaleDecisionTexts"]) {
      const text = (sql.get(name) ?? []).join(" ");
      expect(text).toMatch(/LIMIT/);
      expect(text).toMatch(/LIVE_STALE_TEXT_BATCH/);
      expect(text).toMatch(/ORDER BY created_at ASC/);
    }
    expect((sql.get("stripStaleDecisionTexts") ?? []).join(" ")).toMatch(/LIVE_STALE_TEXT_PREDICATE/);
    expect(repo).toMatch(/LIVE_STALE_TEXT_BATCH = 500/);
  });

  it("the purge inventory lists every text column and jsonb text key, and each one has a purge statement", () => {
    expect([...LIVE_TEXT_COLUMNS, ...LIVE_DECISION_TEXT_KEYS.map((k) => `decision.${k}`)]).toEqual([
      "phrase",
      "questions",
      "decision.message",
      "decision.answers[].other",
    ]);
    const repo = readFileSync(REPOSITORY, "utf8");
    // columns: nulled by the transition (leaving pending), the 24 h backstop and the Detailed-Live-off sweep
    for (const name of ["transition", "nullStaleTexts", "nullPendingTexts"]) expect((sql.get(name) ?? []).join(" ")).toMatch(/phrase/);
    // decision keys: stripped by one shared expression used by the delivered/undelivered transition and the 24 h backstop
    expect(repo).toMatch(/'message'/);
    expect(repo).toMatch(/a - 'other'/);
    expect((sql.get("transition") ?? []).join(" ")).toMatch(/stripDecisionText/);
    expect((sql.get("transition") ?? []).join(" ")).toMatch(/'delivered', 'undelivered'/);
    expect((sql.get("stripStaleDecisionTexts") ?? []).join(" ")).toMatch(/stripDecisionText/);
    expect((sql.get("stripStaleDecisionTexts") ?? []).join(" ")).toMatch(/DB_NOW/);
  });
  describe("ALY-289.1 (AC-19, AC-21): options and auth_time", () => {
    const UPDATE_OPTIONS = /\bUPDATE\s+live_requests\b[\s\S]*\boptions(_partial)?\s*=/i;
    const all = [...sql.values()].flat();

    it("scans UPDATE live_requests statements (not vacuous) and a negative row would be caught", () => {
      const updates = all.filter((s) => /\bUPDATE\s+live_requests\b/i.test(s));
      expect(updates.length).toBeGreaterThanOrEqual(3);
      expect(UPDATE_OPTIONS.test("UPDATE live_requests SET options = '[]'::jsonb WHERE id = ?")).toBe(true);
      expect(UPDATE_OPTIONS.test("UPDATE live_requests SET options_partial = true WHERE id = ?")).toBe(true);
    });

    it("no repository path updates options or options_partial after the insert", () => {
      for (const statement of all.filter((s) => /\bUPDATE\s+live_requests\b/i.test(s))) expect(statement).not.toMatch(UPDATE_OPTIONS);
    });

    it("ALY-289.2 AC-03: UPDATE statements are extracted from the live repository and user-settings.repository.ts, and none sets options", () => {
      const settings = readFileSync(join(LIVE, "..", "user-settings", "infrastructure", "user-settings.repository.ts"), "utf8");
      const settingsSql = [...sqlByMethod(settings).values()].flat().filter((s) => /\bUPDATE\s+live_requests\b/i.test(s));
      expect(settingsSql.length).toBeGreaterThanOrEqual(2);
      for (const statement of settingsSql) expect(statement).not.toMatch(UPDATE_OPTIONS);
      // negative row: a statement that did set options in this file would be caught
      expect(UPDATE_OPTIONS.test(`${settingsSql[0]} UPDATE live_requests SET options = '[]'::jsonb`)).toBe(true);
    });

    it("options are inserted once, with the request, and returned by COLUMNS", () => {
      expect((sql.get("createRequest") ?? []).join(" ")).toMatch(/INSERT INTO live_requests[\s\S]*options, options_partial/);
      expect((sql.get("<module>") ?? []).join(" ")).toMatch(/options, options_partial/);
    });

    it("auth_time is written by appendAudit only and never selected by the audit reads", () => {
      expect((sql.get("appendAudit") ?? []).join(" ")).toMatch(/option_id, option_scope, auth_time/);
      for (const name of ["listAudit", "listAuditForRequests"]) {
        const text = (sql.get(name) ?? []).join(" ");
        expect(text.length).toBeGreaterThan(0);
        expect(text).not.toMatch(/auth_time/);
      }
    });

    it("options stay out of the text inventory and the stale predicate", () => {
      expect([...LIVE_TEXT_COLUMNS]).not.toContain("options");
      expect(LIVE_STALE_TEXT_PREDICATE.sql).not.toMatch(/options/);
      for (const name of ["nullStaleTexts", "nullPendingTexts", "stripStaleDecisionTexts"]) {
        expect((sql.get(name) ?? []).join(" ")).not.toMatch(/\boptions\b/);
      }
    });
  });
});
