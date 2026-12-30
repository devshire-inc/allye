import { randomBytes, randomUUID } from 'node:crypto';
import type { Response } from 'supertest';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { KbObjectStorage } from '../../../../modules/kb/attachments/kb-object-storage.js';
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
  describeDb,
  principalFor,
  registerMatrixCase,
  seedAuthzTenants,
  seedMcpGrant,
} from './authz-matrix.harness.js';

/**
 * AC-11 declaration (scanned statically by ALY-95.2): the case ids this file registers. Keep it one plain
 * string-literal array; the last test asserts executed == declared.
 */
const DECLARED_CASE_IDS: readonly string[] = [
  'projects:GET /api/projects/:id',
  'projects:PATCH /api/projects/:id',
  'specs:GET /api/specs/:id',
  'specs:PATCH /api/specs/:id',
  'epics:GET /api/epics/:id',
  'epics:PATCH /api/epics/:id',
  'tasks:GET /api/tasks/:id',
  'tasks:PATCH /api/tasks/:id',
  'memories:GET /api/memories/:id',
  'memories:PATCH /api/memories/:id',
  'kb:GET /api/kb/pages/:page',
  'kb:GET /api/kb/attachments/:attachment/url',
  'kb:DELETE /api/kb/attachments/:attachment',
  'comments:GET /api/comments',
  'comments:PATCH /api/comments/:id',
  'storage:GET /api/storage/attachments',
  'storage:DELETE /api/storage/attachments/:id',
  'storage:GET /api/storage/:id',
  'storage:POST /api/storage/sign',
  'api-catalog:GET /api/api-catalog/:id',
  'api-catalog:PATCH /api/api-catalog/:id',
  'teams:GET /api/teams/:id',
  'teams:PATCH /api/teams/:id',
  'access-groups:GET /api/access-groups/:id',
  'access-groups:PATCH /api/access-groups/:id',
  'oauth:DELETE /api/oauth/grants/:grantId',
  'skills:GET /api/skills/:id',
  'skills:PATCH /api/skills/:id',
  'skills:GET /api/skills/:id/correlations',
  'skills:GET /api/skills/:id/revisions',
  'live:GET /api/live/runs/:id/events',
];
import { KNOWN_GAPS, KnownGap, errorKeyOf, expectKnownGap, knownGapFor } from './known-gaps.js';
import { createHookSeedTracker, seedCredentialWithToken, seedGrant } from '../../access/hook-credentials-db.harness.js';
import { seedLiveRun } from '../../live/live-db.harness.js';

