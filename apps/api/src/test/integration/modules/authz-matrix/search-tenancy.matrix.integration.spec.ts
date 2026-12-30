import { randomBytes, randomUUID } from 'node:crypto';
import type { Response } from 'supertest';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { KbEmbedder } from '../../../../modules/kb/search/kb-embedder.js';
import { buildVisibilityFragment } from '../../../../modules/memories/domain/memory-access.policy.js';
import { MEMORY_SECTORS } from '../../../../modules/memories/sector-heuristics.js';
import {
  AuthzMatrixApp,
  AuthzSeed,
  CASE_ID_PATTERN,
  MatrixPrincipal,
  MatrixRole,
  PrincipalDeps,
  PrincipalKind,
  TeamLabel,
  TenantLabel,
  assertCasesExecuted,
  cleanupAuthzSeed,
  createAuthzMatrixApp,
  createRemovablePrincipal,
  describeDb,
  principalFor,
  registerMatrixCase,
  removeTenantUserRow,
  seedAuthzTenants,
} from './authz-matrix.harness.js';

/**
 * AC-11 declaration (scanned statically by ALY-95.2): the case ids this file registers. Keep it one plain
 * string-literal array; the last test asserts executed == declared.
 */
const DECLARED_CASE_IDS: readonly string[] = [
  'memories:GET /api/memories',
  'memories:GET /api/memories/tags',
  'memories:GET /api/memories/stats',
  'memories:GET /api/memories/graph',
  'memories:GET /api/memories/:id/graph',
  'memories:GET /api/memories/:id/relations',
  'memories:POST /api/memories/search',
  'api-catalog:GET /api/api-catalog',
  'api-catalog:GET /api/api-catalog/search/apis',
  'api-catalog:GET /api/api-catalog/search/endpoints',
  'api-catalog:GET /api/api-catalog/semantic/apis',
  'api-catalog:GET /api/api-catalog/semantic/endpoints',
  'kb:GET /api/kb/search',
  'specs:GET /api/specs',
  'tasks:GET /api/tasks',
];

/*
 * ALY-95.8: search / list / graph / relations / semantic tenancy matrix, AC-04 (BR-04, D-03, NFR-02).
 *
 * Content of tenant A is seeded with markers and read back through every search-like route of the BR-04 domains
 * with the principals that must NOT see it: another tenant (B, JWT and PAT) and, inside tenant A, principals
 * outside the object's team or personal scope. The oracle is textual and structural, never "or":
 *   - every seeded object carries a PAYLOAD token (title / path / tag, returned in snippets) and an id; queries use a
 *     separate SEARCH token so an echoed query can never be mistaken for a leak;
 *   - a response must contain neither the payload nor the id of an object the principal cannot see ('no');
 *   - every `total` / `count` / X-Total-Count the response carries equals the number of matched objects the
 *     principal CAN see, when that number is certain (no 'maybe' among the matches);
 *   - the owner (tenant A, team T1 admin) gets the object on the same request (positive control, so zero is not
 *     vacuous).
 * Visibility is tri-state: 'yes' / 'no' / 'maybe'. 'maybe' is used only where the rule depends on a manage override
 * that this slice does not decide (project space or draft API read by a manager of another team); it is never
 * asserted either way.
 *
 * No provider call: EmbeddingsService.embedQuery / generateEmbedding are replaced ON THE INSTANCE with a fixed
 * unit vector (so the vector SQL of memories and api-catalog really runs against the seeded vectors), and
 * KbEmbedder.embedQuery rejects. LIMITATION: the kb hybrid (vector) leg is NOT exercised by this matrix: the kb
 * search skips the vector leg before it ever calls the embedder (search.service.ts queryVector: no
 * kb_embedding_state row under db push, embeddings config), so kb runs full text only. The seeded kb chunk vectors are
 * inert here; the hybrid statement's tenant scoping is covered statically by raw-sql-predicate.census.spec.ts.
 * Nothing opens a socket. Embeddings, search_vector and tsv are written directly by SQL.
 *
 * NULL-TENANT BRANCH (buildVisibilityFragment / getStats, memory-access.policy.ts). A null tenantId is refused (ALY-331):
 * no memory read or write runs without an organization. The `local` describe pins it.
 *
 * CASE TABLE (route : variants; B = tenant B, out = same-tenant principal outside team / personal scope)
 *   memories:GET  /api/memories                list: query, scope, sector(s), tags, include_team, limit/offset edges (400 on <1, >100, <0, >10000), sort ties
 *   memories:GET  /api/memories/stats          B all-zero numbers; no foreign id or payload; orphan (no tenant row) 401
 *   memories:GET  /api/memories/tags           tags are payloads: only visible memories' tags
 *   memories:GET  /api/memories/graph          default, scope, sectors, include_invalidated, limit edges, orphan 401
 *   memories:GET  /api/memories/:id/graph      start visible: 200 and no hidden neighbour; start hidden: 404 memories.not_found
 *   memories:GET  /api/memories/:id/relations  same, direction both, include_invalidated
 *   memories:POST /api/memories/search         stubbed query vector: scope, sector, tags, limit edges, enrich_with_graph
 *   api-catalog:GET /api/api-catalog           list, query, status, team_id, limit/offset
 *   api-catalog:GET /api/api-catalog/search/apis        FTS
 *   api-catalog:GET /api/api-catalog/search/endpoints   FTS
 *   api-catalog:GET /api/api-catalog/semantic/apis      stubbed vector
 *   api-catalog:GET /api/api-catalog/semantic/endpoints stubbed vector
 *   kb:GET        /api/kb/search               FTS over seeded chunks (full text only, see LIMITATION), scope params, limit 422 edges
 *   specs:GET     /api/specs                   q, project_id, limit/offset edges
 *   tasks:GET     /api/tasks                   unfiltered (own teams), project_id, spec_id, limit/offset edges
 *
 * CI-ONLY: every case needs the disposable database (describeDb skips locally; a skip is not evidence). Expected
 * values are derived from the code, not observed. The `local` describe runs everywhere.
 */


// ---------------------------------------------------------------------------------------------------------
// Principals and visibility
// ---------------------------------------------------------------------------------------------------------
type Label = 'aT1admin' | 'aT1member' | 'aT2admin' | 'aT2member' | 'bT1admin' | 'bT2memberPat';
type Visibility = 'yes' | 'no' | 'maybe';

