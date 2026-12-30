/**
 * Raw-SQL predicate census (ALY-95 AC-10, D-01). Static TypeScript-AST scan (no DB; precedent
 * agent-runs-repository-scope.spec.ts) of the non-test source under `src/`.
 *
 * SQL literal: a template tagged `Prisma.sql` / `<alias>.sql` / `sql` / `$queryRaw` / `$queryRawUnsafe` /
 * `$executeRaw`, the call form `Prisma.sql(["..."], v)`, or the string argument of `$queryRawUnsafe` / `Prisma.raw`.
 * SQL comments (`-- ...`, block comments) are stripped before any test, TS comments are never literals.
 *
 * Keyword literal: SQL text containing a similarity or full-text operator: `<=>`, `<->`, `<#>`, `to_tsvector`,
 * `tsquery` (so `websearch_to_tsquery` counts), `@@`, `ts_rank` (so `ts_rank_cd` counts) or `search_vector`.
 *
 * Site: the enclosing function (method, function declaration, named arrow, or module-level constant) holding
 * keyword literals, keyed `file:function`. A site passes only when EVERY keyword literal of it has, in the SAME
 * literal, a `tenant_id` predicate in its WHERE / JOIN ON part (`tenant_id = ...`, `tenant_id IN ...`), or splices
 * `buildVisibilityFragment(..., tenantId, ...)`. A `user_id` / `team_id` predicate alone is NOT enough, a column in a
 * SELECT list is not a predicate, and a sibling literal does not count. A site that does not pass must be on
 * EXEMPTIONS with a reason of at least 20 characters saying where the real predicate lives.
 *
 * Fails on: unlisted site, stale exemption (no such site), unneeded exemption (the site passes by itself),
 * short reason, duplicated key, and any `$queryRawUnsafe` / `$executeRawUnsafe` whose first argument is not a plain
 * string literal.
 *
 * Known limit (by design): the test is per literal text, not per executed statement; an exemption reason is a
 * reviewed claim about the caller, the census cannot prove callers.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.resolve(__dirname, "../../../");
const REPO_ROOT = path.resolve(SRC, "..");

export interface SourceInput {
  /** repo-relative path with forward slashes, e.g. `src/modules/x/y.ts` */
  rel: string;
  text: string;
}

export interface Exemption {
  /** `<repo-relative file>:<function>` */
  key: string;
  reason: string;
}

export interface Site {
  key: string;
  operators: string[];
  /** Every keyword literal of the site carries its own tenant predicate. */
  hasPredicate: boolean;
}

export interface Scan {
  sites: Site[];
  /** `file:function` of every Unsafe raw call whose first argument is not a plain string literal. */
  dynamicUnsafe: string[];
}

const OPERATOR = /<=>|<->|<#>|to_tsvector|tsquery|@@|ts_rank|search_vector/gi;
const MIN_REASON = 20;

const SS = "src/modules/";
const EMB = `${SS}embeddings/infrastructure/embeddings.repository.ts`;
const KBS = `${SS}kb/search/infrastructure/kb-search.repository.ts`;

/** Exemptions: reviewed sites whose own literal has no tenant_id predicate. Reasons say where the predicate lives. */
export const EXEMPTIONS: readonly Exemption[] = [
  {
    key: `${KBS}:aclWhere`,
    reason:
      "the query guard literal (`g.query @@ ''::tsvector`) is a conjunct spliced into the WHERE this function returns, whose first condition is `WHERE c.tenant_id = ${tenantId}`; the guard reads only the one-row q relation",
  },
  {
    key: `${KBS}:FTS_MATCH`,
    reason:
      "SQL fragment (`AND c.tsv @@ q.query`) with no WHERE of its own; it is passed as the match slot of the where() built by aclWhere(params.tenantId, acl), which starts with c.tenant_id",
  },
  {
    key: `${KBS}:hybridStatement`,
    reason:
      "the full-text leg (ts_rank_cd) takes its WHERE from the `where` parameter, which run() builds with aclWhere(params.tenantId, acl) (c.tenant_id first); the outer select also joins kb_chunks on c.tenant_id = params.tenantId",
  },
  {
    key: `${KBS}:qCte`,
    reason:
      "SQL fragment only (the one-row `q` CTE holding websearch_to_tsquery of ONE bound text); it reads no table. Every statement that splices it filters chunks through aclWhere, which starts with c.tenant_id",
  },
  {
    key: `${KBS}:run`,
    reason:
      "two literals: the numnode(websearch_to_tsquery(...)) preflight reads no table, and the full-text statement takes its WHERE from where(FTS_MATCH) = aclWhere(params.tenantId, acl), which starts with c.tenant_id (the hybrid form goes through hybridStatement with the same where)",
  },
  {
    key: `${SS}kb/search/vector-search.ts:cosineDistance`,
    reason:
      "SQL fragment only (the `<=>` expression), no WHERE of its own; it is spliced into the vector leg of hybridStatement under where(vectorMatch) = aclWhere, which carries c.tenant_id and the read policy",
  },
];

