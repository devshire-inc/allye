/**
 * Architecture ratchet (ALY-36 AC-03, AC-34, AC-30). It reads the SOURCE with the TypeScript
 * compiler API (never regexes over file text), repo-wide over src/**\/*.ts (spec files and
 * src/test excluded), so comments and string literals that merely mention a write never count.
 *
 * What it enforces:
 *   1. WRITE SITES. Every write to the memory tables found anywhere in src is registered:
 *      a Prisma delegate write (`memory`, `memoryRelation`, `memorySkillLink`, read from
 *      prisma/schema.prisma by @@map) in ANY syntactic form (property access, element access
 *      `prisma["memory"]`, alias `const m = prisma.memory`, destructuring `const { memory } = tx`,
 *      destructured operation `const { update } = prisma.memory`, `.bind`/`.call` references), or
 *      raw SQL (tagged `Prisma.sql`/`$queryRaw`/`$executeRaw`, untagged templates, string literals
 *      inside `*Raw*` calls) whose text, case-insensitive and quote-tolerant, is
 *      INSERT INTO / UPDATE / DELETE FROM a memory table.
 *   2. GUARDED vs EXEMPT. A registered write is GUARDED (actor first parameter and the
 *      `user_id = actor` guard inside THAT write's WHERE/ON, or the documented owner-insert /
 *      pre-check form) or EXEMPT with a reason and a check on the code, never "the file exists".
 *   3. MUTATION PATHS. Every public method (controller handler or service) that reaches a memory
 *      write must `await requireOwned(...)` BEFORE its first write-reaching call, or be an
 *      EXEMPT path with a real check; it may not reach `getVisible` in any syntactic form.
 *      Mutating handlers are those decorated Post, Put, Patch, Delete or All.
 *   4. RAW SQL IDENTIFIERS. `Prisma.raw` in the memories and embeddings modules is limited to a
 *      closed, checked list (identifiers only); `*Unsafe` raw calls are forbidden (AC-30).
 *
 * Every detector has a negative test that feeds it a tiny in-spec source and expects a violation.
 *
 * Known limits (by design, documented): a write built through a dynamic property key
 * (`prisma[someVariable]`), a write through a nested relation write on another model
 * (`user.update({ data: { memories: { create } } })`), and SQL assembled from non-literal parts
 * outside a template are not visible to a static scan; the real-DB specs cover behaviour.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";


const SRC = path.resolve(__dirname, "../../../../");
const REPO_ROOT = path.resolve(SRC, "..");

// ─── Source loading (parse once, cached) ───────────────────────────────────

interface SourceInput {
  rel: string;
  text: string;
}

function listSources(dir: string = SRC): SourceInput[] {
  const out: SourceInput[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        if (full === path.join(SRC, "test")) continue;
        walk(full);
      } else if (
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".d.ts") &&
        !entry.name.endsWith(".spec.ts") &&
        !entry.name.endsWith(".test.ts")
      ) {
        out.push({ rel: path.relative(SRC, full).split(path.sep).join("/"), text: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(dir);
  return out;
}

// ─── Schema: which Prisma delegates map to the memory tables ───────────────

const MEMORY_TABLES = ["memories", "memory_relations", "memory_skill_links"];

function delegatesFromSchema(schema: string, tables: string[] = MEMORY_TABLES): string[] {
  const out: string[] = [];
  for (const block of schema.split(/^model\s+/m).slice(1)) {
    const name = /^(\w+)\s*\{/.exec(block)?.[1];
    const mapped = /@@map\("([^"]+)"\)/.exec(block)?.[1];
    if (name && mapped && tables.includes(mapped)) out.push(name[0].toLowerCase() + name.slice(1));
  }
  return out;
}

const WRITE_OPS = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "upsert", "delete", "deleteMany"]);
const WHERE_OPS = new Set(["update", "updateMany", "upsert", "delete", "deleteMany"]);

// ─── AST helpers ───────────────────────────────────────────────────────────

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur) || ts.isSatisfiesExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

/** `obj.name` or `obj["name"]` (string key) -> { obj, name }. */
function accessOf(e: ts.Node): { obj: ts.Expression; name: string } | null {
  if (ts.isPropertyAccessExpression(e)) return { obj: e.expression, name: e.name.text };
  if (ts.isElementAccessExpression(e)) {
    const arg = e.argumentExpression;
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return { obj: e.expression, name: arg.text };
  }
  return null;
}

const MUTATION_DECORATORS = new Set(["Post", "Put", "Patch", "Delete", "All"]);

function decoratorNames(node: ts.Node): string[] {
  const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
  return decorators.map((d) => {
    const e = d.expression;
    const callee = ts.isCallExpression(e) ? e.expression : e;
    return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
  });
}

const isPrivateMember = (m: ts.ClassElement) =>
  (ts.getCombinedModifierFlags(m as ts.Declaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0;

// ─── Model: members, write sites, call graph ───────────────────────────────

interface Member {
  key: string; // "Class.method" or "rel#fn"
  cls: string | null;
  name: string;
  rel: string;
  sf: ts.SourceFile;
  node: ts.Node;
  params: string[];
  isPrivate: boolean;
  decorators: string[];
}

type SiteKind = "prisma" | "raw";

interface Site {
  kind: SiteKind;
  member: Member;
  node: ts.Node;
  /** prisma: the delegate and operation */
  delegate?: string;
  op?: string;
  call?: ts.CallExpression;
  /** raw: rendered SQL (comments stripped, `${x}` placeholders keep plain identifiers) and statement kind */
  sql?: string;
  verb?: string;
}

interface CallRef {
  member: Member;
  node: ts.CallExpression;
  name: string;
  /** resolved class names that may own the callee */
  targets: string[];
  awaited: boolean;
}

interface Model {
  sources: SourceInput[];
  members: Map<string, Member>;
  sites: Site[];
  calls: CallRef[];
  getVisibleRefs: Array<{ member: Member; node: ts.Node }>;
  /** member keys that (transitively) reach a memory write */
  writeReaching: Set<string>;
  /** member keys that (transitively) reach getVisible */
  visibleReaching: Set<string>;
  delegates: string[];
}

function placeholder(expr: ts.Expression): string {
  const text = expr.getText();
  return /^[\w$.]+$/.test(text) ? "${" + text + "}" : "${…}";
}

function renderTemplate(node: ts.TemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  let out = node.head.text;
  for (const span of node.templateSpans) out += placeholder(span.expression) + span.literal.text;
  return out;
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function sqlWriteRegex(tables: string[]): { exec(sql: string): [string, string] | null } {
  // INSERT INTO / UPDATE [ONLY] / DELETE FROM [ONLY] / MERGE INTO / TRUNCATE [TABLE] [ONLY] / COPY table ... FROM,
  // then an optional ANY schema prefix, then an optionally quoted memory table. Case-insensitive.
  const table = `(?:["\`]?\\w+["\`]?\\s*\\.\\s*)?["\`]?(?:${tables.join("|")})["\`]?(?![\\w])`;
  const write = new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|MERGE\\s+INTO|TRUNCATE(?:\\s+TABLE)?)(?:\\s+ONLY)?\\s+${table}`, "i");
  // COPY writes only in the FROM direction (COPY memories TO STDOUT is a read)
  const copy = new RegExp(`\\b(COPY)\\s+${table}[^;]*?\\bFROM\\b`, "i");
  return {
    exec(sql: string) {
      const m = write.exec(sql) ?? copy.exec(sql);
      return m ? [m[0], m[1]] : null;
    },
  };
}

const RAW_CALL = /^\$(query|execute)Raw(Unsafe)?$/;

interface ModelOptions {
  /** members whose getVisible use is a declared READ path: not a seed of "reaches getVisible" */
  allowedVisible?: string[];
  /** writers outside the per-user model (system jobs, account deletion): not seeds of "reaches a write" */
  exemptWriters?: string[];
}

function buildModel(sources: SourceInput[], delegates: string[], options: ModelOptions = {}, tables: string[] = MEMORY_TABLES): Model {
  const delegateSet = new Set(delegates);
  const sqlRe = sqlWriteRegex(tables);
  const members = new Map<string, Member>();
  const sites: Site[] = [];
  const calls: CallRef[] = [];
  const getVisibleRefs: Model["getVisibleRefs"] = [];
  const typeIndexByFile = new Map<string, Map<string, Set<string>>>();

  const parsed = sources.map((s) => ({
    ...s,
    sf: ts.createSourceFile(s.rel, s.text, ts.ScriptTarget.ES2022, true),
  }));

  // Declared types of named members (constructor parameter properties, properties, interface members).
  for (const p of parsed) {
    const index = new Map<string, Set<string>>();
    const add = (name: string, type: ts.TypeNode | undefined) => {
      if (!type) return;
      let t: ts.TypeNode = type;
      if (ts.isUnionTypeNode(t)) {
        for (const part of t.types) add(name, part);
        return;
      }
      if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
        const set = index.get(name) ?? new Set<string>();
        set.add(t.typeName.text);
        index.set(name, set);
      }
    };
    const visit = (n: ts.Node) => {
      if (ts.isParameter(n) && ts.isIdentifier(n.name)) add(n.name.text, n.type);
      else if ((ts.isPropertyDeclaration(n) || ts.isPropertySignature(n)) && (ts.isIdentifier(n.name))) add(n.name.text, n.type);
      ts.forEachChild(n, visit);
    };
    visit(p.sf);
    typeIndexByFile.set(p.rel, index);
  }

  for (const p of parsed) {
    const { sf, rel } = p;
    const typeIndex = typeIndexByFile.get(rel)!;

    const makeMember = (cls: string | null, name: string, node: ts.Node, params: readonly ts.ParameterDeclaration[], isPrivate: boolean, decorators: string[]): Member => {
      const key = cls ? `${cls}.${name}` : `${rel}#${name}`;
      const m: Member = { key, cls, name, rel, sf, node, params: params.map((x) => x.name.getText(sf)), isPrivate, decorators };
      members.set(key, m);
      return m;
    };

    const moduleMember = makeMember(null, "<module>", sf, [], false, []);

    // Class-level aliases: `private readonly memories = this.prisma.memory;`
    const classPropAliases = new Map<ts.ClassLikeDeclaration, Set<string>>();

    const scanMember = (member: Member, classAliases: Set<string>) => {
      const varAliases = new Set<string>();
      const isDelegate = (e0: ts.Expression): boolean => {
        const e = unwrap(e0);
        const a = accessOf(e);
        if (a && delegateSet.has(a.name)) return true;
        if (ts.isIdentifier(e) && varAliases.has(e.text)) return true;
        if (a && a.obj.kind === ts.SyntaxKind.ThisKeyword && classAliases.has(a.name)) return true;
        return false;
      };
      // alias collection (two passes reach a fixpoint for chains of aliases)
      for (let pass = 0; pass < 2; pass++) {
        const collect = (n: ts.Node) => {
          if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isDelegate(n.initializer)) varAliases.add(n.name.text);
          if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && isDelegate(n.right)) varAliases.add(n.left.text);
          if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) {
            const prop = n.propertyName && (ts.isIdentifier(n.propertyName) || ts.isStringLiteral(n.propertyName)) ? n.propertyName.text : n.name.text;
            if (delegateSet.has(prop)) varAliases.add(n.name.text);
          }
          ts.forEachChild(n, collect);
        };
        collect(member.node);
      }

      const addSite = (s: Site) => sites.push(s);

      const visit = (n: ts.Node) => {
        // --- Prisma delegate writes -------------------------------------------------
        const a = accessOf(n);
        if (a && WRITE_OPS.has(a.name) && isDelegate(a.obj)) {
          const parent = n.parent;
          const call = parent && ts.isCallExpression(parent) && parent.expression === n ? parent : undefined;
          const del = accessOf(unwrap(a.obj))?.name ?? (ts.isIdentifier(unwrap(a.obj)) ? unwrap(a.obj).getText() : "?");
          addSite({ kind: "prisma", member, node: n, delegate: del, op: a.name, call });
        }
        if (ts.isObjectBindingPattern(n) && ts.isVariableDeclaration(n.parent) && n.parent.initializer && isDelegate(n.parent.initializer)) {
          for (const el of n.elements) {
            const prop = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : "";
            if (WRITE_OPS.has(prop)) addSite({ kind: "prisma", member, node: el, delegate: "(destructured)", op: prop });
          }
        }
        // --- raw SQL -----------------------------------------------------------------
        if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
          const sql = stripSqlComments(renderTemplate(n));
          const m = sqlRe.exec(sql);
          if (m) addSite({ kind: "raw", member, node: n, sql, verb: m[1].toUpperCase().replace(/\s+/g, " ") });
        }
        if (ts.isStringLiteral(n)) {
          // string literals count only as an argument (at any depth) of a *Raw* call
          let p: ts.Node | undefined = n.parent;
          let inRawArgs = false;
          while (p && p !== member.node) {
            if (ts.isCallExpression(p)) {
              const callee = accessOf(unwrap(p.expression)) ?? null;
              const calleeName = callee ? callee.name : ts.isIdentifier(p.expression) ? p.expression.text : "";
              if (RAW_CALL.test(calleeName) && p.arguments.some((arg) => n.pos >= arg.pos && n.end <= arg.end)) {
                inRawArgs = true;
                break;
              }
            }
            p = p.parent;
          }
          if (inRawArgs) {
            const sql = stripSqlComments(n.text);
            const m = sqlRe.exec(sql);
            if (m) addSite({ kind: "raw", member, node: n, sql, verb: m[1].toUpperCase().replace(/\s+/g, " ") });
          }
        }
        // --- getVisible references in any syntactic form ----------------------------
        if (a && a.name === "getVisible") getVisibleRefs.push({ member, node: n });
        if (ts.isBindingElement(n)) {
          const prop = n.propertyName && (ts.isIdentifier(n.propertyName) || ts.isStringLiteral(n.propertyName)) ? n.propertyName.text : ts.isIdentifier(n.name) ? n.name.text : "";
          if (prop === "getVisible") getVisibleRefs.push({ member, node: n });
        }
        if (ts.isIdentifier(n) && n.text === "getVisible" && !ts.isPropertyAccessExpression(n.parent) && !ts.isBindingElement(n.parent) && !ts.isMethodDeclaration(n.parent) && !ts.isPropertyAssignment(n.parent) && !ts.isImportSpecifier(n.parent)) {
          getVisibleRefs.push({ member, node: n });
        }
        // --- calls -------------------------------------------------------------------
        if (ts.isCallExpression(n)) {
          const callee = unwrap(n.expression);
          const ca = accessOf(callee);
          let name = "";
          const targets: string[] = [];
          if (ca) {
            name = ca.name;
            const recv = unwrap(ca.obj);
            if (recv.kind === ts.SyntaxKind.ThisKeyword) {
              if (member.cls) targets.push(member.cls);
            } else {
              const last = accessOf(recv)?.name ?? (ts.isIdentifier(recv) ? recv.text : "");
              for (const t of typeIndex.get(last) ?? []) targets.push(t);
            }
          } else if (ts.isIdentifier(callee)) {
            name = callee.text;
          }
          if (name) {
            let awaited = false;
            let p: ts.Node = n;
            while (ts.isParenthesizedExpression(p.parent)) p = p.parent;
            if (ts.isAwaitExpression(p.parent)) awaited = true;
            calls.push({ member, node: n, name, targets, awaited });
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(member.node);
    };

    const walkTop = (n: ts.Node) => {
      if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
        const cls = n.name?.text ?? "<anonymous>";
        const aliases = new Set<string>();
        classPropAliases.set(n, aliases);
        for (const el of n.members) {
          if (ts.isPropertyDeclaration(el) && el.initializer && ts.isIdentifier(el.name)) {
            const a = accessOf(unwrap(el.initializer));
            if (a && delegateSet.has(a.name)) aliases.add(el.name.text);
          }
        }
        const classDecorators = decoratorNames(n);
        for (const el of n.members) {
          if (ts.isMethodDeclaration(el) && el.body) {
            const m = makeMember(cls, el.name.getText(sf), el, el.parameters, isPrivateMember(el), decoratorNames(el));
            (m as Member & { classDecorators?: string[] }).classDecorators = classDecorators;
            scanMember(m, aliases);
          } else if (ts.isConstructorDeclaration(el) && el.body) {
            scanMember(makeMember(cls, "constructor", el, el.parameters, true, []), aliases);
          } else if (ts.isPropertyDeclaration(el) && el.initializer && (ts.isArrowFunction(el.initializer) || ts.isFunctionExpression(el.initializer)) && ts.isIdentifier(el.name)) {
            scanMember(makeMember(cls, el.name.text, el, el.initializer.parameters, isPrivateMember(el), decoratorNames(el)), aliases);
          }
        }
        // nested classes inside methods are walked via the generic recursion below
        for (const el of n.members) ts.forEachChild(el, walkNested);
        return;
      }
      if (ts.isFunctionDeclaration(n) && n.body && n.name) {
        scanMember(makeMember(null, n.name.text, n, n.parameters, false, []), new Set());
        ts.forEachChild(n, walkNested);
        return;
      }
      // module-level statement (not a class or function declaration)
      if (ts.isVariableStatement(n) || ts.isExpressionStatement(n)) {
        scanMember({ ...moduleMember, node: n }, new Set());
      }
      ts.forEachChild(n, walkTop);
    };
    const walkNested = (n: ts.Node) => {
      if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) walkTop(n);
      else ts.forEachChild(n, walkNested);
    };
    ts.forEachChild(sf, walkTop);
  }

  // --- transitive closure over the call graph --------------------------------------
  const exemptWriters = new Set(options.exemptWriters ?? []);
  const allowedVisible = new Set(options.allowedVisible ?? []);
  const siteMembers = new Set(sites.map((s) => s.member.key).filter((k) => !exemptWriters.has(k)));
  const visibleMembers = new Set(
    getVisibleRefs
      .filter((r) => !(r.member.name === "getVisible" && r.member.cls !== null && /Repository$/.test(r.member.cls)))
      .map((r) => r.member.key)
      .filter((k) => !allowedVisible.has(k)),
  );
  const edges = new Map<string, Set<string>>();
  for (const c of calls) {
    for (const cls of c.targets) {
      const target = `${cls}.${c.name}`;
      if (!members.has(target) || target === c.member.key) continue;
      const set = edges.get(c.member.key) ?? new Set<string>();
      set.add(target);
      edges.set(c.member.key, set);
    }
  }
  const closure = (seed: Set<string>) => {
    const reach = new Set(seed);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [from, tos] of edges) {
        if (reach.has(from)) continue;
        for (const to of tos) {
          if (reach.has(to)) {
            reach.add(from);
            changed = true;
            break;
          }
        }
      }
    }
    return reach;
  };

  return {
    sources,
    members,
    sites,
    calls,
    getVisibleRefs,
    writeReaching: closure(siteMembers),
    visibleReaching: closure(visibleMembers),
    delegates,
  };
}

