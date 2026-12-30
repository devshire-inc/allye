/**
 * Raw-SQL census (ALY-97 AC-04, D-05). It reads the SOURCE with the TypeScript compiler API (never regexes over
 * file text), so comments and strings that merely mention `Prisma.raw` never count.
 *
 * Scope: `Prisma.raw` calls in `src/` (spec files and `src/test` excluded) OUTSIDE `modules/memories/` and
 * `modules/embeddings/` (those stay under AC-30 of memories/mutation-guards.spec.ts, which also bans
 * `$queryRawUnsafe`/`$executeRawUnsafe` in src; that ban is referenced, not duplicated, here), plus
 * `scripts/**\/*.ts` except `scripts/migrations/` (historical, never re-run) for both `Prisma.raw` and the Unsafe calls.
 *
 * What it enforces:
 *   1. Every site is pinned as `<repo path>#<enclosing function>` with a count and a reason. A new site, a changed
 *      count, or a pinned entry whose site is gone fails (no rotting).
 *   2. The argument of every site is one of: a string literal, `String(CONST)` of a numeric module constant, a
 *      template whose substitutions are such constants, a module constant string, a value of a closed map of
 *      literals, a conditional of those, or a call/expression proven by the pin's named check (validator,
 *      closed constants). Anything else fails. A site that carries data is a FINDING to fix, never an allow-list entry.
 *   3. Aliases fail: `Prisma` renamed on import, a namespace/default import of @prisma/client, `Prisma["raw"]`,
 *      destructured `raw`, `const P = Prisma`, `Prisma.raw` referenced without a direct call.
 *   4. `$queryRawUnsafe`/`$executeRawUnsafe` in scripts fail (any syntactic form).
 *
 * Known limit (by design): SQL assembled outside `Prisma.raw` (string concatenation fed to a driver) is not seen here.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.resolve(__dirname, "../../../");
const REPO_ROOT = path.resolve(SRC, "..");
const SCRIPTS = path.join(REPO_ROOT, "scripts");

interface SourceInput {
  /** repo-relative path with forward slashes, e.g. `src/modules/x/y.ts` */
  rel: string;
  text: string;
}