function scriptKind(rel: string): ts.ScriptKind {
  return rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function isSqlTag(tag: string): boolean {
  return /(?:^|\.)sql$/.test(tag) || /(?:^|\.)\$(?:query|execute)Raw(?:Unsafe)?$/.test(tag);
}

/** Nearest named function-like ancestor: method, function declaration, named arrow, or module-level constant. */
function enclosingName(node: ts.Node, file: ts.SourceFile): string {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if ((ts.isMethodDeclaration(cur) || ts.isFunctionDeclaration(cur)) && cur.name) return cur.name.getText(file);
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      // A local `const rows = await q(...)` is not a function.
      const init = cur.initializer;
      const isFunction = init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
      const moduleLevel = ts.isVariableStatement(cur.parent.parent) && ts.isSourceFile(cur.parent.parent.parent);
      if (isFunction || moduleLevel) return cur.name.text;
    }
    if (ts.isConstructorDeclaration(cur)) return "constructor";
  }
  return "<module>";
}

/** Static text of a template (head and spans) and the text of its substitutions. */
function templateParts(node: ts.TemplateLiteral, file: ts.SourceFile): { text: string; substitutions: string[] } {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return { text: node.text, substitutions: [] };
  return {
    text: node.head.text + node.templateSpans.map((s) => s.literal.text).join(" "),
    substitutions: node.templateSpans.map((s) => s.expression.getText(file)),
  };
}

