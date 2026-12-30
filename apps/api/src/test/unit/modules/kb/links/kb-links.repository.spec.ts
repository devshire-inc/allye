import { extractLinks } from "../../../../../modules/kb/content-guard/link-extract.js";
import { KbLinksRepository, SNIPPET_CHARS, specMentionPattern } from "../../../../../modules/kb/links/kb-links.repository.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";

const flat = (sql: any) => String(sql.text ?? sql.sql).replace(/\s+/g, " ").trim();
const principal: KbPrincipal = {
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:select", "projects:select"]),
  active: true,
};
const READ_RULES = ["tenant", "space-not-deleted", "personal", "owner", "not-orphaned", "company", "project-live", "team-live", "member"];
const hitRow = { id: "src-1", short_id: "Zq4Rt8Wn2c", title: "T", updated_at: new Date(), space_kind: "company", project_key: null, snippet: null };

/**
 * The snippet statement re-checks the read of the source page in SQL (ALY-54): under READ
 * COMMITTED a page trashed, moved or made unreadable between the two statements gives no text.
 */
function expectReadFilteredSnippetStatement(q: { values: unknown[] }) {
  const sql = flat(q);
  expect(sql).toContain("FROM kb_pages c JOIN kb_spaces s ON s.id = c.space_id AND s.tenant_id = c.tenant_id");
  expect(sql).toContain("LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id");
  expect(sql).toContain("LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id");
  expect(sql).toContain("c.tenant_id = $");
  expect(sql).toContain("c.id = ANY($");
  expect(sql).toContain("c.deleted_at IS NULL");
  for (const rule of READ_RULES) expect(sql).toContain(`-- rule:${rule}`);
  expect(q.values).toEqual(expect.arrayContaining(["t1", "u1", ["team-1"], ["src-1"]]));
}