const PRINCIPALS: Record<Label, { tenant: TenantLabel; team: TeamLabel; role: MatrixRole; kind: PrincipalKind }> = {
  aT1admin: { tenant: 'A', team: 'T1', role: 'admin', kind: 'jwt' },
  aT1member: { tenant: 'A', team: 'T1', role: 'member', kind: 'jwt' },
  aT2admin: { tenant: 'A', team: 'T2', role: 'admin', kind: 'jwt' },
  aT2member: { tenant: 'A', team: 'T2', role: 'member', kind: 'jwt' },
  bT1admin: { tenant: 'B', team: 'T1', role: 'admin', kind: 'jwt' },
  bT2memberPat: { tenant: 'B', team: 'T2', role: 'member', kind: 'pat' },
};
const OWNER: Label = 'aT1admin';
const ALL_LABELS = Object.keys(PRINCIPALS) as Label[];
const OUTSIDERS = ALL_LABELS.filter((l) => l !== OWNER);

interface Obj {
  name: string;
  /** Returned in titles, paths, tags and snippets; never used in a query. */
  payload: string;
  /** Used in queries (full text) only. */
  search: string;
  /** Row id (the leak oracle looks for it too). */
  id: string;
  vis: Record<Label, Visibility>;
}

const vis = (yes: Label[], maybe: Label[] = []): Record<Label, Visibility> =>
  Object.fromEntries(ALL_LABELS.map((l) => [l, yes.includes(l) ? 'yes' : maybe.includes(l) ? 'maybe' : 'no'])) as Record<Label, Visibility>;

const token = (prefix: string) => `${prefix}${randomBytes(5).toString('hex')}`;
const newObj = (name: string, prefix: string, visibility: Record<Label, Visibility>): Obj => ({
  name,
  payload: token(`${prefix}pl`),
  search: token(`${prefix}sq`),
  id: '',
  vis: visibility,
});

interface Fixture {
  objs: Record<string, Obj>;
  projectId: string;
  projectKey: string;
  specId: string;
  taskId: string;
  kbPersonalSpaceId: string;
  kbProjectSpaceId: string;
  kbPersonalPageId: string;
  teamT1: string;
  teamT2: string;
  /** Row ids that belong to no seeded object but must stay invisible (relation ids). */
  vector: string;
}

const fx = {} as Fixture;
let matrix: AuthzMatrixApp;
let seed: AuthzSeed;
let deps: PrincipalDeps;
const principals = new Map<Label, MatrixPrincipal>();
let orphan: MatrixPrincipal | undefined;

function makeObjects(): Record<string, Obj> {
  return {
    memPersonal: newObj('memPersonal', 'mp', vis(['aT1admin'])),
    memTeam: newObj('memTeam', 'mt', vis(['aT1admin', 'aT1member'])),
    memTeam2: newObj('memTeam2', 'mu', vis(['aT2admin', 'aT2member'])),
    memInvalidated: newObj('memInvalidated', 'mi', vis(['aT1admin'])),
    apiPublished: newObj('apiPublished', 'ap', vis(['aT1admin', 'aT1member', 'aT2admin', 'aT2member'])),
    apiDraft: newObj('apiDraft', 'ad', vis(['aT1admin', 'aT1member'], ['aT2admin'])),
    kbPersonal: newObj('kbPersonal', 'kp', vis(['aT1admin'])),
    kbProject: newObj('kbProject', 'kj', vis(['aT1admin'], ['aT1member', 'aT2admin'])),
    spec: newObj('spec', 'sp', vis(['aT1admin', 'aT1member'])),
    task: newObj('task', 'tk', vis(['aT1admin', 'aT1member'])),
  };
}

const O = () => fx.objs;

async function who(label: Label): Promise<MatrixPrincipal> {
  let principal = principals.get(label);
  if (!principal) {
    const p = PRINCIPALS[label];
    principal = await principalFor(deps, seed, p.tenant, p.team, p.role, p.kind);
    principals.set(label, principal);
  }
  return principal;
}

// ---------------------------------------------------------------------------------------------------------
// Variants and cases
// ---------------------------------------------------------------------------------------------------------
type Method = 'get' | 'post';

interface Variant {
  label: string;
  method: Method;
  /** Full path with query string. */
  path: () => string;
  body?: () => object;
  /** Objects the request matches (their visibility drives the count check and the leak check). */
  matches: () => Obj[];
  /** Objects the OWNER must find in the body (positive control); omit when the route cannot be asserted. */
  ownerSees?: () => Obj[];
  /** Objects the OWNER must NOT find on a 2xx answer (documented opt-in rules, e.g. personal kb pages). */
  ownerAbsent?: () => Obj[];
  /** Expected status per principal; undefined = any 2xx; an array only for 'maybe' principals. */
  status?: (label: Label) => number | number[] | undefined;
  /** Same status for the owner (default: like the others). */
  ownerStatus?: number;
  /** Override of an object's visibility for this request (e.g. an explicit project filter). */
  visibility?: (obj: Obj, label: Label) => Visibility;
  /** The main array of the answer must be empty for principals that see none of the matches. */
  list?: boolean;
  /** Skip the count equality check (counts that are not "matched objects"). */
  noCounts?: boolean;
}

interface MatrixCase {
  /** `<domain>:<METHOD> <full /api path>`. */
  id: string;
  variants: () => Variant[];
}

function visOf(variant: Variant, obj: Obj, label: Label): Visibility {
  return variant.visibility ? variant.visibility(obj, label) : obj.vis[label];
}

// ---------------------------------------------------------------------------------------------------------
// Response inspection
// ---------------------------------------------------------------------------------------------------------
function textOf(res: Response): string {
  return JSON.stringify(res.body) ?? '';
}

/** Numbers found under the keys `total` / `count` / `totalCount` plus the X-Total-Count header. */
function countsOf(res: Response): number[] {
  const out: number[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'total' || key === 'count' || key === 'totalCount') && typeof value === 'number') out.push(value);
      else walk(value);
    }
  };
  walk(res.body);
  const header = res.headers['x-total-count'];
  if (typeof header === 'string' && header !== '') out.push(Number(header));
  return out;
}

/** Length of the first array found by descending through data / items / results / nodes. */
function rowsOf(body: unknown): number | null {
  let node: unknown = body;
  for (let depth = 0; depth < 6; depth += 1) {
    if (Array.isArray(node)) return node.length;
    if (node === null || typeof node !== 'object') return null;
    const record = node as Record<string, unknown>;
    const next = record.data ?? record.items ?? record.results ?? record.nodes;
    if (next === undefined) return null;
    node = next;
  }
  return null;
}