export function stripSqlComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function splicesVisibilityHelper(substitutions: string[]): boolean {
  return substitutions.some((s) => /\bbuildVisibilityFragment\s*\(/.test(s) && /tenant/i.test(s));
}

/** tenant_id compared in the WHERE / JOIN ON part of this very literal. */
export function hasTenantPredicate(sql: string): boolean {
  const start = sql.search(/\b(?:WHERE|ON)\b/i);
  if (start < 0) return false;
  const region = sql.slice(start);
  return /\btenant_id\s*(?:=|<>|!=|\bIN\b)/i.test(region) || /(?:=|\bIN\b)\s*\(?\s*[\w.]*\btenant_id\b/i.test(region);
}

interface Lit {
  node: ts.Node;
  text: string;
  substitutions: string[];
}

export function scanSources(sources: SourceInput[]): Scan {
  const byKey = new Map<string, Site>();
  const dynamicUnsafe: string[] = [];
  for (const src of sources) {
    const file = ts.createSourceFile(src.rel, src.text, ts.ScriptTarget.Latest, true, scriptKind(src.rel));
    const literals: Lit[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isTaggedTemplateExpression(node) && isSqlTag(node.tag.getText(file))) {
        literals.push({ node, ...templateParts(node.template, file) });
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(file);
        const arg = node.arguments[0];
        if (/(?:^|\.)\$(?:query|execute)RawUnsafe$/.test(callee)) {
          if (arg && ts.isStringLiteralLike(arg)) literals.push({ node: arg, text: arg.text, substitutions: [] });
          else dynamicUnsafe.push(`${src.rel}:${enclosingName(node, file)}`);
        } else if (callee === "Prisma.raw") {
          if (arg && ts.isStringLiteralLike(arg)) literals.push({ node: arg, text: arg.text, substitutions: [] });
          else if (arg && ts.isTemplateExpression(arg)) literals.push({ node: arg, ...templateParts(arg, file) });
        } else if (/(?:^|\.)sql$/.test(callee) && arg && ts.isArrayLiteralExpression(arg)) {
          // Prisma.sql(["a ", " b"], v): the strings are the static text.
          const text = arg.elements.filter(ts.isStringLiteralLike).map((e) => e.text).join(" ");
          literals.push({ node, text, substitutions: node.arguments.slice(1).map((a) => a.getText(file)) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);

    const perFunction = new Map<string, Array<Lit & { ops: string[] }>>();
    for (const lit of literals) {
      const text = stripSqlComments(lit.text);
      const ops = [...new Set((text.match(OPERATOR) ?? []).map((o) => o.toLowerCase()))];
      if (ops.length === 0) continue;
      const name = enclosingName(lit.node, file);
      perFunction.set(name, [...(perFunction.get(name) ?? []), { ...lit, text, ops }]);
    }
    for (const [name, lits] of perFunction) {
      const hasPredicate = lits.every((l) => hasTenantPredicate(l.text) || splicesVisibilityHelper(l.substitutions));
      const operators = [...new Set(lits.flatMap((l) => l.ops))].sort();
      byKey.set(`${src.rel}:${name}`, { key: `${src.rel}:${name}`, operators, hasPredicate });
    }
  }
  return { sites: [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key)), dynamicUnsafe: dynamicUnsafe.sort() };
}

export function collectSites(sources: SourceInput[]): Site[] {
  return scanSources(sources).sites;
}

export function auditSources(sources: SourceInput[], exemptions: readonly Exemption[]): string[] {
  const problems: string[] = [];
  const scan = scanSources(sources);
  const bySite = new Map(scan.sites.map((s) => [s.key, s]));
  const exemptKeys = new Set<string>();
  for (const e of exemptions) {
    if (exemptKeys.has(e.key)) problems.push(`duplicate exemption ${e.key}`);
    exemptKeys.add(e.key);
    if (e.reason.trim().length < MIN_REASON) problems.push(`exemption ${e.key} has no real reason (needs >= ${MIN_REASON} chars)`);
    const site = bySite.get(e.key);
    if (!site) problems.push(`stale exemption ${e.key}: no such site`);
    else if (site.hasPredicate) problems.push(`unneeded exemption ${e.key}: the site already carries a tenant_id predicate`);
  }
  for (const s of scan.sites) {
    if (!s.hasPredicate && !exemptKeys.has(s.key)) {
      problems.push(`unlisted site ${s.key} (${s.operators.join(", ")}) has no tenant_id predicate in its own literal and no exemption`);
    }
  }
  for (const key of scan.dynamicUnsafe) problems.push(`dynamic Unsafe raw call at ${key}: the first argument is not a string literal`);
  return problems;
}

function listSource(): SourceInput[] {
  const out: SourceInput[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || full === path.join(SRC, "test")) continue;
        walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.(?:d|spec|test)\.ts$/.test(entry.name)) {
        out.push({ rel: path.relative(REPO_ROOT, full).split(path.sep).join("/"), text: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(SRC);
  return out;
}

describe("raw SQL predicate census (AC-10)", () => {
  const sources = listSource();
  const sites = collectSites(sources);

  it("finds the known repositories (guards the scan itself)", () => {
    const files = new Set(sites.map((s) => s.key.split(":")[0]));
    for (const f of [
      "src/modules/embeddings/infrastructure/embeddings.repository.ts",
      "src/modules/api-catalog/infrastructure/api-catalog.repository.ts",
      "src/modules/kb/search/infrastructure/kb-search.repository.ts",
      "src/modules/kb/search/vector-search.ts",
    ]) {
      expect(files).toContain(f);
    }
    const keys = sites.map((s) => s.key);
    for (const fn of ["searchSimilarMemories", "searchSimilarInTeam", "searchMemoriesLight", "searchMemoriesFts"]) {
      expect(keys).toContain(`src/modules/embeddings/infrastructure/embeddings.repository.ts:${fn}`);
    }
  });

  it("classifies the memory sites by their actual predicates", () => {
    const get = (fn: string) => sites.find((s) => s.key.endsWith(`embeddings.repository.ts:${fn}`));
    expect(get("searchMemoriesLight")?.hasPredicate).toBe(true);
    expect(get("searchMemoriesFts")?.hasPredicate).toBe(true);
  });

  it("every similarity or full-text statement carries a predicate or a reasoned exemption", () => {
    expect(auditSources(sources, EXEMPTIONS)).toEqual([]);
  });

  describe("red fixtures", () => {
    const rel = "src/modules/x/x.repository.ts";
    const bad = `
      class R {
        async leak(v: string) { return this.prisma.$queryRaw(Prisma.sql\`SELECT id FROM memories WHERE 1 - (embedding <=> \${v}) > 0.5\`); }
        async ok(t: string, v: string) { return this.prisma.$queryRaw(Prisma.sql\`SELECT id FROM memories WHERE tenant_id = \${t} AND embedding <=> \${v} < 1\`); }
        async fts(q: string) { return this.prisma.$queryRawUnsafe("SELECT id FROM t WHERE to_tsvector('simple', body) @@ plainto_tsquery('simple', $1)", q); }
        async plain() { return this.prisma.$queryRaw\`SELECT 1\`; }
        // a comment about <=> and tsquery never counts
      }`;
    const sourcesOf = (text: string): SourceInput[] => [{ rel, text }];

    it("fails on an unlisted site (tagged template and Unsafe string)", () => {
      const problems = auditSources(sourcesOf(bad), []);
      expect(problems).toHaveLength(2);
      expect(problems[0]).toContain(`${rel}:fts`);
      expect(problems[1]).toContain(`${rel}:leak`);
    });

    it("accepts an unlisted-looking site once it is exempt with a reason", () => {
      const ex: Exemption[] = [
        { key: `${rel}:leak`, reason: "reviewed: called only after a membership check upstream" },
        { key: `${rel}:fts`, reason: "reviewed: constant corpus table, no tenant data in it" },
      ];
      expect(auditSources(sourcesOf(bad), ex)).toEqual([]);
    });

    it("fails on a stale exemption (function gone)", () => {
      const ex: Exemption[] = [{ key: `${rel}:gone`, reason: "this function was deleted a long time ago" }];
      expect(auditSources(sourcesOf(bad), ex).join("\n")).toContain(`stale exemption ${rel}:gone`);
    });

    it("fails on a stale exemption (file gone)", () => {
      const ex: Exemption[] = [{ key: "src/modules/missing/file.ts:leak", reason: "this file was deleted a long time ago" }];
      expect(auditSources([], ex).join("\n")).toContain("stale exemption src/modules/missing/file.ts:leak");
    });

    it("fails on an exemption without a real reason", () => {
      const ex: Exemption[] = [
        { key: `${rel}:leak`, reason: "todo" },
        { key: `${rel}:fts`, reason: "                         " },
      ];
      const problems = auditSources(sourcesOf(bad), ex);
      expect(problems.filter((p) => p.includes("no real reason"))).toHaveLength(2);
    });

    it("fails on a duplicated exemption key", () => {
      const ex: Exemption[] = [
        { key: `${rel}:leak`, reason: "reviewed: called only after a membership check upstream" },
        { key: `${rel}:leak`, reason: "reviewed again: called only after a membership check" },
      ];
      expect(auditSources(sourcesOf(bad), ex).join("\n")).toContain(`duplicate exemption ${rel}:leak`);
    });

    it("counts a spliced buildVisibilityFragment with a tenant argument as a predicate, not without one", () => {
      const withTenant = `class R { async a(u: string, tenantId: string, v: string) { return this.prisma.$queryRaw(Prisma.sql\`SELECT id FROM memories m WHERE \${buildVisibilityFragment(u, [], tenantId, "m")} AND m.embedding <=> \${v} < 1\`); } }`;
      const without = `class R { async a(u: string, v: string) { return this.prisma.$queryRaw(Prisma.sql\`SELECT id FROM memories m WHERE \${buildVisibilityFragment(u, [], null, "m")} AND m.embedding <=> \${v} < 1\`); } }`;
      expect(auditSources(sourcesOf(withTenant), [])).toEqual([]);
      expect(auditSources(sourcesOf(without), [])).toHaveLength(1);
    });

    describe("hardened probes", () => {
      const one = (sql: string, fn = "probe") => `class R { async ${fn}(v: string) { return this.prisma.$queryRaw(Prisma.sql\`${sql}\`); } }`;
      const flagged = (text: string) => auditSources(sourcesOf(text), []).filter((p) => p.startsWith("unlisted site"));

      it("a tenant_id column in the SELECT list is not a predicate", () => {
        expect(flagged(one("SELECT tenant_id, id FROM memories WHERE embedding <=> ${v} < 1"))).toHaveLength(1);
      });

      it("a tenant_id mentioned in an SQL comment is not a predicate", () => {
        expect(flagged(one("SELECT id FROM memories -- WHERE tenant_id = 1\n WHERE embedding <=> ${v} < 1"))).toHaveLength(1);
        expect(flagged(one("SELECT id FROM memories /* tenant_id = 1 */ WHERE embedding <=> ${v} < 1"))).toHaveLength(1);
      });

      it("a sibling literal of the same function does not supply the predicate", () => {
        const text = `class R { async probe(v: string, t: string) {
          const scope = Prisma.sql\`WHERE tenant_id = \${t}\`;
          return this.prisma.$queryRaw(Prisma.sql\`SELECT id FROM memories WHERE embedding <=> \${v} < 1\`);
        } }`;
        expect(flagged(text)).toHaveLength(1);
      });

      it("user_id or team_id alone is not enough", () => {
        expect(flagged(one("SELECT id FROM memories WHERE user_id = ${v} AND embedding <=> ${v} < 1"))).toHaveLength(1);
        expect(flagged(one("SELECT id FROM memories WHERE team_id = ${v} AND embedding <=> ${v} < 1"))).toHaveLength(1);
      });

      it("@@, ts_rank, ts_rank_cd, <->, <#> and search_vector are operators too", () => {
        for (const sql of [
          "SELECT id FROM kb_chunks c WHERE c.tsv @@ q.query",
          "SELECT ts_rank(c.tsv, q) FROM kb_chunks c",
          "SELECT ts_rank_cd(c.tsv, q) FROM kb_chunks c",
          "SELECT id FROM t WHERE a <-> ${v} < 1",
          "SELECT id FROM t WHERE a <#> ${v} < 1",
          "SELECT search_vector FROM memories",
        ]) {
          expect(flagged(one(sql))).toHaveLength(1);
        }
      });

      it("a tenant_id predicate in the JOIN ON part counts", () => {
        expect(flagged(one("SELECT c.id FROM kb_chunks c JOIN kb_pages p ON p.tenant_id = ${v} AND c.tsv @@ q"))).toEqual([]);
      });

      it("an exemption whose site already passes is unneeded", () => {
        const text = one("SELECT id FROM memories WHERE tenant_id = ${v} AND embedding <=> ${v} < 1");
        const ex: Exemption[] = [{ key: `${rel}:probe`, reason: "wrongly exempt although the literal carries tenant_id" }];
        expect(auditSources(sourcesOf(text), ex).join("\n")).toContain(`unneeded exemption ${rel}:probe`);
      });

      it("an Unsafe call whose first argument is not a plain string literal fails", () => {
        const text = `class R {
          async a(sql: string) { return this.prisma.$queryRawUnsafe(sql); }
          async b(t: string) { return this.prisma.$executeRawUnsafe(\`DELETE FROM x WHERE id = '\${t}'\`); }
          async c() { return this.prisma.$queryRawUnsafe("SELECT 1"); }
        }`;
        const problems = auditSources(sourcesOf(text), []).filter((p) => p.startsWith("dynamic Unsafe"));
        expect(problems).toHaveLength(2);
        expect(problems.join("\n")).toContain(`${rel}:a`);
        expect(problems.join("\n")).toContain(`${rel}:b`);
      });

      it("the call form Prisma.sql([...], v) and an aliased tag are scanned", () => {
        const call = `class R { async probe(v: string) { return this.prisma.$queryRaw(Prisma.sql(["SELECT id FROM memories WHERE embedding <=> ", " < 1"], v)); } }`;
        const alias = `class R { async probe(v: string) { return this.prisma.$queryRaw(P.sql\`SELECT id FROM memories WHERE embedding <=> \${v} < 1\`); } }`;
        expect(flagged(call)).toHaveLength(1);
        expect(flagged(alias)).toHaveLength(1);
      });
    });
  });
});