function listTs(dir: string, skip: (full: string) => boolean): SourceInput[] {
  const out: SourceInput[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || skip(full)) continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && !entry.name.endsWith(".spec.ts") && !entry.name.endsWith(".test.ts")) {
        out.push({ rel: path.relative(REPO_ROOT, full).split(path.sep).join("/"), text: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(dir);
  return out;
}

const OWNED_BY_AC30 = ["src/modules/memories/", "src/modules/embeddings/"];
const SRC_SOURCES = listTs(SRC, (full) => full === path.join(SRC, "test")).filter((s) => !OWNED_BY_AC30.some((p) => s.rel.startsWith(p)));
const SCRIPT_SOURCES = listTs(SCRIPTS, (full) => full === path.join(SCRIPTS, "migrations"));
const ALL_SOURCES = [...SRC_SOURCES, ...SCRIPT_SOURCES];

// ─── AST helpers (same approach as mutation-guards AC-30) ──────────────────

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur) || ts.isSatisfiesExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

/** `obj.name` or `obj["name"]` (string key) -> { obj, name }. */
function accessOf(e: ts.Node): { obj: ts.Expression; name: string; element: boolean } | null {
  if (ts.isPropertyAccessExpression(e)) return { obj: e.expression, name: e.name.text, element: false };
  if (ts.isElementAccessExpression(e)) {
    const arg = e.argumentExpression;
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return { obj: e.expression, name: arg.text, element: true };
  }
  return null;
}

const UNSAFE = /^\$(query|execute)RawUnsafe$/;

interface RawSite {
  /** `<repo path>#<enclosing function>` */
  key: string;
  call: ts.CallExpression;
  arg: ts.Expression | undefined;
  sf: ts.SourceFile;
  rel: string;
}

interface Scan {
  sites: RawSite[];
  aliases: string[];
  unsafe: string[];
}

function scan(sources: SourceInput[]): Scan {
  const sites: RawSite[] = [];
  const aliases: string[] = [];
  const unsafe: string[] = [];
  for (const s of sources) {
    const sf = ts.createSourceFile(s.rel, s.text, ts.ScriptTarget.ES2022, true);
    const enclosing = (n: ts.Node): string => {
      for (let p: ts.Node | undefined = n; p; p = p.parent) {
        if (ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p) || (ts.isPropertyDeclaration(p) && ts.isClassLike(p.parent))) {
          const cls = ts.isClassLike(p.parent) ? p.parent.name?.text : undefined;
          return `${s.rel}#${cls ? cls + "." : ""}${p.name?.getText(sf) ?? "<anonymous>"}`;
        }
      }
      return `${s.rel}#<module>`;
    };
    const isPrismaIdent = (e: ts.Expression) => ts.isIdentifier(unwrap(e)) && unwrap(e).getText(sf) === "Prisma";
    const alias = (n: ts.Node, why: string) => aliases.push(`${enclosing(n)}: ${why}`);

    const visit = (n: ts.Node) => {
      // imports: Prisma must come in under its own name, and never through a namespace/default import
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^@prisma\/client(\/|$)/.test(n.moduleSpecifier.text)) {
        const clause = n.importClause;
        if (clause?.name) alias(n, "default import of @prisma/client");
        const nb = clause?.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) alias(n, "namespace import of @prisma/client");
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (imported === "Prisma" && el.name.text !== "Prisma") alias(n, `Prisma imported as ${el.name.text}`);
            if (imported === "raw") alias(n, "raw imported directly");
          }
        }
      }
      const a = accessOf(n);
      if (a && a.name === "raw" && isPrismaIdent(a.obj)) {
        const parent = n.parent;
        const direct = ts.isCallExpression(parent) && parent.expression === n;
        if (a.element) alias(n, `Prisma["raw"]`);
        else if (!direct) alias(n, "Prisma.raw referenced without a direct call");
        if (direct && !a.element) sites.push({ key: enclosing(n), call: parent, arg: parent.arguments[0], sf, rel: s.rel });
      }
      if (ts.isVariableDeclaration(n) && n.initializer && isPrismaIdent(n.initializer) && ts.isIdentifier(n.name)) alias(n, `const ${n.name.text} = Prisma`);
      if (ts.isBindingElement(n)) {
        const prop = n.propertyName && (ts.isIdentifier(n.propertyName) || ts.isStringLiteral(n.propertyName)) ? n.propertyName.text : ts.isIdentifier(n.name) ? n.name.text : "";
        const decl = n.parent?.parent;
        if (prop === "raw" && decl && ts.isVariableDeclaration(decl) && decl.initializer && isPrismaIdent(decl.initializer)) alias(n, "destructured raw from Prisma");
      }
      if ((ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && UNSAFE.test(n.text)) unsafe.push(enclosing(n));
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { sites, aliases, unsafe };
}

// ─── Argument classification ───────────────────────────────────────────────

/** Top-level `const NAME = <init>` of a source file. */
function moduleConst(sf: ts.SourceFile, name: string): ts.Expression | undefined {
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return unwrap(d.initializer);
    }
  }
  return undefined;
}

const isNumericLiteral = (e: ts.Expression | undefined) => !!e && (ts.isNumericLiteral(e) || (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand)));
const isStringLiteral = (e: ts.Expression | undefined) => !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));