// ─── Rule helpers ──────────────────────────────────────────────────────────

/** The transaction client may precede the actor (invalidate(tx, actorUserId, ...)). */
const actorParam = (m: Member): string | undefined => (m.params[0] === "tx" ? m.params[1] : m.params[0]);
const actorFirst = (m: Member) => actorParam(m) === "actorUserId";

/** `user_id: <actor>` anywhere inside an object literal (incl. relation filters `memory: { user_id: actor }`). */
function objectHasActor(obj: ts.ObjectLiteralExpression, actor: string): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n) && n.name.getText() === "user_id" && ts.isIdentifier(n.initializer) && n.initializer.text === actor) found = true;
    ts.forEachChild(n, visit);
  };
  visit(obj);
  return found;
}

/** The organization the caller's credential serves, checked non-empty (ALY-331 BR-01): the parameter after the actor. */
const ORGANIZATION = /^(organization|tenantId|requireOrganization\(tenantId\))$/;
const organizationSecond = (m: Member) => m.params[m.params.indexOf("actorUserId") + 1] === "tenantId";
function objectHasOrganization(obj: ts.ObjectLiteralExpression): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n) && n.name.getText() === "tenant_id" && ORGANIZATION.test(n.initializer.getText())) found = true;
    ts.forEachChild(n, visit);
  };
  visit(obj);
  return found;
}

/** Problems with the actor and organization guard of ONE write site; empty = both sit in this write's WHERE/ON. */
function siteGuardProblems(site: Site): string[] {
  const actor = actorParam(site.member);
  if (!actor) return [`${site.member.key}: no actor parameter`];
  if (site.kind === "prisma") {
    if (!WHERE_OPS.has(site.op!)) return [`${site.member.key}: ${site.delegate}.${site.op} has no WHERE to carry the guard`];
    if (!site.call) return [`${site.member.key}: ${site.delegate}.${site.op} is referenced without a direct call (alias/bind), the guard cannot be verified`];
    const arg = site.call.arguments[0];
    if (!arg || !ts.isObjectLiteralExpression(arg)) return [`${site.member.key}: ${site.delegate}.${site.op} argument is not an object literal`];
    const where = arg.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "where");
    if (!where || !ts.isObjectLiteralExpression(where.initializer)) return [`${site.member.key}: ${site.delegate}.${site.op} has no literal where`];
    return [
      ...(objectHasActor(where.initializer, actor) ? [] : [`${site.member.key}: where of ${site.delegate}.${site.op} lacks user_id: ${actor}`]),
      ...(objectHasOrganization(where.initializer) ? [] : [`${site.member.key}: where of ${site.delegate}.${site.op} lacks the tenant_id of the credential`]),
    ];
  }
  // raw: the guard must sit after the statement's first WHERE or JOIN (not in SET/VALUES)
  const sql = site.sql!;
  const cut = /\b(WHERE|JOIN)\b/i.exec(sql);
  const tail = cut ? sql.slice(cut.index) : "";
  const guard = new RegExp(`\\buser_id\\s*=\\s*\\$\\{${actor.replace(/\$/g, "\\$")}\\}`, "i");
  return [
    ...(guard.test(tail) ? [] : [`${site.member.key}: ${site.verb} statement lacks user_id = \${${actor}} in its WHERE/ON`]),
    ...(/\btenant_id\s*=\s*\$\{(organization|tenantId)\}/i.test(tail) ? [] : [`${site.member.key}: ${site.verb} statement lacks the tenant_id of the credential in its WHERE/ON`]),
  ];
}

// ─── Registries ────────────────────────────────────────────────────────────

type Check = (model: Model) => string[];

interface GuardedEntry {
  file: string;
  why: string;
  /** extra real checks, beyond the shared actor-first + guard-in-WHERE rule */
  extra?: Check;
}

const membersOf = (model: Model, key: string) => model.members.get(key);
const sitesOf = (model: Model, key: string) => model.sites.filter((s) => s.member.key === key);

/** `user_id` of the inserted row is the method's owner parameter. */
function ownerInsertCheck(key: string, ownerParam: string, via: "prisma-create" | "raw-insert"): Check {
  return (model) => {
    const m = membersOf(model, key);
    if (!m) return [`${key}: not found`];
    const sites = sitesOf(model, key);
    if (sites.length === 0) return [`${key}: no write site`];
    const problems: string[] = [];
    if (!m.params.includes(ownerParam)) problems.push(`${key}: no ${ownerParam} parameter`);
    if (via === "raw-insert") {
      // ["user_id", Prisma.sql`${ownerParam}`] among the inserted columns
      let ok = false;
      const visit = (n: ts.Node) => {
        if (ts.isArrayLiteralExpression(n) && n.elements.length === 2) {
          const [name, value] = n.elements;
          if (ts.isStringLiteral(name) && name.text === "user_id" && ts.isTaggedTemplateExpression(value) && ts.isTemplateExpression(value.template) && value.template.templateSpans.length === 1 && value.template.templateSpans[0].expression.getText() === ownerParam) ok = true;
        }
        ts.forEachChild(n, visit);
      };
      visit(m.node);
      if (!ok) problems.push(`${key}: the inserted user_id is not the ${ownerParam} parameter`);
    } else {
      // prisma.memory.create({ data: this.buildCreateData(<owner>, ...) }) and buildCreateData sets user_id: owner
      const call = sites[0].call;
      const arg = call?.arguments[0];
      const dataProp = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "data") : undefined;
      const builder = dataProp && ts.isCallExpression(dataProp.initializer) ? dataProp.initializer : undefined;
      if (!builder || builder.arguments[0]?.getText() !== ownerParam) problems.push(`${key}: data is not built from the ${ownerParam} parameter`);
      const build = m.cls ? model.members.get(`${m.cls}.buildCreateData`) : undefined;
      let sets = false;
      if (build) {
        const visit = (n: ts.Node) => {
          if (ts.isPropertyAssignment(n) && n.name.getText() === "user_id" && ts.isIdentifier(n.initializer)) sets = true;
          ts.forEachChild(n, visit);
        };
        visit(build.node);
      }
      if (!sets) problems.push(`${key}: buildCreateData does not set user_id from its owner parameter`);
    }
    return problems;
  };
}

/** createMany of relations: every accepted input has an owned source, looked up with user_id = actor, before the write. */
const relationPrecheck: Check = (model) => {
  const key = "MemoryRelationsRepository.createMany";
  const m = membersOf(model, key);
  if (!m) return [`${key}: not found`];
  const write = sitesOf(model, key)[0];
  if (!write) return [`${key}: no write site`];
  const problems: string[] = [];
  if (!actorFirst(m)) problems.push(`${key}: actor is not the first parameter`);
  if (!organizationSecond(m)) problems.push(`${key}: tenantId is not the parameter after the actor`);
  let ownedLookupBefore = false;
  const visit = (n: ts.Node) => {
    const a = accessOf(n);
    if (a && a.name === "findMany" && n.getStart() < write.node.getStart()) {
      const parent = n.parent;
      if (ts.isCallExpression(parent) && parent.arguments[0] && ts.isObjectLiteralExpression(parent.arguments[0]) && objectHasActor(parent.arguments[0], "actorUserId") && objectHasOrganization(parent.arguments[0])) ownedLookupBefore = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(m.node);
  if (!ownedLookupBefore) problems.push(`${key}: no findMany with user_id: actorUserId and the tenant_id of the credential before the write (owned-source pre-check)`);
  let usesAllowlist = false;
  let usesCap = false;
  const ids = (n: ts.Node) => {
    if (ts.isIdentifier(n) && n.text === "ALLOWED_NON_OWNED_RELATIONS") usesAllowlist = true;
    if (ts.isIdentifier(n) && n.text === "RELATION_CAP_PER_SAVE") usesCap = true;
    ts.forEachChild(n, ids);
  };
  ids(m.node);
  if (!usesAllowlist) problems.push(`${key}: no ALLOWED_NON_OWNED_RELATIONS allowlist`);
  if (!usesCap) problems.push(`${key}: no RELATION_CAP_PER_SAVE cap`);
  return problems;
};

/** updateMemoryEmbedding: a staleness guard is mandatory and the vector is bound (no Prisma.raw). */
const vectorWriteExtraFor = (key: string, missingGuard: string): Check => (model) => {
  const m = membersOf(model, key);
  if (!m) return [`${key}: not found`];
  const ids = new Set<string>();
  const strings: string[] = [];
  let prismaRaw = false;
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n)) ids.add(n.text);
    if (ts.isStringLiteral(n)) strings.push(n.text);
    const a = accessOf(n);
    if (a && a.name === "raw" && a.obj.getText() === "Prisma") prismaRaw = true;
    ts.forEachChild(n, visit);
  };
  visit(m.node);
  const problems: string[] = [];
  for (const need of ["expectedContentHash", "expectedUpdatedAt"]) if (!ids.has(need)) problems.push(`${key}: no ${need} staleness guard`);
  if (!strings.some((s) => /requires a staleness guard/.test(s))) problems.push(`${key}: does not refuse to run without a staleness guard`);
  if (prismaRaw) problems.push(`${key}: uses Prisma.raw (the vector must be bound)`);
  if (!ids.has("onlyIfMissing") || !m.node.getText().includes(missingGuard)) problems.push(`${key}: no onlyIfMissing guard on ${missingGuard}`);
  return problems;
};
const vectorWriteExtra: Check = vectorWriteExtraFor("EmbeddingsRepository.updateMemoryEmbedding", "embedding IS NULL");
const vectorWriteExtraV2: Check = vectorWriteExtraFor("EmbeddingsRepository.updateMemoryEmbeddingV2", "embedding_v2 IS NULL");

const GUARDED: Record<string, GuardedEntry> = {
  "MemoriesRepository.update": { file: "modules/memories/infrastructure/memories.repository.ts", why: "PATCH of non-embedded fields" },
  "MemoriesRepository.delete": { file: "modules/memories/infrastructure/memories.repository.ts", why: "delete by the author" },
  "MemoriesRepository.updateAccessCount": { file: "modules/memories/infrastructure/memories.repository.ts", why: "POST :id/access by the author" },
  "MemoriesRepository.updateAggregatedLocked": { file: "modules/memories/infrastructure/memories.repository.ts", why: "locked UPDATE merge (ALY-36.8)" },
  "MemoriesRepository.invalidate": { file: "modules/memories/infrastructure/memories.repository.ts", why: "supersede only the actor's row (ALY-36.9)" },
  "MemoriesRepository.relocateToTeam": { file: "modules/memories/infrastructure/memories.repository.ts", why: "relocation of the actor's own personal row" },
  "MemoriesRepository.updateWithEmbedding": { file: "modules/memories/infrastructure/memories.repository.ts", why: "PATCH with the vector in one statement (ALY-36.11)" },
  "EmbeddingsRepository.updateMemoryEmbedding": { file: "modules/embeddings/infrastructure/embeddings.repository.ts", why: "vector write/repair (ALY-36.11)", extra: vectorWriteExtra },
  "EmbeddingsRepository.updateMemoryEmbeddingV2": { file: "modules/embeddings/infrastructure/embeddings.repository.ts", why: "v2 vector write/repair (ALY-38.3)", extra: vectorWriteExtraV2 },
  "MemorySkillLinksRepository.create": { file: "modules/memories/infrastructure/memory-skill-links.repository.ts", why: "link INSERT ... SELECT guarded by m.user_id = actor" },
  "MemorySkillLinksRepository.createMany": { file: "modules/memories/infrastructure/memory-skill-links.repository.ts", why: "auto-link INSERT ... SELECT joined on m.user_id = actor" },
  "MemorySkillLinksRepository.delete": { file: "modules/memories/infrastructure/memory-skill-links.repository.ts", why: "delete by the memory author (relation filter)" },
  "MemorySkillLinksRepository.updateStrength": { file: "modules/memories/infrastructure/memory-skill-links.repository.ts", why: "update by the memory author (relation filter)" },
};

