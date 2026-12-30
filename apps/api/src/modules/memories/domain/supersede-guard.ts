/**
 * ALY-51 (AC-01, BR-01, D-01, D-04): deterministic guard around the resolver
 * output. A SUPERSEDE whose new content is much shorter than the old memory
 * would make a more detailed memory disappear from search because a short
 * memory has a similar topic; it must never invalidate it.
 *
 * It is a length heuristic for the common case: a short note supersedes a long one.
 *
 * Pure: no I/O, no model involvement.
 */
import type { Candidate } from "./candidate.js";

/** New content shorter than this ratio of the old REAL length is a shrink (D-04, any scope). */
export const SUPERSEDE_MIN_LENGTH_RATIO = 0.5;

/** Length of the content snippet the similarity SQL hands the resolver (LEFT(content, 500)). */
export const CANDIDATE_SNIPPET_CHARS = 500;

/** Code points, the unit of the SQL char_length used for content_length. */
const codePointLength = (text: string): number => [...text].length;

/**
 * True when superseding `candidate` with `newContent` would shrink it below
 * the allowed ratio. Exactly the ratio is allowed. The new content is judged
 * trimmed, in code points; the old one by its REAL length (content_length).
 * Fail closed: without content_length, a held content as long as the SQL
 * snippet may be truncated, so the real length is unknown and the supersede
 * is guarded; shorter held content is whole and its own length is used.
 */
export function isSupersedeShrink(
  newContent: string,
  candidate: Candidate,
): boolean {
  let oldLength: number;
  if (candidate.content_length !== undefined) {
    oldLength = candidate.content_length;
  } else if (candidate.content.length >= CANDIDATE_SNIPPET_CHARS) {
    return true;
  } else {
    oldLength = codePointLength(candidate.content);
  }
  return (
    codePointLength(newContent.trim()) < SUPERSEDE_MIN_LENGTH_RATIO * oldLength
  );
}
