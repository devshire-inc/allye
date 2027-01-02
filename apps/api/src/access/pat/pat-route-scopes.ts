/**
 * ALY-213.3 (BR-02, BR-03, BR-05, D-02, D-04): the PAT route -> scope table. One explicit entry per AuthGuard route,
 * keyed `METHOD /api/path` exactly like src/test/fixtures/route-inventory.json (HEAD is normalized to GET by
 * routeKeyFor). The census (src/test/unit/architecture/pat-route-scopes.census.spec.ts) fails for a route without an
 * entry and an entry without a route; at runtime a route without an entry denies PATs (resolvePatRule -> undefined).
 *
 * Classes:
 * - scope: the PAT needs this canonical scope (write:x covers read:x via scopeCovers). Safe methods carry read:<resource>,
 *   mutations write:<resource>; read-only POSTs (search, validate, compatibility, export) carry read: (BR-02).
 * - deny: never reachable with a PAT (D-02: administration and credential surfaces, aggregate feeds).
 * - any-pat: every valid PAT, whatever its scopes (GET /auth/profile, GET /skills/export/merged).
 *
 * Resource mapping: memories = memories + embeddings; projects = projects, epics, specs, tasks, comments, project-apps;
 * kb; skills; todos = todo-items; api-catalog; teams = teams and team members. GET /members is deny: it is a tenant-wide
 * directory of names and emails, a side door to the denied /users. KB tenant embedding settings are deny (tenant-admin,
 * destructive). Judgment calls are flagged "REVIEW" next to their entry.
 *
 * agent-runs POST /events is deny: it accepts a paired-device hook credential only (HookOnlyGuard), there is no
 * agent_runs write scope in the vocabulary, and a PAT must not be able to report runs. GET /api/live is the only
 * read:agent_runs route (AC-04).
 */

export type PatRouteRule = { class: "scope"; scope: string } | { class: "deny" } | { class: "any-pat" };

const DENY: PatRouteRule = { class: "deny" };
const ANY_PAT: PatRouteRule = { class: "any-pat" };
const scope = (value: string): PatRouteRule => ({ class: "scope", scope: value });

