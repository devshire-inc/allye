import { routeKeyFor } from "../pat/pat-route-scopes.js";

/**
 * ALY-222.3 (AC-07, BR-03, D-05): the class of every AuthGuard route with respect to the X-Team-Id header.
 * One explicit row per route, keyed `METHOD /api/path` like PAT_ROUTE_RULES (src/access/pat/pat-route-scopes.ts).
 * The census (src/test/unit/architecture/team-header-route-classes.census.spec.ts) fails for a route without a row and a
 * row without a route, so the next module cannot drift.
 *
 * - header: the route uses the header: memories (+ POST /embeddings/index/memories), skills, api-catalog and
 *   GET /events/stream (its team input is ?teamId, see TEAM_HEADER_QUERY_ROUTES).
 * - ignores-header: the team is derived from the stored entity (projects, epics, specs, tasks, project-apps), the route
 *   is user-owned (todo-items, user-settings), public/auth, or tenant-wide (everything else). It ignores the header and
 *   never rejects on it (BR-03). Team routes carry the team in the path (/teams/:teamId/members), so they are in this
 *   class too. kb and comments are ignores-header too (2026-10-25 decision, D-01 amended): KB authorization is
 *   membership-only and a comment takes its team from the target project. KB tenant embedding settings are
 *   tenant-admin and also ignore the header.
 */
export type TeamHeaderClass = "header" | "ignores-header";

const HEADER: TeamHeaderClass = "header";
const IGNORES: TeamHeaderClass = "ignores-header";

