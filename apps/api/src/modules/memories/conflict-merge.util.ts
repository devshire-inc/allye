import { MEMORY_CONTENT_CAP } from "./domain/limits.js";
import { codePointLength, normalizeMemoryText } from "./domain/normalize.js";

/**
 * Deterministic non-destructive merge for the conflict resolver's UPDATE
 * outcome (TEMA-2057): the prior content is preserved verbatim and the
 * saver's own text lands in a dated update section. The LLM never authors
 * stored text (D-11).
 */
export function appendDatedUpdate(
  oldContent: string,
  newContent: string,
  now: Date = new Date(),
): string {
  const date = now.toISOString().slice(0, 10);
  return `${oldContent}\n\n---\n**Update (${date})**: ${newContent}`;
}

export type DatedMergeResult =
  | { kind: "contained" }
  | { kind: "over_cap" }
  | { kind: "merged"; content: string };

const DATED_HEADER_RE = /\n\n---\n\*\*Update \(\d{4}-\d{2}-\d{2}\)\*\*: /g;

const MIN_CONTAINED_WORDS = 3;
const MIN_CONTAINED_CHARS = 20;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * True when `needle` occurs in `haystack` (both already normalized) with a
 * non-letter/digit (or the text edge) on both sides. Plain indexOf loop over
 * EVERY occurrence: no RegExp is built from user text (no escaping bugs, no
 * ReDoS), and an unbounded first hit cannot hide a bounded later one.
 */
function containsAtWordBoundaries(haystack: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return false;
    const before = [...haystack.slice(Math.max(0, at - 2), at)].pop();
    const after = [...haystack.slice(at + needle.length, at + needle.length + 2)][0];
    if (
      (before === undefined || !LETTER_OR_DIGIT.test(before)) &&
      (after === undefined || !LETTER_OR_DIGIT.test(after))
    ) {
      return true;
    }
    from = at + 1;
  }
}

/**
 * AC-12 order: (1) containment, (2) cap, (3) merge.
 *
 * Containment reading (AC-12 vs AC-13): the normalized addendum counts as
 * already present when (a) it is contained in the BASE text (everything
 * before the first dated section) AND is substantial (>= 3 words or >= 20
 * normalized characters) AND matches at word boundaries (neighbours are not
 * letters/digits), so a short or common addendum ("no", "v2", "Redis") is
 * stored instead of silently dropped; OR (b) it equals, exactly, the
 * normalized body of the LAST dated section (so a retry of even a one-word
 * save is a noop).
 *
 * An empty/whitespace-only addendum is a NOOP: there is nothing to store. So a retry of A right after A is a noop (the dated header is
 * never compared, only the body), while A, B, A again appends a new section
 * (A is neither in the base nor the last section's body). Headers pasted
 * inside the base text only shift where the base ends; worst case a
 * duplicate section is appended, never a lost update.
 *
 * Cap: code points, inclusive, over the whole result including the header;
 * a row already at/over the cap cannot take a section.
 */
export function mergeDatedUpdate(
  existingContent: string,
  addendum: string,
  now: Date = new Date(),
): DatedMergeResult {
  const normAddendum = normalizeMemoryText(addendum);

  const headers = [...existingContent.matchAll(DATED_HEADER_RE)];
  const first = headers[0];
  const last = headers[headers.length - 1];
  const base = first ? existingContent.slice(0, first.index) : existingContent;
  const lastBody = last
    ? existingContent.slice(last.index! + last[0].length)
    : null;

  const substantial =
    normAddendum.split(" ").length >= MIN_CONTAINED_WORDS ||
    codePointLength(normAddendum) >= MIN_CONTAINED_CHARS;
  if (
    normAddendum === "" ||
    (substantial &&
      containsAtWordBoundaries(normalizeMemoryText(base), normAddendum)) ||
    (lastBody !== null && normalizeMemoryText(lastBody) === normAddendum)
  ) {
    return { kind: "contained" };
  }

  if (codePointLength(existingContent) >= MEMORY_CONTENT_CAP) {
    return { kind: "over_cap" };
  }
  const content = appendDatedUpdate(existingContent, addendum, now);
  if (codePointLength(content) > MEMORY_CONTENT_CAP) {
    return { kind: "over_cap" };
  }
  return { kind: "merged", content };
}
