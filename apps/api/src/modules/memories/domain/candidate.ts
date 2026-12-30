/**
 * A similar-memory candidate as the conflict resolver sees it. `content` is
 * only the SQL snippet (LEFT(content, 500)); `content_length` is the REAL
 * length of the stored content (char_length), so truncation is judged on
 * the row, not on the snippet (AC-11).
 */
export interface Candidate {
  id: string;
  title: string;
  content: string;
  similarity: number;
  /** Real content length in characters; absent for callers that hold the full content. */
  content_length?: number;
}

/** Real content length, falling back to the held content when unknown. */
export function candidateRealLength(c: Candidate): number {
  return c.content_length ?? c.content.length;
}

/**
 * True when the prompt view of the candidate (at most `viewCap` characters
 * of what we hold) is shorter than the real content.
 */
export function isCandidateTruncated(c: Candidate, viewCap: number): boolean {
  return candidateRealLength(c) > Math.min(viewCap, c.content.length);
}
