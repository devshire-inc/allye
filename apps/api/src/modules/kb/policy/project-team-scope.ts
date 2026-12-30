import type { KbPrincipal } from "./kb-policy.types.js";

/** Same loose shape as the other id parameters of the kb reads (search.service.ts): 8-4-4-4-12 hex digits, any case. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Explicit `team_id` read filter of the kb listings (ALY-155 BR-01, BR-02, BR-04, D-04, D-05): the
 * teams whose project spaces stay in the result. Company and personal spaces are never narrowed (the
 * repositories apply it to project spaces only, on top of the unchanged read ACL).
 *
 * - absent (`undefined`, `null` or `""`) → `null`: no filter, the read is unchanged (BR-09);
 * - not a string (a repeated parameter, an object) or not a UUID → throws `invalid()` (BR-04), no trim;
 * - a team of the caller's membership (compared case-insensitively) → `[that id as stored]`;
 * - any other team → `[]`: no project space at all, also for a `projects:manage` reader (BR-02), so
 *   a foreign and an unknown team are indistinguishable.
 *
 * Membership only: the active team of the request is never an input (D-05). Pure, no query; the
 * caller passes its own error so each route keeps its rule name.
 */
export function projectTeamScope(principal: KbPrincipal, raw: unknown, invalid: () => Error): string[] | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) throw invalid();
  const wanted = raw.toLowerCase();
  const member = principal.teamIds.find((id) => id.toLowerCase() === wanted);
  return member === undefined ? [] : [member];
}