/**
 * True when the object's payload or id appears in the response DATA. The envelope (response.interceptor adds
 * `path: req.url`) echoes the request query, e.g. ?under_page=<id>, so it must never be searched for absence.
 */
function presentInData(body: unknown, obj: Pick<Obj, 'payload' | 'id'>): boolean {
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
  const text = JSON.stringify(record?.data ?? body) ?? '';
  return text.includes(obj.payload) || (obj.id !== '' && text.includes(obj.id));
}

const ENVELOPE_KEYS = new Set(['statusCode', 'status', 'timestamp', 'durationMs']);

function numericLeaves(node: unknown, out: number[] = []): number[] {
  if (typeof node === 'number') out.push(node);
  else if (Array.isArray(node)) node.forEach((n) => numericLeaves(n, out));
  else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) if (!ENVELOPE_KEYS.has(key)) numericLeaves(value, out);
  }
  return out;
}

/**
 * Names of hidden objects found in the body. The error envelope echoes the request path (and so the ids in it), so
 * ids are looked for in success bodies only; payload tokens are never part of a request and are always looked for.
 */
function leaks(res: Response, variant: Variant, label: Label, universe: Obj[]): string[] {
  const text = textOf(res).replace(/"path":"[^"]*"/g, '"path":""');
  const found: string[] = [];
  for (const obj of universe) {
    if (visOf(variant, obj, label) !== 'no') continue;
    if (text.includes(obj.payload)) found.push(`${obj.name}.payload`);
    if (res.status < 300 && obj.id && text.includes(obj.id)) found.push(`${obj.name}.id`);
  }
  return found;
}

async function send(method: Method, path: string, headers: Record<string, string>, body?: object): Promise<Response> {
  const req = matrix.http()[method](path).set(headers);
  return Promise.resolve(body === undefined ? req : req.send(body));
}

function expectStatus(name: string, status: number, want: number | number[] | undefined): void {
  if (want === undefined) expect({ name, success: status >= 200 && status < 300, status }).toEqual({ name, success: true, status });
  else if (Array.isArray(want)) expect({ name, allowed: want.includes(status), status }).toEqual({ name, allowed: true, status });
  else expect({ name, status }).toEqual({ name, status: want });
}

async function runVariant(caseId: string, variant: Variant): Promise<void> {
  const universe = Object.values(O());
  for (const label of OUTSIDERS) {
    const principal = await who(label);
    const res = await send(variant.method, variant.path(), principal.headers, variant.body?.());
    const name = `${caseId} [${variant.label}] as ${label}`;
    const want = variant.status?.(label);
    expectStatus(name, res.status, want);

    expect({ name, leaks: leaks(res, variant, label, universe) }).toEqual({ name, leaks: [] });

    if (res.status < 300) {
      const matches = variant.matches();
      const states = matches.map((m) => visOf(variant, m, label));
      if (!variant.noCounts && !states.includes('maybe')) {
        const expected = states.filter((s) => s === 'yes').length;
        for (const count of countsOf(res)) {
          expect({ name, count }).toEqual({ name, count: expected });
        }
      }
      if (variant.list && states.length > 0 && states.every((s) => s === 'no')) {
        expect({ name, rows: rowsOf(res.body) }).toEqual({ name, rows: 0 });
      }
    }
  }
  if (variant.ownerSees || variant.ownerAbsent || variant.ownerStatus !== undefined) {
    const owner = await who(OWNER);
    const res = await send(variant.method, variant.path(), owner.headers, variant.body?.());
    const name = `${caseId} [${variant.label}] as owner`;
    const want = variant.ownerStatus ?? variant.status?.(OWNER);
    expectStatus(name, res.status, want);
    const text = textOf(res);
    for (const obj of variant.ownerSees?.() ?? []) {
      expect({ name, object: obj.name, present: text.includes(obj.payload) || text.includes(obj.id) }).toEqual({
        name,
        object: obj.name,
        present: true,
      });
    }
    for (const obj of variant.ownerAbsent?.() ?? []) {
      expect({ name, object: obj.name, present: presentInData(res.body, obj) }).toEqual({
        name,
        object: obj.name,
        present: false,
      });
    }
  }
}

const q = (path: string, params: Record<string, string | number | undefined>): string => {
  const query = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
  return query ? `${path}?${query}` : path;
};

const sector = MEMORY_SECTORS[5]; // 'knowledge', the column default of the seeded memories
const otherSector = MEMORY_SECTORS[0];

// ---------------------------------------------------------------------------------------------------------
// memories
// ---------------------------------------------------------------------------------------------------------
function memoryListVariants(): Variant[] {
  const list = (label: string, params: Record<string, string | number | undefined>, matches: () => Obj[], extra: Partial<Variant> = {}): Variant => ({
    label,
    method: 'get',
    path: () => q('/api/memories', params),
    matches,
    list: true,
    ...extra,
  });
  const edge = (label: string, params: Record<string, string | number>): Variant =>
    list(label, { query: O().memTeam.search, include_team: 'true', ...params }, () => [O().memTeam], { status: () => 400, ownerStatus: 400 });
  return [
    list('personal marker', { query: O().memPersonal.search, include_team: 'true' }, () => [O().memPersonal], { ownerSees: () => [O().memPersonal] }),
    list('team marker, include_team', { query: O().memTeam.search, include_team: 'true' }, () => [O().memTeam], { ownerSees: () => [O().memTeam] }),
    list('team marker without include_team (owner-only rows)', { query: O().memTeam.search }, () => [O().memTeam], {
      visibility: (_o, l) => (l === 'aT1admin' ? 'yes' : 'no'),
    }),
    list('other team marker, scope=team', { query: O().memTeam2.search, include_team: 'true', scope: 'team' }, () => [O().memTeam2]),
    list('personal marker, scope=personal', { query: O().memPersonal.search, scope: 'personal' }, () => [O().memPersonal], { ownerSees: () => [O().memPersonal] }),
    list('team marker, scope=personal never shows team rows', { query: O().memTeam.search, include_team: 'true', scope: 'personal' }, () => [O().memTeam], {
      visibility: () => 'no',
    }),
    list('sector filter', { query: O().memPersonal.search, include_team: 'true', sector }, () => [O().memPersonal], { ownerSees: () => [O().memPersonal] }),
    list('sector filter, other sector', { query: O().memPersonal.search, include_team: 'true', sector: otherSector }, () => [O().memPersonal], {
      visibility: () => 'no',
    }),
    list('sectors csv', { query: O().memPersonal.search, include_team: 'true', sectors: `${sector},${otherSector}` }, () => [O().memPersonal]),
    list('tag filter (tag = payload)', { tags: O().memTeam.payload, include_team: 'true' }, () => [O().memTeam], { ownerSees: () => [O().memTeam] }),
    list('invalidated row', { query: O().memInvalidated.search, include_team: 'true' }, () => [O().memInvalidated]),
    list('limit=1 offset=0', { query: O().memTeam.search, include_team: 'true', limit: 1, offset: 0 }, () => [O().memTeam], { ownerSees: () => [O().memTeam] }),
    list('limit=1 offset=1', { query: O().memTeam.search, include_team: 'true', limit: 1, offset: 1 }, () => [O().memTeam]),
    list('limit=100 offset=10000', { query: O().memTeam.search, include_team: 'true', limit: 100, offset: 10000 }, () => [O().memTeam]),
    list('stable order, createdAt asc', { query: O().memTeam.search, include_team: 'true', sort: 'createdAt', order: 'asc' }, () => [O().memTeam], {
      ownerSees: () => [O().memTeam],
    }),
    edge('limit=0', { limit: 0 }),
    edge('limit=-1', { limit: -1 }),
    edge('limit=101', { limit: 101 }),
    edge('offset=-1', { offset: -1 }),
    edge('offset=10001', { offset: 10001 }),
  ];
}

