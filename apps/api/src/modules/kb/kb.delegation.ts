import { kbDelegatedRouteKeys } from "./kb.contract.js";

/**
 * MCP delegation allowlist of the knowledge base (ALY-42 AC-36, D-04). Pure data module: no Nest,
 * no Prisma, and it imports only `kb.contract.ts` (which has no imports), so the access layer can
 * import it without a cycle (kb imports access guards, never the other way around beyond this file).
 *
 * The strings are generated from the `KB_ROUTES` rows marked `delegated: true`, in the exact format
 * of `mcp-delegation-routes.ts`: `METHOD /api/kb/<path>` with the controller's own `:param` names.
 * Never write them by hand: a row added with `delegated: false` never appears here, and a row added
 * later with `delegated: true` appears automatically.
 */
export function kbDelegatedRoutePatterns(): readonly string[] {
  return kbDelegatedRouteKeys();
}
