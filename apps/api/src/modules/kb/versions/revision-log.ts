import { contentSha256 } from "../pages/content-hash.js";

/**
 * Revision log checks of a stale-capable write (AC-14, AC-60, D-13). The log keeps the sha256 of the
 * normalized content of each of the last 50 revisions of a page, written in the same transaction as
 * the revision itself (`KbVersionsService.commitPageState`, which every revision-producing write
 * goes through). A claim about the base of a write is verified against it, so a forged base only
 * affects the forger's own write.
 */
export interface CurrentPageState {
  revision: number;
  contentMd: string;
}

/**
 * The logged hash of `revision`. The CURRENT revision is answered from the page content itself
 * (identical to its log row by construction, and still right after a redaction pruned the log); an
 * older one comes from the log, `null` when it is unknown or pruned.
 */
async function loggedContentSha256(
  current: CurrentPageState,
  revision: number,
  lookup: (revision: number) => Promise<string | null>,
): Promise<string | null> {
  if (revision === current.revision) return contentSha256(current.contentMd);
  return lookup(revision);
}

/** True when `claim.sha256` and the hash of `claim.baseMd` (each when given) equal the logged hash of `revision`. */
export async function baseMatchesLog(
  current: CurrentPageState,
  revision: number,
  claim: { sha256?: string; baseMd?: string },
  lookup: (revision: number) => Promise<string | null>,
): Promise<boolean> {
  const logged = await loggedContentSha256(current, revision, lookup);
  if (logged === null) return false;
  if (claim.sha256 !== undefined && claim.sha256 !== logged) return false;
  if (claim.baseMd !== undefined && contentSha256(claim.baseMd) !== logged) return false;
  return true;
}