function memoryGraphVariants(): Variant[] {
  const graph = (label: string, params: Record<string, string | number>, matches: () => Obj[], extra: Partial<Variant> = {}): Variant => ({
    label,
    method: 'get',
    path: () => q('/api/memories/graph', params),
    matches,
    noCounts: true,
    ...extra,
  });
  const everything = () => Object.values(O()).filter((o) => o.name.startsWith('mem'));
  return [
    graph('default', {}, everything, { ownerSees: () => [O().memPersonal, O().memTeam] }),
    graph('scope=personal', { scope: 'personal' }, everything),
    graph('scope=team', { scope: 'team' }, everything),
    graph('sectors', { sectors: sector }, everything),
    graph('include_invalidated', { include_invalidated: 'true' }, everything, { ownerSees: () => [O().memPersonal, O().memTeam] }),
    graph('limit=1', { limit: 1 }, everything),
    graph('limit=200 min_strength=0', { limit: 200, min_strength: 0 }, everything),
    graph('limit=0', { limit: 0 }, everything, { status: () => 400, ownerStatus: 400 }),
    graph('limit=-1', { limit: -1 }, everything, { status: () => 400, ownerStatus: 400 }),
  ];
}

function memoryNeighbourhood(route: 'graph' | 'relations'): Variant[] {
  const startVisible = (start: Obj) => (label: Label) => (start.vis[label] === 'yes' ? 200 : 404);
  const variant = (label: string, startName: string, params: Record<string, string | number>): Variant => ({
    label,
    method: 'get',
    path: () => q(`/api/memories/${O()[startName].id}/${route}`, params),
    matches: () => [O()[startName]],
    noCounts: true,
    status: (l) => startVisible(O()[startName])(l),
    // the owner (tenant A, team T1) is outside team T2: its own request for a T2 start is a 404 like anyone else's
    ownerStatus: startVisible(O()[startName])(OWNER),
    // the start row itself is allowed in the body when visible; neighbours follow their own visibility
    ownerSees: () => (O()[startName].vis[OWNER] === 'yes' ? [O()[startName]] : []),
  });
  return [
    variant('team start, default', 'memTeam', {}),
    variant('team start, include_invalidated', 'memTeam', { include_invalidated: 'true' }),
    variant('team start, depth=1 limit=1', 'memTeam', route === 'graph' ? { depth: 1, limit: 1 } : { direction: 'both' }),
    variant('personal start', 'memPersonal', route === 'graph' ? { depth: 3 } : { direction: 'outgoing' }),
    {
      ...variant('invalidated start, include_invalidated', 'memInvalidated', { include_invalidated: 'true' }),
      // whether an invalidated start row is served at all is not decided here: only the hidden side is pinned
      status: (l) => (O().memInvalidated.vis[l] === 'yes' ? [200, 404] : 404),
      ownerStatus: undefined,
      ownerSees: undefined,
    },
    variant('other team start', 'memTeam2', {}),
  ];
}

function memorySearchVariants(): Variant[] {
  const search = (label: string, body: () => object, matches: () => Obj[], extra: Partial<Variant> = {}): Variant => ({
    label,
    method: 'post',
    path: () => '/api/memories/search',
    body,
    matches,
    noCounts: true,
    ...extra,
  });
  const all = () => Object.values(O()).filter((o) => o.name.startsWith('mem'));
  return [
    search('hybrid, personal marker', () => ({ query: O().memPersonal.search, limit: 20, return_content: true }), all, { ownerSees: () => [O().memPersonal] }),
    search('team marker, scope=team', () => ({ query: O().memTeam.search, scope: 'team', limit: 20 }), all, { ownerSees: () => [O().memTeam] }),
    search('personal marker, scope=personal', () => ({ query: O().memPersonal.search, scope: 'personal' }), all, { ownerSees: () => [O().memPersonal] }),
    search('sector filter', () => ({ query: O().memTeam.search, sector, limit: 20 }), all),
    search('tag filter (tag = payload)', () => ({ query: O().memTeam.search, tags: [O().memTeam.payload] }), all, { ownerSees: () => [O().memTeam] }),
    search('enrich_with_graph limit=1', () => ({ query: O().memTeam.search, enrich_with_graph: true, limit: 1 }), all),
    search('limit=20', () => ({ query: O().memTeam.search, limit: 20 }), all),
    search('limit=0', () => ({ query: O().memTeam.search, limit: 0 }), all, { status: () => 400, ownerStatus: 400 }),
    search('limit=21', () => ({ query: O().memTeam.search, limit: 21 }), all, { status: () => 400, ownerStatus: 400 }),
    search('limit=-1', () => ({ query: O().memTeam.search, limit: -1 }), all, { status: () => 400, ownerStatus: 400 }),
  ];
}