/** Inserts have no WHERE: the owner column is the actor parameter by construction. */
const OWNER_INSERT: Record<string, { file: string; why: string; check: Check }> = {
  "MemoriesRepository.insertWithVector": {
    file: "modules/memories/infrastructure/memories.repository.ts",
    why: "raw INSERT of the caller's own row with its vector",
    check: ownerInsertCheck("MemoriesRepository.insertWithVector", "userId", "raw-insert"),
  },
};

const PRECHECKED: Record<string, { file: string; why: string; check: Check }> = {
  "MemoryRelationsRepository.createMany": {
    file: "modules/memories/infrastructure/memory-relations.repository.ts",
    why: "relation rows have no user column: the source is looked up with user_id = actor before the write, non-owned targets are allowlisted and capped",
    check: relationPrecheck,
  },
};

interface ExemptEntry {
  file: string;
  reason: string;
  /** false: the entry names code that must have NO write site (a pure module) */
  hasSite: boolean;
  check: Check;
}

/** Callers of `name` (any receiver) across the model, outside of `exceptClass`. */
const callersOf = (model: Model, name: string, exceptClass?: string) =>
  model.calls.filter((c) => c.name === name && c.member.cls !== exceptClass);

const objectKeys = (obj: ts.ObjectLiteralExpression) => obj.properties.map((p) => (p.name ? p.name.getText() : "?"));

const EXEMPT: Record<string, ExemptEntry> = {
  // ALY-38.4 (D-55): offline v2 backfill job, not request bound and not acting for a user.
  "modules/embeddings/backfill.service.ts#prepareRow": {
    file: "modules/embeddings/backfill.service.ts",
    reason: "v2 backfill: writes ONLY the v2 columns of a row that still has NULL v2, matched by id AND its own user_id, and only while the embedded text hash still matches",
    hasSite: true,
    check: (model) => {
      const key = "modules/embeddings/backfill.service.ts#prepareRow";
      const m = membersOf(model, key);
      if (!m) return [`${key}: not found`];
      const sites = sitesOf(model, key);
      if (sites.length !== 1 || sites[0].kind !== "raw") return [`${key}: expected exactly one raw UPDATE of memories`];
      const sql = stripSqlComments(sites[0].sql!).replace(/\s+/g, " ").trim().toLowerCase();
      const problems: string[] = [];
      if (!/^update memories set embedding_v2 = \$\{vector\}::vector, embedding_model_v2 = \$\{label\}, embedded_at_v2 = now\(\) where /.test(sql)) problems.push(`${key}: not a v2-columns-only UPDATE`);
      if (!/\bwhere id = \$\{…\} and user_id = \$\{…\} and embedding_v2 is null and /.test(sql)) problems.push(`${key}: no id + user_id + embedding_v2 IS NULL guard`);
      if (!m.node.getText().includes("embeddedTextHashMatches(hash)")) problems.push(`${key}: no embedded-text hash guard`);
      return problems;
    },
  },
  // ALY-36.20 (AC-27, D-28; TEMA-2103): SYSTEM job acting for readers, teammates included.
  "MemoriesRepository.applyAccessBatch": {
    file: "modules/memories/infrastructure/memories.repository.ts",
    reason: "access-count flush: restricted by the reader's visibility fragment + FOR NO KEY UPDATE SKIP LOCKED, not by user_id = actor",
    hasSite: true,
    check: (model) => {
      const key = "MemoriesRepository.applyAccessBatch";
      const sites = sitesOf(model, key);
      if (sites.length !== 1 || sites[0].kind !== "raw") return [`${key}: expected exactly one raw UPDATE`];
      const problems: string[] = [];
      const m = membersOf(model, key)!;
      const sqls: string[] = [];
      const calls: string[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) sqls.push(stripSqlComments(renderTemplate(n)));
        if (ts.isCallExpression(n)) calls.push(unwrap(n.expression).getText());
        ts.forEachChild(n, visit);
      };
      visit(m.node);
      const all = sqls.join("\n");
      if (!calls.includes("buildVisibilityFragment")) problems.push(`${key}: no buildVisibilityFragment(...) restriction`);
      if (!/FOR NO KEY UPDATE OF m SKIP LOCKED/i.test(all)) problems.push(`${key}: no FOR NO KEY UPDATE SKIP LOCKED`);
      if (!/ORDER BY m\.id/i.test(all)) problems.push(`${key}: no ordered lock`);
      if (!/LEAST\(v\.t,/i.test(all)) problems.push(`${key}: last_accessed is not clamped`);
      // the visibility fragment is applied to the SELECT that decides which ids are written
      const update = sites[0].sql!; // comments already stripped
      if (!/WHERE\s+m\.id\s*=\s*v\.id/i.test(update)) problems.push(`${key}: the UPDATE is not joined to the locked, visible ids`);
      // only counters change
      const setPart = /\bSET\b([\s\S]*?)\bFROM\b/i.exec(update)?.[1] ?? "";
      const cols = [...setPart.matchAll(/\b(\w+)\s*=/g)].map((x) => x[1]);
      if (cols.sort().join(",") !== "access_count,last_accessed") problems.push(`${key}: SET touches ${cols.join(",")} (only access_count,last_accessed allowed)`);
      return problems;
    },
  },
  // Retention cron: archives other users' rows by policy.
  "MemoryRetentionService.archiveStaleMemories": {
    file: "modules/memories/memory-retention.service.ts",
    reason: "retention sweep archives by policy (no actor); reachable only from the retention service; sets archived_at/updated_at only; pinned, preferences, invalidated and recently accessed rows are excluded in the WHERE",
    hasSite: true,
    check: (model) => {
      const key = "MemoryRetentionService.archiveStaleMemories";
      const sites = sitesOf(model, key);
      const problems: string[] = [];
      if (sites.length !== 1 || sites[0].op !== "updateMany" || !sites[0].call) return [`${key}: expected exactly one direct memory.updateMany`];
      const arg = sites[0].call.arguments[0];
      if (!arg || !ts.isObjectLiteralExpression(arg)) return [`${key}: updateMany argument is not an object literal`];
      const prop = (obj: ts.ObjectLiteralExpression, name: string) => obj.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === name)?.initializer;
      const data = prop(arg, "data");
      const where = prop(arg, "where");
      if (!data || !ts.isObjectLiteralExpression(data)) return [`${key}: no literal data`];
      if (objectKeys(data).sort().join(",") !== "archived_at,updated_at") problems.push(`${key}: data writes ${objectKeys(data).join(",")} (only archived_at,updated_at allowed)`);
      if (!where || !ts.isObjectLiteralExpression(where)) return [...problems, `${key}: no literal where`];
      for (const need of ["id", "archived_at", "invalidated_at", "last_accessed", "NOT"]) if (!objectKeys(where).includes(need)) problems.push(`${key}: where lacks ${need}`);
      if (prop(where, "archived_at")?.kind !== ts.SyntaxKind.NullKeyword) problems.push(`${key}: where.archived_at is not null`);
      if (prop(where, "invalidated_at")?.kind !== ts.SyntaxKind.NullKeyword) problems.push(`${key}: where.invalidated_at is not null`);
      const idIn = prop(where, "id");
      if (!idIn || !ts.isObjectLiteralExpression(idIn) || objectKeys(idIn).join(",") !== "in") problems.push(`${key}: where.id is not { in: [...] }`);
      const last = prop(where, "last_accessed");
      if (!last || !ts.isObjectLiteralExpression(last) || objectKeys(last).join(",") !== "lt") problems.push(`${key}: where.last_accessed is not { lt: ... } (hard keep)`);
      // NOT: { OR: [ { sector: "preferences" }, { pinned: true } ] } -- OR semantics: a row that is
      // EITHER preferences OR pinned is excluded. An AND form ({ sector, pinned } in one object) would
      // exclude only rows that are both, and is rejected here.
      const not = prop(where, "NOT");
      const or = not && ts.isObjectLiteralExpression(not) && objectKeys(not).join(",") === "OR" ? prop(not, "OR") : undefined;
      const branch = (el: ts.Expression, name: string, ok: (v: ts.Expression) => boolean) =>
        ts.isObjectLiteralExpression(el) && objectKeys(el).join(",") === name && ok(prop(el, name)!);
      const isPrefs = (el: ts.Expression) => branch(el, "sector", (v) => ts.isStringLiteral(v) && v.text === "preferences");
      const isPinned = (el: ts.Expression) => branch(el, "pinned", (v) => v.kind === ts.SyntaxKind.TrueKeyword);
      const els = or && ts.isArrayLiteralExpression(or) ? [...or.elements] : [];
      if (els.length !== 2 || !els.some(isPrefs) || !els.some(isPinned)) problems.push(`${key}: where.NOT must be exactly { OR: [ { sector: "preferences" }, { pinned: true } ] }`);
      // only reachable from the retention service: every caller is inside MemoryRetentionService
      const outside = callersOf(model, "archiveStaleMemories", "MemoryRetentionService").map((c) => c.member.key);
      if (outside.length > 0) problems.push(`${key}: called from outside the retention service: ${outside.join(", ")}`);
      return problems;
    },
  },
  // Account deletion.
  "UsersRepository.deleteInTenant": {
    file: "modules/users/infrastructure/users.repository.ts",
    reason: "account deletion removes the deleted user's own memories, by that user's id, after the tenant-membership check",
    hasSite: true,
    check: (model) => {
      const key = "UsersRepository.deleteInTenant";
      const m = membersOf(model, key);
      const sites = sitesOf(model, key);
      if (!m) return [`${key}: not found`];
      if (sites.length !== 1 || sites[0].op !== "deleteMany" || sites[0].delegate !== "memory" || !sites[0].call) return [`${key}: expected exactly one direct memory.deleteMany`];
      const problems: string[] = [];
      const idParam = m.params[1];
      const arg = sites[0].call.arguments[0];
      const where = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "where") : undefined;
      const whereObj = where && ts.isObjectLiteralExpression(where.initializer) ? where.initializer : undefined;
      if (!whereObj || objectKeys(whereObj).join(",") !== "user_id") problems.push(`${key}: where must be exactly { user_id }`);
      else {
        const v = (whereObj.properties[0] as ts.PropertyAssignment).initializer;
        if (!ts.isIdentifier(v) || v.text !== idParam) problems.push(`${key}: where user_id is not the deleted user's id parameter (${idParam})`);
      }
      // the same transaction marks that same user deleted, and the tenant membership is verified first
      let deletesSameUser = false;
      let membershipFirst = false;
      let lockPos = -1;
      let countPos = -1;
      let partialBranchPos = -1;
      const writeStart = sites[0].node.getStart();
      const visit = (n: ts.Node) => {
        const a = accessOf(n);
        if (a && a.name === "update" && accessOf(a.obj)?.name === "user" && ts.isCallExpression(n.parent)) {
          const call = n.parent.arguments[0];
          const field = (obj: ts.Node | undefined, name: string) => (obj && ts.isObjectLiteralExpression(obj) ? obj.properties.find((p) => p.name?.getText() === name) : undefined);
          const where = call && ts.isObjectLiteralExpression(call) ? field(call, "where") : undefined;
          const data = call && ts.isObjectLiteralExpression(call) ? field(call, "data") : undefined;
          const whereObj = where && ts.isPropertyAssignment(where) ? where.initializer : undefined;
          const idOnly = whereObj && ts.isObjectLiteralExpression(whereObj) && whereObj.properties.length === 1 && ts.isShorthandPropertyAssignment(whereObj.properties[0]) && whereObj.properties[0].name.text === idParam;
          const status = data && ts.isPropertyAssignment(data) && ts.isObjectLiteralExpression(data.initializer) ? field(data.initializer, "status") : undefined;
          const statusValue = status && ts.isPropertyAssignment(status) ? unwrap(status.initializer) : undefined;
          if (idOnly && statusValue && ts.isStringLiteral(statusValue) && statusValue.text === "deleted") deletesSameUser = true;
        }
        if (a && a.name === "getByTenant" && ts.isCallExpression(n.parent) && n.getStart() < writeStart) membershipFirst = true;
        if (a && a.name === "lockUserRow" && ts.isCallExpression(n.parent)) lockPos = n.getStart();
        if (a && a.name === "count" && accessOf(a.obj)?.name === "tenantUser" && ts.isCallExpression(n.parent)) countPos = n.getStart();
        if (a && a.name === "removeFromTenantOnly" && ts.isCallExpression(n.parent)) partialBranchPos = n.getStart();
        ts.forEachChild(n, visit);
      };
      visit(m.node);
      if (!deletesSameUser) problems.push(`${key}: the transaction does not mark the same user id as deleted`);
      if (!membershipFirst) problems.push(`${key}: getByTenant membership check does not precede the delete`);
      // ALY-214 D-01: user row lock, then the other-usable-membership count, then the partial branch, all before the full-path write
      if (lockPos < 0 || lockPos > writeStart) problems.push(`${key}: lockUserRow does not precede the delete`);
      if (countPos < 0 || countPos < lockPos || countPos > writeStart) problems.push(`${key}: the other-membership count must follow the lock and precede the delete`);
      if (partialBranchPos < countPos || partialBranchPos > writeStart) problems.push(`${key}: the partial branch (removeFromTenantOnly) must follow the count and precede the full-path delete`);
      return problems;
    },
  },
  // Partial account removal (ALY-214 D-02): tenant A only.
  "UsersRepository.removeFromTenantOnly": {
    file: "modules/users/infrastructure/users.repository.ts",
    reason: "partial removal of a user from one tenant deletes only that tenant's memories, never the user's memories in other tenants",
    hasSite: true,
    check: (model) => {
      const key = "UsersRepository.removeFromTenantOnly";
      const m = membersOf(model, key);
      if (!m) return [`${key}: not found`];
      const sites = sitesOf(model, key);
      const problems: string[] = [];
      if (sites.length !== 1 || sites[0].op !== "deleteMany" || sites[0].delegate !== "memory" || !sites[0].call) return [`${key}: expected exactly one direct memory.deleteMany`];
      const arg = sites[0].call.arguments[0];
      const where = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "where") : undefined;
      const whereObj = where && ts.isObjectLiteralExpression(where.initializer) ? where.initializer : undefined;
      if (!whereObj || !objectKeys(whereObj).includes("tenant_id") || !objectKeys(whereObj).includes("user_id")) problems.push(`${key}: memory.deleteMany where must carry both user_id and tenant_id (never a global user_id wipe)`);
      // user-global rows and the user's status are off limits to the partial path; an access token belongs to one
      // organization (ALY-331 D-01), so only a delete of the tokens of this person AND this organization is allowed
      const TOKENS_HERE = "tx.authPat.deleteMany({ where: { user_id: id, tenant_id: tenantId } })";
      const BANNED = new Set(["todoItem", "userLlmProvider", "userCoreDocument", "userCoreDocuments"]);
      const visit = (n: ts.Node) => {
        const a = accessOf(n);
        if (a?.name === "authPat" && n.parent?.parent?.getText().replace(/\s+/g, " ") !== TOKENS_HERE) problems.push(`${key}: touches access tokens outside this organization`);
        if (a && BANNED.has(a.name)) problems.push(`${key}: touches user-global data (${a.name})`);
        if (a && a.name === "update" && accessOf(a.obj)?.name === "user") problems.push(`${key}: must not update the user row`);
        ts.forEachChild(n, visit);
      };
      visit(m.node);
      return problems;
    },
  },
  // ALY-245 (BR-02..BR-04): self-service account deletion erases the caller's own memories.
  "AccountRepository.deletePersonalData": {
    file: "modules/account/account.repository.ts",
    reason: "account deletion: deletes ONLY the rows whose user_id is the deleting user (where { user_id: userId }); reached only from AccountDeletionService, whose userId is the authenticated caller",
    hasSite: true,
    check: (model) => {
      const key = "AccountRepository.deletePersonalData";
      const sites = sitesOf(model, key).filter((s) => s.delegate === "memory");
      if (sites.length !== 1 || sites[0].op !== "deleteMany" || !sites[0].call) return [`${key}: expected exactly one direct memory.deleteMany`];
      const arg = sites[0].call.arguments[0];
      const where = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "where")?.initializer : undefined;
      if (!where || where.getText().replace(/\s+/g, " ") !== "{ user_id: userId }") return [`${key}: where is not exactly { user_id: userId }`];
      return [];
    },
  },
};