export const TEAM_HEADER_ROUTE_CLASSES: Readonly<Record<string, TeamHeaderClass>> = Object.freeze({
  // access-groups (12, ignores-header)
  "DELETE /api/access-groups/:id": IGNORES,
  "GET /api/access-groups": IGNORES,
  "GET /api/access-groups/:id": IGNORES,
  "GET /api/access-groups/:id/permissions": IGNORES,
  "GET /api/access-groups/:id/users": IGNORES,
  "GET /api/access-groups/available/modules": IGNORES,
  "PATCH /api/access-groups/:id": IGNORES,
  "PATCH /api/access-groups/:id/permissions/:permissionId": IGNORES,
  "PATCH /api/access-groups/:id/users/:userId": IGNORES,
  "POST /api/access-groups": IGNORES,
  "POST /api/access-groups/:id/permissions": IGNORES,
  "POST /api/access-groups/:id/users": IGNORES,

  // account (2, ignores-header): user-level, no team input (ALY-245)
  "DELETE /api/account": IGNORES,
  "POST /api/account/export": IGNORES,

  // activity-events (2, ignores-header)
  "GET /api/activity-events": IGNORES,
  "GET /api/activity-events/recent": IGNORES,

  // agent-runs (1, ignores-header)
  "POST /api/agent-runs/events": IGNORES,

  // billing (7, ignores-header): the organization of the session, no team input (ALY-380)
  "GET /api/billing": IGNORES,
  "POST /api/billing/change": IGNORES,
  "POST /api/billing/change/preview": IGNORES,
  "POST /api/billing/checkout": IGNORES,
  "POST /api/billing/free": IGNORES,
  "POST /api/billing/portal": IGNORES,
  "POST /api/billing/refresh": IGNORES,

  // api-catalog (21, header)
  "DELETE /api/api-catalog/:id": HEADER,
  "DELETE /api/api-catalog/environments/:envId": HEADER,
  "GET /api/api-catalog": HEADER,
  "GET /api/api-catalog/:id": HEADER,
  "GET /api/api-catalog/:id/environments": HEADER,
  "GET /api/api-catalog/:id/openapi": HEADER,
  "GET /api/api-catalog/:id/versions": HEADER,
  "GET /api/api-catalog/search/apis": HEADER,
  "GET /api/api-catalog/search/endpoints": HEADER,
  "GET /api/api-catalog/semantic/apis": HEADER,
  "GET /api/api-catalog/semantic/endpoints": HEADER,
  "PATCH /api/api-catalog/:id": HEADER,
  "PATCH /api/api-catalog/:id/endpoints/:method/{*path}": HEADER,
  "PATCH /api/api-catalog/:id/environments/reorder": HEADER,
  "PATCH /api/api-catalog/:id/restore": HEADER,
  "PATCH /api/api-catalog/:id/versions/:versionId/activate": HEADER,
  "PATCH /api/api-catalog/environments/:envId": HEADER,
  "POST /api/api-catalog/:id/environments": HEADER,
  "POST /api/api-catalog/:id/versions": HEADER,
  "POST /api/api-catalog/import/file": HEADER,
  "POST /api/api-catalog/import/url": HEADER,

  // audit (6, ignores-header)
  "GET /api/audit/config": IGNORES,
  "GET /api/audit/logs": IGNORES,
  "GET /api/audit/skills": IGNORES,
  "GET /api/audit/stats": IGNORES,
  "POST /api/audit/cleanup": IGNORES,
  "PUT /api/audit/config": IGNORES,

  // auth (18, ignores-header)
  "DELETE /api/auth/mfa/factor": IGNORES,
  "DELETE /api/auth/passkeys/:id": IGNORES,
  "DELETE /api/auth/pat/:id": IGNORES,
  "GET /api/auth/mfa/status": IGNORES,
  "GET /api/auth/passkeys": IGNORES,
  "GET /api/auth/pat": IGNORES,
  "GET /api/auth/profile": IGNORES,
  "PATCH /api/auth/language": IGNORES,
  "PATCH /api/auth/passkeys/:id": IGNORES,
  "PATCH /api/auth/profile": IGNORES,
  "PATCH /api/auth/tenant-settings": IGNORES,
  "POST /api/auth/accept-invite/join": IGNORES,
  "POST /api/auth/change-password": IGNORES,
  "POST /api/auth/code/confirm": IGNORES,
  "POST /api/auth/code/confirm/verify": IGNORES,
  "POST /api/auth/mfa/admin-reset": IGNORES,
  "POST /api/auth/mfa/setup-session": IGNORES,
  "POST /api/auth/mfa/sudo-start": IGNORES,
  "POST /api/auth/mfa/sudo-verify": IGNORES,
  "POST /api/auth/passkeys/confirm/options": IGNORES,
  "POST /api/auth/passkeys/confirm/verify": IGNORES,
  "POST /api/auth/passkeys/registration/options": IGNORES,
  "POST /api/auth/passkeys/registration/verify": IGNORES,
  "POST /api/auth/pat": IGNORES,
  "POST /api/auth/sessions/end-all": IGNORES,
  "POST /api/auth/switch-organization": IGNORES,
  "POST /api/auth/switch-team": IGNORES,
  "POST /api/auth/terms/accept": IGNORES,

  // comments (7, ignores-header)
  "DELETE /api/comments/:id": IGNORES,
  "GET /api/comments": IGNORES,
  "PATCH /api/comments/:id": IGNORES,
  "POST /api/comments": IGNORES,
  "POST /api/comments/:id/reactions": IGNORES,
  "POST /api/comments/:id/resolve": IGNORES,
  "POST /api/comments/:id/unresolve": IGNORES,

  // embeddings (1, header)
  "POST /api/embeddings/index/memories": HEADER,

  // embeddings (3, ignores-header)
  "POST /api/embeddings/generate": IGNORES,
  "POST /api/embeddings/generate/batch": IGNORES,
  "POST /api/embeddings/search": IGNORES,

  // epics (6, ignores-header)
  "GET /api/epics": IGNORES,
  "GET /api/epics/:id": IGNORES,
  "PATCH /api/epics/:id": IGNORES,
  "POST /api/epics": IGNORES,
  "POST /api/epics/:id/cancel": IGNORES,
  "POST /api/epics/:id/reopen": IGNORES,

  // events (1, header)
  "GET /api/events/stream": HEADER,

  // events (1, ignores-header)
  "GET /api/events/poll": IGNORES,

  // hook-credentials (2, ignores-header)
  "DELETE /api/hook-credentials/:id": IGNORES,
  "GET /api/hook-credentials": IGNORES,

  // hook-pairings (1, ignores-header)
  "POST /api/hook-pairings": IGNORES,

  // kb (33, ignores-header)
  "DELETE /api/kb/attachments/:attachment": IGNORES,
  "DELETE /api/kb/pages/:page": IGNORES,
  "GET /api/kb/attachments/:attachment/url": IGNORES,
  "GET /api/kb/pages/:page": IGNORES,
  "GET /api/kb/pages/:page/backlinks": IGNORES,
  "GET /api/kb/pages/:page/diff": IGNORES,
  "GET /api/kb/pages/:page/outline": IGNORES,
  "GET /api/kb/pages/:page/section": IGNORES,
  "GET /api/kb/pages/:page/versions": IGNORES,
  "GET /api/kb/pages/:page/versions/:version": IGNORES,
  "GET /api/kb/pages/resolve": IGNORES,
  "GET /api/kb/search": IGNORES,
  "GET /api/kb/spaces": IGNORES,
  "GET /api/kb/spaces/:space/activity": IGNORES,
  "GET /api/kb/spaces/:space/trash": IGNORES,
  "GET /api/kb/spaces/:space/tree": IGNORES,
  "GET /api/kb/specs/:spec/pages": IGNORES,
  "GET /api/kb/usage": IGNORES,
  "POST /api/kb/attachments/:attachment/complete": IGNORES,
  "POST /api/kb/pages": IGNORES,
  "POST /api/kb/pages/:page/attachments/sign": IGNORES,
  "POST /api/kb/pages/:page/attachments/upload-url": IGNORES,
  "POST /api/kb/pages/:page/copy": IGNORES,
  "POST /api/kb/pages/:page/move": IGNORES,
  "POST /api/kb/pages/:page/presence": IGNORES,
  "POST /api/kb/pages/:page/purge": IGNORES,
  "POST /api/kb/pages/:page/redact": IGNORES,
  "POST /api/kb/pages/:page/restore": IGNORES,
  "POST /api/kb/pages/:page/session/close": IGNORES,
  "POST /api/kb/pages/:page/versions/:version/restore": IGNORES,
  "POST /api/kb/personal/capture": IGNORES,
  "PUT /api/kb/pages/:page": IGNORES,
  "PUT /api/kb/pages/:page/section": IGNORES,

  // kb (2, ignores-header)
  "GET /api/kb/settings/embeddings": IGNORES,
  "PUT /api/kb/settings/embeddings": IGNORES,

  // live (ignores-header)
  "GET /api/live": IGNORES,
  "GET /api/live/runs/:id/events": IGNORES,
  "POST /api/live/requests": IGNORES,
  "POST /api/live/requests/:id/ack": IGNORES,
  "POST /api/live/requests/:id/cancel": IGNORES,
  "POST /api/live/requests/:id/decision": IGNORES,
  "GET /api/live/runs/:id/requests": IGNORES,
  "GET /api/live/push/vapid-key": IGNORES,
  "POST /api/live/push/subscriptions": IGNORES,
  "DELETE /api/live/push/subscriptions": IGNORES,
  "GET /api/live/requests/:id/wait": IGNORES,

  // members (1, ignores-header)
  "GET /api/members": IGNORES,

  // memories (20, header)
  "DELETE /api/memories/:id": HEADER,
  "DELETE /api/memories/:id/skill-links/:skillId": HEADER,
  "GET /api/memories": HEADER,
  "GET /api/memories/:id": HEADER,
  "GET /api/memories/:id/graph": HEADER,
  "GET /api/memories/:id/relations": HEADER,
  "GET /api/memories/:id/skill-links": HEADER,
  "GET /api/memories/graph": HEADER,
  "GET /api/memories/preferences": HEADER,
  "GET /api/memories/relocation-candidates": HEADER,
  "GET /api/memories/stats": HEADER,
  "GET /api/memories/tags": HEADER,
  "PATCH /api/memories/:id": HEADER,
  "PATCH /api/memories/:id/skill-links/:skillId": HEADER,
  "POST /api/memories/:id/access": HEADER,
  "POST /api/memories/:id/skill-links": HEADER,
  "POST /api/memories/relocation-candidates/apply": HEADER,
  "POST /api/memories/relocation-candidates/dismiss": HEADER,
  "POST /api/memories/save": HEADER,
  "POST /api/memories/search": HEADER,

  // organization (6, ignores-header)
  "GET /api/organization/settings": IGNORES,
  "GET /api/organization/tenant": IGNORES,
  "GET /api/organization/usage": IGNORES,
  "PATCH /api/organization/mfa": IGNORES,
  "PATCH /api/organization/settings": IGNORES,
  "PATCH /api/organization/tenant": IGNORES,

  // project-apps (1, ignores-header)
  "POST /api/project-apps/resolve": IGNORES,

  // projects (13, ignores-header)
  "GET /api/projects": IGNORES,
  "GET /api/projects/:id": IGNORES,
  "GET /api/projects/:id/apps": IGNORES,
  "GET /api/projects/:id/overview": IGNORES,
  "GET /api/projects/:id/task-graph": IGNORES,
  "PATCH /api/projects/:id": IGNORES,
  "PATCH /api/projects/:id/apps/:appId": IGNORES,
  "POST /api/projects": IGNORES,
  "POST /api/projects/:id/apps": IGNORES,
  "POST /api/projects/:id/apps/:appId/archive": IGNORES,
  "POST /api/projects/:id/apps/:appId/unarchive": IGNORES,
  "POST /api/projects/:id/archive": IGNORES,
  "POST /api/projects/:id/unarchive": IGNORES,

  // skills (61, header)
  "DELETE /api/skills/:id": HEADER,
  "DELETE /api/skills/:id/correlations/:targetId": HEADER,
  "DELETE /api/skills/:id/maintainers/:userId": HEADER,
  "GET /api/skills": HEADER,
  "GET /api/skills/:id": HEADER,
  "GET /api/skills/:id/correlations": HEADER,
  "GET /api/skills/:id/distributions/:distributionId": HEADER,
  "GET /api/skills/:id/export/:format": HEADER,
  "GET /api/skills/:id/lifecycle": HEADER,
  "GET /api/skills/:id/maintainers": HEADER,
  "GET /api/skills/:id/maintainers/audit": HEADER,
  "GET /api/skills/:id/memory-links": HEADER,
  "GET /api/skills/:id/rating": HEADER,
  "GET /api/skills/:id/releases": HEADER,
  "GET /api/skills/:id/releases/:releaseId": HEADER,
  "GET /api/skills/:id/releases/:releaseId/artifact": HEADER,
  "GET /api/skills/:id/revisions": HEADER,
  "GET /api/skills/:id/submissions/:submissionId": HEADER,
  "GET /api/skills/:id/submissions/:submissionId/decision": HEADER,
  "GET /api/skills/correlations/batch": HEADER,
  "GET /api/skills/export/merged": HEADER,
  "GET /api/skills/marketplace/list": HEADER,
  "GET /api/skills/marketplace/search": HEADER,
  "GET /api/skills/marketplace/top": HEADER,
  "GET /api/skills/resolve/:slug": HEADER,
  "PATCH /api/skills/:id": HEADER,
  "PATCH /api/skills/:id/correlations/:targetId": HEADER,
  "POST /api/skills": HEADER,
  "POST /api/skills/:id/archive": HEADER,
  "POST /api/skills/:id/correlations": HEADER,
  "POST /api/skills/:id/distributions/:distributionId/complete": HEADER,
  "POST /api/skills/:id/distributions/:distributionId/execution-context": HEADER,
  "POST /api/skills/:id/distributions/:distributionId/fail": HEADER,
  "POST /api/skills/:id/distributions/:distributionId/preflight": HEADER,
  "POST /api/skills/:id/distributions/export": HEADER,
  "POST /api/skills/:id/distributions/remove": HEADER,
  "POST /api/skills/:id/distributions/request": HEADER,
  "POST /api/skills/:id/distributions/results": HEADER,
  "POST /api/skills/:id/distributions/rollback": HEADER,
  "POST /api/skills/:id/distributions/update": HEADER,
  "POST /api/skills/:id/fork": HEADER,
  "POST /api/skills/:id/maintainers": HEADER,
  "POST /api/skills/:id/rate": HEADER,
  "POST /api/skills/:id/releases/:releaseId/artifact/compatibility": HEADER,
  "POST /api/skills/:id/releases/:releaseId/compatibility": HEADER,
  "POST /api/skills/:id/revisions": HEADER,
  "POST /api/skills/:id/revisions/:revisionId/deprecate": HEADER,
  "POST /api/skills/:id/revisions/:revisionId/reopen": HEADER,
  "POST /api/skills/:id/revisions/:revisionId/restore": HEADER,
  "POST /api/skills/:id/revisions/:revisionId/review": HEADER,
  "POST /api/skills/:id/revisions/:revisionId/revoke": HEADER,
  "POST /api/skills/:id/revisions/:revisionId/submit": HEADER,
  "POST /api/skills/:id/revisions/publish": HEADER,
  "POST /api/skills/:id/revoke": HEADER,
  "POST /api/skills/:id/submissions": HEADER,
  "POST /api/skills/:id/trash": HEADER,
  "POST /api/skills/import": HEADER,
  "POST /api/skills/import/file": HEADER,
  "POST /api/skills/import/list": HEADER,
  "POST /api/skills/submissions/:submissionId/decision": HEADER,
  "POST /api/skills/validate": HEADER,

  // specs (25, ignores-header)
  "DELETE /api/specs/:id/dependencies/:dependsOnSpecId": IGNORES,
  "DELETE /api/specs/:id/reviewers/:userId": IGNORES,
  "GET /api/specs": IGNORES,
  "GET /api/specs/:id": IGNORES,
  "GET /api/specs/:id/anchors": IGNORES,
  "GET /api/specs/:id/context": IGNORES,
  "GET /api/specs/:id/coverage": IGNORES,
  "GET /api/specs/:id/dependencies": IGNORES,
  "GET /api/specs/:id/reviewers": IGNORES,
  "GET /api/specs/:id/versions": IGNORES,
  "GET /api/specs/:id/versions/:from/diff/:to": IGNORES,
  "GET /api/specs/:id/versions/:version": IGNORES,
  "PATCH /api/specs/:id": IGNORES,
  "POST /api/specs": IGNORES,
  "POST /api/specs/:id/approve": IGNORES,
  "POST /api/specs/:id/back-to-draft": IGNORES,
  "POST /api/specs/:id/cancel": IGNORES,
  "POST /api/specs/:id/dependencies": IGNORES,
  "POST /api/specs/:id/remove-approval": IGNORES,
  "POST /api/specs/:id/reopen": IGNORES,
  "POST /api/specs/:id/reviewers": IGNORES,
  "POST /api/specs/:id/submit": IGNORES,
  "POST /api/specs/:id/tasks/bulk": IGNORES,
  "POST /api/specs/:id/versions/:version/revert": IGNORES,
  "POST /api/specs/validate": IGNORES,

  // storage (6, ignores-header)
  "DELETE /api/storage/attachments/:id": IGNORES,
  "GET /api/storage/:id": IGNORES,
  "GET /api/storage/attachments": IGNORES,
  "POST /api/storage/attachments": IGNORES,
  "POST /api/storage/sign": IGNORES,
  "POST /api/storage/signed-upload-url": IGNORES,

  // tasks (16, ignores-header)
  "DELETE /api/tasks/:id/dependencies/:dependsOnTaskId": IGNORES,
  "GET /api/tasks": IGNORES,
  "GET /api/tasks/:id": IGNORES,
  "GET /api/tasks/:id/dependencies": IGNORES,
  "GET /api/tasks/next": IGNORES,
  "PATCH /api/tasks/:id": IGNORES,
  "POST /api/tasks": IGNORES,
  "POST /api/tasks/:id/cancel": IGNORES,
  "POST /api/tasks/:id/complete": IGNORES,
  "POST /api/tasks/:id/dependencies": IGNORES,
  "POST /api/tasks/:id/reopen": IGNORES,
  "POST /api/tasks/:id/request-changes": IGNORES,
  "POST /api/tasks/:id/start": IGNORES,
  "POST /api/tasks/:id/stop": IGNORES,
  "POST /api/tasks/:id/submit": IGNORES,
  "POST /api/tasks/bulk-update": IGNORES,

  // teams (10, ignores-header)
  "DELETE /api/teams/:id": IGNORES,
  "DELETE /api/teams/:teamId/members/:userId": IGNORES,
  "GET /api/teams": IGNORES,
  "GET /api/teams/:id": IGNORES,
  "GET /api/teams/:teamId/members": IGNORES,
  "GET /api/teams/summary": IGNORES,
  "PATCH /api/teams/:id": IGNORES,
  "PATCH /api/teams/:teamId/members/:userId": IGNORES,
  "POST /api/teams": IGNORES,
  "POST /api/teams/:teamId/members": IGNORES,

  // todo-items (20, ignores-header)
  "DELETE /api/todo-items/:id": IGNORES,
  "DELETE /api/todo-items/:id/checklist/:itemId": IGNORES,
  "GET /api/todo-items": IGNORES,
  "GET /api/todo-items/:id": IGNORES,
  "GET /api/todo-items/categories": IGNORES,
  "GET /api/todo-items/overdue": IGNORES,
  "GET /api/todo-items/search": IGNORES,
  "GET /api/todo-items/stats": IGNORES,
  "GET /api/todo-items/tags": IGNORES,
  "GET /api/todo-items/upcoming": IGNORES,
  "GET /api/todo-items/views": IGNORES,
  "GET /api/todo-items/views/:bucket": IGNORES,
  "PATCH /api/todo-items/:id": IGNORES,
  "PATCH /api/todo-items/:id/checklist/:itemId": IGNORES,
  "PATCH /api/todo-items/:id/priority": IGNORES,
  "PATCH /api/todo-items/:id/status": IGNORES,
  "POST /api/todo-items": IGNORES,
  "POST /api/todo-items/:id/checklist": IGNORES,
  "POST /api/todo-items/:id/checklist/:itemId/move": IGNORES,
  "POST /api/todo-items/:id/move": IGNORES,

  // user-llm-providers (5, ignores-header)
  "DELETE /api/user-llm-providers/:id": IGNORES,
  "GET /api/user-llm-providers": IGNORES,
  "GET /api/user-llm-providers/:id": IGNORES,
  "PATCH /api/user-llm-providers/:id": IGNORES,
  "POST /api/user-llm-providers": IGNORES,

  // user-settings (4, ignores-header)
  "GET /api/user-settings": IGNORES,
  "GET /api/user-settings/default-team": IGNORES,
  "PATCH /api/user-settings": IGNORES,
  "PUT /api/user-settings/default-team": IGNORES,

  // users (9, ignores-header)
  "DELETE /api/users/:id": IGNORES,
  "GET /api/users": IGNORES,
  "GET /api/users/:id": IGNORES,
  "GET /api/users/access-groups/available": IGNORES,
  "PATCH /api/users/:id": IGNORES,
  "PATCH /api/users/:id/access-group": IGNORES,
  "PATCH /api/users/:id/status": IGNORES,
  "POST /api/users": IGNORES,
  "POST /api/users/:id/resend-invite": IGNORES,
});

/** Routes whose team input is the ?teamId query parameter: EventSource cannot send headers. */
export const TEAM_HEADER_QUERY_ROUTES: ReadonlySet<string> = new Set(["GET /api/events/stream"]);

/** The class of a route, or undefined when the table has no row (HEAD is GET, a trailing slash is ignored). */
export function teamHeaderClassFor(method: string, path: string): TeamHeaderClass | undefined {
  const key = routeKeyFor(method, path);
  return Object.hasOwn(TEAM_HEADER_ROUTE_CLASSES, key) ? TEAM_HEADER_ROUTE_CLASSES[key] : undefined;
}