// ---------------------------------------------------------------------------------------------------------
// api-catalog
// ---------------------------------------------------------------------------------------------------------
function apiVariants(route: string, queryKey: 'q' | 'query', kind: 'fts' | 'semantic'): Variant[] {
  const v = (label: string, params: Record<string, string | number | undefined>, matches: () => Obj[], extra: Partial<Variant> = {}): Variant => ({
    label,
    method: 'get',
    path: () => q(`/api/api-catalog${route}`, params),
    matches,
    list: true,
    ...extra,
  });
  // A stubbed query vector equals every seeded vector, so the semantic routes match every API the caller may see.
  const pub = () => (kind === 'semantic' ? [O().apiPublished, O().apiDraft] : [O().apiPublished]);
  const draft = () => (kind === 'semantic' ? [O().apiPublished, O().apiDraft] : [O().apiDraft]);
  return [
    v('published marker', { [queryKey]: O().apiPublished.search }, pub, { ownerSees: () => [O().apiPublished] }),
    v('draft marker', { [queryKey]: O().apiDraft.search }, draft, { ownerSees: () => [O().apiDraft] }),
    // status=draft is applied by every route but semantic/endpoints (which has no status filter): there the
    // semantic matches stay every visible API; on semantic/apis only the draft API matches.
    v('draft marker, status=draft', { [queryKey]: O().apiDraft.search, status: 'draft' }, () =>
      kind === 'semantic' && route === '/semantic/apis' ? [O().apiDraft] : draft(),
    ),
    // Semantic hits tie on the stubbed vector (similarity 1), so which single row limit=1 returns is arbitrary:
    // the positive control is asserted on the full-text routes only.
    v('limit=1 offset=0', { [queryKey]: O().apiPublished.search, limit: 1, offset: 0 }, pub, kind === 'fts' ? { ownerSees: () => [O().apiPublished] } : {}),
    v('limit=100 offset=1', { [queryKey]: O().apiPublished.search, limit: 100, offset: 1 }, pub),
    v('limit=0 offset=-1 (clamped by the controller)', { [queryKey]: O().apiPublished.search, limit: 0, offset: -1 }, pub),
  ];
}

// ---------------------------------------------------------------------------------------------------------
// kb
// ---------------------------------------------------------------------------------------------------------
function kbVariants(): Variant[] {
  const search = (label: string, params: () => Record<string, string | number | undefined>, matches: () => Obj[], extra: Partial<Variant> = {}): Variant => ({
    label,
    method: 'get',
    path: () => q('/api/kb/search', params()),
    matches,
    list: true,
    ...extra,
  });
  const readerOf = (obj: Obj) => (label: Label) => (obj.vis[label] === 'yes' ? 200 : 404);
  return [
    search('personal marker, include_personal', () => ({ q: O().kbPersonal.search, include_personal: 'true' }), () => [O().kbPersonal], { ownerSees: () => [O().kbPersonal] }),
    search('personal marker, default (personal excluded)', () => ({ q: O().kbPersonal.search }), () => [O().kbPersonal], { visibility: () => 'no' }),
    search('personal marker, space_kind=personal', () => ({ q: O().kbPersonal.search, space_kind: 'personal' }), () => [O().kbPersonal], { ownerSees: () => [O().kbPersonal] }),
    search('personal marker, space=~me', () => ({ q: O().kbPersonal.search, space: '~me' }), () => [O().kbPersonal], { ownerSees: () => [O().kbPersonal] }),
    search('project marker', () => ({ q: O().kbProject.search }), () => [O().kbProject], { ownerSees: () => [O().kbProject] }),
    search('project marker, project key', () => ({ q: O().kbProject.search, project: fx.projectKey }), () => [O().kbProject], {
      ownerSees: () => [O().kbProject],
      status: (l) => (O().kbProject.vis[l] === 'maybe' ? [200, 404] : readerOf(O().kbProject)(l)),
      visibility: (o, l) => o.vis[l],
    }),
    // A scope that lands in the caller's own personal space by its UUID or by under_page resolves but returns no hit
    // without an opt-in (kb.contract.ts KbSearchQuery): observed in CI, so the owner is asserted empty without it.
    search('personal space addressed by id', () => ({ q: O().kbPersonal.search, space: fx.kbPersonalSpaceId }), () => [O().kbPersonal], {
      ownerAbsent: () => [O().kbPersonal],
      status: readerOf(O().kbPersonal),
    }),
    search('personal space addressed by id, include_personal', () => ({ q: O().kbPersonal.search, space: fx.kbPersonalSpaceId, include_personal: 'true' }), () => [O().kbPersonal], {
      ownerSees: () => [O().kbPersonal],
      status: readerOf(O().kbPersonal),
    }),
    search('under_page of a personal page', () => ({ q: O().kbPersonal.search, under_page: fx.kbPersonalPageId }), () => [O().kbPersonal], {
      ownerAbsent: () => [O().kbPersonal],
      status: readerOf(O().kbPersonal),
    }),
    search('under_page of a personal page, include_personal', () => ({ q: O().kbPersonal.search, under_page: fx.kbPersonalPageId, include_personal: 'true' }), () => [O().kbPersonal], {
      ownerSees: () => [O().kbPersonal],
      status: readerOf(O().kbPersonal),
    }),
    search('team_id filter of team T1', () => ({ q: O().kbProject.search, team_id: fx.teamT1 }), () => [O().kbProject]),
    search('limit=1', () => ({ q: O().kbProject.search, limit: 1 }), () => [O().kbProject], { ownerSees: () => [O().kbProject] }),
    search('limit=20', () => ({ q: O().kbProject.search, limit: 20 }), () => [O().kbProject]),
    search('limit=0', () => ({ q: O().kbProject.search, limit: 0 }), () => [O().kbProject], { status: () => 422, ownerStatus: 422 }),
    search('limit=21', () => ({ q: O().kbProject.search, limit: 21 }), () => [O().kbProject], { status: () => 422, ownerStatus: 422 }),
  ];
}

// ---------------------------------------------------------------------------------------------------------
// specs / tasks
// ---------------------------------------------------------------------------------------------------------
const explicitProject = (obj: Obj, label: Label): Visibility => (label === 'aT2admin' ? 'maybe' : obj.vis[label]);

