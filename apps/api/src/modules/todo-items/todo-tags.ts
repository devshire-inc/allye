import { validationFailed } from '../../common/http/api-error.js';

/**
 * Tag rules (ALY-144 BR-05, D-14, AC-12): at most 20 tags of 1-50 characters, trimmed, case-insensitive
 * duplicates removed, stored lower-case. Only tags that CHANGE are validated: legacy rows may hold more than 20
 * tags, mixed case or long tags, and an update that re-sends them unchanged must not fail because of that.
 */
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 50;

/** Trim, lower-case and drop case-insensitive duplicates, keeping the first occurrence's position. */
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase();
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

/** Same multiset of exact strings (order does not matter): the request re-sends what is stored. */
function sameTags(sent: readonly string[], stored: readonly string[]): boolean {
  if (sent.length !== stored.length) return false;
  const counts = new Map<string, number>();
  for (const t of stored) counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const t of sent) {
    const n = counts.get(t) ?? 0;
    if (n === 0) return false;
    counts.set(t, n - 1);
  }
  return true;
}

export type TagWrite = { write: false } | { write: true; tags: string[] };

/**
 * Decides what to do with the `tags` of a create or update.
 * @param sent    the request's tags (undefined: the request does not touch tags)
 * @param stored  the row's current tags, null on create
 * @throws VALIDATION_FAILED (400, field `tags`) for a changed list with more than 20 items, a blank tag or a tag
 *         over 50 characters; nothing is written.
 */
export function resolveTagWrite(sent: readonly string[] | undefined, stored: readonly string[] | null): TagWrite {
  if (sent === undefined) return { write: false };
  if (stored !== null && sameTags(sent, stored)) return { write: false };

  const problems: string[] = [];
  if (sent.length > MAX_TAGS) problems.push(`tags must contain at most ${MAX_TAGS} items`);
  const trimmed = sent.map((t) => t.trim());
  if (trimmed.some((t) => t.length === 0)) problems.push('tags must not contain blank items');
  if (trimmed.some((t) => [...t].length > MAX_TAG_LENGTH)) {
    problems.push(`each tag must be at most ${MAX_TAG_LENGTH} characters`);
  }
  if (problems.length > 0) {
    throw validationFailed([{ field: 'tags', constraints: ['tagsLimits'], messages: problems }]);
  }
  return { write: true, tags: normalizeTags(sent) };
}