/** Name of the form when the argument is provably a closed literal, null when a pin check must prove it. */
function classify(arg: ts.Expression | undefined, sf: ts.SourceFile): string | null {
  if (!arg || ts.isSpreadElement(arg)) return null;
  const e = unwrap(arg);
  if (isStringLiteral(e)) return "string literal";
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "String" && e.arguments.length === 1) {
    const inner = unwrap(e.arguments[0]);
    if (ts.isIdentifier(inner) && isNumericLiteral(moduleConst(sf, inner.text))) return "String(CONST)";
    return null;
  }
  if (ts.isTemplateExpression(e)) {
    const ok = e.templateSpans.every((sp) => {
      const x = unwrap(sp.expression);
      return ts.isIdentifier(x) && (isNumericLiteral(moduleConst(sf, x.text)) || isStringLiteral(moduleConst(sf, x.text)));
    });
    return ok ? "template of module constants" : null;
  }
  if (ts.isIdentifier(e)) return isStringLiteral(moduleConst(sf, e.text)) ? "module constant" : null;
  if (ts.isElementAccessExpression(e) && ts.isIdentifier(e.expression)) {
    const map = moduleConst(sf, e.expression.text);
    if (map && ts.isObjectLiteralExpression(map) && map.properties.length > 0 && map.properties.every((p) => ts.isPropertyAssignment(p) && isStringLiteral(unwrap(p.initializer)))) return "closed map of literals";
    return null;
  }
  if (ts.isConditionalExpression(e)) return classify(e.whenTrue, sf) && classify(e.whenFalse, sf) ? "closed union" : null;
  return null;
}

// ─── Pins ──────────────────────────────────────────────────────────────────

interface CheckContext {
  site: RawSite;
  argText: string;
  sources: SourceInput[];
}

interface Pin {
  count: number;
  reason: string;
  /** Required for every site of the pin whose argument is not provably a literal form (the named validator / proof). */
  check?: (ctx: CheckContext) => string[];
}

const fileOf = (ctx: CheckContext) => ctx.site.sf;

function functionNamed(sf: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  return sf.statements.find((st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === name);
}

/** Every module-level `const X: KeyDef = { expr: <literal>, ... }` of todo-view-query.ts has a literal expr. */
function keyDefsAreLiteral(sf: ts.SourceFile): string[] {
  const problems: string[] = [];
  let count = 0;
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!d.type || d.type.getText(sf) !== "KeyDef") continue;
      count += 1;
      const init = d.initializer && unwrap(d.initializer);
      const expr = init && ts.isObjectLiteralExpression(init) ? init.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === "expr") : undefined;
      if (!expr || !isStringLiteral(unwrap(expr.initializer))) problems.push(`${d.name.getText(sf)}: expr is not a string literal`);
    }
  }
  if (count < 5) problems.push("KeyDef constants not found");
  return problems;
}

const TODO_FILE = "src/modules/todo-items/todo-view-query.ts";