function projectsListVariants(domain: 'specs' | 'tasks'): Variant[] {
  const obj = () => (domain === 'specs' ? O().spec : O().task);
  const route = `/api/${domain}`;
  const v = (label: string, params: () => Record<string, string | number | undefined>, extra: Partial<Variant> = {}): Variant => ({
    label,
    method: 'get',
    path: () => q(route, params()),
    matches: () => [obj()],
    list: true,
    ...extra,
  });
  const edge = (label: string, params: Record<string, string | number>): Variant =>
    v(label, () => params, { status: () => 400, ownerStatus: 400 });
  const base: Variant[] = [
    v('unfiltered (own teams only)', () => (domain === 'specs' ? { q: O().spec.search } : {}), { ownerSees: () => [obj()] }),
    v('explicit project filter', () => ({ project_id: fx.projectId }), {
      ownerSees: () => [obj()],
      visibility: explicitProject,
      // a non-member without manage is answered like a missing project
      status: (l) => (l === 'aT2member' || l === 'bT1admin' || l === 'bT2memberPat' ? 404 : l === 'aT2admin' ? [200, 404] : 200),
    }),
    v('team_id of team T1', () => ({ team_id: fx.teamT1, ...(domain === 'specs' ? { q: O().spec.search } : {}) }), { ownerSees: () => [obj()] }),
    v('limit=1 offset=0', () => ({ limit: 1, offset: 0, ...(domain === 'specs' ? { q: O().spec.search } : {}) }), { ownerSees: () => [obj()] }),
    v('limit=200 offset=10000', () => ({ limit: 200, offset: 10000, ...(domain === 'specs' ? { q: O().spec.search } : {}) })),
    edge('limit=0', { limit: 0 }),
    edge('limit=-1', { limit: -1 }),
    edge('limit=201', { limit: 201 }),
    edge('offset=-1', { offset: -1 }),
    edge('offset=10001', { offset: 10001 }),
  ];
  if (domain === 'tasks') {
    base.push(
      v('explicit spec filter', () => ({ spec_id: fx.specId }), {
        ownerSees: () => [obj()],
        visibility: explicitProject,
        status: (l) => (l === 'aT2member' || l === 'bT1admin' || l === 'bT2memberPat' ? 404 : l === 'aT2admin' ? [200, 404] : 200),
      }),
    );
  }
  return base;
}

// ---------------------------------------------------------------------------------------------------------
// Case table
// ---------------------------------------------------------------------------------------------------------
function buildCases(): MatrixCase[] {
  return [
    { id: 'memories:GET /api/memories', variants: () => memoryListVariants() },
    { id: 'memories:GET /api/memories/tags', variants: () => [tagsVariant()] },
    { id: 'memories:GET /api/memories/stats', variants: () => [statsVariant()] },
    { id: 'memories:GET /api/memories/graph', variants: () => memoryGraphVariants() },
    { id: 'memories:GET /api/memories/:id/graph', variants: () => memoryNeighbourhood('graph') },
    { id: 'memories:GET /api/memories/:id/relations', variants: () => memoryNeighbourhood('relations') },
    { id: 'memories:POST /api/memories/search', variants: () => memorySearchVariants() },
    { id: 'api-catalog:GET /api/api-catalog', variants: () => apiVariants('', 'query', 'fts') },
    { id: 'api-catalog:GET /api/api-catalog/search/apis', variants: () => apiVariants('/search/apis', 'q', 'fts') },
    { id: 'api-catalog:GET /api/api-catalog/search/endpoints', variants: () => apiVariants('/search/endpoints', 'q', 'fts') },
    { id: 'api-catalog:GET /api/api-catalog/semantic/apis', variants: () => apiVariants('/semantic/apis', 'q', 'semantic') },
    { id: 'api-catalog:GET /api/api-catalog/semantic/endpoints', variants: () => apiVariants('/semantic/endpoints', 'q', 'semantic') },
    { id: 'kb:GET /api/kb/search', variants: () => kbVariants() },
    { id: 'specs:GET /api/specs', variants: () => projectsListVariants('specs') },
    { id: 'tasks:GET /api/tasks', variants: () => projectsListVariants('tasks') },
  ];
}

function tagsVariant(): Variant {
  return {
    label: 'tags are payloads',
    method: 'get',
    path: () => '/api/memories/tags',
    matches: () => [],
    noCounts: true,
    ownerSees: () => [O().memPersonal, O().memTeam],
  };
}

function statsVariant(): Variant {
  return { label: 'stats', method: 'get', path: () => '/api/memories/stats', matches: () => [], noCounts: true };
}

// ---------------------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------------------
async function runCase(c: MatrixCase): Promise<void> {
  for (const variant of c.variants()) await runVariant(c.id, variant);

  if (c.id === 'memories:GET /api/memories/stats') {
    // Tenant B owns no memory at all: every number in its stats is zero (no count of tenant A rows).
    for (const label of ['bT1admin', 'bT2memberPat'] as Label[]) {
      const res = await send('get', '/api/memories/stats', (await who(label)).headers);
      expect({ case: c.id, label, status: res.status }).toEqual({ case: c.id, label, status: 200 });
      expect({ case: c.id, label, nonZero: numericLeaves(res.body).filter((n) => n !== 0) }).toEqual({ case: c.id, label, nonZero: [] });
    }
  }
  if (c.id === 'memories:GET /api/memories' || c.id === 'memories:GET /api/memories/stats' || c.id === 'memories:GET /api/memories/graph' || c.id === 'memories:GET /api/memories/tags') {
    // Null-tenant branch: a member whose tenant_users row is gone is refused before any memory SQL (see header).
    const res = await send('get', c.id.slice(c.id.indexOf(' ') + 1), orphan!.headers);
    expect({ case: c.id, orphan: res.status }).toEqual({ case: c.id, orphan: 401 });
    expect(leaks(res, { label: 'orphan', method: 'get', path: () => '', matches: () => [] }, 'bT1admin', Object.values(O()))).toEqual([]);
  }
  registerMatrixCase(c.id);
}

// ---------------------------------------------------------------------------------------------------------
// Environment pinning and seed (CI only)
// ---------------------------------------------------------------------------------------------------------
const PINNED_ENV = ['TEAM_HEADER_MODE', 'SUPABASE_SERVICE_ROLE_KEY'] as const;
const savedEnv: Partial<Record<(typeof PINNED_ENV)[number], string | undefined>> = {};

/**
 * Same pinning as bola.matrix: team header mode unset, and a Supabase placeholder only when the
 * environment has none (StorageService refuses to boot without one; no call is ever made with it).
 */
function pinEnv(): void {
  for (const name of PINNED_ENV) savedEnv[name] = process.env[name];
  delete process.env.TEAM_HEADER_MODE;
  process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'authz-matrix-placeholder-not-a-secret';
}

