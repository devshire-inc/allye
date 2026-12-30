import 'reflect-metadata';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../../../app.module.js';
import { buildInventory, collectControllers, type RouteInventoryEntry } from '../../support/route-census.js';

/**
 * ALY-95.2 (AC-08, AC-11, BR-02): every inventoried handler WITHOUT handler-level permission metadata
 * (class-level metadata does not count: permissions.guard.ts reads the handler only) carries a reviewed disposition in
 * src/test/fixtures/route-inventory.json, or a matrix coverage id. The census, not a fixed number, is the oracle.
 *
 * Reason format (closed list, AC-11): `<closed-reason>: <handler-specific text, >= 20 chars in total>`.
 *   public               -> `public`               (no AuthGuard on the handler or the class)
 *   token-authenticated  -> `token-authenticated`  (names a token guard of entry.guards, or a known token decorator)
 *   owner-scoped         -> `owner-scoped-no-fixture` or a declared matrix case id
 *   service-level        -> `service-level`        (names the service / policy / guard that decides)
 *   out-of-router        -> `out-of-router`
 *   read-only-lookup     -> `read-only-lookup`
 *
 * The matrix union check is STATIC (fs text scan of the five matrix files); execution equality is CI only
 * (harness assertCasesExecuted).
 */

const FIXTURES = join(__dirname, '../../fixtures/route-inventory.json');
const MATRIX_DIR = join(__dirname, '../../integration/modules/authz-matrix');
const MATRIX_FILES = [
  'bola.matrix.integration.spec.ts',
  'bfla.matrix.integration.spec.ts',
  'mass-assignment.matrix.integration.spec.ts',
  'search-tenancy.matrix.integration.spec.ts',
  'team-header.matrix.integration.spec.ts',
] as const;
const HARNESS = join(MATRIX_DIR, 'authz-matrix.harness.ts');

export const DISPOSITIONS = ['public', 'token-authenticated', 'owner-scoped', 'service-level', 'out-of-router', 'read-only-lookup'] as const;
export const CLOSED_REASONS = ['owner-scoped-no-fixture', 'token-authenticated', 'public', 'service-level', 'out-of-router', 'read-only-lookup'] as const;
const MIN_REASON = 20;

/** Guards that identify a principal or a scope but are not a token scheme of their own. */
const GENERIC_GUARDS = new Set(['AuthGuard', 'PermissionsGuard', 'TenantSecurityGuard', 'TeamScopeGuard', 'MemoryScopeGuard', 'TodoUserThrottlerGuard']);
/** Known token decorators: decorator name -> the inventory flag that proves it is on the handler or class. */
const TOKEN_DECORATORS: Record<string, keyof RouteInventoryEntry> = { AllowSkillDistributionExecutionToken: 'skillDistributionToken' };

type Entry = RouteInventoryEntry;
const idsOf = (e: Entry): string[] => [...(e.coverageId ? [e.coverageId] : []), ...(e.coverageIds ?? [])];
const label = (e: Entry) => `${e.key} [${e.controller}.${e.handler}]`;

