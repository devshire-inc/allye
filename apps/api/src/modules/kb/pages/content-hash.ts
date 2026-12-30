import { createHash } from "node:crypto";

/**
 * Normalization of D-13 / AC-16 used for every content hash (`content_sha256` of a page read, the
 * revision log): CRLF and lone CR become LF and trailing spaces and tabs of each line are removed.
 * Nothing else changes (no trimming of blank lines, no Unicode normalization), so two texts that
 * differ only by line endings or trailing spaces hash equal. ALY-42.6 (merge) MUST reuse this
 * function so the web client, the agent and the revision log agree.
 */
export function normalizeContentForHash(md: string): string {
  // `(?<![ \t])` anchors the match at the START of a run: the plain `[ \t]+(?=\n|$)` retried every
  // offset inside a run that is not followed by a line end (quadratic on a 256-space run per line).
  return md.replace(/\r\n?/g, "\n").replace(/(?<![ \t])[ \t]+(?=\n|$)/g, "");
}

/** Lower-case hex sha256 of the UTF-8 bytes of the normalized content. */
export function contentSha256(md: string): string {
  return createHash("sha256").update(normalizeContentForHash(md), "utf8").digest("hex");
}