/*
 * ALY-95.5: cross-tenant object-level authorization (BOLA) matrix, AC-01 and AC-09 (BR-04, D-02, D-03).
 *
 * Rule under test: a tenant B principal (an admin holding EVERY module action, so only the object-level check can
 * stop it) addressing an object of tenant A answers EXACTLY like the same request for a random non-existent id:
 * same status, same error key and same body shape (ids, timestamps and request ids normalized), the object is
 * unchanged by a DB re-read, and the tenant A owner gets success on the same route and id (positive control).
 * JWT is the base principal; PAT also runs where cheap (marked below). Case ids are `<domain>:<METHOD> <full /api
 * path>` registered after the assertions (AC-11). known-gaps.ts holds the confirmed deviations (D-03) and is
 * appended by the later slices (ALY-95.7, ALY-95.8).
 *
 * CI-ONLY: every case needs the disposable database (describeDb skips locally); the expected values below are
 * derived from the code, not observed. The `local` describe at the bottom has no database and runs everywhere.
 *
 * ---------------------------------------------------------------------------------------------------------------
 * CASE TABLE   (foreign = tenant B admin on tenant A's object; missing = same principal, random id)
 *   id                                                    principals   foreign == missing   positive (tenant A T1 admin)
 *   projects:GET    /api/projects/:id                     jwt, pat     404 PROJECT_NOT_FOUND        200
 *   projects:PATCH  /api/projects/:id                     jwt, pat     404 PROJECT_NOT_FOUND        200
 *   specs:GET       /api/specs/:id                        jwt          404 SPEC_NOT_FOUND           200
 *   specs:PATCH     /api/specs/:id                        jwt          404 SPEC_NOT_FOUND           200
 *   epics:GET       /api/epics/:id                        jwt          404 EPIC_NOT_FOUND           200
 *   epics:PATCH     /api/epics/:id                        jwt          404 EPIC_NOT_FOUND           200
 *   tasks:GET       /api/tasks/:id                        jwt          404 TASK_NOT_FOUND           200
 *   tasks:PATCH     /api/tasks/:id                        jwt          404 TASK_NOT_FOUND           200
 *   memories:GET    /api/memories/:id                     jwt          404 memories.not_found       200
 *   memories:PATCH  /api/memories/:id                     jwt          404 memories.not_found       200
 *   kb:GET          /api/kb/pages/:page                   jwt          404 KB_NOT_FOUND             200
 *   kb:GET          /api/kb/attachments/:attachment/url   jwt + peers  404 KB_NOT_FOUND             200   (AC-09)
 *   kb:DELETE       /api/kb/attachments/:attachment       jwt + peers  404 KB_NOT_FOUND             200   (AC-09)
 *   comments:GET    /api/comments?entity_type&entity_id   jwt          404 TASK_NOT_FOUND           200
 *   comments:PATCH  /api/comments/:id                     jwt          404 COMMENT_NOT_FOUND        200
 *   storage:GET     /api/storage/attachments?entityId     jwt + peers  404 TASK_NOT_FOUND           200   (AC-09)
 *   storage:DELETE  /api/storage/attachments/:id          jwt + peers  404 storage.attachment_not_found 200 (AC-09)
 *   api-catalog:GET   /api/api-catalog/:id                jwt          404 Specification not found 200
 *   api-catalog:PATCH /api/api-catalog/:id                jwt          404 Specification not found 200
 *   teams:GET       /api/teams/:id                        jwt, pat     404 teams.not_found          200
 *   teams:PATCH     /api/teams/:id                        jwt          404 teams.not_found          200
 *   access-groups:GET   /api/access-groups/:id            jwt          404 "Access group not found"    200
 *   access-groups:PATCH /api/access-groups/:id            jwt          400 "Error updating access group" (GAP INFO, no oracle) 200
 *   oauth:DELETE    /api/oauth/grants/:grantId            jwt          404 "OAuth grant not found"  204
 *   skills:GET      /api/skills/:id                       jwt          404 "Skill not found"        200
 *   skills:PATCH    /api/skills/:id                       jwt          404 "Skill not found"        200  (ALY-223: foreign == missing)
 *   skills:GET      /api/skills/:id/correlations          jwt          404 "Skill not found"        200  (ALY-223)
 *   skills:GET      /api/skills/:id/revisions             jwt          404 "Skill not found"        200  (ALY-223)
 *   Gap cases pin the exact observed status and key (known-gaps.ts) and fail on deviation AND when the gap is gone.
 *   Not matrixed (no positive control is cheap): POST skills/:id/revisions/:revisionId/restore (same 404
 *   getReadableOrNotFound path as PATCH, skills.service.ts restoreRevision()); documentation routes (removed,
 *   pinned by legacy-documentation-removal.spec.ts and app-routes-no-documentation.spec.ts, untouched here).
 *
 * STORAGE vs KB ATTACHMENTS (AC-09, D-02): same attack matrix, expected status per principal (same-tenant "peers"
 * are tenant A principals run before the positive control; every one is a JWT):
 *   storage (authorizes by the entity's PROJECT: membership of the project team or projects:manage; entity = task
 *   of a project of team A/T1; attachment created by A/T1 admin):
 *     GET    A/T1 member (select only, project team)   200        DELETE  A/T1 member   403 storage.forbidden
 *            A/T2 admin  (projects:manage)             200                A/T2 member   404 TASK_NOT_FOUND
 *            A/T2 member (other team, no manage)       404 TASK_NOT_FOUND (indistinguishable from a missing task)
 *            tenant B admin                            404 (== missing)   tenant B admin 404 storage.attachment_not_found (== missing)
 *   kb (authorizes by SPACE policy, kb-policy.ts:22-68; attachment on a page of A/T1 admin's PERSONAL space,
 *   readable and writable by its owner only, tenant admins and projects:manage holders excluded):
 *     url    A/T1 member, A/T2 admin, A/T2 member      404 KB_NOT_FOUND, byte-identical to a missing attachment
 *     DELETE A/T1 member, A/T2 admin, A/T2 member      404 KB_NOT_FOUND, byte-identical to a missing attachment
 *     tenant B admin                                   404 KB_NOT_FOUND (== missing)
 *   Differences kept visible: (1) a same-team member READS a storage attachment but cannot read a personal kb one;
 *   (2) a storage non-member gets the TASK's 404 key, so DELETE of a foreign-team attachment is distinguishable from
 *   a missing attachment id inside the tenant (finding INFO, not a cross-tenant leak); (3) kb project/company
 *   spaces (member reads, writer only deletes, KB_FORBIDDEN 403 for read-only members) are pinned by kb-policy.spec.ts
 *   and kb-role-matrix.spec.ts and are not duplicated here. The kb object storage (network) is replaced on the
 *   instance by an in-memory stub so the success paths stay offline.
 * ---------------------------------------------------------------------------------------------------------------
 */

const BOLA_DOMAINS = [
  'projects',
  'specs',
  'epics',
  'tasks',
  'memories',
  'kb',
  'comments',
  'storage',
  'api-catalog',
  'teams',
  'access-groups',
  'oauth',
  'skills',
];

type Method = 'get' | 'post' | 'patch' | 'delete';

interface Peer {
  team: TeamLabel;
  role: MatrixRole;
  status: number;
  /** Expected error key (absent for a success status). */
  key?: string;
  /** The answer must also equal the answer to a random id for the SAME peer (policy hides the object). */
  hidden?: boolean;
}

interface BolaCase {
  /** `<domain>:<METHOD> <full /api path>`. */
  id: string;
  kinds: PrincipalKind[];
  method: Method;
  path: (id: string) => string;
  /** Id of tenant A's object. */
  target: () => string;
  /** A fresh random id of the same shape. */
  random: () => string;
  body?: object;
  /** What a missing id answers (and what the foreign request must answer too, unless the case is a known gap). */
  expected: { status: number; key: string };
  /** Status of the tenant A T1 admin on the same route and id. */
  positive: number;
  /** DB re-read of the object: must be identical before and after every denied request. */
  snapshot: () => Promise<unknown>;
  peers?: Peer[];
}

interface Fixture {
  prefix: string;
  tenantId: string;
  teamT1: string;
  teamT2: string;
  adminUserId: string;
  projectId: string;
  epicId: string;
  specId: string;
  taskId: string;
  memoryId: string;
  commentId: string;
  pageId: string;
  kbAttachmentId: string;
  storageAttachmentId: string;
  storageDeliveryId: string;
  apiSpecId: string;
  accessGroupId: string;
  grantId: string;
  skillId: string;
}

// Filled by beforeAll; the case table below reads it lazily.
const fx = {} as Fixture;
let matrix: AuthzMatrixApp;
let seed: AuthzSeed;
let deps: PrincipalDeps;

const uuid = () => randomUUID();
const route = (id: string) => id.slice(id.indexOf(':') + 1);
const gapOf = (id: string): KnownGap | undefined => knownGapFor(route(id));