/** Pure: why one entry is not acceptable. Entries with handler-level permission metadata are not subject to AC-08. */
export function dispositionViolations(e: Entry, declared: ReadonlySet<string>): string[] {
  if (e.permissions.length > 0) return [];
  const covered = idsOf(e);
  if (covered.length > 0) {
    const unknown = covered.filter((id) => !declared.has(id));
    return unknown.length ? [`${label(e)}: coverage id not declared by any matrix file: ${unknown.join(', ')}`] : [];
  }
  const where = label(e);
  if (e.disposition === null || e.disposition === undefined) {
    return [`${where}: no permission metadata on the handler and no disposition or matrix coverage id`];
  }
  if (!(DISPOSITIONS as readonly string[]).includes(e.disposition)) {
    return [`${where}: unknown disposition "${e.disposition}" (allowed: ${DISPOSITIONS.join(', ')})`];
  }
  const reason = e.reason ?? '';
  if (reason.trim().length < MIN_REASON) return [`${where}: reason shorter than ${MIN_REASON} characters`];
  const colon = reason.indexOf(': ');
  const prefix = colon > 0 ? reason.slice(0, colon) : '';
  const body = colon > 0 ? reason.slice(colon + 2) : reason;
  const problems: string[] = [];
  const caseIdPrefix = declared.has(prefix);
  if (!(CLOSED_REASONS as readonly string[]).includes(prefix) && !caseIdPrefix) {
    return [`${where}: reason must start with a closed reason (${CLOSED_REASONS.join(', ')}) followed by ": "`];
  }
  const expected = e.disposition === 'owner-scoped' ? 'owner-scoped-no-fixture' : e.disposition;
  if (e.disposition === 'owner-scoped' ? !(prefix === expected || caseIdPrefix) : prefix !== expected) {
    problems.push(`${where}: reason "${prefix}" does not match disposition "${e.disposition}"`);
  }
  if (body.trim().length < MIN_REASON - 10) problems.push(`${where}: reason text after the closed reason is too short`);
  const hasAuthGuard = e.guards.includes('AuthGuard');
  const tokenGuards = e.guards.filter((g) => !GENERIC_GUARDS.has(g));
  switch (e.disposition) {
    case 'public':
      if (hasAuthGuard) problems.push(`${where}: disposition public but the handler or class carries AuthGuard`);
      break;
    case 'token-authenticated': {
      const guardNamed = tokenGuards.some((g) => body.includes(g));
      const decoratorNamed = Object.entries(TOKEN_DECORATORS).some(([name, flag]) => body.includes(name) && e[flag] === true);
      if (!guardNamed && !decoratorNamed) {
        problems.push(
          `${where}: token-authenticated must name a guard of the entry (${tokenGuards.join(', ') || 'none'}) or a known token decorator carried by it (${Object.keys(TOKEN_DECORATORS).join(', ')})`,
        );
      }
      break;
    }
    case 'owner-scoped':
      if (prefix !== 'owner-scoped-no-fixture' && !caseIdPrefix) {
        problems.push(`${where}: owner-scoped must name a declared matrix case id or use owner-scoped-no-fixture`);
      }
      break;
    case 'service-level':
      if (!/\b[A-Z]\w*(Service|Policy)\b/.test(body) && !tokenGuards.some((g) => body.includes(g))) {
        problems.push(`${where}: service-level must name the service, policy or guard that decides (a *Service, *Policy or guard class name)`);
      }
      break;
    default:
  }
  return problems;
}

/** Pure: whole-inventory violations (per entry, plus reasons that were stamped on several handlers). */
export function inventoryViolations(entries: Entry[], declared: ReadonlySet<string>): string[] {
  const problems = entries.flatMap((e) => dispositionViolations(e, declared));
  const byReason = new Map<string, string[]>();
  for (const e of entries) {
    if (e.permissions.length > 0 || idsOf(e).length > 0 || !e.reason) continue;
    byReason.set(e.reason, [...(byReason.get(e.reason) ?? []), label(e)]);
  }
  for (const [reason, owners] of byReason) {
    if (owners.length > 1) problems.push(`reason shared by ${owners.length} handlers (bulk stamping): "${reason}" -> ${owners.join('; ')}`);
  }
  return problems;
}

/** Class-like tokens of a reason: `Name.method` (capitalised, dotted) or a capitalised name with a class-like suffix. */
const CLASS_SUFFIX = /(Service|Policy|Guard|Controller|Validator|Limiter|Repository|Interceptor|Resolver|Adapter)$/;
export function classTokensOf(reason: string): Array<{ cls: string; method: string | null }> {
  const out: Array<{ cls: string; method: string | null }> = [];
  for (const m of reason.matchAll(/(?<![\w.])([A-Z][A-Za-z0-9]*)(?:\.([A-Za-z_]\w*))?/g)) {
    const [, cls, method] = m;
    if (method || CLASS_SUFFIX.test(cls)) out.push({ cls, method: method ?? null });
  }
  return out;
}