// ─── Rules over a model (also fed with fixtures by the negative tests) ──────

function siteKey(s: Site) {
  return s.member.key;
}

/** Writes found in the model that are in no registry. */
function unregisteredWrites(model: Model, registered: Set<string>): string[] {
  return [...new Set(model.sites.map(siteKey))].filter((k) => !registered.has(k)).sort();
}

/** Problems of the GUARDED entries: actor first, guard inside each write of the method. */
function guardedProblems(model: Model, key: string, entry: GuardedEntry): string[] {
  const m = membersOf(model, key);
  if (!m) return [`${key}: not found`];
  if (m.rel !== entry.file) return [`${key}: expected in ${entry.file}, found in ${m.rel}`];
  const sites = sitesOf(model, key);
  if (sites.length === 0) return [`${key}: no write site found (the entry is stale)`];
  const problems: string[] = [];
  if (!actorFirst(m)) problems.push(`${key}: actorUserId is not the first parameter (after an optional tx)`);
  if (!organizationSecond(m)) problems.push(`${key}: tenantId is not the parameter after the actor`);
  for (const s of sites) problems.push(...siteGuardProblems(s));
  if (entry.extra) problems.push(...entry.extra(model));
  return problems;
}

// Mutation paths -----------------------------------------------------------

interface PathExemption {
  reason: string;
  /** e.g. "ALY-36.22 follow-up" when the exemption is time-boxed */
  followUp?: string;
  check: Check;
}

const isRepositoryClass = (cls: string | null) => !!cls && /Repository$/.test(cls);

/** Position of the first call (in source order) of `m` that is, or reaches, a memory write. */
function firstWriteStart(model: Model, m: Member): number | undefined {
  const starts: number[] = [];
  for (const s of model.sites) if (s.member.key === m.key) starts.push(s.node.getStart());
  for (const c of model.calls) {
    if (c.member.key !== m.key) continue;
    if (c.targets.some((cls) => model.writeReaching.has(`${cls}.${c.name}`) && `${cls}.${c.name}` !== m.key)) starts.push(c.node.getStart());
  }
  return starts.length ? Math.min(...starts) : undefined;
}

function isRequireOwnedCall(c: CallRef): boolean {
  return c.name === "requireOwned";
}

/**
 * The awaited requireOwned must be a TOP-LEVEL statement of the method body (`await this.x.requireOwned(..)`
 * or `const r = await this.x.requireOwned(..)`), so no branch, closure, ternary or `.catch/.then` chain can
 * skip or swallow it. The receiver is `this` or a `this.<dependency>`.
 */
function isTopLevelOwned(c: CallRef): boolean {
  const callee = unwrap(c.node.expression);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "requireOwned") return false;
  const recv = unwrap(callee.expression);
  const thisBased = recv.kind === ts.SyntaxKind.ThisKeyword || (ts.isPropertyAccessExpression(recv) && recv.expression.kind === ts.SyntaxKind.ThisKeyword);
  if (!thisBased) return false;
  let p: ts.Node = c.node;
  while (ts.isParenthesizedExpression(p.parent)) p = p.parent;
  if (!ts.isAwaitExpression(p.parent)) return false;
  const aw = p.parent;
  let stmt: ts.Node | undefined;
  if (ts.isExpressionStatement(aw.parent)) stmt = aw.parent;
  else if (ts.isVariableDeclaration(aw.parent) && aw.parent.initializer === aw && ts.isVariableDeclarationList(aw.parent.parent) && ts.isVariableStatement(aw.parent.parent.parent)) stmt = aw.parent.parent.parent;
  if (!stmt) return false;
  const body = (c.member.node as ts.Node & { body?: ts.Node }).body;
  return !!body && ts.isBlock(body) && stmt.parent === body;
}

/** Problems of a mutation path that must authorize itself: requireOwned awaited before the first write. */
function ownershipProblems(model: Model, m: Member): string[] {
  const write = firstWriteStart(model, m);
  if (write === undefined) return [];
  const owned = model.calls.filter((c) => c.member.key === m.key && isRequireOwnedCall(c));
  if (owned.length === 0) return [`${m.key}: reaches a memory write without requireOwned`];
  const awaited = owned.filter((c) => c.awaited);
  if (awaited.length === 0) return [`${m.key}: requireOwned is not awaited`];
  const top = awaited.filter(isTopLevelOwned);
  if (top.length === 0) return [`${m.key}: requireOwned is not a top-level awaited statement of the method body (conditional, in a closure, or chained)`];
  if (Math.min(...top.map((c) => c.node.getStart())) > write) return [`${m.key}: requireOwned comes after the first write-reaching call`];
  return [];
}

function getVisibleProblems(model: Model, m: Member): string[] {
  const direct = model.getVisibleRefs.some((r) => r.member.key === m.key);
  const viaCalls = model.visibleReaching.has(m.key) && !direct;
  if (direct) return [`${m.key}: uses getVisible on a mutation path`];
  if (viaCalls) return [`${m.key}: reaches getVisible through a helper on a mutation path`];
  return [];
}

/** Public, non-repository members that reach a memory write, plus every mutating-decorated handler. */
function mutationPaths(model: Model): Member[] {
  return [...model.members.values()].filter((m) => {
    if (isRepositoryClass(m.cls) || m.cls === null || m.name === "constructor") return false;
    const mutating = m.decorators.some((d) => MUTATION_DECORATORS.has(d));
    if (mutating) return true;
    return !m.isPrivate && model.writeReaching.has(m.key);
  });
}

function mutationPathProblems(model: Model, exemptions: Record<string, PathExemption>): string[] {
  const problems: string[] = [];
  const paths = mutationPaths(model);
  // handlers delegating to a checked path are fine; a path is OK when owned or exempt
  const okOwned = new Map<string, boolean>();
  const okPath = (m: Member): boolean => {
    const cached = okOwned.get(m.key);
    if (cached !== undefined) return cached;
    const ok = ownershipProblems(model, m).length === 0 || m.key in exemptions;
    okOwned.set(m.key, ok);
    return ok;
  };
  for (const m of paths) {
    problems.push(...getVisibleProblems(model, m));
    if (!model.writeReaching.has(m.key)) continue; // a mutating-decorated handler that writes no memory
    const own = ownershipProblems(model, m);
    if (own.length === 0 || m.key in exemptions) continue;
    // a controller handler is fine when everything it calls that writes is itself a checked path
    if (m.decorators.some((d) => MUTATION_DECORATORS.has(d))) {
      const callees = model.calls
        .filter((c) => c.member.key === m.key)
        .flatMap((c) => c.targets.map((cls) => `${cls}.${c.name}`))
        .filter((k) => model.writeReaching.has(k) && k !== m.key && model.members.has(k));
      if (callees.length > 0 && callees.every((k) => okPath(model.members.get(k)!))) continue;
    }
    problems.push(...own);
  }
  return problems;
}

/** getVisible callers outside of the declared read paths. */
function unexpectedGetVisible(model: Model, allowed: string[]): string[] {
  return [
    ...new Set(
      model.getVisibleRefs
        .filter((r) => !(r.member.name === "getVisible" && isRepositoryClass(r.member.cls)))
        .map((r) => r.member.key)
        .filter((k) => !allowed.includes(k)),
    ),
  ].sort();
}

// ─── Real run over the repository ──────────────────────────────────────────

const schemaText = fs.readFileSync(path.join(REPO_ROOT, "prisma/schema.prisma"), "utf8");
const DELEGATES = delegatesFromSchema(schemaText);
const SOURCES = listSources();
/** getVisible is legitimate only here: the read paths and requireOwned itself (403 vs 404). */
const GET_VISIBLE_ALLOWED = ["MemoriesService.getReadable", "MemoriesService.requireOwned", "MemoryGraphService.assertVisible"];
const MODEL_OPTIONS: ModelOptions = { allowedVisible: GET_VISIBLE_ALLOWED, exemptWriters: Object.keys(EXEMPT) };
const MODEL = buildModel(SOURCES, DELEGATES, MODEL_OPTIONS);

const SERVICE_FILES = "modules/memories";

/**
 * Service/controller paths that reach a memory write without an awaited requireOwned. Each one has a
 * reason and a REAL check; none may be time-boxed away silently (followUp names the ticket).
 */
const actorPassthrough =
  (key: string, opts: { allowTx?: boolean } = {}): Check =>
  (model) => {
    // Every REPOSITORY write call reached from this path (through its own class's helpers) passes the
    // caller-derived actor first (after an optional tx), and the callee is a registered write.
    const m = membersOf(model, key);
    if (!m) return [`${key}: not found`];
    const problems: string[] = [];
    const registered = new Set([...Object.keys(GUARDED), ...Object.keys(OWNER_INSERT), ...Object.keys(PRECHECKED), ...Object.keys(EXEMPT)]);
    const seen = new Set<string>([key]);
    const queue = [m];
    let writes = 0;
    while (queue.length) {
      const cur = queue.shift()!;
      for (const c of model.calls.filter((x) => x.member.key === cur.key)) {
        for (const cls of c.targets) {
          const target = `${cls}.${c.name}`;
          if (!model.writeReaching.has(target) || target === cur.key) continue;
          if (!isRepositoryClass(cls)) {
            // a helper of the same class is followed; another service is checked on its own entry
            if (cls === cur.cls && !seen.has(target)) {
              seen.add(target);
              queue.push(model.members.get(target)!);
            }
            continue;
          }
          writes++;
          const args = [...c.node.arguments];
          if (opts.allowTx && args[0] && args[0].getText() === "tx") args.shift();
          const first = args[0]?.getText() ?? "";
          if (!/^(actorUserId|userId|scope\.userId|ctx\.userId|input\.userId|this\.userId)$/.test(first)) problems.push(`${cur.key}: ${c.name}(${first}, ...) does not pass the caller as actor`);
          // an owner insert carries the organization in its data instead (requireOrganization in the repository)
          const ownerInsert = !(target in GUARDED) && !(target in PRECHECKED);
          if (!ownerInsert && !/^(tenantId|(scope|ctx|input)\.tenantId)$/.test(args[1]?.getText() ?? "")) problems.push(`${cur.key}: ${c.name} does not pass the organization of the caller after the actor`);
          if (!registered.has(target) && !isInternalWriter(model, model.members.get(target))) problems.push(`${cur.key}: calls ${target}, which is not a registered write`);
        }
      }
    }
    if (writes === 0) problems.push(`${key}: no repository write call found (the exemption is stale)`);
    return problems;
  };

/** A repository method that only reaches a registered write through its own class (createUnlessExactDuplicate -> insertWithVector). */
function isInternalWriter(model: Model, m: Member | undefined): boolean {
  if (!m || !m.cls) return false;
  const calls = model.calls.filter((c) => c.member.key === m.key && c.targets.includes(m.cls!));
  return calls.some((c) => `${m.cls}.${c.name}` in OWNER_INSERT || `${m.cls}.${c.name}` in GUARDED);
}

