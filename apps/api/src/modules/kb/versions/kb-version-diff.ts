import type { KbDiffItem } from "../kb.contract.js";
import { kbLimitExceeded } from "../kb.errors.js";
import { contentSha256 } from "../pages/content-hash.js";

/** AC-14 cap, shared with the merge: more blocks than this on either side is KB_LIMIT_EXCEEDED. */
export const KB_DIFF_MAX_BLOCKS = 5_000;
/**
 * Cells of the LCS table (Uint16, so at most 8 MB). A middle section larger than this (after the
 * common prefix and suffix are trimmed) is reported as replaced block by block instead of aligned:
 * still correct and deterministic, only coarser. KNOWN LIMITATION: above this size blocks that an
 * exact alignment would have matched can appear as false `changed` (or removed + added) pairs.
 */
const MAX_LCS_CELLS = 4_000_000;

type Op = { kind: "equal"; from: number; to: number } | { kind: "remove"; from: number } | { kind: "add"; to: number };

/** Longest common subsequence alignment of two hash sequences (prefix/suffix trimmed, deterministic ties). */
function align(a: string[], b: string[]): Op[] {
  const ops: Op[] = [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    ops.push({ kind: "equal", from: start, to: start });
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  const tail: Op[] = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
    tail.push({ kind: "equal", from: endA, to: endB });
  }
  const n = endA - start;
  const m = endB - start;
  if (n > 0 || m > 0) {
    if (n === 0 || m === 0 || n * m > MAX_LCS_CELLS) {
      for (let i = 0; i < n; i += 1) ops.push({ kind: "remove", from: start + i });
      for (let j = 0; j < m; j += 1) ops.push({ kind: "add", to: start + j });
    } else {
      const width = m + 1;
      const table = new Uint16Array((n + 1) * width);
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          table[i * width + j] =
            a[start + i] === b[start + j]
              ? table[(i + 1) * width + j + 1] + 1
              : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (a[start + i] === b[start + j]) {
          ops.push({ kind: "equal", from: start + i, to: start + j });
          i += 1;
          j += 1;
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
          ops.push({ kind: "remove", from: start + i });
          i += 1;
        } else {
          ops.push({ kind: "add", to: start + j });
          j += 1;
        }
      }
      for (; i < n; i += 1) ops.push({ kind: "remove", from: start + i });
      for (; j < m; j += 1) ops.push({ kind: "add", to: start + j });
    }
  }
  for (let k = tail.length - 1; k >= 0; k -= 1) ops.push(tail[k]);
  return ops;
}

/**
 * Block diff of two lists of raw top-level blocks. Blocks are compared by the sha256 of their
 * normalized text (CRLF and trailing blanks ignored). A run of removed blocks followed by added
 * blocks between two unchanged ones is paired in order as `changed`; the surplus stays
 * `removed` / `added`.
 */
export function diffBlocks(from: string[], to: string[]): KbDiffItem[] {
  if (from.length > KB_DIFF_MAX_BLOCKS || to.length > KB_DIFF_MAX_BLOCKS) {
    throw kbLimitExceeded("block_count", {
      hint: `A diff compares at most ${KB_DIFF_MAX_BLOCKS} blocks per version.`,
    });
  }
  const ops = align(from.map(contentSha256), to.map(contentSha256));
  const items: KbDiffItem[] = [];
  let removed: number[] = [];
  let added: number[] = [];
  const flush = (): void => {
    const pairs = Math.min(removed.length, added.length);
    for (let k = 0; k < pairs; k += 1) {
      items.push({ type: "changed", from_index: removed[k], to_index: added[k], text: to[added[k]], from_text: from[removed[k]] });
    }
    for (let k = pairs; k < removed.length; k += 1) {
      items.push({ type: "removed", from_index: removed[k], to_index: null, text: from[removed[k]], from_text: null });
    }
    for (let k = pairs; k < added.length; k += 1) {
      items.push({ type: "added", from_index: null, to_index: added[k], text: to[added[k]], from_text: null });
    }
    removed = [];
    added = [];
  };
  for (const op of ops) {
    if (op.kind === "equal") {
      flush();
      items.push({ type: "unchanged", from_index: op.from, to_index: op.to, text: null, from_text: null });
    } else if (op.kind === "remove") {
      removed.push(op.from);
    } else {
      added.push(op.to);
    }
  }
  flush();
  return items;
}

/**
 * Diff of two Markdown documents by top-level block. `split` MUST be the isolated block split
 * (`KbContentValidationGate.split`): it answers offsets into the text it was given, and the raw
 * blocks are sliced here from the caller's own strings. The synchronous parser is never used.
 */
export async function blockDiff(
  fromMd: string,
  toMd: string,
  split: (md: string) => Promise<Array<{ type?: string; start: number; end: number }>>,
): Promise<KbDiffItem[]> {
  // `space` blocks (blank lines between blocks) are not content: they neither count toward the block
  // cap nor appear as items; `from_index` / `to_index` count the CONTENT blocks of each version.
  const slice = async (md: string): Promise<string[]> =>
    (await split(md)).filter((b) => b.type !== "space").map((b) => md.slice(b.start, b.end));
  const from = await slice(fromMd);
  const to = await slice(toMd);
  return diffBlocks(from, to);
}