const PINS: Record<string, Pin> = {
  // ─── todo-items ──────────────────────────────────────────────────────────
  [`${TODO_FILE}#clauseSql`]: {
    count: 1,
    reason: "status IN-list from module-constant bucket clauses; every status must pass STATUS_LITERAL /^[a-z_]+$/ or the function throws",
    check: (ctx) => {
      const sf = fileOf(ctx);
      const problems: string[] = [];
      const fn = functionNamed(sf, "clauseSql");
      const re = moduleConst(sf, "STATUS_LITERAL");
      if (!re || re.getText(sf) !== "/^[a-z_]+$/") problems.push("STATUS_LITERAL is not /^[a-z_]+$/");
      const text = fn?.getText(sf) ?? "";
      if (!/if \(!STATUS_LITERAL\.test\(s\)\) throw new Error/.test(text)) problems.push("clauseSql does not throw on a status failing STATUS_LITERAL");
      if (ctx.argText.replace(/\s+/g, " ") !== "`t.status::text IN (${statuses.join(', ')})`") problems.push("argument is not the validated status list");
      if (!/return `'\$\{s\}'`;/.test(text)) problems.push("statuses are not quoted from the validated value");
      return problems;
    },
  },
  [`${TODO_FILE}#termSql`]: {
    count: 3,
    reason: "key expression from module KeyDef literals; cast from the closed SQL_CAST map; comparison operator from a literal ternary",
    check: (ctx) => {
      if (ctx.argText === "key.expr") return keyDefsAreLiteral(fileOf(ctx));
      return [`unexpected argument ${ctx.argText}`];
    },
  },
  [`${TODO_FILE}#buildViewListQuery`]: {
    count: 2,
    reason: "SELECT and ORDER BY lists assembled only from module KeyDef literals, the TS_FORMAT constant and fixed ASC/DESC words",
    check: (ctx) => {
      const sf = fileOf(ctx);
      const problems = keyDefsAreLiteral(sf);
      const t = ctx.argText.replace(/\s+/g, " ");
      const select = "keys.map((k, i) => `${keySelect(k)} AS _k${i}`).join(', ')";
      const order = "keys.map((k) => `${k.expr} ${k.dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`).join(', ')";
      if (t !== select && t !== order) problems.push(`unexpected argument ${t}`);
      const keySelectFn = functionNamed(sf, "keySelect")?.getText(sf).replace(/\s+/g, " ") ?? "";
      if (t === select && !/to_char\(\$\{key\.expr\}, \$\{TS_FORMAT\}\)/.test(keySelectFn)) problems.push("keySelect is not built from key.expr and TS_FORMAT");
      if (!isStringLiteral(moduleConst(sf, "TS_FORMAT"))) problems.push("TS_FORMAT is not a literal");
      if (ts.isCallExpression(ctx.site.call) && /\bdir\b/.test(t) && !/dir: '(asc|desc)'/.test(sf.text)) problems.push("dir literals not found");
      return problems;
    },
  },
  [`${TODO_FILE}#buildViewCountsQuery`]: {
    count: 2,
    reason: "column alias from the literal names passed to the local filter(); timestamp format from the TS_FORMAT literal constant",
    check: (ctx) => {
      if (ctx.argText === "name") {
        const fn = functionNamed(fileOf(ctx), "buildViewCountsQuery");
        const bad: string[] = [];
        let seen = 0;
        const visit = (n: ts.Node) => {
          if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "filter") {
            seen += 1;
            if (!isStringLiteral(n.arguments[0])) bad.push(n.getText(fileOf(ctx)));
          }
          ts.forEachChild(n, visit);
        };
        if (fn) visit(fn);
        return [...(seen === 0 ? ["no filter(...) calls found"] : []), ...bad.map((b) => `non-literal filter name: ${b}`)];
      }
      return [`unexpected argument ${ctx.argText}`];
    },
  },
  // ─── kb ──────────────────────────────────────────────────────────────────
  "src/modules/kb/attachments/attachments.repository.ts#<module>": { count: 1, reason: "fixed column list of kb_attachments (template literal without substitutions)" },
  "src/modules/kb/search/rrf.sql.ts#<module>": { count: 1, reason: "LIMIT of the RRF_LEG_LIMIT numeric constant" },
  "src/modules/kb/search/rrf.sql.ts#rrfCtes": { count: 1, reason: "RRF_K numeric constant" },
  "src/modules/kb/trash/builtin-purge-contributors.ts#builtinPurgeContributors": { count: 6, reason: "fixed table and column identifiers of the purge contributors (string literals)" },
  "src/modules/kb/links/kb-links.repository.ts#KbLinksRepository.listBacklinks": { count: 1, reason: 'keyset alias, the string literal "src"' },
  "src/modules/kb/links/kb-links.repository.ts#KbLinksRepository.listSpecPages": { count: 1, reason: 'keyset alias, the string literal "src"' },
  "src/modules/kb/search/infrastructure/kb-chunks.repository.ts#heldPage": { count: 1, reason: "EMBED_FAILURE_MS numeric constant" },
  "src/modules/kb/search/vector-search.ts#vectorScanSettings": { count: 3, reason: "HNSW_* numeric constants" },
  // ─── api-catalog ─────────────────────────────────────────────────────────
  "src/modules/api-catalog/infrastructure/draft-visibility.sql.ts#draftVisibilitySql": {
    count: 1,
    reason: 'specifications table alias; default "s" and no caller passes another value (checked on every call in the scan)',
    check: (ctx) => {
      const sf = fileOf(ctx);
      const problems: string[] = [];
      const fn = functionNamed(sf, "draftVisibilitySql");
      const param = fn?.parameters.find((p) => p.name.getText(sf) === "alias");
      const def = param?.initializer && unwrap(param.initializer);
      if (ctx.argText !== "alias") problems.push(`unexpected argument ${ctx.argText}`);
      if (!def || !ts.isStringLiteral(def) || def.text !== "s") problems.push('alias parameter default is not the literal "s"');
      let callers = 0;
      for (const src of ctx.sources) {
        if (!src.text.includes("draftVisibilitySql")) continue;
        const file = ts.createSourceFile(src.rel, src.text, ts.ScriptTarget.ES2022, true);
        const visit = (n: ts.Node) => {
          if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "draftVisibilitySql") {
            callers += 1;
            if (n.arguments.length !== 1) problems.push(`${src.rel}: draftVisibilitySql called with ${n.arguments.length} arguments (alias must stay the default)`);
          }
          ts.forEachChild(n, visit);
        };
        visit(file);
      }
      if (callers === 0) problems.push("no caller of draftVisibilitySql found");
      return problems;
    },
  },
};