const PATH_EXEMPT: Record<string, PathExemption> = {
  "RelocationService.applyRelocations": {
    reason: "authorizes the WHOLE batch before any write, in a loop (all-or-nothing): per item getOwned, then an awaited requireOwned for anything not owned; requireOwned sits inside the loop, so it is not a top-level statement of the body",
    check: (model) => {
      const key = "RelocationService.applyRelocations";
      const m = membersOf(model, key);
      const body = m && (m.node as ts.MethodDeclaration).body;
      if (!m || !body) return [`${key}: not found`];
      const problems: string[] = [];
      const loops = body.statements.filter((st): st is ts.ForOfStatement => ts.isForOfStatement(st) && st.expression.getText() === "items");
      if (loops.length !== 2) return [`${key}: expected two top-level for-of loops over items (authorize, then apply)`];
      const [authorize, apply] = loops;
      const stmts = ts.isBlock(authorize.statement) ? [...authorize.statement.statements] : [];
      const awaitedCall = (st: ts.Statement, name: string) => {
        const e = ts.isExpressionStatement(st) ? st.expression : ts.isVariableStatement(st) ? st.declarationList.declarations[0]?.initializer : undefined;
        if (!e || !ts.isAwaitExpression(e) || !ts.isCallExpression(e.expression)) return false;
        const callee = unwrap(e.expression.expression);
        return ts.isPropertyAccessExpression(callee) && callee.name.text === name;
      };
      const ownIdx = stmts.findIndex((st) => awaitedCall(st, "getOwned"));
      const skipIdx = stmts.findIndex((st) => ts.isIfStatement(st) && st.expression.getText() === "own" && (ts.isContinueStatement(st.thenStatement) || (ts.isBlock(st.thenStatement) && st.thenStatement.statements.length === 1 && ts.isContinueStatement(st.thenStatement.statements[0]))));
      const reqIdx = stmts.findIndex((st) => awaitedCall(st, "requireOwned"));
      if (ownIdx < 0 || skipIdx < ownIdx || reqIdx < skipIdx) problems.push(`${key}: the authorize loop must be getOwned, then 'if (own) continue', then an awaited requireOwned (top-level statements of the loop)`);
      if (!stmts.every((st) => !ts.isTryStatement(st))) problems.push(`${key}: the authorize loop swallows errors (try)`);
      const write = firstWriteStart(model, m);
      if (write === undefined || write < authorize.end) problems.push(`${key}: a write-reaching call precedes the end of the authorize loop`);
      if (write !== undefined && !(write >= apply.getStart() && write <= apply.end)) problems.push(`${key}: the first write is not inside the apply loop`);
      return problems;
    },
  },
  "SmartMemoryService.save": {
    reason: "create path: the saver writes only rows they author (insert with user_id = actor); every non-insert write goes through a GUARDED repository method with the actor as first argument",
    check: actorPassthrough("SmartMemoryService.save"),
  },
  "MemorySkillLinkService.autoLinkSkills": {
    reason: "post-save helper on the memory just created by the saver: createMany joins memories.user_id = actor in SQL",
    check: actorPassthrough("MemorySkillLinkService.autoLinkSkills"),
  },
  "RelationClassifierService.classifyAndLink": {
    reason: "post-save helper: invalidate/createMany pass the saver as actor; invalidation is author-guarded in SQL and relations toward non-owned targets are allowlisted and capped in the repository",
    check: actorPassthrough("RelationClassifierService.classifyAndLink", { allowTx: true }),
  },
  "RelationClassifierService.linkDecided": {
    reason: "post-save helper (merged decision): same actor-guarded persistLinks as classifyAndLink; invalidate/createMany pass the saver, non-owned targets allowlisted and capped in the repository",
    check: actorPassthrough("RelationClassifierService.linkDecided", { allowTx: true }),
  },
  "MemoryApplyPath.applyAggregatedUpdate": {
    reason: "shared apply path (save and relocation): the locked UPDATE carries the actor; callers authorize first",
    check: actorPassthrough("MemoryApplyPath.applyAggregatedUpdate"),
  },
  "MemoryApplyPath.repairOwnTargetIfMissing": {
    reason: "repairs only the actor's own row (vector write is author-guarded)",
    check: actorPassthrough("MemoryApplyPath.repairOwnTargetIfMissing"),
  },
  "MemoryApplyPath.repairVector": {
    reason: "vector repair passes the actor; the write is author-guarded and hash-guarded",
    check: actorPassthrough("MemoryApplyPath.repairVector"),
  },
  "MemoryApplyPath.persistSupersede": {
    reason: "invalidation and relation write pass the actor; both are author-guarded in the repository",
    check: actorPassthrough("MemoryApplyPath.persistSupersede", { allowTx: true }),
  },
  "EmbeddingsController.indexMemories": {
    reason: "POST /embeddings/index/memories reads only the caller's own rows (getMemoriesWithoutEmbedding(userId)) and writes each vector with the caller as actor plus a hash guard",
    check: (model) => {
      const key = "EmbeddingsController.indexMemories";
      const problems = actorPassthrough(key)(model);
      const reads = model.calls.filter((c) => c.member.key === key && c.name === "getMemoriesWithoutEmbedding");
      if (reads.length !== 1 || reads[0].node.arguments[0]?.getText() !== "userId" || reads[0].node.arguments[1]?.getText() !== "tenantId") problems.push(`${key}: does not read only the caller's own rows`);
      return problems;
    },
  },
};

// ─── Specs ─────────────────────────────────────────────────────────────────

const fixtureModel = (files: Record<string, string>, delegates: string[] = ["memory", "memoryRelation", "memorySkillLink"]) =>
  buildModel(Object.entries(files).map(([rel, text]) => ({ rel, text })), delegates);

const fixtureRepo = (body: string, extraMembers = "") => `
  export class FooRepository {
    constructor(private readonly prisma: PrismaService) {}
    ${body}
    ${extraMembers}
  }`;