function restoreEnv(): void {
  for (const name of PINNED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
}

const DIMENSIONS = 768;
/** A unit vector on the first axis: every seeded vector equals the stubbed query vector (similarity 1). */
function unitVector(): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  v[0] = 1;
  return v;
}

/** Replaces the provider-facing methods ON THE INSTANCES; nothing here can reach the network. */
function stubProviders(): void {
  const vector = unitVector();
  const embeddings = matrix.moduleRef.get(EmbeddingsService, { strict: false });
  Object.assign(embeddings, {
    embedQuery: async () => vector,
    generateQueryEmbedding: async () => vector,
    generateEmbedding: async () => ({ embedding: vector, model: 'authzm', dimensions: DIMENSIONS }),
    generateDocumentEmbedding: async () => ({ embedding: vector, model: 'authzm', dimensions: DIMENSIONS }),
  });
  const kbEmbedder = matrix.moduleRef.get(KbEmbedder, { strict: false });
  Object.assign(kbEmbedder, {
    embedQuery: async () => {
      throw new Error('authz-matrix: no provider call');
    },
  });
}

async function isGenerated(table: string, column: string): Promise<boolean> {
  const rows = await matrix.prisma.$queryRaw<Array<{ is_generated: string }>>`
    SELECT is_generated FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = ${table} AND column_name = ${column}`;
  return rows[0]?.is_generated === 'ALWAYS';
}

