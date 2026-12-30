import { RequestMethod, type ExecutionContext } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { kbDelegatedRoutePatterns } from '../../modules/kb/kb.delegation.js';

export interface RegisteredMcpRoute {
  method: string;
  route: string;
}

// Exact intersection of the routes emitted by AllyeApiClient and registered
// controller handlers. Matching handler metadata prevents a literal route such
// as skills/marketplace/list from being authorized as skills/:id.
const STATIC_MCP_DELEGATION_ROUTES: Readonly<Record<string, true>> = {
  'DELETE /api/skills/:id': true,
  'DELETE /api/skills/:id/maintainers/:userId': true,
  'DELETE /api/todo-items/:id': true,
  'DELETE /api/todo-items/:id/checklist/:itemId': true,
  'GET /api/api-catalog': true,
  'GET /api/api-catalog/:id': true,
  'GET /api/api-catalog/search/apis': true,
  'GET /api/api-catalog/search/endpoints': true,
  'GET /api/api-catalog/semantic/apis': true,
  'GET /api/api-catalog/semantic/endpoints': true,
  'GET /api/auth/profile': true,
  'GET /api/members': true,
  'GET /api/memories': true,
  'GET /api/memories/:id': true,
  'GET /api/memories/:id/graph': true,
  'GET /api/memories/:id/relations': true,
  'GET /api/memories/preferences': true,
  'GET /api/memories/relocation-candidates': true,
  'GET /api/skills': true,
  'GET /api/skills/:id': true,
  'GET /api/skills/:id/export/:format': true,
  'GET /api/skills/:id/lifecycle': true,
  'GET /api/skills/:id/maintainers': true,
  'GET /api/skills/:id/releases': true,
  'GET /api/skills/:id/releases/:releaseId': true,
  'GET /api/skills/:id/revisions': true,
  'GET /api/skills/:id/submissions/:submissionId': true,
  'GET /api/skills/:id/submissions/:submissionId/decision': true,
  'GET /api/skills/resolve/:slug': true,
  'GET /api/todo-items': true,
  'GET /api/todo-items/:id': true,
  'GET /api/todo-items/categories': true,
  'GET /api/todo-items/overdue': true,
  'GET /api/todo-items/search': true,
  'GET /api/todo-items/stats': true,
  'GET /api/todo-items/tags': true,
  'GET /api/todo-items/upcoming': true,
  // ALY-145 AC-19: Todos v2 views, move and checklist (owner-only routes; the checklist item move stays web-only).
  'GET /api/todo-items/views': true,
  'GET /api/todo-items/views/:bucket': true,
  'PATCH /api/memories/:id': true,
  'PATCH /api/skills/:id': true,
  'PATCH /api/todo-items/:id': true,
  'PATCH /api/todo-items/:id/checklist/:itemId': true,
  'PATCH /api/todo-items/:id/priority': true,
  'PATCH /api/todo-items/:id/status': true,
  'POST /api/memories/:id/access': true,
  'POST /api/memories/relocation-candidates/apply': true,
  'POST /api/memories/relocation-candidates/dismiss': true,
  'POST /api/memories/save': true,
  'POST /api/memories/search': true,
  'POST /api/skills': true,
  'POST /api/skills/:id/archive': true,
  'POST /api/skills/:id/distributions/:distributionId/complete': true,
  'POST /api/skills/:id/distributions/:distributionId/fail': true,
  'POST /api/skills/:id/distributions/export': true,
  'POST /api/skills/:id/distributions/remove': true,
  'POST /api/skills/:id/distributions/request': true,
  'POST /api/skills/:id/distributions/results': true,
  'POST /api/skills/:id/distributions/rollback': true,
  'POST /api/skills/:id/distributions/update': true,
  'POST /api/skills/:id/fork': true,
  'POST /api/skills/:id/maintainers': true,
  'POST /api/skills/:id/releases/:releaseId/artifact/compatibility': true,
  'POST /api/skills/:id/releases/:releaseId/compatibility': true,
  'POST /api/skills/:id/revisions': true,
  'POST /api/skills/:id/revisions/:revisionId/deprecate': true,
  'POST /api/skills/:id/revisions/:revisionId/reopen': true,
  'POST /api/skills/:id/revisions/:revisionId/restore': true,
  'POST /api/skills/:id/revisions/:revisionId/review': true,
  'POST /api/skills/:id/revisions/:revisionId/revoke': true,
  'POST /api/skills/:id/revisions/:revisionId/submit': true,
  'POST /api/skills/:id/revisions/publish': true,
  'POST /api/skills/:id/trash': true,
  'POST /api/skills/:id/revoke': true,
  'POST /api/skills/:id/submissions': true,
  'POST /api/skills/import': true,
  'POST /api/skills/import/file': true,
  'POST /api/skills/submissions/:submissionId/decision': true,
  'POST /api/skills/validate': true,
  'POST /api/todo-items': true,
  'POST /api/todo-items/:id/checklist': true,
  'POST /api/todo-items/:id/move': true,
  // Projects module, phase F1 (API plan §6.8). POST /api/projects/:id/archive is only used by the
  // MCP e2e teardown; project unarchive stays web-only.
  'GET /api/projects': true,
  'POST /api/projects': true,
  'GET /api/projects/:id': true,
  'PATCH /api/projects/:id': true,
  'POST /api/projects/:id/archive': true,
  'GET /api/projects/:id/apps': true,
  'POST /api/projects/:id/apps': true,
  'PATCH /api/projects/:id/apps/:appId': true,
  'POST /api/projects/:id/apps/:appId/archive': true,
  'POST /api/projects/:id/apps/:appId/unarchive': true,
  'GET /api/epics': true,
  'POST /api/epics': true,
  'GET /api/epics/:id': true,
  'PATCH /api/epics/:id': true,
  'POST /api/epics/:id/cancel': true,
  'POST /api/epics/:id/reopen': true,
  // Projects module, phase F2 (API plan §6.8). Web-only (D-26): reviewers, version revert and
  // GET /api/specs/:id/dependencies (its data is already in GET /api/specs/:id and /context).
  'GET /api/specs': true,
  'POST /api/specs': true,
  'POST /api/specs/validate': true,
  'GET /api/specs/:id': true,
  'PATCH /api/specs/:id': true,
  'POST /api/specs/:id/submit': true,
  'POST /api/specs/:id/back-to-draft': true,
  'POST /api/specs/:id/approve': true,
  'POST /api/specs/:id/remove-approval': true,
  'POST /api/specs/:id/cancel': true,
  'POST /api/specs/:id/reopen': true,
  'GET /api/specs/:id/versions': true,
  'GET /api/specs/:id/versions/:version': true,
  'GET /api/specs/:id/versions/:from/diff/:to': true,
  'GET /api/specs/:id/anchors': true,
  'GET /api/specs/:id/coverage': true,
  'GET /api/specs/:id/context': true,
  'POST /api/specs/:id/dependencies': true,
  'DELETE /api/specs/:id/dependencies/:dependsOnSpecId': true,
  // Projects module, phase F3 (API plan §6.8). Web-only: GET /api/projects/:id/task-graph and
  // GET /api/tasks/:id/dependencies (its data is already in GET /api/tasks/:id).
  'GET /api/projects/:id/overview': true,
  'POST /api/specs/:id/tasks/bulk': true,
  'GET /api/tasks': true,
  'GET /api/tasks/next': true,
  'GET /api/tasks/:id': true,
  'POST /api/tasks': true,
  'POST /api/tasks/bulk-update': true,
  'PATCH /api/tasks/:id': true,
  'POST /api/tasks/:id/start': true,
  'POST /api/tasks/:id/stop': true,
  'POST /api/tasks/:id/submit': true,
  'POST /api/tasks/:id/request-changes': true,
  'POST /api/tasks/:id/complete': true,
  'POST /api/tasks/:id/cancel': true,
  'POST /api/tasks/:id/reopen': true,
  'POST /api/tasks/:id/dependencies': true,
  'DELETE /api/tasks/:id/dependencies/:dependsOnTaskId': true,
  // ALY-15 AC-13 (D-02): per-tenant default team, used by the MCP instead of the core doc.
  'GET /api/user-settings/default-team': true,
  'PUT /api/user-settings/default-team': true,
  // ALY-15 AC-13 (D-01, D-13): repository URL → project/app/team, used by the MCP project_resolve.
  'POST /api/project-apps/resolve': true,
  // ALY-193 BR-01, D-14: hook pairing starts only through MCP delegation. The exchange and the device routes
  // (/api/hook-credentials) are never delegated.
  'POST /api/hook-pairings': true,
};