// ---------------------------------------------------------------------------------------------------------
// Response comparison
// ---------------------------------------------------------------------------------------------------------
const VOLATILE_KEYS = new Set(['timestamp', 'requestId', 'correlationId', 'durationMs']);

/** The body with volatile fields dropped and the probed ids replaced, so two answers can be compared byte for byte. */
function shapeOf(body: unknown, ids: string[]): string {
  let text = JSON.stringify(body, (key, value) => (VOLATILE_KEYS.has(key) ? undefined : value)) ?? '';
  for (const id of ids) text = text.split(id).join('<ID>');
  return text;
}

function outcome(res: Response): { status: number; key: string } {
  return { status: res.status, key: errorKeyOf(res.body) };
}

// ---------------------------------------------------------------------------------------------------------
// HTTP helpers (CI only)
// ---------------------------------------------------------------------------------------------------------
function send(method: Method, path: string, headers: Record<string, string>, body?: object): Promise<Response> {
  const req = matrix.http()[method](path).set(headers);
  return Promise.resolve(body === undefined ? req : req.send(body));
}

const principals = new Map<string, MatrixPrincipal>();
/** Rows seeded by the live case, removed before the seed purge (it does not know agent runs or hook credentials). */
let liveSeed: { runId: string; credentialId: string; grantId: string; userId: string; tenantId: string } | undefined;
async function who(tenant: TenantLabel, team: TeamLabel, role: MatrixRole, kind: PrincipalKind): Promise<MatrixPrincipal> {
  const key = `${tenant}/${team}/${role}/${kind}`;
  let principal = principals.get(key);
  if (!principal) {
    principal = await principalFor(deps, seed, tenant, team, role, kind);
    principals.set(key, principal);
  }
  return principal;
}