function evaluate(sources: SourceInput[], pins: Record<string, Pin>, allSources: SourceInput[] = sources): string[] {
  const { sites, aliases, unsafe } = scan(sources);
  const violations: string[] = [];
  for (const a of aliases) violations.push(`alias: ${a}`);
  for (const u of unsafe) violations.push(`unsafe: ${u} uses $queryRawUnsafe/$executeRawUnsafe`);

  const byKey = new Map<string, RawSite[]>();
  for (const s of sites) byKey.set(s.key, [...(byKey.get(s.key) ?? []), s]);

  for (const [key, group] of byKey) {
    const pin = pins[key];
    if (!pin) {
      violations.push(`unpinned: ${key} (${group.length} Prisma.raw site(s))`);
      continue;
    }
    if (pin.count !== group.length) violations.push(`count: ${key} is pinned at ${pin.count} but has ${group.length}`);
    for (const site of group) {
      const argText = site.arg?.getText(site.sf).replace(/\s+/g, " ") ?? "";
      if (classify(site.arg, site.sf) !== null) continue;
      if (!pin.check) {
        violations.push(`argument: ${key} Prisma.raw(${argText}) is not a literal/constant form and the pin has no named check`);
        continue;
      }
      for (const p of pin.check({ site: { ...site }, argText, sources: allSources })) violations.push(`check: ${key}: ${p}`);
    }
  }
  const scanned = new Set(sources.map((s) => s.rel));
  for (const key of Object.keys(pins)) {
    const rel = key.split("#")[0];
    if (scanned.has(rel) && !byKey.has(key)) violations.push(`stale pin: ${key} has no Prisma.raw site any more`);
    if (!scanned.has(rel) && sources === ALL_SOURCES) violations.push(`stale pin: ${key} points to a file that is not scanned`);
  }
  return violations;
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("raw-sql census (ALY-97 AC-04, D-05)", () => {
  it("scans real files (guards against an empty walk)", () => {
    expect(SRC_SOURCES.length).toBeGreaterThan(200);
    expect(SRC_SOURCES.some((s) => s.rel === TODO_FILE)).toBe(true);
    expect(SRC_SOURCES.some((s) => s.rel.startsWith("src/modules/memories/"))).toBe(false);
    expect(SCRIPT_SOURCES.some((s) => s.rel.startsWith("scripts/migrations/"))).toBe(false);
  });

  it("every Prisma.raw site in src (outside memories/embeddings) and scripts is pinned with a safe argument, no alias, no Unsafe call", () => {
    expect(evaluate(ALL_SOURCES, PINS)).toEqual([]);
  });

  describe("red fixtures", () => {
    const pinFor = (key: string, count = 1, check?: Pin["check"]): Record<string, Pin> => ({ [key]: { count, reason: "fixture", check } });
    const prismaImport = `import { Prisma } from "@prisma/client";\n`;

    it("a template literal carrying a variable fails", () => {
      const text = `${prismaImport}export function f(userInput: string) { return Prisma.raw(\`x = '\${userInput}'\`); }`;
      const v = evaluate([{ rel: "src/modules/x/f.ts", text }], pinFor("src/modules/x/f.ts#f"));
      expect(v.join("\n")).toMatch(/argument: src\/modules\/x\/f\.ts#f .* no named check/);
    });

    it("a bare parameter or a String() of a non-constant fails", () => {
      const a = `${prismaImport}export function f(col: string) { return Prisma.raw(col); }`;
      const b = `${prismaImport}export function g(n: number) { return Prisma.raw(String(n)); }`;
      expect(evaluate([{ rel: "src/a.ts", text: a }], pinFor("src/a.ts#f"))).toHaveLength(1);
      expect(evaluate([{ rel: "src/b.ts", text: b }], pinFor("src/b.ts#g"))).toHaveLength(1);
    });

    it("the allowed literal forms pass", () => {
      const text = `${prismaImport}const N = 5; const MAP = { a: "x", b: "y" } as const; const NAME = "col";
export function f(k: "a" | "b", up: boolean) {
  return [Prisma.raw("id"), Prisma.raw(\`LIMIT \${N}\`), Prisma.raw(String(N)), Prisma.raw(MAP[k]), Prisma.raw(up ? "ASC" : "DESC"), Prisma.raw(NAME)];
}`;
      expect(evaluate([{ rel: "src/ok.ts", text }], pinFor("src/ok.ts#f", 6))).toEqual([]);
    });

    it("a named check can accept a non-literal argument, and its failure is reported", () => {
      const text = `${prismaImport}export function f(alias: string) { if (!/^[a-z]+$/.test(alias)) throw new Error("x"); return Prisma.raw(alias); }`;
      const src = [{ rel: "src/v.ts", text }];
      expect(evaluate(src, pinFor("src/v.ts#f", 1, () => []))).toEqual([]);
      expect(evaluate(src, pinFor("src/v.ts#f", 1, () => ["not validated"]))).toEqual(["check: src/v.ts#f: not validated"]);
    });

    it("an Unsafe call fails in scripts, in every syntactic form", () => {
      const forms = [
        `export function f(db: any, s: string) { return db.$queryRawUnsafe(s); }`,
        `export function f(db: any, s: string) { return db["$executeRawUnsafe"](s); }`,
        `export function f(db: any) { const { $executeRawUnsafe: run } = db; return run; }`,
      ];
      for (const text of forms) {
        const v = evaluate([{ rel: "scripts/x.ts", text }], {});
        expect(v.join("\n")).toMatch(/unsafe: scripts\/x\.ts#f/);
      }
    });

    it("aliases fail: renamed Prisma, destructured raw, Prisma[\"raw\"], const P = Prisma, bare reference, namespace import", () => {
      const cases: Array<[string, string]> = [
        [`import { Prisma as P } from "@prisma/client"; export function f() { return P.raw("a"); }`, "Prisma imported as P"],
        [`${prismaImport}export function f() { const { raw } = Prisma; return raw("a"); }`, "destructured raw"],
        [`${prismaImport}export function f() { return Prisma["raw"]("a"); }`, `Prisma["raw"]`],
        [`${prismaImport}export function f() { const P = Prisma; return P.raw("a"); }`, "const P = Prisma"],
        [`${prismaImport}export function f() { const r = Prisma.raw; return r("a"); }`, "referenced without a direct call"],
        [`import * as PC from "@prisma/client"; export function f() { return PC.Prisma.raw("a"); }`, "namespace import"],
      ];
      for (const [text, why] of cases) {
        const v = evaluate([{ rel: "src/al.ts", text }], {});
        expect(v.join("\n")).toContain(why);
      }
    });

    it("a new unpinned site fails, a count change fails, and a pinned entry whose site is gone fails", () => {
      const text = `${prismaImport}export function f() { return [Prisma.raw("a"), Prisma.raw("b")]; }`;
      const src = [{ rel: "src/p.ts", text }];
      expect(evaluate(src, {}).join("\n")).toMatch(/unpinned: src\/p\.ts#f/);
      expect(evaluate(src, pinFor("src/p.ts#f", 1)).join("\n")).toMatch(/pinned at 1 but has 2/);
      expect(evaluate(src, { ...pinFor("src/p.ts#f", 2), "src/p.ts#gone": { count: 1, reason: "fixture" } }).join("\n")).toMatch(/stale pin: src\/p\.ts#gone/);
    });
  });
});