export const PAT_ROUTE_RULES: Readonly<Record<string, PatRouteRule>> = Object.freeze({

  // any-pat (2)
  "GET /api/auth/profile": ANY_PAT,
  "GET /api/skills/export/merged": ANY_PAT,

  // api-catalog (21)
  "DELETE /api/api-catalog/:id": scope("write:api-catalog"),
  "DELETE /api/api-catalog/environments/:envId": scope("write:api-catalog"),
  "GET /api/api-catalog": scope("read:api-catalog"),
  "GET /api/api-catalog/:id": scope("read:api-catalog"),
  "GET /api/api-catalog/:id/environments": scope("read:api-catalog"),
  "GET /api/api-catalog/:id/openapi": scope("read:api-catalog"),
  "GET /api/api-catalog/:id/versions": scope("read:api-catalog"),
  "GET /api/api-catalog/search/apis": scope("read:api-catalog"),
  "GET /api/api-catalog/search/endpoints": scope("read:api-catalog"),
  "GET /api/api-catalog/semantic/apis": scope("read:api-catalog"),
  "GET /api/api-catalog/semantic/endpoints": scope("read:api-catalog"),
  "PATCH /api/api-catalog/:id": scope("write:api-catalog"),
  "PATCH /api/api-catalog/:id/endpoints/:method/{*path}": scope("write:api-catalog"),
  "PATCH /api/api-catalog/:id/environments/reorder": scope("write:api-catalog"),
  "PATCH /api/api-catalog/:id/restore": scope("write:api-catalog"),
  "PATCH /api/api-catalog/:id/versions/:versionId/activate": scope("write:api-catalog"),
  "PATCH /api/api-catalog/environments/:envId": scope("write:api-catalog"),
  "POST /api/api-catalog/:id/environments": scope("write:api-catalog"),
  "POST /api/api-catalog/:id/versions": scope("write:api-catalog"),
  "POST /api/api-catalog/import/file": scope("write:api-catalog"),
  "POST /api/api-catalog/import/url": scope("write:api-catalog"),

  // deny (84)
  "GET /api/members": DENY, // REVIEW: tenant-wide directory of names/emails, side door to /users
  "GET /api/kb/settings/embeddings": DENY, // REVIEW: tenant-admin setting
  "PUT /api/kb/settings/embeddings": DENY, // REVIEW: tenant-admin, destructive (nulls vectors)
  "DELETE /api/access-groups/:id": DENY,
  "DELETE /api/account": DENY, // ALY-245: account deletion needs a fresh interactive re-authentication
  "POST /api/account/export": DENY, // ALY-245: personal data export needs a fresh interactive re-authentication
  // ALY-380: billing takes a signed-in web session only; BillingSessionGuard refuses also what this table lets pass in log mode
  "GET /api/billing": DENY,
  "POST /api/billing/change": DENY,
  "POST /api/billing/change/preview": DENY,
  "POST /api/billing/checkout": DENY,
  "POST /api/billing/free": DENY,
  "POST /api/billing/portal": DENY,
  "POST /api/billing/refresh": DENY,
  "DELETE /api/auth/mfa/factor": DENY,
  "DELETE /api/auth/passkeys/:id": DENY,
  "DELETE /api/auth/pat/:id": DENY,
  "DELETE /api/hook-credentials/:id": DENY,
  "DELETE /api/storage/attachments/:id": DENY,
  "DELETE /api/user-llm-providers/:id": DENY,
  "DELETE /api/users/:id": DENY,
  "GET /api/access-groups": DENY,
  "GET /api/access-groups/:id": DENY,
  "GET /api/access-groups/:id/permissions": DENY,
  "GET /api/access-groups/:id/users": DENY,
  "GET /api/access-groups/available/modules": DENY,
  "GET /api/activity-events": DENY,
  "GET /api/activity-events/recent": DENY,
  "GET /api/audit/config": DENY,
  "GET /api/audit/logs": DENY,
  "GET /api/audit/skills": DENY,
  "GET /api/audit/stats": DENY,
  "GET /api/auth/mfa/status": DENY,
  "GET /api/auth/passkeys": DENY,
  "GET /api/auth/pat": DENY,
  "GET /api/events/poll": DENY,
  "GET /api/events/stream": DENY,
  "GET /api/hook-credentials": DENY,
  "GET /api/organization/settings": DENY,
  "GET /api/organization/tenant": DENY,
  "GET /api/organization/usage": DENY,
  "GET /api/storage/:id": DENY,
  "GET /api/storage/attachments": DENY,
  "GET /api/user-llm-providers": DENY,
  "GET /api/user-llm-providers/:id": DENY,
  "GET /api/user-settings": DENY,
  "GET /api/user-settings/default-team": DENY,
  "GET /api/users": DENY,
  "GET /api/users/:id": DENY,
  "GET /api/users/access-groups/available": DENY,
  "PATCH /api/access-groups/:id": DENY,
  "PATCH /api/access-groups/:id/permissions/:permissionId": DENY,
  "PATCH /api/access-groups/:id/users/:userId": DENY,
  "PATCH /api/auth/language": DENY,
  "PATCH /api/auth/passkeys/:id": DENY,
  "PATCH /api/auth/profile": DENY,
  "PATCH /api/auth/tenant-settings": DENY,
  "PATCH /api/organization/mfa": DENY,
  "PATCH /api/organization/settings": DENY,
  "PATCH /api/organization/tenant": DENY,
  "PATCH /api/user-llm-providers/:id": DENY,
  "PATCH /api/user-settings": DENY,
  "PATCH /api/users/:id": DENY,
  "PATCH /api/users/:id/access-group": DENY,
  "PATCH /api/users/:id/status": DENY,
  "POST /api/access-groups": DENY,
  "POST /api/access-groups/:id/permissions": DENY,
  "POST /api/access-groups/:id/users": DENY,
  "POST /api/agent-runs/events": DENY, // REVIEW: hook credential only
  "POST /api/audit/cleanup": DENY,
  "POST /api/auth/accept-invite/join": DENY,
  "POST /api/auth/change-password": DENY,
  "POST /api/auth/code/confirm": DENY,
  "POST /api/auth/code/confirm/verify": DENY,
  "POST /api/auth/mfa/admin-reset": DENY,
  "POST /api/auth/mfa/setup-session": DENY,
  "POST /api/auth/mfa/sudo-start": DENY,
  "POST /api/auth/mfa/sudo-verify": DENY,
  "POST /api/auth/passkeys/confirm/options": DENY,
  "POST /api/auth/passkeys/confirm/verify": DENY,
  "POST /api/auth/passkeys/registration/options": DENY,
  "POST /api/auth/passkeys/registration/verify": DENY,
  "POST /api/auth/pat": DENY,
  "POST /api/auth/sessions/end-all": DENY,
  "POST /api/auth/switch-organization": DENY,
  "POST /api/auth/switch-team": DENY,
  "POST /api/auth/terms/accept": DENY,
  "POST /api/hook-pairings": DENY,
  "POST /api/storage/attachments": DENY,
  "POST /api/storage/sign": DENY,
  "POST /api/storage/signed-upload-url": DENY,
  "POST /api/user-llm-providers": DENY,
  "POST /api/users": DENY,
  "POST /api/users/:id/resend-invite": DENY,
  "PUT /api/audit/config": DENY,
  "PUT /api/user-settings/default-team": DENY,

  // kb (33)
  "DELETE /api/kb/attachments/:attachment": scope("write:kb"),
  "DELETE /api/kb/pages/:page": scope("write:kb"),
  "GET /api/kb/attachments/:attachment/url": scope("read:kb"),
  "GET /api/kb/pages/:page": scope("read:kb"),
  "GET /api/kb/pages/:page/backlinks": scope("read:kb"),
  "GET /api/kb/pages/:page/diff": scope("read:kb"),
  "GET /api/kb/pages/:page/outline": scope("read:kb"),
  "GET /api/kb/pages/:page/section": scope("read:kb"),
  "GET /api/kb/pages/:page/versions": scope("read:kb"),
  "GET /api/kb/pages/:page/versions/:version": scope("read:kb"),
  "GET /api/kb/pages/resolve": scope("read:kb"),
  "GET /api/kb/search": scope("read:kb"),
  "GET /api/kb/spaces": scope("read:kb"),
  "GET /api/kb/spaces/:space/activity": scope("read:kb"),
  "GET /api/kb/spaces/:space/trash": scope("read:kb"),
  "GET /api/kb/spaces/:space/tree": scope("read:kb"),
  "GET /api/kb/specs/:spec/pages": scope("read:kb"),
  "GET /api/kb/usage": scope("read:kb"),
  "POST /api/kb/attachments/:attachment/complete": scope("write:kb"),
  "POST /api/kb/pages": scope("write:kb"),
  "POST /api/kb/pages/:page/attachments/sign": scope("write:kb"),
  "POST /api/kb/pages/:page/attachments/upload-url": scope("write:kb"),
  "POST /api/kb/pages/:page/copy": scope("write:kb"),
  "POST /api/kb/pages/:page/move": scope("write:kb"),
  "POST /api/kb/pages/:page/presence": scope("write:kb"),
  "POST /api/kb/pages/:page/purge": scope("write:kb"),
  "POST /api/kb/pages/:page/redact": scope("write:kb"),
  "POST /api/kb/pages/:page/restore": scope("write:kb"),
  "POST /api/kb/pages/:page/session/close": scope("write:kb"),
  "POST /api/kb/pages/:page/versions/:version/restore": scope("write:kb"),
  "POST /api/kb/personal/capture": scope("write:kb"),
  "PUT /api/kb/pages/:page": scope("write:kb"),
  "PUT /api/kb/pages/:page/section": scope("write:kb"),

  // live (2)
  "GET /api/live": scope("read:agent_runs"),
  // ALY-257 D-08, AC-16: the events page may carry crew-step texts, which a PAT never gets; owner and interactive
  // session only. Deny (not a scope) so no token, whatever its scopes, reaches the handler.
  "GET /api/live/runs/:id/events": DENY,
  "POST /api/live/requests": DENY, // REVIEW: hook credential only (ALY-268.3), a PAT never opens a request
  "POST /api/live/requests/:id/ack": DENY, // REVIEW: hook credential only (ALY-268.4)
  "POST /api/live/requests/:id/cancel": DENY, // REVIEW: hook credential only (ALY-268.4)
  "POST /api/live/requests/:id/decision": DENY, // REVIEW: interactive session only (ALY-268.6), a PAT never answers
  "GET /api/live/runs/:id/requests": DENY, // REVIEW: interactive session only (ALY-268.8), a PAT never reads requests or their nonce
  "GET /api/live/push/vapid-key": DENY, // REVIEW: interactive owner session only (ALY-268.9), a PAT never registers a push endpoint
  "POST /api/live/push/subscriptions": DENY, // REVIEW: interactive owner session only (ALY-268.9)
  "DELETE /api/live/push/subscriptions": DENY, // REVIEW: interactive owner session only (ALY-268.9)
  "GET /api/live/requests/:id/wait": DENY, // REVIEW: hook credential only (ALY-268.5)

  // memories (24)
  "DELETE /api/memories/:id": scope("write:memories"),
  "DELETE /api/memories/:id/skill-links/:skillId": scope("write:memories"),
  "GET /api/memories": scope("read:memories"),
  "GET /api/memories/:id": scope("read:memories"),
  "GET /api/memories/:id/graph": scope("read:memories"),
  "GET /api/memories/:id/relations": scope("read:memories"),
  "GET /api/memories/:id/skill-links": scope("read:memories"),
  "GET /api/memories/graph": scope("read:memories"),
  "GET /api/memories/preferences": scope("read:memories"),
  "GET /api/memories/relocation-candidates": scope("read:memories"),
  "GET /api/memories/stats": scope("read:memories"),
  "GET /api/memories/tags": scope("read:memories"),
  "PATCH /api/memories/:id": scope("write:memories"),
  "PATCH /api/memories/:id/skill-links/:skillId": scope("write:memories"),
  "POST /api/embeddings/generate": scope("write:memories"),
  "POST /api/embeddings/generate/batch": scope("write:memories"),
  "POST /api/embeddings/index/memories": scope("write:memories"), // REVIEW: bulk indexing, write
  "POST /api/embeddings/search": scope("read:memories"),
  "POST /api/memories/:id/access": scope("write:memories"),
  "POST /api/memories/:id/skill-links": scope("write:memories"),
  "POST /api/memories/relocation-candidates/apply": scope("write:memories"),
  "POST /api/memories/relocation-candidates/dismiss": scope("write:memories"),
  "POST /api/memories/save": scope("write:memories"),
  "POST /api/memories/search": scope("read:memories"),

  // projects (68)
  "DELETE /api/comments/:id": scope("write:projects"),
  "DELETE /api/specs/:id/dependencies/:dependsOnSpecId": scope("write:projects"),
  "DELETE /api/specs/:id/reviewers/:userId": scope("write:projects"),
  "DELETE /api/tasks/:id/dependencies/:dependsOnTaskId": scope("write:projects"),
  "GET /api/comments": scope("read:projects"),
  "GET /api/epics": scope("read:projects"),
  "GET /api/epics/:id": scope("read:projects"),
  "GET /api/projects": scope("read:projects"),
  "GET /api/projects/:id": scope("read:projects"),
  "GET /api/projects/:id/apps": scope("read:projects"),
  "GET /api/projects/:id/overview": scope("read:projects"),
  "GET /api/projects/:id/task-graph": scope("read:projects"),
  "GET /api/specs": scope("read:projects"),
  "GET /api/specs/:id": scope("read:projects"),
  "GET /api/specs/:id/anchors": scope("read:projects"),
  "GET /api/specs/:id/context": scope("read:projects"),
  "GET /api/specs/:id/coverage": scope("read:projects"),
  "GET /api/specs/:id/dependencies": scope("read:projects"),
  "GET /api/specs/:id/reviewers": scope("read:projects"),
  "GET /api/specs/:id/versions": scope("read:projects"),
  "GET /api/specs/:id/versions/:from/diff/:to": scope("read:projects"),
  "GET /api/specs/:id/versions/:version": scope("read:projects"),
  "GET /api/tasks": scope("read:projects"),
  "GET /api/tasks/:id": scope("read:projects"),
  "GET /api/tasks/:id/dependencies": scope("read:projects"),
  "GET /api/tasks/next": scope("read:projects"),
  "PATCH /api/comments/:id": scope("write:projects"),
  "PATCH /api/epics/:id": scope("write:projects"),
  "PATCH /api/projects/:id": scope("write:projects"),
  "PATCH /api/projects/:id/apps/:appId": scope("write:projects"),
  "PATCH /api/specs/:id": scope("write:projects"),
  "PATCH /api/tasks/:id": scope("write:projects"),
  "POST /api/comments": scope("write:projects"),
  "POST /api/comments/:id/reactions": scope("write:projects"),
  "POST /api/comments/:id/resolve": scope("write:projects"),
  "POST /api/comments/:id/unresolve": scope("write:projects"),
  "POST /api/epics": scope("write:projects"),
  "POST /api/epics/:id/cancel": scope("write:projects"),
  "POST /api/epics/:id/reopen": scope("write:projects"),
  "POST /api/project-apps/resolve": scope("read:projects"),
  "POST /api/projects": scope("write:projects"),
  "POST /api/projects/:id/apps": scope("write:projects"),
  "POST /api/projects/:id/apps/:appId/archive": scope("write:projects"),
  "POST /api/projects/:id/apps/:appId/unarchive": scope("write:projects"),
  "POST /api/projects/:id/archive": scope("write:projects"),
  "POST /api/projects/:id/unarchive": scope("write:projects"),
  "POST /api/specs": scope("write:projects"),
  "POST /api/specs/:id/approve": scope("write:projects"),
  "POST /api/specs/:id/back-to-draft": scope("write:projects"),
  "POST /api/specs/:id/cancel": scope("write:projects"),
  "POST /api/specs/:id/dependencies": scope("write:projects"),
  "POST /api/specs/:id/remove-approval": scope("write:projects"),
  "POST /api/specs/:id/reopen": scope("write:projects"),
  "POST /api/specs/:id/reviewers": scope("write:projects"),
  "POST /api/specs/:id/submit": scope("write:projects"),
  "POST /api/specs/:id/tasks/bulk": scope("write:projects"),
  "POST /api/specs/:id/versions/:version/revert": scope("write:projects"),
  "POST /api/specs/validate": scope("read:projects"),
  "POST /api/tasks": scope("write:projects"),
  "POST /api/tasks/:id/cancel": scope("write:projects"),
  "POST /api/tasks/:id/complete": scope("write:projects"),
  "POST /api/tasks/:id/dependencies": scope("write:projects"),
  "POST /api/tasks/:id/reopen": scope("write:projects"),
  "POST /api/tasks/:id/request-changes": scope("write:projects"),
  "POST /api/tasks/:id/start": scope("write:projects"),
  "POST /api/tasks/:id/stop": scope("write:projects"),
  "POST /api/tasks/:id/submit": scope("write:projects"),
  "POST /api/tasks/bulk-update": scope("write:projects"),

  // skills (60)
  "DELETE /api/skills/:id": scope("write:skills"),
  "DELETE /api/skills/:id/correlations/:targetId": scope("write:skills"),
  "DELETE /api/skills/:id/maintainers/:userId": scope("write:skills"),
  "GET /api/skills": scope("read:skills"),
  "GET /api/skills/:id": scope("read:skills"),
  "GET /api/skills/:id/correlations": scope("read:skills"),
  "GET /api/skills/:id/distributions/:distributionId": scope("read:skills"),
  "GET /api/skills/:id/export/:format": scope("read:skills"),
  "GET /api/skills/:id/lifecycle": scope("read:skills"),
  "GET /api/skills/:id/maintainers": scope("read:skills"),
  "GET /api/skills/:id/maintainers/audit": scope("read:skills"),
  "GET /api/skills/:id/memory-links": scope("read:skills"),
  "GET /api/skills/:id/rating": scope("read:skills"),
  "GET /api/skills/:id/releases": scope("read:skills"),
  "GET /api/skills/:id/releases/:releaseId": scope("read:skills"),
  "GET /api/skills/:id/releases/:releaseId/artifact": scope("read:skills"),
  "GET /api/skills/:id/revisions": scope("read:skills"),
  "GET /api/skills/:id/submissions/:submissionId": scope("read:skills"),
  "GET /api/skills/:id/submissions/:submissionId/decision": scope("read:skills"),
  "GET /api/skills/correlations/batch": scope("read:skills"),
  "GET /api/skills/marketplace/list": scope("read:skills"),
  "GET /api/skills/marketplace/search": scope("read:skills"),
  "GET /api/skills/marketplace/top": scope("read:skills"),
  "GET /api/skills/resolve/:slug": scope("read:skills"),
  "PATCH /api/skills/:id": scope("write:skills"),
  "PATCH /api/skills/:id/correlations/:targetId": scope("write:skills"),
  "POST /api/skills": scope("write:skills"),
  "POST /api/skills/:id/archive": scope("write:skills"),
  "POST /api/skills/:id/correlations": scope("write:skills"),
  "POST /api/skills/:id/distributions/:distributionId/complete": scope("write:skills"),
  "POST /api/skills/:id/distributions/:distributionId/execution-context": scope("write:skills"),
  "POST /api/skills/:id/distributions/:distributionId/fail": scope("write:skills"),
  "POST /api/skills/:id/distributions/:distributionId/preflight": scope("write:skills"),
  "POST /api/skills/:id/distributions/export": scope("write:skills"), // creates a skillDistribution ledger row
  "POST /api/skills/:id/distributions/remove": scope("write:skills"),
  "POST /api/skills/:id/distributions/request": scope("write:skills"),
  "POST /api/skills/:id/distributions/results": scope("write:skills"),
  "POST /api/skills/:id/distributions/rollback": scope("write:skills"),
  "POST /api/skills/:id/distributions/update": scope("write:skills"),
  "POST /api/skills/:id/fork": scope("write:skills"),
  "POST /api/skills/:id/maintainers": scope("write:skills"),
  "POST /api/skills/:id/rate": scope("write:skills"),
  "POST /api/skills/:id/releases/:releaseId/artifact/compatibility": scope("read:skills"), // REVIEW: read by meaning (evaluates compatibility)
  "POST /api/skills/:id/releases/:releaseId/compatibility": scope("read:skills"), // REVIEW: read by meaning (evaluates compatibility)
  "POST /api/skills/:id/revisions": scope("write:skills"),
  "POST /api/skills/:id/revisions/:revisionId/deprecate": scope("write:skills"),
  "POST /api/skills/:id/revisions/:revisionId/reopen": scope("write:skills"),
  "POST /api/skills/:id/revisions/:revisionId/restore": scope("write:skills"),
  "POST /api/skills/:id/revisions/:revisionId/review": scope("write:skills"),
  "POST /api/skills/:id/revisions/:revisionId/revoke": scope("write:skills"),
  "POST /api/skills/:id/revisions/:revisionId/submit": scope("write:skills"),
  "POST /api/skills/:id/revisions/publish": scope("write:skills"),
  "POST /api/skills/:id/revoke": scope("write:skills"),
  "POST /api/skills/:id/submissions": scope("write:skills"),
  "POST /api/skills/:id/trash": scope("write:skills"),
  "POST /api/skills/import": scope("write:skills"),
  "POST /api/skills/import/file": scope("write:skills"),
  "POST /api/skills/import/list": scope("write:skills"),
  "POST /api/skills/submissions/:submissionId/decision": scope("write:skills"),
  "POST /api/skills/validate": scope("read:skills"),

  // teams (10)
  "DELETE /api/teams/:id": scope("write:teams"),
  "DELETE /api/teams/:teamId/members/:userId": scope("write:teams"),
  "GET /api/teams": scope("read:teams"),
  "GET /api/teams/:id": scope("read:teams"),
  "GET /api/teams/:teamId/members": scope("read:teams"),
  "GET /api/teams/summary": scope("read:teams"),
  "PATCH /api/teams/:id": scope("write:teams"),
  "PATCH /api/teams/:teamId/members/:userId": scope("write:teams"),
  "POST /api/teams": scope("write:teams"),
  "POST /api/teams/:teamId/members": scope("write:teams"),

  // todos (20)
  "DELETE /api/todo-items/:id": scope("write:todos"),
  "DELETE /api/todo-items/:id/checklist/:itemId": scope("write:todos"),
  "GET /api/todo-items": scope("read:todos"),
  "GET /api/todo-items/:id": scope("read:todos"),
  "GET /api/todo-items/categories": scope("read:todos"),
  "GET /api/todo-items/overdue": scope("read:todos"),
  "GET /api/todo-items/search": scope("read:todos"),
  "GET /api/todo-items/stats": scope("read:todos"),
  "GET /api/todo-items/tags": scope("read:todos"),
  "GET /api/todo-items/upcoming": scope("read:todos"),
  "GET /api/todo-items/views": scope("read:todos"),
  "GET /api/todo-items/views/:bucket": scope("read:todos"),
  "PATCH /api/todo-items/:id": scope("write:todos"),
  "PATCH /api/todo-items/:id/checklist/:itemId": scope("write:todos"),
  "PATCH /api/todo-items/:id/priority": scope("write:todos"),
  "PATCH /api/todo-items/:id/status": scope("write:todos"),
  "POST /api/todo-items": scope("write:todos"),
  "POST /api/todo-items/:id/checklist": scope("write:todos"),
  "POST /api/todo-items/:id/checklist/:itemId/move": scope("write:todos"),
  "POST /api/todo-items/:id/move": scope("write:todos"),
});

/** `METHOD /api/path` for the table; HEAD is GET, a trailing slash is ignored. The guard uses this same function. */
export function routeKeyFor(method: string, path: string): string {
  const upper = method.toUpperCase();
  const normalized = upper === "HEAD" ? "GET" : upper;
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  return `${normalized} ${trimmed}`;
}

/** The rule of a route, or undefined when the table has none (the caller denies the PAT, BR-05). */
export function resolvePatRule(method: string, path: string): PatRouteRule | undefined {
  const key = routeKeyFor(method, path);
  return Object.hasOwn(PAT_ROUTE_RULES, key) ? PAT_ROUTE_RULES[key] : undefined;
}

/** The full classification, sorted by key, for a human to read. */
export function classifyAll(): Array<{ key: string; rule: PatRouteRule }> {
  return Object.keys(PAT_ROUTE_RULES)
    .sort()
    .map((key) => ({ key, rule: { ...PAT_ROUTE_RULES[key] } }));
}