/** Exported classes of the non-test source under src/, with the text of each class body (cached). */
let classIndex: Map<string, string[]> | null = null;
function sourceClasses(): Map<string, string[]> {
  if (classIndex) return classIndex;
  const index = new Map<string, string[]>();
  const root = join(__dirname, '../../..');
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        if (full === join(root, 'test') || name === 'node_modules') continue;
        walk(full);
      } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts')) {
        const text = readFileSync(full, 'utf8');
        const heads = [...text.matchAll(/^export\s+(?:abstract\s+)?class\s+(\w+)/gm)];
        heads.forEach((h, i) => {
          const body = text.slice(h.index!, heads[i + 1]?.index ?? text.length);
          index.set(h[1], [...(index.get(h[1]) ?? []), body]);
        });
      }
    }
  };
  walk(root);
  return (classIndex = index);
}

/** Pure: class and method tokens of a reason that do not resolve against the given class index. */
export function unresolvedReferences(reason: string, index: Map<string, string[]>): string[] {
  const problems: string[] = [];
  for (const { cls, method } of classTokensOf(reason)) {
    const bodies = index.get(cls);
    if (!bodies) problems.push(`${cls}${method ? '.' + method : ''}: class ${cls} is not declared and exported under src/`);
    else if (method && !bodies.some((b) => new RegExp(`(?:^|\\s)(?:public\\s+|private\\s+|protected\\s+|static\\s+|async\\s+|readonly\\s+)*${method}\\s*[(<=:]`, 'm').test(b))) {
      problems.push(`${cls}.${method}: class ${cls} declares no member ${method}`);
    }
  }
  return problems;
}

/** Pure: `DECLARED_CASE_IDS` literal ids of a matrix file text (the declaration format fixed by the harness). */
export function declaredIdsOf(text: string): string[] | null {
  const m = text.match(/const DECLARED_CASE_IDS\s*:[^=]*=\s*\[([\s\S]*?)\]\s*;/);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : null;
}

/** Pure: does the file register `id`? Literal `registerMatrixCase('id')` or a case definition the shared runner registers. */
export function registersStatically(text: string, id: string): boolean {
  const decl = text.match(/const DECLARED_CASE_IDS\s*:[^=]*=\s*\[[\s\S]*?\]\s*;/)?.[0] ?? '';
  const rest = text.replace(decl, '');
  const quoted = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const literalCall = new RegExp(`registerMatrixCase\\(\\s*'${quoted}'\\s*\\)`).test(rest);
  const definition = new RegExp(`(?:\\bid:\\s*|\\b(?:CASE|ROUTE_ID)\\s*=\\s*)'${quoted}'`).test(rest);
  return literalCall || (definition && /registerMatrixCase\(/.test(rest));
}

/** Pure: the `METHOD /api/path` part of `<label>:METHOD /api/path`. */
export const routeOfId = (id: string): string => id.slice(id.indexOf(':') + 1);

/** Controller class name -> name of the module that declares it (metadata walk, no provider instantiated). */
function moduleOfControllers(root: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const seen = new Set<unknown>();
  const visit = (entry: any) => {
    if (!entry) return;
    const resolved = entry.forwardRef ? entry.forwardRef() : entry;
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    const cls = typeof resolved === 'function' ? resolved : resolved.module;
    if (!cls) return;
    const ctrls = [...(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, cls) ?? []), ...(typeof resolved === 'function' ? [] : resolved.controllers ?? [])];
    for (const c of ctrls) if (!out.has(c.name)) out.set(c.name, cls.name);
    const imports = [...(Reflect.getMetadata(MODULE_METADATA.IMPORTS, cls) ?? []), ...(typeof resolved === 'function' ? [] : resolved.imports ?? [])];
    for (const i of imports) visit(i);
  };
  visit(root);
  return out;
}

