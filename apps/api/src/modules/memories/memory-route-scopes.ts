import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import type { MemoryScope } from "../../access/permissions/memory-permissions.js";
import { INDEX_MEMORIES_LIMIT } from "../embeddings/infrastructure/embeddings.repository.js";
import { MEMORY_ROUTE_BASES } from "./team-header.guard.js";

/**
 * The route-to-scope table (ALY-36 AC-22, AC-34, BR-10, D-22): ONE typed table, keyed by
 * `<METHOD> <route as declared by Nest, with the /api prefix>`, naming the scope each memory route
 * and each embeddings index route requires. MemoryScopeGuard reads it per call; the reflection
 * test (memory-route-scopes.reflection.spec.ts) fails when a handler of the guarded controllers has
 * no entry, or when an entry has no handler (stale).
 *
 * Why a table and not a per-handler decorator: the table is the artifact named by the spec
 * ("declared route-to-scope table"), it lists routes of two controllers in one reviewable place,
 * and the reflection test can diff it against the real controllers' METHOD/PATH metadata in both
 * directions (a decorator can only detect a missing declaration, never a stale one).
 *
 * Scopes (see src/access/permissions/memory-permissions.ts): `read` = memories:select,
 * `write` = memories:update.
 *  - Reads are NOT scope-free. GET /memories/:id and POST /memories/search declare `read` even
 *    though they now cause a system write of access counts (ALY-36.20 coalescing queue): the count
 *    is a side effect of a legitimate read, accepted for a read-scoped caller.
 *  - POST /memories/:id/access is an explicit client write of an access count: `write`.
 *  - DELETE /memories/:id keeps @RequireSudo() plus `write`.
 *  - Relocation apply/dismiss and the five skill-link routes that mutate are `write`; the
 *    skill-link and relocation-candidates GETs are `read`.
 *  - `POST /embeddings/index/memories` is `write` (AC-34), with a per-call limit and, as actor,
 *    the authenticated caller's user id. (The legacy `/embeddings/index/documentation` route was
 *    removed with the documentation module, ALY-62.)
 *
 * Also scoped (read) although they live outside the memories controller, because they return
 * stored memory data: POST /embeddings/search (defaults to the memories table) and
 * GET /skills/:id/memory-links (ids and titles of visible memories). Both carry MemoryScopeGuard.
 *
 * POST /embeddings/generate and /generate/batch read no stored memory, but they spend the AI budget of the
 * organization: `write`.
 */

export const API_PREFIX = "/api";

/** Write scope used by POST /embeddings/index/memories (AC-34). */
export const INDEX_ROUTES_SCOPE: MemoryScope = "write";

export interface MemoryRouteScope {
  scope: MemoryScope;
  /** Per-call cap, only for the index routes. */
  limit?: number;
  /** Who the route acts as (index routes): the authenticated caller's user id or tenant id. */
  actor?: "userId" | "tenantId";
}

export const MEMORY_ROUTE_SCOPES: Readonly<Record<string, MemoryRouteScope>> = {
  "GET /api/memories": { scope: "read" },
  "POST /api/memories/save": { scope: "write" },
  "POST /api/memories/search": { scope: "read" },
  "GET /api/memories/stats": { scope: "read" },
  "GET /api/memories/tags": { scope: "read" },
  "GET /api/memories/graph": { scope: "read" },
  "GET /api/memories/preferences": { scope: "read" },
  "GET /api/memories/relocation-candidates": { scope: "read" },
  "POST /api/memories/relocation-candidates/apply": { scope: "write" },
  "POST /api/memories/relocation-candidates/dismiss": { scope: "write" },
  "GET /api/memories/:id": { scope: "read" },
  "PATCH /api/memories/:id": { scope: "write" },
  "DELETE /api/memories/:id": { scope: "write" },
  "POST /api/memories/:id/access": { scope: "write" },
  "GET /api/memories/:id/graph": { scope: "read" },
  "GET /api/memories/:id/relations": { scope: "read" },
  "POST /api/memories/:id/skill-links": { scope: "write" },
  "DELETE /api/memories/:id/skill-links/:skillId": { scope: "write" },
  "GET /api/memories/:id/skill-links": { scope: "read" },
  "PATCH /api/memories/:id/skill-links/:skillId": { scope: "write" },
  "POST /api/embeddings/generate": { scope: "write" },
  "POST /api/embeddings/generate/batch": { scope: "write" },
  "POST /api/embeddings/search": { scope: "read" },
  "GET /api/skills/:id/memory-links": { scope: "read" },
  "POST /api/embeddings/index/memories": {
    scope: INDEX_ROUTES_SCOPE,
    limit: INDEX_MEMORIES_LIMIT,
    actor: "userId",
  },
};

/**
 * True when the table route is a "memory route" in the team-header sense. Derived from the same
 * MEMORY_ROUTE_BASES as isMemoryRoute (team-header.guard.ts).
 */
export function isMemoryTableRoute(key: string): boolean {
  const route = key.slice(key.indexOf(" ") + 1).replace(/^\/api\//, "");
  return MEMORY_ROUTE_BASES.some((b) => route === b || route.startsWith(`${b}/`));
}

const METHOD_NAMES: Partial<Record<RequestMethod, string>> = {
  [RequestMethod.GET]: "GET",
  [RequestMethod.POST]: "POST",
  [RequestMethod.PUT]: "PUT",
  [RequestMethod.PATCH]: "PATCH",
  [RequestMethod.DELETE]: "DELETE",
};

function onePath(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") return value[0];
  return undefined;
}

/** `<METHOD> /api/<controller>/<handler path>` of a controller class + handler, or null. */
export function routeKeyOf(controller: Function, handler: Function): string | null {
  const controllerPath = onePath(Reflect.getMetadata(PATH_METADATA, controller));
  const handlerPath = onePath(Reflect.getMetadata(PATH_METADATA, handler));
  const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
  const method = requestMethod === undefined ? undefined : METHOD_NAMES[requestMethod];
  if (controllerPath === undefined || handlerPath === undefined || method === undefined) return null;
  const segments = [controllerPath, handlerPath]
    .map((s) => s.replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  return `${method} ${API_PREFIX}/${segments.join("/")}`.replace(/\/$/, "");
}

/** Every HTTP route handler of a controller class: [{ key, name, handler }]. */
export function listControllerRoutes(
  controller: Function,
): Array<{ key: string; name: string; handler: Function }> {
  const proto = controller.prototype;
  const out: Array<{ key: string; name: string; handler: Function }> = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor") continue;
    const handler = proto[name];
    if (typeof handler !== "function") continue;
    const key = routeKeyOf(controller, handler);
    if (key) out.push({ key, name, handler });
  }
  return out;
}