// ALY-42.19 (AC-36): the /kb rows are generated from the KB_ROUTES table (delegated: true), never listed by hand.
const MCP_DELEGATION_ROUTES: Readonly<Record<string, true>> = {
  ...STATIC_MCP_DELEGATION_ROUTES,
  ...Object.fromEntries(kbDelegatedRoutePatterns().map((key): [string, true] => [key, true])),
};

// Sorted, deterministic `METHOD /api/...` rows of the whole allowlist (static rows plus the generated KB rows).
// Pinned in src/test/fixtures/mcp-delegation-routes.json and copied by hand to allye-mcp (ALY-98 D-02, AC-09).
export function listMcpDelegationRoutes(): string[] {
  return Object.keys(MCP_DELEGATION_ROUTES).sort();
}

function requestMethodName(method: RequestMethod): string | undefined {
  switch (method) {
    case RequestMethod.GET: return 'GET';
    case RequestMethod.POST: return 'POST';
    case RequestMethod.PUT: return 'PUT';
    case RequestMethod.PATCH: return 'PATCH';
    case RequestMethod.DELETE: return 'DELETE';
    default: return undefined;
  }
}

function onePath(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') return value[0];
  return undefined;
}

export function registeredRouteFor(context: ExecutionContext): RegisteredMcpRoute | null {
  const controllerPath = onePath(Reflect.getMetadata(PATH_METADATA, context.getClass()));
  const handlerPath = onePath(Reflect.getMetadata(PATH_METADATA, context.getHandler()));
  const requestMethod = Reflect.getMetadata(METHOD_METADATA, context.getHandler()) as RequestMethod | undefined;
  const method = requestMethod === undefined ? undefined : requestMethodName(requestMethod);
  if (controllerPath === undefined || handlerPath === undefined || method === undefined) return null;

  const segments = [controllerPath, handlerPath]
    .map(segment => segment.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  return { method, route: `/api/${segments.join('/')}`.replace(/\/$/, '') };
}

export function isMcpDelegationRouteAllowed(route: RegisteredMcpRoute): boolean {
  return MCP_DELEGATION_ROUTES[`${route.method} ${route.route}`] === true;
}
