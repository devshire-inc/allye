/**
 * Per-request identity/team context for memory operations, extracted
 * from `req.user` as populated by AuthGuard (JWT and PAT branches).
 *
 * `activeTeamId` is the membership-validated active team (`req.user.teamId`),
 * or null for multi-team users that did not select one. Services still
 * defensively check `activeTeamId ∈ teamIds` before trusting it (TEMA-2111).
 */
export interface MemoryRequestContext {
  userId: string;
  activeTeamId: string | null;
  tenantId: string;
  teamIds: readonly string[];
  /**
   * True when the request named a team (X-Team-Id / ?teamId) that is not one of
   * the caller's and AuthGuard ignored it (warn mode, ALY-36 AC-26). Never the id.
   */
  teamHeaderRejected?: boolean;
  /**
   * Epoch ms of the request entry (ALY-37.7, AC-14). The save deadline is
   * measured from here; when the entry point does not stamp it, the clock
   * starts at the service call.
   */
  requestStartedAt?: number;
}

/**
 * Visible team set of a memory read (ALY-24 BR-01): the active team when one
 * is resolved (explicit header or single-team default), otherwise every team
 * of the caller — possibly empty. Callers with `scope=personal` use `[]`.
 */
export function visibleTeamIds(
  ctx: Pick<MemoryRequestContext, "activeTeamId" | "teamIds">,
): string[] {
  return ctx.activeTeamId ? [ctx.activeTeamId] : [...ctx.teamIds];
}