/** Module identifiers listed in the named array of the harness text. */
export function moduleNamesInArray(harnessText: string, arrayName: string): string[] {
  const m = harnessText.match(new RegExp(`${arrayName}[^=]*=\\s*\\[([\\s\\S]*?)\\n\\];`));
  return m ? [...new Set([...m[1].replace(/\/\/.*$/gm, '').matchAll(/\b([A-Z]\w*Module)\b/g)].map((x) => x[1]))] : [];
}

const readInventory = (): Entry[] => JSON.parse(readFileSync(FIXTURES, 'utf8'));
const entry = (over: Partial<Entry>): Entry => ({
  key: 'GET /api/x',
  controller: 'XController',
  handler: 'get',
  guards: ['AuthGuard'],
  permissions: [],
  sudo: false,
  skillDistributionToken: false,
  disposition: null,
  reason: null,
  coverageId: null,
  ...over,
});

describe('Route disposition census (ALY-95.2)', () => {
  const fileTexts = Object.fromEntries(MATRIX_FILES.map((f) => [f, readFileSync(join(MATRIX_DIR, f), 'utf8')]));
  const declaredByFile = Object.fromEntries(MATRIX_FILES.map((f) => [f, declaredIdsOf(fileTexts[f])]));
  const allDeclared = MATRIX_FILES.flatMap((f) => declaredByFile[f] ?? []);
  const declaredSet = new Set(allDeclared);
  const inventory = existsSync(FIXTURES) ? readInventory() : [];

  describe('AC-08 the real inventory', () => {
    it('every handler without handler-level permission metadata has a reviewed disposition or a matrix coverage id', () => {
      expect(inventory.length).toBeGreaterThan(100);
      const problems = inventoryViolations(inventory, declaredSet);
      expect(problems).toEqual([]);
    });

    it('the inventory file and the live metadata walk list the same routes with the same guards and permissions', () => {
      const live = buildInventory(collectControllers(AppModule));
      const approved = new Set(inventory.map((e) => e.key + e.controller + e.handler));
      const liveIds = new Set(live.map((e) => e.key + e.controller + e.handler));
      expect(live.filter((e) => !approved.has(e.key + e.controller + e.handler)).map(label)).toEqual([]);
      expect(inventory.filter((e) => !liveIds.has(e.key + e.controller + e.handler)).map(label)).toEqual([]);
      for (const e of live) {
        const saved = inventory.find((x) => x.key === e.key && x.controller === e.controller && x.handler === e.handler)!;
        // the census judges the file, so the file's derived facts must be the live ones
        expect({ k: e.key, guards: saved.guards, permissions: saved.permissions }).toEqual({ k: e.key, guards: e.guards, permissions: e.permissions });
      }
    });
  });

  describe('AC-08 reasons name real code', () => {
    it('every class and Class.method named in a reason resolves to an exported class under src/ that declares the method', () => {
      const index = sourceClasses();
      expect(index.size).toBeGreaterThan(200);
      const problems = inventory.flatMap((e) => (e.reason ? unresolvedReferences(e.reason, index).map((p) => `${label(e)}: ${p}`) : []));
      expect(problems).toEqual([]);
    });

    it('red fixtures: a nonexistent class and a nonexistent method are reported', () => {
      const index = new Map([['RealService', ['export class RealService {\n  async doIt(a: string) {}\n  private hidden = 1;\n}']]]);
      expect(unresolvedReferences('service-level: RealService.doIt decides', index)).toEqual([]);
      expect(unresolvedReferences('service-level: GhostService.read decides', index)).toEqual(['GhostService.read: class GhostService is not declared and exported under src/']);
      expect(unresolvedReferences('service-level: RealService.nope decides', index)).toEqual(['RealService.nope: class RealService declares no member nope']);
      expect(unresolvedReferences('service-level: the MissingPolicy decides', index)).toEqual(['MissingPolicy: class MissingPolicy is not declared and exported under src/']);
      expect(unresolvedReferences('owner-scoped-no-fixture: req.user.userId and isTenantAdmin only', index)).toEqual([]);
    });
  });

  describe('AC-08 mechanical checks (red fixtures on synthetic entries)', () => {
    const none = new Set<string>();
    const ok = (over: Partial<Entry>) => dispositionViolations(entry(over), none);

    it('an unclassified handler is named', () => {
      expect(ok({})).toEqual(['GET /api/x [XController.get]: no permission metadata on the handler and no disposition or matrix coverage id']);
    });

    it('a handler with handler-level permissions needs nothing', () => {
      expect(ok({ permissions: ['any:projects:select'] })).toEqual([]);
    });

    it('rejects an unknown disposition', () => {
      expect(ok({ disposition: 'trusted', reason: 'public: some long enough reason text' })[0]).toContain('unknown disposition "trusted"');
    });

    it('rejects a reason that is too short', () => {
      expect(ok({ guards: [], disposition: 'public', reason: 'public: ok' })[0]).toContain('shorter than 20');
    });

    it('rejects a reason outside the closed list', () => {
      const v = ok({ guards: [], disposition: 'public', reason: 'because everybody may call it, trust me' });
      expect(v[0]).toContain('must start with a closed reason');
      expect(ok({ guards: [], disposition: 'public', reason: 'trusted: everybody may call this endpoint' })[0]).toContain('must start with a closed reason');
    });

    it('rejects a reason that belongs to another disposition', () => {
      const v = ok({ guards: [], disposition: 'public', reason: 'service-level: SomeService decides everything here' });
      expect(v.some((p) => p.includes('does not match disposition "public"'))).toBe(true);
    });

    it('public with an AuthGuard fails', () => {
      const v = ok({ guards: ['AuthGuard'], disposition: 'public', reason: 'public: anyone may call this health style endpoint' });
      expect(v).toEqual(['GET /api/x [XController.get]: disposition public but the handler or class carries AuthGuard']);
    });

    it('public without AuthGuard passes', () => {
      expect(ok({ guards: [], disposition: 'public', reason: 'public: anyone may call this health style endpoint' })).toEqual([]);
    });

    it('token-authenticated without a named guard fails, with the guard named it passes', () => {
      const entryOver = { guards: ['AuthGuard', 'HookOnlyGuard'], disposition: 'token-authenticated' };
      expect(ok({ ...entryOver, reason: 'token-authenticated: relies on some bearer token somewhere' })[0]).toContain('must name a guard of the entry (HookOnlyGuard)');
      expect(ok({ ...entryOver, reason: 'token-authenticated: HookOnlyGuard accepts only an alyh_ hook credential' })).toEqual([]);
    });

    it('token-authenticated naming a guard the entry does not carry fails', () => {
      const v = ok({ guards: ['AuthGuard'], disposition: 'token-authenticated', reason: 'token-authenticated: HookOnlyGuard accepts only an alyh_ hook credential' });
      expect(v[0]).toContain('must name a guard of the entry (none)');
    });

    it('token-authenticated accepts the skill distribution token decorator only when the flag is set', () => {
      const reason = 'token-authenticated: AllowSkillDistributionExecutionToken lets the execution JWT through AuthGuard';
      expect(ok({ disposition: 'token-authenticated', reason })[0]).toContain('known token decorator');
      expect(ok({ disposition: 'token-authenticated', reason, skillDistributionToken: true })).toEqual([]);
    });

    it('owner-scoped without a case id or the closed reason fails', () => {
      const v = ok({ disposition: 'owner-scoped', reason: 'service-level: scoped to the caller by SomeService' });
      expect(v.some((p) => p.includes('owner-scoped must name a declared matrix case id or use owner-scoped-no-fixture') || p.includes('does not match'))).toBe(true);
      expect(ok({ disposition: 'owner-scoped', reason: 'owner-scoped-no-fixture: rows filtered by req.user.userId in the service' })).toEqual([]);
    });

    it('owner-scoped may name a declared matrix case id, an undeclared id fails', () => {
      const declared = new Set(['things:GET /api/things/:id']);
      expect(dispositionViolations(entry({ disposition: 'owner-scoped', reason: 'things:GET /api/things/:id: same service path as the matrix case' }), declared)).toEqual([]);
      expect(dispositionViolations(entry({ disposition: 'owner-scoped', reason: 'ghost:GET /api/ghost: same service path as the matrix case' }), declared)[0]).toContain('must start with a closed reason');
    });

    it('service-level must name the service, policy or guard', () => {
      expect(ok({ disposition: 'service-level', reason: 'service-level: the business layer decides who may do this' })[0]).toContain('must name the service');
      expect(ok({ disposition: 'service-level', reason: 'service-level: ThingsService.update checks ownership first' })).toEqual([]);
      expect(ok({ guards: ['AuthGuard', 'LiveReadGuard'], disposition: 'service-level', reason: 'service-level: LiveReadGuard decides per principal kind' })).toEqual([]);
    });

    it('out-of-router and read-only-lookup are accepted with their closed reason', () => {
      expect(ok({ disposition: 'out-of-router', reason: 'out-of-router: mounted by an adapter outside Nest routing' })).toEqual([]);
      expect(ok({ disposition: 'read-only-lookup', reason: 'read-only-lookup: constant answer, reads no stored data' })).toEqual([]);
    });

    it('a coverage id must be declared; a declared one needs no disposition', () => {
      const declared = new Set(['things:GET /api/x']);
      expect(dispositionViolations(entry({ coverageId: 'things:GET /api/x' }), declared)).toEqual([]);
      expect(dispositionViolations(entry({ coverageIds: ['things:GET /api/x'] }), declared)).toEqual([]);
      expect(dispositionViolations(entry({ coverageId: 'ghost:GET /api/x' }), declared)[0]).toContain('not declared by any matrix file');
    });

    it('the same reason stamped on two handlers is reported', () => {
      const reason = 'owner-scoped-no-fixture: rows filtered by req.user.userId in the service';
      const a = entry({ key: 'GET /api/a', disposition: 'owner-scoped', reason });
      const b = entry({ key: 'GET /api/b', handler: 'other', disposition: 'owner-scoped', reason });
      expect(inventoryViolations([a, b], none)[0]).toContain('bulk stamping');
    });
  });

  describe('AC-11 the matrix coverage ids (static scan of the five matrix files)', () => {
    it('every matrix file has a DECLARED_CASE_IDS literal array', () => {
      for (const f of MATRIX_FILES) expect({ f, ids: (declaredByFile[f] ?? []).length > 0 }).toEqual({ f, ids: true });
    });

    it('each declared id is declared by exactly one file and matches <label>:METHOD /api/path', () => {
      const owners = new Map<string, string[]>();
      for (const f of MATRIX_FILES) for (const id of declaredByFile[f] ?? []) owners.set(id, [...(owners.get(id) ?? []), f]);
      expect([...owners].filter(([, files]) => files.length > 1).map(([id]) => id)).toEqual([]);
      const pattern = /^[a-z][a-z0-9-]*:(GET|POST|PUT|PATCH|DELETE) \/api\/\S*$/;
      expect(allDeclared.filter((id) => !pattern.test(id))).toEqual([]);
      expect(allDeclared.length).toBe(new Set(allDeclared).size);
    });

    it('the union of the declared ids equals the set of coverageId and coverageIds of the inventory', () => {
      const inInventory = inventory.flatMap(idsOf);
      expect(inInventory.length).toBe(new Set(inInventory).size);
      expect({ declaredNotInInventory: allDeclared.filter((id) => !inInventory.includes(id)).sort() }).toEqual({ declaredNotInInventory: [] });
      expect({ inventoryNotDeclared: inInventory.filter((id) => !declaredSet.has(id)).sort() }).toEqual({ inventoryNotDeclared: [] });
    });

    it('every id points at the inventory route its label:METHOD path names (param names included)', () => {
      const wrong = inventory.flatMap((e) => idsOf(e).filter((id) => routeOfId(id) !== e.key).map((id) => `${id} sits on ${e.key}`));
      expect(wrong).toEqual([]);
      const keys = new Set(inventory.map((e) => e.key));
      expect(allDeclared.filter((id) => !keys.has(routeOfId(id)))).toEqual([]);
    });

    it('a route covered by several declared ids keeps the extras in sorted coverageIds, not in coverageId', () => {
      for (const e of inventory) {
        if (!e.coverageIds) continue;
        expect(e.coverageId).not.toBeNull();
        expect(e.coverageIds).toEqual([...e.coverageIds].sort());
        expect(e.coverageIds).not.toContain(e.coverageId);
      }
    });

    it('each declared id is registered by its own file (static registerMatrixCase cross-check)', () => {
      const missing = MATRIX_FILES.flatMap((f) => (declaredByFile[f] ?? []).filter((id) => !registersStatically(fileTexts[f], id)).map((id) => `${f}: ${id}`));
      expect(missing).toEqual([]);
      for (const f of MATRIX_FILES) expect({ f, calls: /registerMatrixCase\(/.test(fileTexts[f]) }).toEqual({ f, calls: true });
    });

    it('a file registering a literal id it does not declare is reported (red fixture)', () => {
      const text = "const DECLARED_CASE_IDS: readonly string[] = [\n  'a:GET /api/a',\n];\nregisterMatrixCase('a:GET /api/a');\nregisterMatrixCase('b:GET /api/b');";
      expect(declaredIdsOf(text)).toEqual(['a:GET /api/a']);
      expect(registersStatically(text, 'a:GET /api/a')).toBe(true);
      expect(registersStatically(text, 'b:GET /api/b')).toBe(true);
      const declaredAndNeverRegistered = "const DECLARED_CASE_IDS: readonly string[] = [\n  'a:GET /api/a',\n  'c:GET /api/c',\n];\nregisterMatrixCase('a:GET /api/a');";
      expect(registersStatically(declaredAndNeverRegistered, 'c:GET /api/c')).toBe(false);
    });

    it('no matrix file registers a literal id it does not declare', () => {
      for (const f of MATRIX_FILES) {
        const literals = [...fileTexts[f].matchAll(/registerMatrixCase\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
        expect({ f, undeclared: literals.filter((id) => !(declaredByFile[f] ?? []).includes(id)) }).toEqual({ f, undeclared: [] });
      }
    });

    it('every controller hosting a matrix-covered route belongs to the harness matrix module set', () => {
      const harness = readFileSync(HARNESS, 'utf8');
      const matrixModules = new Set([...moduleNamesInArray(harness, 'MATRIX_DOMAIN_MODULES'), ...moduleNamesInArray(harness, 'MATRIX_SUPPORT_MODULES')]);
      expect(matrixModules.size).toBeGreaterThan(10);
      const MATRIX_CONTROLLERS = [...new Set(inventory.filter((e) => idsOf(e).length > 0).map((e) => e.controller))].sort();
      expect(MATRIX_CONTROLLERS.length).toBeGreaterThan(10);
      const moduleOf = moduleOfControllers(AppModule);
      const outside = MATRIX_CONTROLLERS.filter((c) => !matrixModules.has(moduleOf.get(c) ?? '<no module>')).map((c) => `${c} (module ${moduleOf.get(c) ?? '?'})`);
      expect(outside).toEqual([]);
    });

    it('moduleNamesInArray reads the harness arrays and ignores comments', () => {
      const text = "export const MATRIX_DOMAIN_MODULES: Type[] = [\n  ProjectsModule, // projects + FooModule\n  EpicsModule,\n];\n";
      expect(moduleNamesInArray(text, 'MATRIX_DOMAIN_MODULES')).toEqual(['ProjectsModule', 'EpicsModule']);
    });
  });
});