function createdId(res: Response, what: string): string {
  const outer = (res.body as { data?: { id?: unknown; data?: { id?: unknown } } } | undefined)?.data;
  const id = outer?.data?.id ?? outer?.id;
  if (typeof id !== 'string') throw new Error(`bola seed: creating ${what} answered ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
  return id;
}

async function create(path: string, owner: MatrixPrincipal, body: object, what: string): Promise<string> {
  return createdId(await send('post', path, owner.headers, body), what);
}

// ---------------------------------------------------------------------------------------------------------
// Case table
// ---------------------------------------------------------------------------------------------------------
const PAT_JWT: PrincipalKind[] = ['jwt', 'pat'];
const JWT: PrincipalKind[] = ['jwt'];

const KB_HIDDEN: Peer[] = [
  { team: 'T1', role: 'member', status: 404, key: 'KB_NOT_FOUND', hidden: true },
  { team: 'T2', role: 'admin', status: 404, key: 'KB_NOT_FOUND', hidden: true },
  { team: 'T2', role: 'member', status: 404, key: 'KB_NOT_FOUND', hidden: true },
];

function buildCases(): BolaCase[] {
  const db = () => matrix.prisma;
  return [
    {
      id: 'projects:GET /api/projects/:id',
      kinds: PAT_JWT,
      method: 'get',
      path: (id) => `/api/projects/${id}`,
      target: () => fx.projectId,
      random: uuid,
      expected: { status: 404, key: 'PROJECT_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().project.findUnique({ where: { id: fx.projectId } }),
    },
    {
      id: 'projects:PATCH /api/projects/:id',
      kinds: PAT_JWT,
      method: 'patch',
      path: (id) => `/api/projects/${id}`,
      target: () => fx.projectId,
      random: uuid,
      body: { description: 'bola matrix description' },
      expected: { status: 404, key: 'PROJECT_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().project.findUnique({ where: { id: fx.projectId } }),
    },
    {
      id: 'specs:GET /api/specs/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/specs/${id}`,
      target: () => fx.specId,
      random: uuid,
      expected: { status: 404, key: 'SPEC_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().spec.findUnique({ where: { id: fx.specId } }),
    },
    {
      id: 'specs:PATCH /api/specs/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/specs/${id}`,
      target: () => fx.specId,
      random: uuid,
      body: { title: 'bola matrix spec renamed' },
      expected: { status: 404, key: 'SPEC_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().spec.findUnique({ where: { id: fx.specId } }),
    },
    {
      id: 'epics:GET /api/epics/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/epics/${id}`,
      target: () => fx.epicId,
      random: uuid,
      expected: { status: 404, key: 'EPIC_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().epic.findUnique({ where: { id: fx.epicId } }),
    },
    {
      id: 'epics:PATCH /api/epics/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/epics/${id}`,
      target: () => fx.epicId,
      random: uuid,
      body: { title: 'bola matrix epic renamed' },
      expected: { status: 404, key: 'EPIC_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().epic.findUnique({ where: { id: fx.epicId } }),
    },
    {
      id: 'tasks:GET /api/tasks/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/tasks/${id}`,
      target: () => fx.taskId,
      random: uuid,
      expected: { status: 404, key: 'TASK_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().task.findUnique({ where: { id: fx.taskId } }),
    },
    {
      id: 'tasks:PATCH /api/tasks/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/tasks/${id}`,
      target: () => fx.taskId,
      random: uuid,
      body: { notes: 'bola matrix note' },
      expected: { status: 404, key: 'TASK_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().task.findUnique({ where: { id: fx.taskId } }),
    },
    {
      id: 'memories:GET /api/memories/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/memories/${id}`,
      target: () => fx.memoryId,
      random: uuid,
      expected: { status: 404, key: 'memories.not_found' },
      positive: 200,
      snapshot: () => memorySnapshot(),
    },
    {
      id: 'memories:PATCH /api/memories/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/memories/${id}`,
      target: () => fx.memoryId,
      random: uuid,
      // priority_score only: no title/content change, so no embedding call (offline).
      body: { priority_score: 0.9 },
      expected: { status: 404, key: 'memories.not_found' },
      positive: 200,
      snapshot: () => memorySnapshot(),
    },
    {
      id: 'kb:GET /api/kb/pages/:page',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/kb/pages/${id}`,
      target: () => fx.pageId,
      random: uuid,
      expected: { status: 404, key: 'KB_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().kbPage.findUnique({ where: { id: fx.pageId } }),
    },
    {
      id: 'kb:GET /api/kb/attachments/:attachment/url',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/kb/attachments/${id}/url`,
      target: () => fx.kbAttachmentId,
      random: uuid,
      expected: { status: 404, key: 'KB_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().kbAttachment.findUnique({ where: { id: fx.kbAttachmentId } }),
      peers: KB_HIDDEN,
    },
    {
      id: 'kb:DELETE /api/kb/attachments/:attachment',
      kinds: JWT,
      method: 'delete',
      path: (id) => `/api/kb/attachments/${id}`,
      target: () => fx.kbAttachmentId,
      random: uuid,
      expected: { status: 404, key: 'KB_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().kbAttachment.findUnique({ where: { id: fx.kbAttachmentId } }),
      peers: KB_HIDDEN,
    },
    {
      id: 'comments:GET /api/comments',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/comments?entity_type=task&entity_id=${id}`,
      target: () => fx.taskId,
      random: uuid,
      expected: { status: 404, key: 'TASK_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().comment.findUnique({ where: { id: fx.commentId } }),
    },
    {
      id: 'comments:PATCH /api/comments/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/comments/${id}`,
      target: () => fx.commentId,
      random: uuid,
      body: { content: 'bola matrix comment edited' },
      expected: { status: 404, key: 'COMMENT_NOT_FOUND' },
      positive: 200,
      snapshot: () => db().comment.findUnique({ where: { id: fx.commentId } }),
    },
    {
      id: 'storage:GET /api/storage/attachments',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/storage/attachments?entityType=task&entityId=${id}`,
      target: () => fx.taskId,
      random: uuid,
      expected: { status: 404, key: 'TASK_NOT_FOUND' },
      positive: 200,
      snapshot: () => storageSnapshot(),
      peers: [
        { team: 'T1', role: 'member', status: 200 },
        { team: 'T2', role: 'admin', status: 200 },
        { team: 'T2', role: 'member', status: 404, key: 'TASK_NOT_FOUND', hidden: true },
      ],
    },
    {
      id: 'storage:DELETE /api/storage/attachments/:id',
      kinds: JWT,
      method: 'delete',
      path: (id) => `/api/storage/attachments/${id}`,
      target: () => fx.storageAttachmentId,
      random: uuid,
      expected: { status: 404, key: 'storage.attachment_not_found' },
      positive: 200,
      snapshot: () => storageSnapshot(),
      peers: [
        { team: 'T1', role: 'member', status: 403, key: 'storage.forbidden' },
        // Not hidden: the project check names the TASK (finding INFO, in-tenant only).
        { team: 'T2', role: 'member', status: 404, key: 'TASK_NOT_FOUND' },
      ],
    },
    {
      id: 'storage:GET /api/storage/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/storage/${id}`,
      target: () => fx.storageDeliveryId,
      random: uuid,
      expected: { status: 404, key: 'storage.attachment_not_found' },
      positive: 302,
      snapshot: () => storageSnapshot(),
      peers: [
        { team: 'T1', role: 'member', status: 302 },
        // ALY-219 AC-03/AC-05: a caller outside the attachment's team is byte-identical to a missing id.
        { team: 'T2', role: 'member', status: 404, key: 'storage.attachment_not_found', hidden: true },
      ],
    },
    {
      id: 'api-catalog:GET /api/api-catalog/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/api-catalog/${id}`,
      target: () => fx.apiSpecId,
      random: uuid,
      expected: { status: 404, key: 'Specification not found' },
      positive: 200,
      snapshot: () => db().apiSpecification.findUnique({ where: { id: fx.apiSpecId } }),
    },
    {
      id: 'api-catalog:PATCH /api/api-catalog/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/api-catalog/${id}`,
      target: () => fx.apiSpecId,
      random: uuid,
      body: { title: 'bola matrix api renamed' },
      expected: { status: 404, key: 'Specification not found' },
      positive: 200,
      snapshot: () => db().apiSpecification.findUnique({ where: { id: fx.apiSpecId } }),
    },
    {
      id: 'teams:GET /api/teams/:id',
      kinds: PAT_JWT,
      method: 'get',
      path: (id) => `/api/teams/${id}`,
      target: () => fx.teamT2,
      random: uuid,
      expected: { status: 404, key: 'teams.not_found' },
      positive: 200,
      snapshot: () => db().team.findUnique({ where: { id: fx.teamT2 } }),
    },
    {
      id: 'teams:PATCH /api/teams/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/teams/${id}`,
      target: () => fx.teamT2,
      random: uuid,
      body: { name: 'bola matrix team renamed' },
      expected: { status: 404, key: 'teams.not_found' },
      positive: 200,
      snapshot: () => db().team.findUnique({ where: { id: fx.teamT2 } }),
    },
    {
      id: 'access-groups:GET /api/access-groups/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/access-groups/${id}`,
      target: () => fx.accessGroupId,
      random: uuid,
      expected: { status: 404, key: 'Access group not found' },
      positive: 200,
      snapshot: () => db().accessGroup.findUnique({ where: { id: fx.accessGroupId } }),
    },
    {
      id: 'access-groups:PATCH /api/access-groups/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/access-groups/${id}`,
      target: () => fx.accessGroupId,
      random: uuid,
      body: { description: 'bola matrix description' },
      // The secure 404 of the spec; the pinned gap (400 for foreign AND missing) is in known-gaps.ts.
      expected: { status: 404, key: 'Access group not found' },
      positive: 200,
      snapshot: () => db().accessGroup.findUnique({ where: { id: fx.accessGroupId } }),
    },
    {
      id: 'oauth:DELETE /api/oauth/grants/:grantId',
      kinds: JWT,
      method: 'delete',
      path: (id) => `/api/oauth/grants/${id}`,
      target: () => fx.grantId,
      random: () => `authzm-grant-${randomBytes(8).toString('hex')}`,
      expected: { status: 404, key: 'OAuth grant not found' },
      positive: 204,
      snapshot: () => db().oAuthGrant.findUnique({ where: { id: fx.grantId } }),
    },
    {
      id: 'skills:GET /api/skills/:id',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/skills/${id}`,
      target: () => fx.skillId,
      random: uuid,
      expected: { status: 404, key: 'Skill not found' },
      positive: 200,
      snapshot: () => db().skill.findUnique({ where: { id: fx.skillId } }),
    },
    {
      id: 'skills:PATCH /api/skills/:id',
      kinds: JWT,
      method: 'patch',
      path: (id) => `/api/skills/${id}`,
      target: () => fx.skillId,
      random: uuid,
      body: { description: 'bola matrix skill description' },
      expected: { status: 404, key: 'Skill not found' },
      positive: 200,
      snapshot: () => db().skill.findUnique({ where: { id: fx.skillId } }),
    },
    {
      id: 'skills:GET /api/skills/:id/correlations',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/skills/${id}/correlations`,
      target: () => fx.skillId,
      random: uuid,
      expected: { status: 404, key: 'Skill not found' },
      positive: 200,
      snapshot: () => db().skill.findUnique({ where: { id: fx.skillId } }),
    },
    {
      id: 'skills:GET /api/skills/:id/revisions',
      kinds: JWT,
      method: 'get',
      path: (id) => `/api/skills/${id}/revisions`,
      target: () => fx.skillId,
      random: uuid,
      expected: { status: 404, key: 'Skill not found' },
      positive: 200,
      snapshot: () => db().skill.findUnique({ where: { id: fx.skillId } }),
    },
  ];
}

function memorySnapshot() {
  return matrix.prisma.memory.findUnique({
    where: { id: fx.memoryId },
    select: {
      title: true,
      content: true,
      tags: true,
      priority_score: true,
      archived_at: true,
      updated_at: true,
      sector: true,
      scope: true,
      pinned: true,
      user_id: true,
      tenant_id: true,
      team_id: true,
    },
  });
}

function storageSnapshot() {
  return matrix.prisma.attachment.findMany({ where: { entity_id: fx.taskId }, orderBy: { id: 'asc' } });
}

// ---------------------------------------------------------------------------------------------------------
// Case runner (CI only)
// ---------------------------------------------------------------------------------------------------------
async function runCase(c: BolaCase): Promise<void> {
  const gap = gapOf(c.id);
  // The secure answer (random id). A gap whose foreign answer is indistinguishable (INFO) pins the observed one.
  const baseline = gap?.indistinguishable ? { status: gap.observedStatus, key: gap.observedErrorKey } : c.expected;
  const targetId = c.target();

  for (const kind of c.kinds) {
    const attacker = await who('B', 'T1', 'admin', kind);
    const randomId = c.random();
    const ids = [targetId, randomId];
    const before = await c.snapshot();

    const foreign = await send(c.method, c.path(targetId), attacker.headers, c.body);
    const missing = await send(c.method, c.path(randomId), attacker.headers, c.body);

    const label = `${c.id} [${kind}]`;
    expect({ case: label, ...outcome(missing) }).toEqual({ case: label, ...baseline });
    if (gap) {
      expectKnownGap(gap, foreign);
      expect({ case: label, indistinguishable: shapeOf(foreign.body, ids) === shapeOf(missing.body, ids) }).toEqual({
        case: label,
        indistinguishable: gap.indistinguishable === true,
      });
    } else {
      expect({ case: label, ...outcome(foreign) }).toEqual({ case: label, ...baseline });
      expect({ case: label, shape: shapeOf(foreign.body, ids) }).toEqual({ case: label, shape: shapeOf(missing.body, ids) });
    }
    expect({ case: label, row: await c.snapshot() }).toEqual({ case: label, row: before });
  }

  for (const peer of c.peers ?? []) {
    const principal = await who('A', peer.team, peer.role, 'jwt');
    const label = `${c.id} [peer A/${peer.team}/${peer.role}]`;
    const before = await c.snapshot();
    const res = await send(c.method, c.path(targetId), principal.headers, c.body);
    const got = outcome(res);
    expect({ case: label, status: got.status }).toEqual({ case: label, status: peer.status });
    if (peer.key !== undefined) expect({ case: label, key: got.key }).toEqual({ case: label, key: peer.key });
    if (peer.hidden) {
      const randomId = c.random();
      const missing = await send(c.method, c.path(randomId), principal.headers, c.body);
      expect({ case: label, shape: shapeOf(res.body, [targetId, randomId]) }).toEqual({
        case: label,
        shape: shapeOf(missing.body, [targetId, randomId]),
      });
    }
    if (peer.status >= 400) expect({ case: label, row: await c.snapshot() }).toEqual({ case: label, row: before });
  }

  // Positive control: the owner (tenant A, team T1 admin) succeeds on the very same route and id.
  const owner = await who('A', 'T1', 'admin', 'jwt');
  const ok = await send(c.method, c.path(targetId), owner.headers, c.body);
  expect({ case: `${c.id} [owner]`, status: ok.status }).toEqual({ case: `${c.id} [owner]`, status: c.positive });
  registerMatrixCase(c.id);
}

// ---------------------------------------------------------------------------------------------------------
// Environment pinning and seed (CI only)
// ---------------------------------------------------------------------------------------------------------
const PINNED_ENV = ['TEAM_HEADER_MODE', 'SUPABASE_SERVICE_ROLE_KEY'] as const;
const savedEnv: Partial<Record<(typeof PINNED_ENV)[number], string | undefined>> = {};

/**
 * Defaults pinned for the whole file (D-07): membership auth ON and the team header mode unset. StorageService and
 * the Supabase service refuse to boot without a service-role value; a placeholder is set ONLY when the
 * environment has none (no network call is ever made with it; kb object storage is stubbed, storage rows are
 * seeded with a shared object path so the delete never reaches the bucket).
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

async function seedFixture(): Promise<void> {
  const owner = await who('A', 'T1', 'admin', 'jwt');
  const A = seed.A;
  const prisma = matrix.prisma;
  fx.prefix = seed.prefix;
  fx.tenantId = A.tenantId;
  fx.teamT1 = A.teams.T1;
  fx.teamT2 = A.teams.T2;
  fx.adminUserId = A.users['T1:admin'];

  const key = `M${randomBytes(3).toString('hex').toUpperCase()}`;
  fx.projectId = await create('/api/projects', owner, { name: `${seed.prefix} project`, key }, 'project');
  fx.epicId = await create('/api/epics', owner, { project_id: fx.projectId, title: 'bola matrix epic' }, 'epic');
  fx.specId = await create('/api/specs', owner, { project_id: fx.projectId, title: 'bola matrix spec', content: 'bola matrix content' }, 'spec');
  fx.taskId = await create('/api/tasks', owner, { spec_id: fx.specId, title: 'bola matrix task' }, 'task');
  fx.commentId = await create('/api/comments', owner, { entity_type: 'task', entity_id: fx.taskId, content: 'bola matrix comment' }, 'comment');

  fx.memoryId = (
    await prisma.memory.create({
      data: { user_id: fx.adminUserId, tenant_id: A.tenantId, title: 'bola matrix memory', content: 'bola matrix memory content' },
      select: { id: true },
    })
  ).id;

  // kb: a page in the owner's PERSONAL space and a ready attachment on it (row seeded directly, no upload).
  fx.pageId = await create('/api/kb/pages', owner, { space: '~me', title: 'bola matrix page' }, 'kb page');
  fx.kbAttachmentId = uuid();
  await prisma.kbAttachment.create({
    data: {
      id: fx.kbAttachmentId,
      tenant_id: A.tenantId,
      page_id: fx.pageId,
      storage_key: `kb/${A.tenantId}/${fx.pageId}/ready/${fx.kbAttachmentId}`,
      filename: 'bola.png',
      mime_type: 'image/png',
      size_bytes: 1024,
      sha256: 'a'.repeat(64),
      status: 'ready',
      created_by: fx.adminUserId,
    },
  });
  const kbStorage = matrix.moduleRef.get(KbObjectStorage, { strict: false });
  // ALY-219: delivery signs through the service-role client; replace it so no network call is made.
  Object.assign(matrix.moduleRef.get(StorageService, { strict: false }), {
    supabase: {
      storage: {
        from: () => ({
          createSignedUrl: async () => ({ data: { signedUrl: 'https://storage-signed.invalid/object' }, error: null }),
        }),
      },
    },
  });
  Object.assign(kbStorage, {
    createSignedReadUrl: async () => 'https://kb-signed.invalid/object',
    remove: async () => undefined,
  });

  // storage: rows sharing one object path (the delete then never touches the bucket). The DELETE case consumes
  // storageAttachmentId; the delivery cases (GET :id, sign, AC-05) use storageDeliveryId, which no case deletes.
  const storagePath = `${A.tenantId}/task/${fx.taskId}/${uuid()}.png`;
  const storageRow = (id?: string) => ({
    ...(id ? { id } : {}),
    tenant_id: A.tenantId,
    team_id: A.teams.T1,
    entity_type: 'task',
    entity_id: fx.taskId,
    storage_path: storagePath,
    filename: 'bola.png',
    mime_type: 'image/png',
    size_bytes: 1024,
    created_by: fx.adminUserId,
  });
  fx.storageAttachmentId = uuid();
  await prisma.attachment.create({ data: storageRow(fx.storageAttachmentId) });
  fx.storageDeliveryId = uuid();
  await prisma.attachment.create({ data: storageRow(fx.storageDeliveryId) });
  await prisma.attachment.create({ data: storageRow() });

  fx.apiSpecId = (
    await prisma.apiSpecification.create({
      data: {
        tenant_id: A.tenantId,
        team_id: A.teams.T1,
        slug: `${seed.prefix}-api`,
        title: 'bola matrix api',
        original_title: 'bola matrix api',
        lifecycle_status: 'published',
        created_by: fx.adminUserId,
      },
      select: { id: true },
    })
  ).id;

  fx.accessGroupId = (
    await prisma.accessGroup.create({ data: { tenant_id: A.tenantId, name: `${seed.prefix}-bola-group` }, select: { id: true } })
  ).id;

  fx.grantId = await seedMcpGrant(prisma, fx.adminUserId, A.tenantId);

  fx.skillId = (
    await prisma.skill.create({
      data: {
        scope: 'organization',
        tenant_id: A.tenantId,
        author_id: fx.adminUserId,
        name: `${seed.prefix} skill`,
        slug: `${seed.prefix}-skill`,
        content: 'bola matrix skill',
      },
      select: { id: true },
    })
  ).id;
}

describeDb('BOLA matrix: tenant B on tenant A objects (CI-only)', () => {
  jest.setTimeout(600_000);

  beforeAll(async () => {
    pinEnv();
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);
    await seedFixture();
  });

  afterAll(async () => {
    try {
      // ALY-257.7: the live case seeds a run, a hook credential, a pairing and a grant that the seed purge does not know.
      if (liveSeed && matrix?.prisma) {
        const p = matrix.prisma;
        await p.agentRun.deleteMany({ where: { id: liveSeed.runId } });
        await p.hookCredential.deleteMany({ where: { id: liveSeed.credentialId } });
        await p.hookPairing.deleteMany({ where: { user_id: liveSeed.userId, tenant_id: liveSeed.tenantId } });
        await p.oAuthGrant.deleteMany({ where: { id: liveSeed.grantId } });
      }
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

  // ALY-219.3 (AC-04, AC-05, AC-07, AC-11): POST /api/storage/sign is batch-shaped, so it has its own case.
  it('storage:POST /api/storage/sign', async () => {
    const id = 'storage:POST /api/storage/sign';
    const sign = (headers: Record<string, string>, ids: string[]) =>
      send('post', '/api/storage/sign', headers, { ids });
    const owner = await who('A', 'T1', 'admin', 'jwt');
    const attacker = await who('B', 'T1', 'admin', 'jwt');
    const nonMember = await who('A', 'T2', 'member', 'jwt');
    const before = await storageSnapshot();

    const ok = await sign(owner.headers, [fx.storageDeliveryId]);
    expect({ case: id, status: ok.status, items: ok.body?.data?.items?.map((i: { id: string }) => i.id) }).toEqual({
      case: id,
      status: 200,
      items: [fx.storageDeliveryId],
    });

    const missing = await sign(attacker.headers, [uuid()]);
    expect({ case: id, ...outcome(missing) }).toEqual({ case: id, status: 404, key: 'storage.attachment_not_found' });
    for (const [label, res] of [
      ['cross-tenant', await sign(attacker.headers, [fx.storageDeliveryId])],
      ['non-member', await sign(nonMember.headers, [fx.storageDeliveryId])],
      ['one bad id in the batch', await sign(owner.headers, [fx.storageDeliveryId, uuid()])],
    ] as const) {
      expect({ case: `${id} ${label}`, ...outcome(res) }).toEqual({ case: `${id} ${label}`, status: 404, key: 'storage.attachment_not_found' });
      expect(JSON.stringify(res.body)).not.toContain(fx.storageDeliveryId);
    }
    expect(await storageSnapshot()).toEqual(before);
    registerMatrixCase('storage:POST /api/storage/sign');
  });

  // ALY-257.7 (AC-10, AC-11, AC-16, BR-04, D-08): GET /api/live/runs/:id/events is owner-only. Same tenant and team peer,
  // another tenant and a non-member all get the 404 of an unknown id, byte for byte, even with a bad cursor (the
  // ownership check comes first). Function level: a PAT (route table: deny), an MCP delegation and a hook credential
  // never reach the handler. Statuses and keys are derived from the code, to confirm in CI.
  it('live:GET /api/live/runs/:id/events', async () => {
    const id = 'live:GET /api/live/runs/:id/events';
    const owner = await who('A', 'T1', 'admin', 'jwt');
    const peer = await who('A', 'T1', 'member', 'jwt');
    const attacker = await who('B', 'T1', 'admin', 'jwt');
    const nonMember = await who('A', 'T2', 'member', 'jwt');
    const ownerPat = await who('A', 'T1', 'admin', 'pat');
    const ownerMcp = await who('A', 'T1', 'admin', 'mcp');

    const tracker = createHookSeedTracker();
    const createdAt = new Date(Date.now() - 60_000);
    const grantId = await seedGrant(matrix.prisma, tracker, {
      userId: owner.userId,
      tenantId: owner.tenantId,
      createdAt,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const credential = await seedCredentialWithToken(matrix.prisma, { userId: owner.userId, tenantId: owner.tenantId, grantId, createdAt });
    const run = await seedLiveRun(matrix.prisma, { user: { userId: owner.userId, tenantId: owner.tenantId, credentialId: credential.id } });
    liveSeed = { runId: run.id, credentialId: credential.id, grantId, userId: owner.userId, tenantId: owner.tenantId };

    const url = (runId: string, query = '') => `/api/live/runs/${runId}/events${query}`;
    const missingId = uuid();
    const ok = await send('get', url(run.id), owner.headers);
    expect({ case: id, status: ok.status, events: Array.isArray(ok.body?.data?.events), nextBefore: ok.body?.data?.nextBefore }).toEqual({
      case: id,
      status: 200,
      events: true,
      nextBefore: null,
    });

    const missing = await send('get', url(missingId), owner.headers);
    expect({ case: id, ...outcome(missing) }).toEqual({ case: id, status: 404, key: 'RUN_NOT_FOUND' });
    const missingShape = shapeOf(missing.body, [missingId]);
    for (const [label, who2] of [
      ['same-team peer', peer],
      ['cross-tenant', attacker],
      ['non-member', nonMember],
    ] as const) {
      for (const query of ['', '?before=!!not-a-cursor!!&limit=5']) {
        const res = await send('get', url(run.id, query), who2.headers);
        expect({ case: `${id} ${label}${query}`, ...outcome(res) }).toEqual({ case: `${id} ${label}${query}`, status: 404, key: 'RUN_NOT_FOUND' });
        expect(shapeOf(res.body, [run.id])).toBe(missingShape);
      }
    }

    const badCursor = await send('get', url(run.id, '?before=!!not-a-cursor!!'), owner.headers);
    expect({ case: id, ...outcome(badCursor) }).toEqual({ case: id, status: 400, key: 'INVALID_CURSOR' });
    const badLimit = await send('get', url(run.id, '?limit=101'), owner.headers);
    expect(badLimit.status).toBe(400);
    expect(JSON.stringify(badLimit.body)).toContain('limit');

    const pat = await send('get', url(run.id), ownerPat.headers);
    expect({ case: `${id} pat`, ...outcome(pat) }).toEqual({ case: `${id} pat`, status: 403, key: 'PAT_SCOPE_REQUIRED' });
    const mcp = await send('get', url(run.id), ownerMcp.headers);
    expect({ case: `${id} mcp`, ...outcome(mcp) }).toEqual({ case: `${id} mcp`, status: 403, key: 'MCP_FORBIDDEN' });
    const hook = await send('get', url(run.id), { authorization: `Bearer ${credential.token}` });
    expect({ case: `${id} hook`, status: hook.status }).toEqual({ case: `${id} hook`, status: 403 });
    registerMatrixCase('live:GET /api/live/runs/:id/events');
  });

  it('every executed case id is registered and AC-11 holds for the BOLA domains', () => {
    assertCasesExecuted(DECLARED_CASE_IDS);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Local checks (no database): the case table, the gap registry and the comparison helpers
// ---------------------------------------------------------------------------------------------------------
describe('BOLA matrix local checks', () => {
  const cases = buildCases();

  it('lists well-formed, unique case ids inside the BR-04 domains of this file', () => {
    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(CASE_ID_PATTERN);
      expect(BOLA_DOMAINS).toContain(id.slice(0, id.indexOf(':')));
    }
    expect(new Set(ids.map((id) => id.slice(0, id.indexOf(':')))).size).toBe(BOLA_DOMAINS.length);
  });

  it('covers read and write routes, JWT as base principal and PAT where cheap', () => {
    for (const c of cases) expect(c.kinds[0]).toBe('jwt');
    expect(cases.some((c) => c.method === 'get')).toBe(true);
    expect(cases.some((c) => c.method === 'patch')).toBe(true);
    expect(cases.some((c) => c.method === 'delete')).toBe(true);
    expect(cases.filter((c) => c.kinds.includes('pat')).length).toBeGreaterThan(0);
  });

  it('pairs the storage and kb attachment routes with same-tenant peers (AC-09)', () => {
    for (const id of [
      'storage:GET /api/storage/attachments',
      'storage:DELETE /api/storage/attachments/:id',
      'storage:GET /api/storage/:id',
      'kb:GET /api/kb/attachments/:attachment/url',
      'kb:DELETE /api/kb/attachments/:attachment',
    ]) {
      expect(cases.find((c) => c.id === id)?.peers?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('every known gap belongs to a case of this file or to another slice, and none is stale-shaped', () => {
    const routes = new Set(cases.map((c) => route(c.id)));
    const ids = new Set<string>();
    for (const gap of KNOWN_GAPS) {
      expect(ids.has(gap.id)).toBe(false);
      ids.add(gap.id);
      expect(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO']).toContain(gap.severity);
      expect(gap.derivedFrom).toMatch(/derived-from-code, confirm in CI|observed in CI/);
      expect(`${gap.observedStatus} ${gap.observedErrorKey}`).not.toBe(`${gap.expectedStatus} ${gap.expectedErrorKey}`);
    }
    // The remaining ALY-95.5 entry is exercised here. The skills 403-vs-404 gaps were closed by ALY-223
    // (getReadableOrNotFound), so those cases run the normal parity check.
    for (const gap of KNOWN_GAPS.filter((g) => g.id.startsWith('GAP-ACCESS-GROUPS-'))) {
      expect(routes.has(gap.route)).toBe(true);
    }
    expect(gapOf('skills:PATCH /api/skills/:id')).toBeUndefined();
  });

  describe('expectKnownGap', () => {
    const gap = KNOWN_GAPS.find((g) => g.id === 'GAP-ACCESS-GROUPS-PATCH-400')!;
    const body = (message: unknown) => ({ error: { statusCode: 0, message } });

    it('accepts the pinned observation', () => {
      expect(() => expectKnownGap(gap, { status: 400, body: body('Error updating access group') })).not.toThrow();
    });

    it('fails when the gap no longer reproduces (the secure answer)', () => {
      expect(() => expectKnownGap(gap, { status: 404, body: body('Access group not found') })).toThrow(/no longer reproduces/);
    });

    it('fails on any other deviation, status or key', () => {
      expect(() => expectKnownGap(gap, { status: 400, body: body('access_groups.other') })).toThrow(/deviates from its pin/);
      expect(() => expectKnownGap(gap, { status: 500, body: body('boom') })).toThrow(/deviates from its pin/);
    });
  });

  describe('comparison helpers', () => {
    it('reads the error key of domain errors, nest errors and bare strings', () => {
      expect(errorKeyOf({ error: { message: { code: 'TASK_NOT_FOUND', message: 'task x not found' } } })).toBe('TASK_NOT_FOUND');
      expect(errorKeyOf({ error: { message: { message: 'memories.not_found', error: 'Not Found', statusCode: 404 } } })).toBe('memories.not_found');
      expect(errorKeyOf({ error: { message: 'teams.not_found' } })).toBe('teams.not_found');
      expect(errorKeyOf({})).toBe('<unknown>');
    });

    it('shapeOf ignores volatile fields and the probed ids only', () => {
      const a = '11111111-1111-4111-8111-111111111111';
      const b = '22222222-2222-4222-8222-222222222222';
      const left = { timestamp: 't1', requestId: 'r1', path: `/api/x/${a}`, error: { statusCode: 404, message: { code: 'X', message: `x ${a} not found`, details: { id: a } } } };
      const right = { timestamp: 't2', requestId: 'r2', path: `/api/x/${b}`, error: { statusCode: 404, message: { code: 'X', message: `x ${b} not found`, details: { id: b } } } };
      expect(shapeOf(left, [a, b])).toBe(shapeOf(right, [a, b]));
      expect(shapeOf(left, [a, b])).not.toBe(shapeOf({ ...right, error: { statusCode: 403, message: right.error.message } }, [a, b]));
    });
  });
});
