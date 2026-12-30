import type { RegisteredMcpRoute } from "../permissions/mcp-delegation-routes.js";

/**
 * The hook route allowlist (ALY-193 BR-04, D-05): `METHOD /api/<path>` keys from registeredRouteFor(), each
 * mapped to the credential scope it needs. A hook credential is accepted on these handlers only, with the
 * registered method only (HEAD is never registered). `agent_runs:write` allowlists exactly the agent runs
 * ingest (ALY-201 D-02), nothing else. Pinned by the hook credential route census.
 */
export const HOOK_CREDENTIAL_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  "GET /api/memories/preferences": "memories:preferences:read",
  "POST /api/agent-runs/events": "agent_runs:write",
  // ALY-268.3: the plugin opens a Live question/permission request (hash and gated texts only, BR-01).
  "POST /api/live/requests": "agent_runs:write",
  "POST /api/live/requests/:id/ack": "agent_runs:write",
  "POST /api/live/requests/:id/cancel": "agent_runs:write",
  "GET /api/live/requests/:id/wait": "agent_runs:write",
});

/** The scope the registered route needs for a request with `method`, or undefined when it is not allowlisted. */
export function hookRouteScope(route: RegisteredMcpRoute | null, method: string | undefined): string | undefined {
  if (!route || method !== route.method) return undefined;
  const key = `${route.method} ${route.route}`;
  return Object.prototype.hasOwnProperty.call(HOOK_CREDENTIAL_ROUTES, key) ? HOOK_CREDENTIAL_ROUTES[key] : undefined;
}