describe("mutation guards (architecture ratchet)", () => {
  describe("the scan itself", () => {
    it("reads the delegates from the schema and covers every src file once", () => {
      expect([...DELEGATES].sort()).toEqual(["memory", "memoryRelation", "memorySkillLink"]);
      expect(SOURCES.length).toBeGreaterThan(200);
      expect(SOURCES.some((s) => s.rel.startsWith("test/"))).toBe(false);
      expect(SOURCES.some((s) => s.rel.endsWith(".spec.ts"))).toBe(false);
      expect(SOURCES.some((s) => s.rel === "modules/users/infrastructure/users.repository.ts")).toBe(true);
    });

    it("is not vacuous: finds the known write methods in every repository", () => {
      const keys = new Set(MODEL.sites.map(siteKey));
      for (const k of [...Object.keys(GUARDED), ...Object.keys(OWNER_INSERT), ...Object.keys(PRECHECKED), "MemoriesRepository.applyAccessBatch", "MemoryRetentionService.archiveStaleMemories", "UsersRepository.deleteInTenant", "UsersRepository.removeFromTenantOnly"]) {
        expect(keys).toContain(k);
      }
    });

    it("the old PENDING_ACTOR_GUARD table is gone: nothing is allowed to be 'pending'", () => {
      // The table was emptied by ALY-36.13 and is deleted here (ALY-36.22). A write that is neither
      // guarded nor exempt is a violation now, with no third category.
      const registered = new Set([...Object.keys(GUARDED), ...Object.keys(OWNER_INSERT), ...Object.keys(PRECHECKED), ...Object.keys(EXEMPT)]);
      expect(unregisteredWrites(MODEL, registered)).toEqual([]);
      expect(fs.readFileSync(__filename, "utf8").match(/const\s+PENDING_ACTOR_GUARD\b/)).toBeNull();
    });
  });

  // ─── detection: negative tests ───────────────────────────────────────────
  describe("write detection (negative tests: each bad pattern is found)", () => {
    const sitesOfSource = (body: string) => fixtureModel({ "x/foo.repository.ts": fixtureRepo(body) }).sites.map((s) => `${s.kind}:${s.op ?? s.verb}`);

    it.each([
      ["property access", "w(id) { return this.prisma.memory.update({ where: { id }, data: {} }); }", "prisma:update"],
      ["element access on the client", `w(id) { return this.prisma["memory"].update({ where: { id }, data: {} }); }`, "prisma:update"],
      ["element access on the operation", `w(id) { return this.prisma.memory["deleteMany"]({ where: { id } }); }`, "prisma:deleteMany"],
      ["alias", "w(id) { const m = this.prisma.memory; return m.update({ where: { id }, data: {} }); }", "prisma:update"],
      ["alias of an alias", "w(id) { const a = this.prisma.memory; const b = a; return b.delete({ where: { id } }); }", "prisma:delete"],
      ["destructured delegate", "w(id) { const { memory } = this.prisma; return memory.updateMany({ where: { id }, data: {} }); }", "prisma:updateMany"],
      ["renamed destructured delegate", "w(id) { const { memory: mem } = this.prisma; return mem.create({ data: {} }); }", "prisma:create"],
      ["destructured operation", "w(id) { const { update } = this.prisma.memory; return update({ where: { id }, data: {} }); }", "prisma:update"],
      ["tx client in a $transaction callback", "w(id) { return this.prisma.$transaction(async (tx) => tx.memory.deleteMany({ where: { id } })); }", "prisma:deleteMany"],
      ["parameter destructuring", "w(id) { return this.prisma.$transaction(async ({ memory }) => memory.upsert({ where: { id }, create: {}, update: {} })); }", "prisma:upsert"],
      ["reference without a call (bind)", "w(id) { return this.prisma.memory.update.bind(this.prisma.memory); }", "prisma:update"],
      ["relation model", "w(id) { return this.prisma.memoryRelation.createMany({ data: [] }); }", "prisma:createMany"],
      ["skill link model", "w(id) { return this.prisma.memorySkillLink.deleteMany({ where: {} }); }", "prisma:deleteMany"],
      ["tagged template UPDATE", "w(id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE memories SET x = 1 WHERE id = ${id}`); }", "raw:UPDATE"],
      ["quoted table", 'w(id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE "memories" SET x = 1`); }', "raw:UPDATE"],
      ["schema-qualified quoted table", 'w(id) { return this.prisma.$executeRaw(Prisma.sql`update "public"."memories" set x = 1`); }', "raw:UPDATE"],
      ["lower case", "w(id) { return this.prisma.$executeRaw(Prisma.sql`update memories set x = 1`); }", "raw:UPDATE"],
      ["mixed case", "w(id) { return this.prisma.$executeRaw(Prisma.sql`UpDaTe MeMoRiEs SeT x = 1`); }", "raw:UPDATE"],
      ["INSERT INTO quoted", 'w(id) { return this.prisma.$queryRaw(Prisma.sql`INSERT INTO "memories" (id) VALUES (${id})`); }', "raw:INSERT INTO"],
      ["line breaks", "w(id) { return this.prisma.$executeRaw(Prisma.sql`DELETE\n   FROM\n memory_relations WHERE id = ${id}`); }", "raw:DELETE FROM"],
      ["backtick-quoted table", "w(id) { return this.prisma.$executeRaw(Prisma.sql`DELETE FROM \\`memory_skill_links\\``); }", "raw:DELETE FROM"],
      ["CTE write", "w(id) { return this.prisma.$queryRaw(Prisma.sql`WITH x AS (UPDATE memories SET a = 1 RETURNING id) SELECT * FROM x`); }", "raw:UPDATE"],
      ["Unsafe call with a string literal", `w(id) { return this.prisma.$executeRawUnsafe("update memories set x = 1"); }`, "raw:UPDATE"],
      ["MERGE INTO", "w(id) { return this.prisma.$executeRaw(Prisma.sql`MERGE INTO memories m USING src s ON m.id = s.id WHEN MATCHED THEN DELETE`); }", "raw:MERGE INTO"],
      ["TRUNCATE", "w(id) { return this.prisma.$executeRaw(Prisma.sql`TRUNCATE memories`); }", "raw:TRUNCATE"],
      ["TRUNCATE TABLE", 'w(id) { return this.prisma.$executeRaw(Prisma.sql`truncate table "memory_relations" cascade`); }', "raw:TRUNCATE TABLE"],
      ["COPY ... FROM", "w(id) { return this.prisma.$executeRaw(Prisma.sql`COPY memories (id) FROM STDIN`); }", "raw:COPY"],
      ["UPDATE ONLY", "w(id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE ONLY memories SET x = 1`); }", "raw:UPDATE"],
      ["DELETE FROM ONLY", "w(id) { return this.prisma.$executeRaw(Prisma.sql`DELETE FROM ONLY memories`); }", "raw:DELETE FROM"],
      ["any schema prefix", "w(id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE tenant_a.memories SET x = 1`); }", "raw:UPDATE"],
      ["any quoted schema prefix", 'w(id) { return this.prisma.$executeRaw(Prisma.sql`DELETE FROM "app"."memory_skill_links"`); }', "raw:DELETE FROM"],
      ["untagged template assigned first", "w(id) { const q = `DELETE FROM memories WHERE id = '${id}'`; return this.prisma.$executeRawUnsafe(q); }", "raw:DELETE FROM"],
    ])("%s", (_label, body, expected) => {
      expect(sitesOfSource(body)).toContain(expected);
    });

    it.each([
      ["a comment", "w(id) { // this.prisma.memory.update(...) and UPDATE memories\n /* DELETE FROM memories */ return 1; }"],
      ["a JSDoc block", "/** UPDATE memories SET x; this.prisma.memory.delete() */ w(id) { return 1; }"],
      ["a plain string literal", `w(id) { return "UPDATE memories SET x = 1, prisma.memory.update"; }`],
      ["a log message", "w(id) { this.logger.warn('failed to INSERT INTO memories'); return 1; }"],
      ["a SQL comment inside a template", "w(id) { return this.prisma.$queryRaw(Prisma.sql`SELECT 1 -- UPDATE memories\n /* DELETE FROM memories */`); }"],
      ["COPY ... TO (a read)", "w(id) { return this.prisma.$executeRaw(Prisma.sql`COPY memories TO STDOUT`); }"],
      ["a read", "w(id) { return this.prisma.memory.findMany({ where: { id } }); }"],
      ["a SELECT ... FOR UPDATE", "w(id) { return this.prisma.$queryRaw(Prisma.sql`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`); }"],
      ["another table", "w(id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE memories_archive SET x = 1`); }"],
      ["another model", "w(id) { return this.prisma.user.update({ where: { id }, data: {} }); }"],
    ])("does not trigger on %s", (_label, body) => {
      expect(sitesOfSource(body)).toEqual([]);
    });
  });

  // ─── GUARDED / EXEMPT: the real registry ─────────────────────────────────
  describe("AC-34: every write to the memory tables is guarded or exempt (repo-wide)", () => {
    it("no write exists outside the registries", () => {
      const registered = new Set([...Object.keys(GUARDED), ...Object.keys(OWNER_INSERT), ...Object.keys(PRECHECKED), ...Object.keys(EXEMPT)]);
      expect(unregisteredWrites(MODEL, registered)).toEqual([]);
    });

    it("a write is registered in exactly one registry", () => {
      const all = [...Object.keys(GUARDED), ...Object.keys(OWNER_INSERT), ...Object.keys(PRECHECKED), ...Object.keys(EXEMPT)];
      expect(all.length).toBe(new Set(all).size);
    });

    it.each(Object.entries(GUARDED))("%s: actor first and user_id = actor inside each of its writes", (key, entry) => {
      expect(guardedProblems(MODEL, key, entry)).toEqual([]);
    });

    it.each(Object.entries(OWNER_INSERT))("%s (owner insert): %s", (key, entry) => {
      expect(MODEL.members.get(key)?.rel).toBe(entry.file);
      expect(entry.check(MODEL)).toEqual([]);
    });

    it.each(Object.entries(PRECHECKED))("%s (pre-checked relation write): %s", (key, entry) => {
      expect(MODEL.members.get(key)?.rel).toBe(entry.file);
      expect(entry.check(MODEL)).toEqual([]);
    });

    it.each(Object.entries(EXEMPT))("%s is exempt and its real check holds", (key, entry) => {
      if (entry.hasSite) {
        expect(MODEL.members.get(key)?.rel).toBe(entry.file);
        expect(sitesOf(MODEL, key).length).toBeGreaterThan(0);
      } else {
        expect(MODEL.sites.filter((s) => s.member.rel === entry.file)).toEqual([]);
      }
      expect(entry.reason.length).toBeGreaterThan(20);
      expect(entry.check(MODEL)).toEqual([]);
    });

    it("the access flush is the only access-count writer and the old unordered increment is gone (ALY-36.20)", () => {
      expect([...MODEL.members.keys()].filter((k) => /incrementAccessForMany/.test(k))).toEqual([]);
      const incrementing = MODEL.sites.filter((s) => s.kind === "raw" && /access_count\s*=\s*\S*\s*\+/i.test(s.sql!)).map(siteKey);
      expect(incrementing).toEqual(["MemoriesRepository.applyAccessBatch"]);
    });

    it("callers of the vector write pass the actor first (services and the index route)", () => {
      const callers = callersOf(MODEL, "updateMemoryEmbedding").filter((c) => c.targets.includes("EmbeddingsRepository"));
      expect(callers.map((c) => c.member.key).sort()).toEqual(["EmbeddingsController.indexMemories", "MemoryApplyPath.repairVector"].sort());
      for (const c of callers) expect(c.node.arguments.slice(0, 2).map((a) => a.getText()).join()).toMatch(/^(actorUserId|userId),tenantId$/);
    });

    it("the skill-link service passes the actor to every link write", () => {
      const calls = MODEL.calls.filter((c) => c.member.cls === "MemorySkillLinkService" && c.targets.includes("MemorySkillLinksRepository") && ["create", "delete", "updateStrength", "createMany"].includes(c.name));
      expect(calls.map((c) => c.name).sort()).toEqual(["create", "createMany", "delete", "updateStrength"]);
      for (const c of calls) expect(c.node.arguments.slice(0, 2).map((a) => a.getText())).toEqual(["scope.userId", "scope.tenantId"]);
    });

    it("every UPDATE memories in the embeddings repository is the guarded vector write", () => {
      const writers = MODEL.sites.filter((s) => s.member.cls === "EmbeddingsRepository" && s.kind === "raw" && /\bmemories\b/i.test(s.sql!)).map(siteKey);
      expect([...new Set(writers)]).toEqual(["EmbeddingsRepository.updateMemoryEmbedding", "EmbeddingsRepository.updateMemoryEmbeddingV2"]);
    });
  });

  describe("write guard checks (negative tests: each bad pattern fails)", () => {
    const check = (body: string, key = "FooRepository.w") => {
      const model = fixtureModel({ "x/foo.repository.ts": fixtureRepo(body) });
      return guardedProblems(model, key, { file: "x/foo.repository.ts", why: "fixture" });
    };

    it("accepts a guarded prisma write and guarded raw SQL", () => {
      expect(check("w(actorUserId, tenantId, id) { return this.prisma.memory.update({ where: { id, user_id: actorUserId, tenant_id: tenantId }, data: {} }); }")).toEqual([]);
      expect(check("w(tx, actorUserId, tenantId, id) { return tx.memory.updateMany({ where: { id, user_id: actorUserId, tenant_id: tenantId }, data: {} }); }")).toEqual([]);
      expect(check("w(actorUserId, tenantId, id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE memories SET x = 1 WHERE id = ${id} AND user_id = ${actorUserId} AND tenant_id = ${tenantId}`); }")).toEqual([]);
      expect(check("w(actorUserId, tenantId, id) { return this.prisma.memorySkillLink.deleteMany({ where: { id, memory: { user_id: actorUserId, tenant_id: tenantId } } }); }")).toEqual([]);
    });

    it.each([
      ["no actor parameter", "w(id) { return this.prisma.memory.update({ where: { id }, data: {} }); }"],
      ["actor not first", "w(id, actorUserId, tenantId) { return this.prisma.memory.update({ where: { id, user_id: actorUserId, tenant_id: tenantId }, data: {} }); }"],
      ["no user_id in where", "w(actorUserId, tenantId, id) { return this.prisma.memory.update({ where: { id }, data: {} }); }"],
      ["user_id compared to something else", "w(actorUserId, tenantId, id) { return this.prisma.memory.update({ where: { id, user_id: id, tenant_id: tenantId }, data: {} }); }"],
      ["guard only in data, not in where", "w(actorUserId, tenantId, id) { return this.prisma.memory.update({ where: { id }, data: { user_id: actorUserId, tenant_id: tenantId } }); }"],
      ["guard in a comment only", "w(actorUserId, tenantId, id) { /* user_id: actorUserId */ return this.prisma.memory.update({ where: { id }, data: {} }); }"],
      ["dynamic where", "w(actorUserId, tenantId, id, where) { return this.prisma.memory.update({ where, data: {} }); }"],
      ["write through an alias reference", "w(actorUserId, tenantId, id) { const f = this.prisma.memory.update; return f({ where: { id, user_id: actorUserId, tenant_id: tenantId } }); }"],
      ["raw without the guard", "w(actorUserId, tenantId, id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE memories SET x = 1 WHERE id = ${id}`); }"],
      ["raw with the guard in SET, not in WHERE", "w(actorUserId, tenantId, id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE memories SET user_id = ${actorUserId} WHERE id = ${id}`); }"],
      ["raw with the guard in a SQL comment", "w(actorUserId, tenantId, id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE memories SET x = 1 WHERE id = ${id} /* AND user_id = ${actorUserId} AND tenant_id = ${tenantId} */`); }"],
      ["raw: two writes, only one guarded", "w(actorUserId, tenantId, id) { this.prisma.$executeRaw(Prisma.sql`UPDATE memories SET x = 1 WHERE id = ${id} AND user_id = ${actorUserId} AND tenant_id = ${tenantId}`); return this.prisma.$executeRaw(Prisma.sql`DELETE FROM memories WHERE id = ${id}`); }"],
      ["a create has no WHERE to carry the guard", "w(actorUserId, tenantId, id) { return this.prisma.memory.create({ data: { user_id: actorUserId, tenant_id: tenantId } }); }"],
      ["no organization in where", "w(actorUserId, tenantId, id) { return this.prisma.memory.update({ where: { id, user_id: actorUserId }, data: {} }); }"],
      ["the organization of the row, not of the credential", "w(actorUserId, tenantId, id) { return this.prisma.memory.update({ where: { id, user_id: actorUserId, tenant_id: row.tenant_id }, data: {} }); }"],
      ["no organization parameter", "w(actorUserId, id, tenantId) { return this.prisma.memory.update({ where: { id, user_id: actorUserId, tenant_id: tenantId }, data: {} }); }"],
      ["raw without the organization", "w(actorUserId, tenantId, id) { return this.prisma.$executeRaw(Prisma.sql`UPDATE memories SET tenant_id = ${tenantId} WHERE id = ${id} AND user_id = ${actorUserId}`); }"],
    ])("%s", (_label, body) => {
      expect(check(body).length).toBeGreaterThan(0);
    });

    it("an unregistered write is reported", () => {
      const model = fixtureModel({ "x/foo.repository.ts": fixtureRepo("w(actorUserId, id) { return this.prisma.memory.update({ where: { id, user_id: actorUserId }, data: {} }); }") });
      expect(unregisteredWrites(model, new Set())).toEqual(["FooRepository.w"]);
    });

    it("a registry entry whose write disappeared is stale", () => {
      const model = fixtureModel({ "x/foo.repository.ts": fixtureRepo("w(actorUserId, id) { return 1; }") });
      expect(guardedProblems(model, "FooRepository.w", { file: "x/foo.repository.ts", why: "fixture" })).toEqual(["FooRepository.w: no write site found (the entry is stale)"]);
    });

    it("owner-insert and pre-check checks fail when the code changes in the dangerous direction", () => {
      const insert = (userValue: string) =>
        fixtureModel({
          "x/foo.repository.ts": fixtureRepo(
            `private async insertWithVector(tx, userId, other) {
               const columns = [["id", Prisma.sql\`\${randomUUID()}\`], ["user_id", Prisma.sql\`\${${userValue}}\`]];
               return tx.$queryRaw(Prisma.sql\`INSERT INTO memories (\${names}) VALUES (\${values})\`);
             }`,
          ),
        });
      expect(ownerInsertCheck("FooRepository.insertWithVector", "userId", "raw-insert")(insert("userId"))).toEqual([]);
      expect(ownerInsertCheck("FooRepository.insertWithVector", "userId", "raw-insert")(insert("other")).length).toBeGreaterThan(0);

      const relations = (lookup: string) =>
        fixtureModel({
          "x/memory-relations.repository.ts": `
            export class MemoryRelationsRepository {
              async createMany(actorUserId, tenantId, inputs) {
                ${lookup}
                const x = [ALLOWED_NON_OWNED_RELATIONS, RELATION_CAP_PER_SAVE];
                return this.prisma.memoryRelation.createMany({ data: inputs });
              }
            }`,
        });
      expect(relationPrecheck(relations("const owned = await client.memory.findMany({ where: { user_id: actorUserId, tenant_id: tenantId } });"))).toEqual([]);
      expect(relationPrecheck(relations("const owned = await client.memory.findMany({ where: { user_id: actorUserId } });")).length).toBeGreaterThan(0);
      expect(relationPrecheck(relations("const owned = await client.memory.findMany({ where: { id: inputs[0] } });")).length).toBeGreaterThan(0);
    });
  });

  describe("exemption checks are real (negative tests: code changed in the dangerous direction)", () => {
    // Only the mutated file (plus fixtures) is parsed: the checks under test read nothing else.
    const modelWith = (rel: string, mutate: (text: string) => string, extra: SourceInput[] = []) =>
      buildModel([{ rel, text: mutate(SOURCES.find((s) => s.rel === rel)!.text) }, ...extra], DELEGATES, MODEL_OPTIONS);

    it("access flush: dropping the visibility restriction, the skip-locked lock or widening SET fails", () => {
      const rel = "modules/memories/infrastructure/memories.repository.ts";
      const flush = EXEMPT["MemoriesRepository.applyAccessBatch"].check;
      expect(flush(modelWith(rel, (t) => t.replace(/buildVisibilityFragment\(\s*reader\.userId/, "buildVisibilityFragmentX(reader.userId"))).length).toBeGreaterThan(0);
      expect(flush(modelWith(rel, (t) => t.replace("FOR NO KEY UPDATE OF m SKIP LOCKED", "FOR UPDATE OF m"))).length).toBeGreaterThan(0);
      expect(flush(modelWith(rel, (t) => t.replace("SET access_count = m.access_count + v.n,", "SET user_id = 'x', access_count = m.access_count + v.n,"))).length).toBeGreaterThan(0);
    });

    it("retention: writing other columns, dropping an exclusion or calling it from elsewhere fails", () => {
      const rel = "modules/memories/memory-retention.service.ts";
      const check = EXEMPT["MemoryRetentionService.archiveStaleMemories"].check;
      expect(check(modelWith(rel, (t) => t.replace("data: { archived_at: now, updated_at: now }", "data: { archived_at: now, updated_at: now, content: '' }"))).length).toBeGreaterThan(0);
      const NOT_OR = 'NOT: { OR: [{ sector: "preferences" }, { pinned: true }] }';
      const withNot = (replacement: string) => check(modelWith(rel, (t) => t.replaceAll(NOT_OR, replacement)));
      expect(withNot(NOT_OR)).toEqual([]);
      expect(withNot('NOT: { OR: [{ sector: "preferences" }] }').join()).toMatch(/where\.NOT must be exactly/); // removed branch
      expect(withNot('NOT: { OR: [{ pinned: true }] }').join()).toMatch(/where\.NOT must be exactly/);
      expect(withNot('NOT: { OR: [{ sector: "preferences" }, { pinned: false }] }').join()).toMatch(/where\.NOT must be exactly/);
      expect(withNot('NOT: { sector: "preferences", pinned: true }').join()).toMatch(/where\.NOT must be exactly/); // AND polarity flip
      expect(withNot('NOT: { OR: [{ sector: "preferences", pinned: true }] }').join()).toMatch(/where\.NOT must be exactly/);
      expect(withNot('NOT: {} /* NOT: { OR: [{ sector: "preferences" }, { pinned: true }] } */').join()).toMatch(/where\.NOT must be exactly/); // comment-only
      expect(withNot('// ' + NOT_OR).join()).toMatch(/where lacks NOT/);
      expect(check(modelWith(rel, (t) => t.replace("archived_at: null,\n            invalidated_at: null,\n            last_accessed", "archived_at: undefined,\n            invalidated_at: null,\n            last_accessed"))).join()).toMatch(/archived_at is not null/);
      const evil = { rel: "modules/x/evil.controller.ts", text: "export class EvilController { constructor(private readonly retention: MemoryRetentionService) {} run() { return this.retention.archiveStaleMemories(); } }" };
      expect(check(modelWith(rel, (t) => t, [evil])).length).toBeGreaterThan(0);
      expect(check(modelWith(rel, (t) => t))).toEqual([]);
    });

    it("account deletion: deleting by a different id, or before the membership check, fails", () => {
      const rel = "modules/users/infrastructure/users.repository.ts";
      const check = EXEMPT["UsersRepository.deleteInTenant"].check;
      expect(check(modelWith(rel, (t) => t.replace("tx.memory.deleteMany({ where: { user_id: id } })", "tx.memory.deleteMany({ where: { user_id: tenantId } })"))).length).toBeGreaterThan(0);
      expect(check(modelWith(rel, (t) => t.replace("tx.memory.deleteMany({ where: { user_id: id } })", "tx.memory.deleteMany({ where: {} })"))).length).toBeGreaterThan(0);
      expect(check(modelWith(rel, (t) => t.replace("tx.memory.deleteMany({ where: { user_id: id } })", "tx.memory.deleteMany({ where: { tenant_id: tenantId } })"))).length).toBeGreaterThan(0);
    });

    it("account deletion: the user lock, the count and the partial branch must precede the full-path delete", () => {
      const rel = "modules/users/infrastructure/users.repository.ts";
      const check = EXEMPT["UsersRepository.deleteInTenant"].check;
      // the change goes into deleteInTenant: updateInTenant, above it, has the same lock and count
      const inDelete = (from: string, to: string) => (t: string) => {
        const start = t.indexOf("async deleteInTenant(");
        expect(t.indexOf(from, start)).toBeGreaterThan(start);
        return t.slice(0, start) + t.slice(start).replace(from, to);
      };
      expect(check(modelWith(rel, (t) => t))).toEqual([]);
      expect(check(modelWith(rel, inDelete("await UsersRepository.lockUserRow(tx, id);", ""))).join()).toMatch(/lockUserRow/);
      expect(check(modelWith(rel, inDelete("return this.removeFromTenantOnly(tx, id, tenantId);", "return undefined as never;"))).join()).toMatch(/partial branch/);
      expect(check(modelWith(rel, inDelete("tx.tenantUser.count(", "tx.tenantUser.findMany("))).join()).toMatch(/count/);
    });

    it("partial removal: a global memory wipe, a user update or user-global data access fails", () => {
      const rel = "modules/users/infrastructure/users.repository.ts";
      const check = EXEMPT["UsersRepository.removeFromTenantOnly"].check;
      const PARTIAL_MEM = "tx.memory.deleteMany({ where: { user_id: id, tenant_id: tenantId } })";
      expect(check(modelWith(rel, (t) => t))).toEqual([]);
      expect(check(modelWith(rel, (t) => t.replace(PARTIAL_MEM, "tx.memory.deleteMany({ where: { user_id: id } })"))).join()).toMatch(/never a global user_id wipe/);
      expect(check(modelWith(rel, (t) => t.replace(PARTIAL_MEM, "tx.memory.deleteMany({ where: { tenant_id: tenantId } })"))).join()).toMatch(/never a global user_id wipe/);
      expect(check(modelWith(rel, (t) => t.replace("    return { mode: 'partial', counts };", "    await tx.memory.deleteMany({ where: { id } });\n    return { mode: 'partial', counts };"))).join()).toMatch(/expected exactly one/);
      expect(check(modelWith(rel, (t) => t.replace("    return { mode: 'partial', counts };", "    await tx.user.update({ where: { id }, data: {} });\n    return { mode: 'partial', counts };"))).join()).toMatch(/must not update the user row/);
      const PARTIAL_PAT = "tx.authPat.deleteMany({ where: { user_id: id, tenant_id: tenantId } })";
      for (const wider of ["{ user_id: id }", "{ tenant_id: tenantId }"]) {
        expect(check(modelWith(rel, (t) => t.replace(PARTIAL_PAT, `tx.authPat.deleteMany({ where: ${wider} })`))).join()).toMatch(/access tokens outside this organization/);
      }
      for (const delegate of ["todoItem", "userLlmProvider"]) {
        expect(check(modelWith(rel, (t) => t.replace("    return { mode: 'partial', counts };", `    await tx.${delegate}.findMany({ where: { user_id: id } });\n    return { mode: 'partial', counts };`))).join()).toMatch(new RegExp(`touches user-global data \\(${delegate}\\)`));
      }
    });

    it("relocation: removing the batch authorization, wrapping it in try, or moving a write before it fails", () => {
      const rel = "modules/memories/relocation.service.ts";
      const check = PATH_EXEMPT["RelocationService.applyRelocations"].check;
      const extra: SourceInput[] = [{ rel: "modules/x/types.ts", text: "" }];
      const withModel = (mutate: (t: string) => string) => {
        const text = mutate(SOURCES.find((x) => x.rel === rel)!.text);
        // the repository/service classes the call graph needs are in the same file or declared by type name only
        return buildModel([{ rel, text }, ...SOURCES.filter((x) => x.rel === "modules/memories/smart-memory.service.ts" || x.rel === "modules/memories/infrastructure/memories.repository.ts" || x.rel === "modules/memories/infrastructure/memory-relations.repository.ts"), ...extra], DELEGATES, MODEL_OPTIONS);
      };
      expect(check(withModel((t) => t))).toEqual([]);
      expect(check(withModel((t) => t.replace("await this.memoriesService.requireOwned(scope, item.memoryId);", "")))).not.toEqual([]);
      expect(check(withModel((t) => t.replace("if (own) continue;", "")))).not.toEqual([]);
      expect(check(withModel((t) => t.replace("// Authorize the whole batch before any work", "await this.markOneTimePromptDone(ctx.userId); await this.applyOne(ctx, items[0]);\n    // Authorize the whole batch before any work")))).not.toEqual([]);
    });

    it("the embedding vector write: removing the staleness guard or inlining the vector fails", () => {
      const rel = "modules/embeddings/infrastructure/embeddings.repository.ts";
      expect(vectorWriteExtra(modelWith(rel, (t) => t.replace(/if \(args\.expectedContentHash === undefined && args\.expectedUpdatedAt === undefined\) \{[\s\S]*?\n    \}\n/, "")))).not.toEqual([]);
      expect(vectorWriteExtra(modelWith(rel, (t) => t.replace("${vector}::vector", "${Prisma.raw(vector)}::vector")))).not.toEqual([]);
    });

    it("the v2 embedding vector write: missing-vector guard, staleness guard or a raw vector fails", () => {
      const rel = "modules/embeddings/infrastructure/embeddings.repository.ts";
      expect(vectorWriteExtraV2(modelWith(rel, (t) => t.replace(/AND embedding_v2 IS NULL/g, "AND embedding IS NULL")))).not.toEqual([]);
      expect(vectorWriteExtraV2(modelWith(rel, (t) => t.replace(/\$\{vector\}::vector/g, "${Prisma.raw(vector)}::vector")))).not.toEqual([]);
      expect(vectorWriteExtraV2(modelWith(rel, (t) => t.replace("requires a staleness guard (expectedContentHash or expectedUpdatedAt)\");\n    }\n    const vector = vectorLiteral(args.embedding, EMBEDDING_DIMENSIONS);\n    const guards: Prisma.Sql[] = [];\n    if (args.onlyIfMissing) guards.push(Prisma.sql`AND embedding_v2", "x\");\n    }\n    const vector = vectorLiteral(args.embedding, EMBEDDING_DIMENSIONS);\n    const guards: Prisma.Sql[] = [];\n    if (args.onlyIfMissing) guards.push(Prisma.sql`AND embedding_v2")))).not.toEqual([]);
      expect(vectorWriteExtraV2(modelWith(rel, (t) => t))).toEqual([]);
    });
  });

  // ─── mutation paths ──────────────────────────────────────────────────────
  describe("AC-03: mutation paths authorize with an awaited requireOwned and never read through getVisible", () => {
    it("getVisible is called only from the declared read paths (repo-wide, any syntactic form)", () => {
      expect(unexpectedGetVisible(MODEL, GET_VISIBLE_ALLOWED)).toEqual([]);
    });

    it("requireOwned tries getOwned first, then getVisible (to tell 403 from 404)", () => {
      const refs = (name: string) => MODEL.calls.filter((c) => c.member.key === "MemoriesService.requireOwned" && c.name === name).map((c) => c.node.getStart());
      expect(refs("getOwned").length).toBeGreaterThan(0);
      const visibleStart = MODEL.getVisibleRefs.filter((r) => r.member.key === "MemoriesService.requireOwned").map((r) => r.node.getStart());
      expect(Math.min(...refs("getOwned"))).toBeLessThan(Math.min(...visibleStart));
    });

    it("every public path that reaches a memory write is owned, delegates to an owned path, or is exempt with a real check", () => {
      expect(mutationPathProblems(MODEL, PATH_EXEMPT)).toEqual([]);
    });

    it("the mutating handlers of the memories controller are all seen (Post, Put, Patch, Delete, All)", () => {
      const handlers = [...MODEL.members.values()].filter((m) => m.cls === "MemoriesController" && m.decorators.some((d) => MUTATION_DECORATORS.has(d))).map((m) => m.name).sort();
      expect(handlers).toEqual(["applyRelocations", "createSkillLink", "deleteSkillLink", "dismissRelocation", "remove", "save", "search", "update", "updateAccess", "updateSkillLink"].sort());
    });

    it.each(["update", "remove", "updateAccess", "createSkillLink", "deleteSkillLink", "updateSkillLink", "applyRelocations"])("MemoriesController.%s reaches its write through an owned path", (name) => {
      const m = MODEL.members.get(`MemoriesController.${name}`)!;
      expect(MODEL.writeReaching.has(m.key)).toBe(true);
      expect(mutationPathProblems(MODEL, PATH_EXEMPT)).not.toContain(`${m.key}: reaches a memory write without requireOwned`);
    });

    it("the owned service paths are the ones the handlers delegate to", () => {
      for (const key of ["MemoriesService.update", "MemoriesService.delete", "MemoriesService.updateAccessCount", "MemorySkillLinkService.createLink", "MemorySkillLinkService.deleteLink", "MemorySkillLinkService.updateStrength"]) {
        expect(ownershipProblems(MODEL, MODEL.members.get(key)!)).toEqual([]);
        expect(MODEL.writeReaching.has(key)).toBe(true);
      }
    });

    it.each(Object.entries(PATH_EXEMPT))("%s is exempt and its real check holds", (key, entry) => {
      expect(MODEL.members.has(key)).toBe(true);
      expect(entry.reason.length).toBeGreaterThan(20);
      expect(entry.check(MODEL)).toEqual([]);
      // an exemption must not hide a path that is actually owned: then it is just stale noise
      expect(ownershipProblems(MODEL, MODEL.members.get(key)!).length).toBeGreaterThan(0);
    });

    it("the real service code is caught when it regresses (requireOwned dropped, reordered, or getVisible added)", () => {
      const rel = "modules/memories/memories.service.ts";
      const text = SOURCES.find((s) => s.rel === rel)!.text;
      const regress = (mutate: (t: string) => string) =>
        mutationPathProblems(buildModel(SOURCES.map((s) => (s.rel === rel ? { ...s, text: mutate(text) } : s)), DELEGATES, MODEL_OPTIONS), PATH_EXEMPT);
      const del = "await this.requireOwned(scope, id);\n    return this.repo.delete(scope.userId, scope.tenantId, id);";
      expect(text).toContain(del);
      expect(regress((t) => t.replace(del, "return this.repo.delete(scope.userId, scope.tenantId, id);")).join("\n")).toMatch(/MemoriesService\.delete: reaches a memory write without requireOwned/);
      expect(regress((t) => t.replace(del, "const r = await this.repo.delete(scope.userId, id);\n    await this.requireOwned(scope, id);\n    return r;")).join("\n")).toMatch(/MemoriesService\.delete: requireOwned comes after/);
      expect(regress((t) => t.replace(del, "await this.requireOwned(scope, id);\n    await this.repo[\"getVisible\"](scope, id);\n    return this.repo.delete(scope.userId, scope.tenantId, id);")).join("\n")).toMatch(/MemoriesService\.delete: uses getVisible/);
    });

    it("no exemption is needed for a path that fails: unexempt paths are reported", () => {
      const without = { ...PATH_EXEMPT };
      delete without["SmartMemoryService.save"];
      expect(mutationPathProblems(MODEL, without).join("\n")).toMatch(/SmartMemoryService\.save: reaches a memory write without requireOwned/);
    });
  });

  describe("mutation path checks (negative tests: each bad pattern fails)", () => {
    const repoFixture = `
      export class FooRepository {
        constructor(private readonly prisma: PrismaService) {}
        write(actorUserId, id) { return this.prisma.memory.update({ where: { id, user_id: actorUserId }, data: {} }); }
        getVisible(scope, id) { return this.prisma.memory.findFirst({ where: { id } }); }
        getOwned(userId, id) { return this.prisma.memory.findFirst({ where: { id, user_id: userId } }); }
      }`;
    const service = (body: string) =>
      fixtureModel({
        "x/foo.repository.ts": repoFixture,
        "x/foo.service.ts": `
          export class FooService {
            constructor(private readonly repo: FooRepository, private readonly other: FooService) {}
            async requireOwned(scope, id) { return 1; }
            ${body}
          }`,
        "x/foo.controller.ts": `
          @Controller("foo")
          export class FooController {
            constructor(private readonly service: FooService, private readonly repo: FooRepository) {}
            @Put(":id") put(req, id) { return this.service.change(req, id); }
            @All(":id") all(req, id) { return this.service.change(req, id); }
            @Patch(":id") async patch(req, id) { return this.repo.write(req.user.userId, id); }
          }`,
      });
    const problems = (body: string) => mutationPathProblems(service(body), {}).filter((p) => p.startsWith("FooService."));

    it("accepts an awaited requireOwned before the write", () => {
      expect(problems("async change(scope, id) { await this.requireOwned(scope, id); return this.repo.write(scope.userId, id); }")).toEqual([]);
    });

    it.each([
      ["no requireOwned", "async change(scope, id) { return this.repo.write(scope.userId, id); }"],
      ["requireOwned not awaited", "async change(scope, id) { this.requireOwned(scope, id); return this.repo.write(scope.userId, id); }"],
      ["requireOwned after the write", "async change(scope, id) { const r = await this.repo.write(scope.userId, id); await this.requireOwned(scope, id); return r; }"],
      ["requireOwned in a comment only", "async change(scope, id) { /* await this.requireOwned(scope, id) */ return this.repo.write(scope.userId, id); }"],
      ["requireOwned in a string only", "async change(scope, id) { const s = 'await this.requireOwned(scope, id)'; return this.repo.write(scope.userId, id); }"],
      ["write reached through a private helper before requireOwned", "async change(scope, id) { const r = await this.helper(scope, id); await this.requireOwned(scope, id); return r; }\n private helper(scope, id) { return this.repo.write(scope.userId, id); }"],
    ])("fails: %s", (_label, body) => {
      expect(problems(body).join("\n")).toMatch(/FooService\.change/);
    });

    it("accepts a requireOwned assigned from an await at the top level", () => {
      expect(problems("async change(scope, id) { const cur = await this.requireOwned(scope, id); return this.repo.write(scope.userId, id); }")).toEqual([]);
      expect(problems("async change(scope, id) { await this.other.requireOwned(scope, id); return this.repo.write(scope.userId, id); }")).toEqual([]);
    });

    it.each([
      ["inside an if", "async change(scope, id) { if (false) { await this.requireOwned(scope, id); } return this.repo.write(scope.userId, id); }"],
      ["swallowed by .catch", "async change(scope, id) { await this.requireOwned(scope, id).catch(() => null); return this.repo.write(scope.userId, id); }"],
      ["swallowed by .then", "async change(scope, id) { await this.requireOwned(scope, id).then(() => 1); return this.repo.write(scope.userId, id); }"],
      ["inside a closure", "async change(scope, id) { const f = async () => { await this.requireOwned(scope, id); }; return this.repo.write(scope.userId, id); }"],
      ["in a ternary", "async change(scope, id) { const x = scope ? await this.requireOwned(scope, id) : null; return this.repo.write(scope.userId, id); }"],
      ["in a try/catch", "async change(scope, id) { try { await this.requireOwned(scope, id); } catch {} return this.repo.write(scope.userId, id); }"],
      ["on a foreign receiver", "async change(scope, id) { await somethingElse.requireOwned(scope, id); return this.repo.write(scope.userId, id); }"],
    ])("fails (not a top-level awaited requireOwned): %s", (_label, body) => {
      expect(problems(body).join("\n")).toMatch(/FooService\.change: requireOwned is not (a top-level awaited statement|awaited)/);
    });

    it.each([
      ["property access", "async change(scope, id) { await this.requireOwned(scope, id); await this.repo.getVisible(scope, id); return this.repo.write(scope.userId, id); }"],
      ["element access", `async change(scope, id) { await this.requireOwned(scope, id); await this.repo["getVisible"](scope, id); return this.repo.write(scope.userId, id); }`],
      ["destructuring", "async change(scope, id) { await this.requireOwned(scope, id); const { getVisible } = this.repo; await getVisible(scope, id); return this.repo.write(scope.userId, id); }"],
      ["renamed destructuring", "async change(scope, id) { await this.requireOwned(scope, id); const { getVisible: gv } = this.repo; await gv(scope, id); return this.repo.write(scope.userId, id); }"],
      ["alias", "async change(scope, id) { await this.requireOwned(scope, id); const f = this.repo.getVisible; await f.call(this.repo, scope, id); return this.repo.write(scope.userId, id); }"],
      ["through a private helper", "async change(scope, id) { await this.requireOwned(scope, id); await this.peek(scope, id); return this.repo.write(scope.userId, id); }\n private peek(scope, id) { return this.repo.getVisible(scope, id); }"],
    ])("fails when a mutation path reaches getVisible: %s", (_label, body) => {
      expect(problems(body).join("\n")).toMatch(/FooService\.change: (uses|reaches) getVisible/);
    });

    it("getVisible mentioned only in a comment or a string is fine", () => {
      expect(problems("async change(scope, id) { // never use getVisible here\n await this.requireOwned(scope, id); const s = 'getVisible'; return this.repo.write(scope.userId, id); }")).toEqual([]);
    });

    it("a repo-wide getVisible caller outside the allowed read paths is found", () => {
      const model = service("async peek(scope, id) { return this.repo.getVisible(scope, id); }");
      expect(unexpectedGetVisible(model, [])).toEqual(["FooService.peek"]);
      expect(unexpectedGetVisible(model, ["FooService.peek"])).toEqual([]);
    });

    it("Put and All handlers are recognised as mutating; a handler that calls the repository directly fails", () => {
      const model = service("async change(scope, id) { return this.repo.write(scope.userId, id); }");
      const names = mutationPaths(model).map((m) => m.key);
      expect(names).toEqual(expect.arrayContaining(["FooController.put", "FooController.all", "FooController.patch"]));
      expect(mutationPathProblems(model, {}).join("\n")).toMatch(/FooController\.patch: reaches a memory write without requireOwned/);
    });

    it("a handler delegating to an owned service path passes, to an unowned one fails", () => {
      const ok = service("async change(scope, id) { await this.requireOwned(scope, id); return this.repo.write(scope.userId, id); }");
      expect(mutationPathProblems(ok, {}).filter((p) => /^FooController\.(put|all)/.test(p))).toEqual([]);
      const bad = service("async change(scope, id) { return this.repo.write(scope.userId, id); }");
      expect(mutationPathProblems(bad, {}).join("\n")).toMatch(/FooController\.(put|all): reaches a memory write without requireOwned/);
    });
  });

  // ─── AC-30: raw SQL identifiers and unsafe calls ──────────────────────────
  describe("AC-30: Prisma.raw is identifiers only, never data (memories and embeddings modules)", () => {
    interface RawSite { key: string; node: ts.CallExpression; arg: ts.Expression | undefined; sf: ts.SourceFile }

    const rawSites = (sources: SourceInput[]): { raw: RawSite[]; unsafe: string[] } => {
      const raw: RawSite[] = [];
      const unsafe: string[] = [];
      for (const s of sources) {
        const sf = ts.createSourceFile(s.rel, s.text, ts.ScriptTarget.ES2022, true);
        const enclosing = (n: ts.Node): string => {
          for (let p: ts.Node | undefined = n; p; p = p.parent) {
            if (ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p)) {
              const cls = ts.isMethodDeclaration(p) && ts.isClassLike(p.parent) ? p.parent.name?.text : undefined;
              return `${cls ?? s.rel + "#"}${cls ? "." : ""}${p.name?.getText(sf)}`;
            }
          }
          return `${s.rel}#<module>`;
        };
        const visit = (n: ts.Node) => {
          const a = accessOf(n);
          if (a && a.name === "raw" && a.obj.getText() === "Prisma" && ts.isCallExpression(n.parent)) raw.push({ key: enclosing(n), node: n.parent, arg: n.parent.arguments[0], sf });
          // identifier (property access, destructuring, shorthand) or string key (element access)
          if ((ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && /^\$(query|execute)RawUnsafe$/.test(n.text)) unsafe.push(`${s.rel}:${enclosing(n)}`);
          ts.forEachChild(n, visit);
        };
        visit(sf);
      }
      return { raw, unsafe };
    };

    const scoped = SOURCES.filter((s) => s.rel.startsWith("modules/memories/") || s.rel.startsWith("modules/embeddings/"));
    const { raw, unsafe } = rawSites(scoped);
    const argText = (r: RawSite) => r.arg?.getText(r.sf) ?? "";

    // Each entry is an IDENTIFIER (alias/column), never a value, with a check that makes it provably literal.
    const RAW_IDENTIFIERS: Record<string, { why: string; check: (r: RawSite) => string[] }> = {
      "buildTagMatchPredicate": {
        why: "table alias, validated by ^[a-z_][a-z0-9_]*$ before use",
        check: (r) => {
          const fn = scoped.find((s) => s.rel === "modules/embeddings/infrastructure/embeddings.repository.ts")!;
          const sf = ts.createSourceFile(fn.rel, fn.text, ts.ScriptTarget.ES2022, true);
          let validated = false;
          const visit = (n: ts.Node) => {
            if (ts.isRegularExpressionLiteral(n) && n.text === "/^[a-z_][a-z0-9_]*$/") validated = true;
            ts.forEachChild(n, visit);
          };
          visit(sf);
          return argText(r) === "alias" && validated ? [] : ["alias is not validated"];
        },
      },
      // ALY-38.5: the vector column of a version, from a literal two-entry map; the alias is validated.
      "vectorColumnSql": {
        why: "vector column from the literal { v1: embedding, v2: embedding_v2 } map plus an alias validated by ^[a-z_][a-z0-9_]*$",
        check: (r) => {
          const fn = scoped.find((s) => s.rel === "modules/embeddings/infrastructure/embeddings.repository.ts")!;
          const problems: string[] = [];
          if (argText(r).replace(/\s+/g, " ") !== "alias ? `${alias}.${col}` : col") problems.push("argument is not alias.col");
          if (!/const VECTOR_COLUMN = \{ v1: "embedding", v2: "embedding_v2" \} as const;/.test(fn.text)) problems.push("VECTOR_COLUMN is not the literal map");
          if (!/if \(alias !== undefined && !\/\^\[a-z_\]\[a-z0-9_\]\*\$\/\.test\(alias\)\)/.test(fn.text)) problems.push("alias is not validated first");
          return problems;
        },
      },
      // ALY-38.5 (AC-13): a count statement built only from the closed table union and constants.
      "V2NullRowsMonitor.count": {
        why: "buildCountSql(table): table is the closed three-table union, predicates are module constants, no parameters",
        check: (r) => {
          const fn = scoped.find((s) => s.rel === "modules/embeddings/infrastructure/embeddings.repository.ts")!;
          const problems: string[] = [];
          if (argText(r) !== "buildCountSql(table)") problems.push("argument is not buildCountSql(table)");
          if (!/export type V2NullRowsTable = "memories" \| "api_endpoint_embeddings";/.test(fn.text)) problems.push("table is not the closed union");
          return problems;
        },
      },
      // ALY-38.11 (AC-08): the read-only coverage count, same closed-union construction as the null-rows monitor.
      "PrismaCoverageDb.readTransaction": {
        why: "coverageCountSql(table, kind): table is the closed BackfillTable union, kind is the closed total|missing union, predicates are module constants, no parameters",
        check: (r) => {
          const svc = scoped.find((s) => s.rel === "modules/embeddings/embedding-coverage.service.ts")!;
          const backfill = scoped.find((s) => s.rel === "modules/embeddings/backfill.service.ts")!;
          const problems: string[] = [];
          if (argText(r) !== "coverageCountSql(table, kind)") problems.push("argument is not coverageCountSql(table, kind)");
          if (!/export function coverageCountSql\(table: BackfillTable, kind: CoverageKind\): string \{/.test(svc.text)) problems.push("coverageCountSql is not typed by the closed unions");
          if (!/export type CoverageKind = "total" \| "missing";/.test(svc.text)) problems.push("kind is not the closed union");
          if (!/export type BackfillTable = \(typeof BACKFILL_TABLES\)\[number\];/.test(backfill.text)) problems.push("table is not derived from BACKFILL_TABLES");
          if (!/: string \{\s*return kind === "missing"\s*\? buildCountSql\(table\)\s*: `SELECT count\(\*\)::int AS n FROM \$\{table\} t WHERE \$\{EMBEDDABLE_ROWS\[table\]\}`;/.test(svc.text)) problems.push("statement is not the two literal count shapes");
          return problems;
        },
      },
      "MemoriesRepository.insertWithVector": {
        why: "column names, the first element of the hard-coded [name, value] pairs",
        check: (r) => (/^columns\.map\(\(\[name\]\) => Prisma\.raw\(name\)\)$/.test(r.node.parent.getText(r.sf)) || /^name$/.test(argText(r)) ? [] : ["not the column-name list"]),
      },
    };

    it("every Prisma.raw site in the memories and embeddings modules is a listed identifier", () => {
      const keys = [...new Set(raw.map((r) => r.key))].sort();
      const allowed = [
        ...Object.keys(RAW_IDENTIFIERS),
        "reportedInvalidatedAt", // alias: module-private, every caller passes a string literal (checked below)
        "buildVisibilityFragment", // alias: SAFE_ALIAS-validated (checked below)
      ].map((k) => k).sort();
      const normalized = keys.map((k) => k.replace(/^modules\/[^#]+#/, "")).sort();
      expect(normalized).toEqual(allowed);
    });

    it("the column names are hard-coded literals", () => {
      const r = raw.find((x) => x.key === "MemoriesRepository.insertWithVector")!;
      expect(RAW_IDENTIFIERS["MemoriesRepository.insertWithVector"].check(r)).toEqual([]);
      const model = MODEL.members.get("MemoriesRepository.insertWithVector")!;
      const names: string[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isArrayLiteralExpression(n) && n.elements.length === 2 && ts.isStringLiteral(n.elements[0])) names.push((n.elements[0] as ts.StringLiteral).text);
        ts.forEachChild(n, visit);
      };
      visit(model.node);
      expect(names.length).toBeGreaterThan(10);
      for (const n of names) expect(n).toMatch(/^[a-z_]+$/);
    });

    it("ALY-38.5: the version column helper and the NULL-v2 count are provably literal", () => {
      for (const key of ["vectorColumnSql", "V2NullRowsMonitor.count"]) {
        const r = raw.find((x) => x.key.endsWith(key))!;
        expect(RAW_IDENTIFIERS[key].check(r)).toEqual([]);
      }
    });

    it("ALY-38.11: the coverage count is provably literal and a free-form argument fails", () => {
      const r = raw.find((x) => x.key.endsWith("PrismaCoverageDb.readTransaction"))!;
      expect(RAW_IDENTIFIERS["PrismaCoverageDb.readTransaction"].check(r)).toEqual([]);
      const forged = { ...r, arg: { getText: () => "sql" } } as unknown as RawSite;
      expect(RAW_IDENTIFIERS["PrismaCoverageDb.readTransaction"].check(forged)).not.toEqual([]);
    });

    it("the tag-predicate alias is validated before use", () => {
      const r = raw.find((x) => x.key.endsWith("buildTagMatchPredicate"))!;
      expect(RAW_IDENTIFIERS["buildTagMatchPredicate"].check(r)).toEqual([]);
    });

    it("every caller of the relation-masking helper passes a string literal alias", () => {
      const rel = "modules/memories/infrastructure/memory-relations.repository.ts";
      const src = SOURCES.find((s) => s.rel === rel)!;
      const sf = ts.createSourceFile(rel, src.text, ts.ScriptTarget.ES2022, true);
      const args: string[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "reportedInvalidatedAt") {
          const a = n.arguments[0];
          // the definition itself has an identifier param; callers must be literals or the helper's own pass-through
          args.push(a && ts.isStringLiteral(a) ? `literal:${a.text}` : `dynamic:${a?.getText(sf)}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      expect(args.length).toBeGreaterThan(0);
      // `visible(...)` forwards its own alias parameter, whose callers are literals too
      const dynamic = args.filter((a) => a.startsWith("dynamic:"));
      expect(dynamic).toEqual(["dynamic:alias"]);
      const visibleCallers: string[] = [];
      const visit2 = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "visible") {
          const a = n.arguments[1];
          visibleCallers.push(a && ts.isStringLiteral(a) ? "literal" : `dynamic:${a?.getText(sf)}`);
        }
        ts.forEachChild(n, visit2);
      };
      visit2(sf);
      expect(visibleCallers.filter((c) => c !== "literal")).toEqual([]);
    });

    it("the visibility fragment validates its alias against SAFE_ALIAS before any Prisma.raw", () => {
      const rel = "modules/memories/domain/memory-access.policy.ts";
      const src = SOURCES.find((s) => s.rel === rel)!;
      const sf = ts.createSourceFile(rel, src.text, ts.ScriptTarget.ES2022, true);
      const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "buildVisibilityFragment")!;
      let guardPos = -1;
      let rawPos = Number.POSITIVE_INFINITY;
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && n.expression.getText(sf) === "SAFE_ALIAS.test") guardPos = n.getStart(sf);
        const a = accessOf(n);
        if (a && a.name === "raw" && a.obj.getText(sf) === "Prisma") rawPos = Math.min(rawPos, n.getStart(sf));
        ts.forEachChild(n, visit);
      };
      visit(fn);
      expect(guardPos).toBeGreaterThanOrEqual(0);
      expect(guardPos).toBeLessThan(rawPos);
    });

    it("no *RawUnsafe call exists anywhere in src", () => {
      expect(rawSites(SOURCES).unsafe).toEqual([]);
      expect(unsafe).toEqual([]); // and none in the memories and embeddings modules
    });

    it("negative: any unsafe site is found", () => {
      const one = `export class D { m(db, s) { return db.$executeRawUnsafe(s); } }`;
      const two = `export class D { m(db, s) { db.$executeRawUnsafe(s); return db["$queryRawUnsafe"](s); } }`;
      expect(rawSites([{ rel: "modules/x.ts", text: one }]).unsafe).toHaveLength(1);
      expect(rawSites([{ rel: "modules/x.ts", text: two }]).unsafe).toHaveLength(2);
      expect(rawSites([{ rel: "modules/y.ts", text: "const { $queryRawUnsafe: run } = db;" }]).unsafe).toHaveLength(1);
      expect(rawSites([{ rel: "modules/x.ts", text: "export class D {}" }]).unsafe).toEqual([]);
    });

    it("the relation-masking alias is validated before Prisma.raw", () => {
      const m = MODEL.members.get("reportedInvalidatedAt".replace(/^/, "modules/memories/infrastructure/memory-relations.repository.ts#"))!;
      expect(m).toBeDefined();
      let guard = -1;
      let rawPos = Number.POSITIVE_INFINITY;
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "assertSafeAlias") guard = n.getStart();
        const a = accessOf(n);
        if (a && a.name === "raw" && a.obj.getText() === "Prisma") rawPos = Math.min(rawPos, n.getStart());
        ts.forEachChild(n, visit);
      };
      visit(m.node);
      expect(guard).toBeGreaterThanOrEqual(0);
      expect(guard).toBeLessThan(rawPos);
    });

    it("negative: a Prisma.raw with data, or an Unsafe call, is found", () => {
      const found = rawSites([
        { rel: "modules/memories/x.ts", text: "export class A { m(v) { return Prisma.sql`SELECT ${Prisma.raw(`'${v}'::vector`)}`; } }" },
        { rel: "modules/memories/y.ts", text: "export class B { m(db, q) { return db.$queryRawUnsafe(q); } n(db, q) { const { $executeRawUnsafe: run } = db; return run(q); } }" },
      ]);
      expect(found.raw.map((r) => r.key)).toEqual(["A.m"]);
      expect(found.unsafe.length).toBeGreaterThan(0);
      expect(Object.keys(RAW_IDENTIFIERS)).not.toContain("A.m");
    });
  });
});