function createdId(res: Response, what: string): string {
  const outer = (res.body as { data?: { id?: unknown; data?: { id?: unknown } } } | undefined)?.data;
  const id = outer?.data?.id ?? outer?.id;
  if (typeof id !== 'string') throw new Error(`search-tenancy seed: creating ${what} answered ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
  return id;
}

async function create(path: string, owner: MatrixPrincipal, body: object, what: string): Promise<string> {
  return createdId(await send('post', path, owner.headers, body), what);
}

async function seedMemories(): Promise<void> {
  const prisma = matrix.prisma;
  const A = seed.A;
  const lit = `[${fx.vector}]`;
  const row = (obj: Obj, data: { user_id: string; scope: string; team_id?: string; invalidated_at?: Date }) =>
    prisma.memory
      .create({ data: { ...data, title: obj.payload, content: `${obj.search} ${obj.payload}`, tags: [obj.payload], tenant_id: A.tenantId, sector }, select: { id: true } })
      .then((r) => {
        obj.id = r.id;
      });
  const admin = A.users['T1:admin'];
  await row(O().memPersonal, { user_id: admin, scope: 'personal' });
  await row(O().memTeam, { user_id: admin, scope: 'team', team_id: A.teams.T1 });
  await row(O().memTeam2, { user_id: A.users['T2:admin'], scope: 'team', team_id: A.teams.T2 });
  await row(O().memInvalidated, { user_id: admin, scope: 'personal', invalidated_at: new Date() });

  const ids = Object.values(O()).filter((o) => o.name.startsWith('mem')).map((o) => o.id);
  // Vectors directly (both versions), no provider. search_vector is a plain column under db push.
  await prisma.$executeRaw`
    UPDATE memories SET embedding = ${lit}::vector, embedding_v2 = ${lit}::vector, embedded_at = now(), embedded_at_v2 = now(),
                        embedding_model_v2 = 'authzm'
     WHERE id = ANY(${ids}::text[]) AND tenant_id = ${A.tenantId}`;
  if (!(await isGenerated('memories', 'search_vector'))) {
    await prisma.$executeRaw`
      UPDATE memories SET search_vector = to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content, ''))
       WHERE id = ANY(${ids}::text[]) AND tenant_id = ${A.tenantId}`;
  }
  // Edges from the team memory to a personal, an invalidated and another team's memory: every neighbour a viewer
  // of memTeam must not be shown unless it is visible to that viewer.
  const edge = (to: Obj, relation: string) =>
    prisma.memoryRelation.create({ data: { source_id: O().memTeam.id, target_id: to.id, relation_type: relation, strength: 0.9, created_by: 'authzm' } });
  await edge(O().memPersonal, 'similar');
  await edge(O().memTeam2, 'extends');
  await edge(O().memInvalidated, 'depends_on');
  await prisma.memoryRelation.create({
    data: { source_id: O().memPersonal.id, target_id: O().memInvalidated.id, relation_type: 'similar', strength: 0.8, created_by: 'authzm' },
  });
}

async function seedApiCatalog(): Promise<void> {
  const prisma = matrix.prisma;
  const A = seed.A;
  const lit = `[${fx.vector}]`;
  const make = async (obj: Obj, status: 'published' | 'draft') => {
    const spec = await prisma.apiSpecification.create({
      data: {
        tenant_id: A.tenantId,
        team_id: A.teams.T1,
        slug: `${seed.prefix}-${obj.name}`,
        title: obj.payload,
        original_title: obj.payload,
        description: obj.search,
        original_description: obj.search,
        lifecycle_status: status,
        created_by: A.users['T1:admin'],
      },
      select: { id: true },
    });
    obj.id = spec.id;
    const version = await prisma.apiVersion.create({
      data: { specification_id: spec.id, version: '1.0.0', openapi_spec: {}, openapi_version: 'v3_1', created_by: A.users['T1:admin'] },
      select: { id: true },
    });
    await prisma.apiSpecification.update({ where: { id: spec.id }, data: { current_version_id: version.id } });
    const endpoint = await prisma.apiEndpointEmbedding.create({
      data: { version_id: version.id, path: `/${obj.payload}`, method: 'get', summary: obj.search, description: obj.search, operation_id: `op${obj.payload}`, tags: [] },
      select: { id: true },
    });
    await prisma.$executeRaw`
      UPDATE api_endpoint_embeddings SET embedding = ${lit}::vector, embedding_v2 = ${lit}::vector, embedded_at = now(), embedded_at_v2 = now(),
                                         embedding_model_v2 = 'authzm'
       WHERE id = ${endpoint.id}`;
  };
  await make(O().apiPublished, 'published');
  await make(O().apiDraft, 'draft');
}

async function seedProjectsAndKb(): Promise<void> {
  const prisma = matrix.prisma;
  const A = seed.A;
  const owner = await who(OWNER);
  fx.projectKey = `S${randomBytes(3).toString('hex').toUpperCase()}`;
  fx.projectId = await create('/api/projects', owner, { name: `${seed.prefix} search project`, key: fx.projectKey }, 'project');
  O().spec.id = await create('/api/specs', owner, { project_id: fx.projectId, title: O().spec.payload, content: O().spec.search }, 'spec');
  fx.specId = O().spec.id;
  O().task.id = await create('/api/tasks', owner, { spec_id: fx.specId, title: O().task.payload }, 'task');
  fx.taskId = O().task.id;

  O().kbPersonal.id = await create('/api/kb/pages', owner, { space: '~me', title: O().kbPersonal.payload, content_md: O().kbPersonal.search }, 'kb personal page');
  fx.kbPersonalPageId = O().kbPersonal.id;
  O().kbProject.id = await create('/api/kb/pages', owner, { space: fx.projectKey, title: O().kbProject.payload, content_md: O().kbProject.search }, 'kb project page');
  const pages = await prisma.kbPage.findMany({ where: { id: { in: [O().kbPersonal.id, O().kbProject.id] } }, select: { id: true, space_id: true } });
  fx.kbPersonalSpaceId = pages.find((p) => p.id === O().kbPersonal.id)!.space_id;
  fx.kbProjectSpaceId = pages.find((p) => p.id === O().kbProject.id)!.space_id;

  // Chunks (text, tsv; the vector is inert, see the header LIMITATION) written directly: the indexer needs a provider and a sweeper.
  const lit = `[${fx.vector}]`;
  const generatedTsv = await isGenerated('kb_chunks', 'tsv');
  for (const obj of [O().kbPersonal, O().kbProject]) {
    const spaceId = obj === O().kbPersonal ? fx.kbPersonalSpaceId : fx.kbProjectSpaceId;
    await matrix.prisma.$executeRaw`
      INSERT INTO kb_chunks (id, tenant_id, space_id, page_id, ordinal, heading_path, breadcrumb, text, content_hash, page_revision,
                             embedding, embedding_model, embedding_dim, embedded_at)
      VALUES (${randomUUID()}, ${A.tenantId}, ${spaceId}, ${obj.id}, 7, ARRAY[]::text[], ${obj.payload}, ${`${obj.search} ${obj.payload}`},
              ${'a'.repeat(64)}, (SELECT revision FROM kb_pages WHERE id = ${obj.id}),
              ${lit}::vector, 'authzm', ${DIMENSIONS}::int, now())
      ON CONFLICT (page_id, ordinal) DO NOTHING`;
    if (!generatedTsv) {
      await matrix.prisma.$executeRaw`
        UPDATE kb_chunks SET tsv = to_tsvector('simple', breadcrumb || ' ' || text) WHERE page_id = ${obj.id} AND ordinal = 7`;
    }
  }
}

async function seedFixture(): Promise<void> {
  fx.objs = makeObjects();
  fx.vector = unitVector().join(',');
  fx.teamT1 = seed.A.teams.T1;
  fx.teamT2 = seed.A.teams.T2;
  stubProviders();
  await seedMemories();
  await seedApiCatalog();
  await seedProjectsAndKb();
  orphan = await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', 'jwt');
  await removeTenantUserRow(matrix.prisma, orphan);
}

describeDb('Search tenancy matrix: tenant A content read as tenant B and as out-of-scope members (CI-only)', () => {
  jest.setTimeout(900_000);

  beforeAll(async () => {
    pinEnv();
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);
    await seedFixture();
  });

  afterAll(async () => {
    try {
      await cleanupAuthzSeed(matrix?.prisma, seed);
    } finally {
      try {
        await matrix?.close();
      } finally {
        restoreEnv();
      }
    }
  });

  for (const c of buildCases()) {
    it(c.id, async () => {
      await runCase(c);
    });
  }

  it('every executed case id is registered and AC-11 holds for the search-tenancy domains', () => {
    assertCasesExecuted(DECLARED_CASE_IDS);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Local checks (no database)
// ---------------------------------------------------------------------------------------------------------
describe('Search tenancy matrix local checks', () => {
  it('case ids follow <domain>:<METHOD> /api/<path> and are unique', () => {
    const ids = buildCases().map((c) => c.id);
    for (const id of ids) expect(id).toMatch(CASE_ID_PATTERN);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the tri-state visibility helper marks only the named principals', () => {
    const v = vis(['aT1admin'], ['aT2admin']);
    expect(v.aT1admin).toBe('yes');
    expect(v.aT2admin).toBe('maybe');
    expect(v.bT1admin).toBe('no');
  });

  it('refuses a null tenant instead of dropping the tenant clause (ALY-331)', () => {
    expect(buildVisibilityFragment('u', ['t'], 'tenant-1', 'm').sql).toContain('m.tenant_id');
    expect(() => buildVisibilityFragment('u', ['t'], null, 'm')).toThrow('organization');
  });

  it('countsOf / rowsOf read the shapes the routes answer with', () => {
    const res = { body: { data: { data: [1, 2], pagination: { total: 2 } } }, headers: { 'x-total-count': '2' } } as unknown as Response;
    expect(countsOf(res)).toEqual([2, 2]);
    expect(rowsOf(res.body)).toBe(2);
    expect(rowsOf({ data: { items: [] } })).toBe(0);
    expect(rowsOf({ data: 'x' })).toBeNull();
  });

  it('presentInData reports a planted hit in data and ignores the id echoed in the envelope path', () => {
    const obj = { payload: 'PAYLOAD-xyz', id: randomUUID() };
    const withPayload = { data: { items: [{ title: obj.payload }] }, path: '/api/kb/search' };
    const withId = { data: { items: [{ page_id: obj.id }] }, path: '/api/kb/search' };
    const echoedOnly = { data: { items: [] }, path: `/api/kb/search?under_page=${obj.id}` };
    expect(presentInData(withPayload, obj)).toBe(true);
    expect(presentInData(withId, obj)).toBe(true);
    expect(presentInData(echoedOnly, obj)).toBe(false);
  });

  it('the leak oracle flags payloads and ids of hidden objects only', () => {
    const hidden = { ...newObj('hidden', 'hh', vis(['aT1admin'])), id: randomUUID() };
    const shown = { ...newObj('shown', 'ss', vis(['aT1admin', 'bT1admin'])), id: randomUUID() };
    const variant: Variant = { label: 'x', method: 'get', path: () => '', matches: () => [] };
    const res = { body: { data: [{ title: hidden.payload }, { id: shown.id }] } } as unknown as Response;
    expect(leaks(res, variant, 'bT1admin', [hidden, shown])).toEqual(['hidden.payload']);
    expect(leaks(res, variant, 'aT1admin', [hidden, shown])).toEqual([]);
    expect(otherSector).not.toBe(sector);
  });
});