describe("KbLinksRepository SQL contract (AC-28, AC-29, AC-53, D-17)", () => {
  let prisma: {
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
    spec: { findMany: jest.Mock; findFirst: jest.Mock };
  };
  /** The transaction client: distinct from `prisma`, so every list statement is pinned to the read-budget transaction. */
  let tx: { $queryRaw: jest.Mock; $executeRaw: jest.Mock };
  let repo: KbLinksRepository;
  beforeEach(() => {
    prisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn(),
      spec: { findMany: jest.fn().mockResolvedValue([{ id: "s1" }]), findFirst: jest.fn().mockResolvedValue({ id: "s1" }) },
    };
    tx = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(0) };
    prisma.$transaction.mockImplementation(async (fn: (client: unknown) => unknown) => fn(tx));
    repo = new KbLinksRepository(prisma as never);
  });

  it("resolves short ids to LIVE pages of spaces the principal can read, tenant scoped, in one statement", async () => {
    await repo.resolvePageIds(principal, ["k7Xp3mQ9ab", "Zq4Rt8Wn2c"]);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const q = prisma.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("pg.tenant_id = $1 AND pg.short_id = ANY(");
    expect(sql).toContain("pg.deleted_at IS NULL");
    // the readable-space predicate (same rules as canRead), every rule clause present
    for (const rule of READ_RULES) {
      expect(sql).toContain(`-- rule:${rule}`);
    }
    expect(q.values).toEqual(expect.arrayContaining(["t1", ["k7Xp3mQ9ab", "Zq4Rt8Wn2c"], "u1", ["team-1"]]));
    prisma.$queryRaw.mockClear();
    await repo.resolvePageIds(principal, []);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("resolves spec keys among the specs the principal can read (live spec, live project and team, own team or manage)", async () => {
    await repo.resolveSpecIds(principal, ["ALY-42"]);
    expect(prisma.spec.findMany).toHaveBeenCalledWith({
      where: {
        tenant_id: "t1",
        key: { in: ["ALY-42"] },
        deleted_at: null,
        project: { tenant_id: "t1", deleted_at: null, team: { deleted_at: null }, team_id: { in: ["team-1"] } },
      },
      select: { id: true },
    });
    await repo.resolveSpecIds({ ...principal, permissions: new Set(["projects:manage"]) }, ["ALY-42"]);
    expect(prisma.spec.findMany.mock.calls[1][0].where.project).toEqual({ tenant_id: "t1", deleted_at: null, team: { deleted_at: null } });
    prisma.spec.findMany.mockClear();
    await repo.resolveSpecIds(principal, []);
    expect(prisma.spec.findMany).not.toHaveBeenCalled();
  });

  it("only reads the specs table (no write method is ever called)", async () => {
    await repo.findReadableSpec(principal, { key: "ALY-42" });
    await repo.findReadableSpec(principal, { id: "5e5e5e5e-0000-4000-8000-0000000005e5" });
    expect(prisma.spec.findFirst).toHaveBeenCalledTimes(2);
    expect(Object.keys(prisma.spec).sort()).toEqual(["findFirst", "findMany"]);
  });

  it("findReadableSpec returns the key with the id (the route also accepts the UUID)", async () => {
    await repo.findReadableSpec(principal, { id: "5e5e5e5e-0000-4000-8000-0000000005e5" });
    expect(prisma.spec.findFirst.mock.calls[0][0].select).toEqual({ id: true, key: true });
  });

  it("backlinks filter BOTH ends in SQL (source space and target space), live pages, tenant scoped, then page with LIMIT", async () => {
    tx.$queryRaw.mockResolvedValueOnce([hitRow]);
    tx.$queryRaw.mockResolvedValueOnce([{ id: "src-1", snippet: "around the link" }]);
    const rows = await repo.listBacklinks(principal, { targetPageId: "tp", targetShortId: "k7Xp3mQ9ab", after: null, limit: 26 });
    expect(rows[0]).toMatchObject({ id: "src-1", snippet: "around the link" });
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("l.tenant_id = $1 AND l.target_page_id = $");
    expect(sql).toContain("src.deleted_at IS NULL");
    // readable predicate appears twice: the source's space and (EXISTS) the target's space
    expect(sql.match(/-- rule:owner/g)).toHaveLength(2);
    expect(sql).toContain("AND EXISTS ( SELECT 1 FROM kb_pages tpg");
    expect(sql).toContain("tpg.deleted_at IS NULL");
    expect(sql).toContain("ORDER BY src.updated_at DESC, src.id DESC LIMIT $");
    expect(q.values).toEqual(expect.arrayContaining(["t1", "tp", 26]));
  });

  it("the sort candidates never touch content_md; the snippet statement is limited to the ids of the page, linear and bounded", async () => {
    tx.$queryRaw.mockResolvedValueOnce([hitRow]);
    tx.$queryRaw.mockResolvedValueOnce([]);
    await repo.listBacklinks(principal, { targetPageId: "tp", targetShortId: "k7Xp3mQ9ab", after: null, limit: 11 });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(flat(tx.$queryRaw.mock.calls[0][0])).not.toContain("content_md");
    const q = tx.$queryRaw.mock.calls[1][0];
    const sql = flat(q);
    expect(sql).toContain("c.tenant_id = $");
    expect(sql).toContain("c.id = ANY($");
    expect(sql).toContain("substr(c.content_md, GREATEST(strpos(c.content_md, $");
    // node-postgres/Prisma bind JS numbers as bigint: substr(text, bigint, bigint) does not exist,
    // so every numeric parameter of the string functions is cast to int in the statement itself
    expect(sql).toMatch(/strpos\(c\.content_md, \$\d+::text\) - \$\d+::int, 1\), \$\d+::int\)/);
    expect(sql).toContain("'[[:space:]]+'");
    expect(sql).not.toMatch(/ILIKE|LIKE|~\*|similar to/i);
    expect(q.values).toEqual(expect.arrayContaining(["kb-page:k7Xp3mQ9ab", SNIPPET_CHARS, ["src-1"], "t1"]));
    expect(SNIPPET_CHARS).toBe(160);
  });

  it("backlinks: the snippet statement re-checks the source in SQL (live page of a readable space, ALY-54)", async () => {
    tx.$queryRaw.mockResolvedValueOnce([hitRow]);
    tx.$queryRaw.mockResolvedValueOnce([]);
    await repo.listBacklinks(principal, { targetPageId: "tp", targetShortId: "k7Xp3mQ9ab", after: null, limit: 11 });
    expectReadFilteredSnippetStatement(tx.$queryRaw.mock.calls[1][0]);
  });

  it("no hit means no snippet statement", async () => {
    await repo.listBacklinks(principal, { targetPageId: "tp", targetShortId: "k7Xp3mQ9ab", after: null, limit: 11 });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("both reads run under a database statement timeout inside one short transaction", async () => {
    await repo.listBacklinks(principal, { targetPageId: "tp", targetShortId: "k7Xp3mQ9ab", after: null, limit: 11 });
    await repo.listSpecPages(principal, { specId: "sp1", specKey: "ALY-42", after: null, limit: 11 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.$transaction.mock.calls[0][1]).toEqual({ timeout: expect.any(Number) });
    const set = tx.$executeRaw.mock.calls[0][0];
    expect(flat(set)).toContain("set_config('statement_timeout'");
    expect(set.values).toEqual(["5000"]);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("the keyset cursor compares (updated_at, id) after the filter, with bound values", async () => {
    await repo.listBacklinks(principal, {
      targetPageId: "tp",
      targetShortId: "k7Xp3mQ9ab",
      after: { updatedAt: "2026-10-11T10:00:00.000Z", id: "id-9" },
      limit: 11,
    });
    const q = tx.$queryRaw.mock.calls[0][0];
    expect(flat(q)).toContain("(src.updated_at, src.id) < ($");
    expect(q.values).toEqual(expect.arrayContaining(["2026-10-11T10:00:00.000Z", "id-9"]));
  });

  it("spec pages: links by spec id, live source in a readable space, same order and cursor, no content column", async () => {
    await repo.listSpecPages(principal, { specId: "sp1", specKey: "ALY-42", after: null, limit: 21 });
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("l.tenant_id = $1 AND l.target_spec_id = $");
    expect(sql).toContain("src.deleted_at IS NULL");
    expect(sql).toContain("-- rule:owner");
    expect(sql).toContain("ORDER BY src.updated_at DESC, src.id DESC LIMIT $");
    expect(sql).not.toContain("content_md");
  });

  it("spec pages filter BOTH ends in SQL (ALY-54 AC-08): the source's space and the spec (live spec, project and team, own team or manage)", async () => {
    await repo.listSpecPages(principal, { specId: "sp1", specKey: "ALY-42", after: null, limit: 21 });
    const q = tx.$queryRaw.mock.calls[0][0];
    const sql = flat(q);
    expect(sql).toContain("-- rule:owner");
    expect(sql).toContain("FROM specs sp JOIN projects sprj ON sprj.id = sp.project_id AND sprj.tenant_id = sp.tenant_id");
    expect(sql).toContain("JOIN teams stm ON stm.id = sprj.team_id AND stm.tenant_id = sprj.tenant_id");
    expect(sql).toContain("sp.tenant_id = l.tenant_id AND sp.id = l.target_spec_id AND sp.deleted_at IS NULL");
    expect(sql).toContain("sprj.deleted_at IS NULL AND stm.deleted_at IS NULL");
    // the spec end is filtered before the keyset page is cut
    expect(sql.indexOf("FROM specs sp")).toBeLessThan(sql.indexOf("ORDER BY"));
    // bound values of the spec arm: projects:select reads (true), no manage (false), the caller's teams
    const param = (re: RegExp, s: string, values: unknown[]) => {
      const m = s.match(re);
      expect(m).not.toBeNull();
      return m!.slice(1).map((n) => values[Number(n) - 1]);
    };
    expect(param(/\(\$(\d+)::boolean AND EXISTS \( SELECT 1 FROM specs sp/, sql, q.values)).toEqual([true]);
    expect(param(/\(\$(\d+)::boolean OR sprj\.team_id = ANY\(\$(\d+)::text\[\]\)\)/, sql, q.values)).toEqual([false, ["team-1"]]);

    // a caller without any projects read never sees a spec row (the spec arm is bound to false)
    tx.$queryRaw.mockClear();
    const noProjects: KbPrincipal = { ...principal, permissions: new Set(["documentation_items:select"]) };
    await repo.listSpecPages(noProjects, { specId: "sp1", specKey: "ALY-42", after: null, limit: 21 });
    const q2 = tx.$queryRaw.mock.calls[0][0];
    expect(param(/\(\$(\d+)::boolean AND EXISTS \( SELECT 1 FROM specs sp/, flat(q2), q2.values)).toEqual([false]);
  });

  it("spec pages: the snippet statement reads only the ids of the page, in the transaction, around the first @KEY mention, linear and bounded", async () => {
    tx.$queryRaw.mockResolvedValueOnce([hitRow]);
    tx.$queryRaw.mockResolvedValueOnce([{ id: "src-1", snippet: "decided in @ALY-42 last week" }]);
    const rows = await repo.listSpecPages(principal, { specId: "sp1", specKey: "ALY-42", after: null, limit: 11 });
    expect(rows[0]).toMatchObject({ id: "src-1", snippet: "decided in @ALY-42 last week" });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const q = tx.$queryRaw.mock.calls[1][0];
    const sql = flat(q);
    expect(sql).toContain("substring(c.content_md from $");
    // every numeric parameter of the string functions is cast to int (Prisma binds JS numbers as bigint)
    expect(sql).toMatch(/substr\(c\.content_md, GREATEST\(.*- \$\d+::int, 1\), \$\d+::int\)/);
    expect(sql).toContain("'[[:space:]]+'");
    expect(sql).not.toMatch(/ILIKE|LIKE|~\*|similar to|regexp_instr/i);
    expect(q.values).toEqual(expect.arrayContaining([specMentionPattern("ALY-42"), "@ALY-42".length, SNIPPET_CHARS, ["src-1"], "t1"]));
  });

  it("spec pages: the snippet statement re-checks the source in SQL (live page of a readable space, ALY-54)", async () => {
    tx.$queryRaw.mockResolvedValueOnce([hitRow]);
    tx.$queryRaw.mockResolvedValueOnce([]);
    await repo.listSpecPages(principal, { specId: "sp1", specKey: "ALY-42", after: null, limit: 11 });
    expectReadFilteredSnippetStatement(tx.$queryRaw.mock.calls[1][0]);
  });

  it("spec pages: the pattern ends the match on the FIRST accepted mention, so @ALY-4 is never found inside @ALY-42, a task key or a URL", () => {
    // Postgres AREs match newlines with `.` by default: the `s` flag gives JS the same semantics
    const re = new RegExp(specMentionPattern("ALY-4"), "s");
    const start = (text: string) => {
      const m = re.exec(text);
      return m === null ? -1 : m[0].length - "@ALY-4".length;
    };
    expect(start("@ALY-4 first")).toBe(0);
    expect(start("see\n@ALY-4.")).toBe(4);
    const later = "@ALY-42 then @ALY-4-x and @ALY-4.3 and x@ALY-4 and https://h/@ALY-4 and (@ALY-4) and @ALY-4 again";
    expect(start(later)).toBe(later.indexOf("(@ALY-4)") + 1);
    expect(start("only @ALY-42 and @ALY-45")).toBe(-1);
    // the outer group is lazy (`??`): a mention at the very start wins over a later one
    expect(start("@ALY-4 then (@ALY-4)")).toBe(0);
    // a key is matched literally
    expect(specMentionPattern("A.B-1")).toContain("@A\\.B-1");
    // cost: no lookbehind (a lookaround reachable at every position defeats PostgreSQL's DFA
    // cache); the single lookahead follows the literal key, and the expression is anchored and non-greedy
    const pattern = specMentionPattern("ALY-4");
    expect(pattern).not.toContain("(?<");
    expect(pattern.match(/\(\?[=!]/g)).toHaveLength(1);
    expect(pattern.indexOf("(?!")).toBe(pattern.indexOf("@ALY-4") + "@ALY-4".length);
    expect(pattern.startsWith("^(?:.*?")).toBe(true);
    // the consumed boundary sits in a LAZY optional group: greedy `?` would make PostgreSQL prefer the longest match (the last mention)
    expect(pattern).toMatch(/^\^\(\?:\.\*\?\[\^[^\]]+\]\)\?\?@/);
  });

  it("spec pages: the SQL pattern agrees with link-extract's mention grammar, except the documented Markdown differences", () => {
    const key = "ALY-4";
    const re = new RegExp(specMentionPattern(key), "s");
    const corpus: Array<{ md: string; extract: boolean; sql: boolean; difference?: string }> = [
      { md: "@ALY-4 opens the page", extract: true, sql: true },
      { md: "a line\n@ALY-4 starts the next one", extract: true, sql: true },
      { md: "see (@ALY-4) here", extract: true, sql: true },
      { md: "end of a sentence @ALY-4.", extract: true, sql: true },
      { md: "emphasis _@ALY-4_ here", extract: true, sql: true },
      { md: "strong **@ALY-4** here", extract: true, sql: true },
      { md: "only @ALY-42 here", extract: false, sql: false },
      { md: "a task @ALY-4.3 here", extract: false, sql: false },
      { md: "a suffix @ALY-4-x here", extract: false, sql: false },
      { md: "a word @ALY-4x here", extract: false, sql: false },
      { md: "a URL https://x.example/@ALY-4 here", extract: false, sql: false },
      { md: "a query ?ref=@ALY-4 here", extract: false, sql: false },
      { md: "mail@ALY-4 here", extract: false, sql: false },
      { md: "a double @@ALY-4 here", extract: false, sql: false },
      // Markdown is not parsed by the SQL search: the first textual occurrence wins
      { md: "code `@ALY-4` here", extract: false, sql: true, difference: "code span" },
      { md: "```\n@ALY-4\n```\n", extract: false, sql: true, difference: "code fence" },
      // `_` is accepted around the key so `_@ALY-4_` (emphasis) matches; an intraword `_` is a harmless false positive
      { md: "snake x_@ALY-4 here", extract: false, sql: true, difference: "underscore before" },
      { md: "snake @ALY-4_x here", extract: false, sql: true, difference: "underscore after" },
    ];
    for (const c of corpus) {
      const got = { md: c.md, extract: extractLinks(c.md).specKeys.includes(key), sql: re.test(c.md) };
      expect(got).toEqual({ md: c.md, extract: c.extract, sql: c.sql });
      if (c.difference === undefined) expect(got.sql).toBe(got.extract);
    }
  });

  it("spec pages: no hit means no snippet statement", async () => {
    await repo.listSpecPages(principal, { specId: "sp1", specKey: "ALY-42", after: null, limit: 11 });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("writes: delete the readable rows no longer wanted, insert missing ones with the targets locked FOR KEY SHARE", async () => {
    await repo.replaceLinks(prisma as never, { tenantId: "t1", sourcePageId: "sp", pageIds: ["a"], specIds: ["b"], author: principal });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
    expect(flat(prisma.$executeRaw.mock.calls[1][0])).toContain("FOR KEY SHARE ) tp ON CONFLICT DO NOTHING");
  });

  it("an author without any projects read permission can never remove a spec row (the spec arm is bound to false)", async () => {
    const noProjects: KbPrincipal = { ...principal, permissions: new Set(["documentation_items:select"]) };
    await repo.replaceLinks(prisma as never, { tenantId: "t1", sourcePageId: "sp", pageIds: [], specIds: [], author: noProjects });
    const q = prisma.$executeRaw.mock.calls[0][0];
    expect(q.values).toEqual(expect.arrayContaining([false]));
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
