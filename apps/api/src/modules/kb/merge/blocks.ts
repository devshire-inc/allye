import { createHash } from "node:crypto";
import { normalizeContentForHash } from "../pages/content-hash.js";

/** Offsets of one top-level block as the isolated split answers them (`space` blocks are blank-line runs). */
export interface BlockSpanLike {
  type?: string;
  start: number;
  end: number;
}

/**
 * One CONTENT block of a document (D-13): its own raw slice, the text that follows it up to the next
 * content block (`gap`: the `space` blocks, possibly empty, or the document tail for the last block)
 * and its comparison key.
 */
export interface BlockUnit {
  raw: string;
  gap: string;
  key: string;
}

export interface BlockDoc {
  /** Text before the first content block (leading blank lines). */
  preamble: string;
  units: BlockUnit[];
}

/**
 * Comparison key of a block (AC-16): sha256 of the block after the newline / trailing-space
 * normalization of `normalizeContentForHash`, and without the trailing line breaks some block types
 * carry in their raw slice (a setext heading or a heading followed by text keeps its `\n`). Two blocks
 * that differ only by CRLF, trailing blanks or trailing line breaks are the same block.
 */
export function blockKey(raw: string): string {
  const normalized = normalizeContentForHash(raw);
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 10) end -= 1;
  return createHash("sha256").update(normalized.slice(0, end), "utf8").digest("hex");
}

/**
 * Builds the block model of a document from the isolated split: content blocks only, every other
 * byte kept in `preamble` / `gap`, so the document is the concatenation preamble + raw + gap ... (the
 * spans tile the text). `space` blocks are not content: they never count toward the 5,000-block cap.
 */
export function toBlockDoc(md: string, spans: readonly BlockSpanLike[]): BlockDoc {
  const content = spans.filter((s) => s.type !== "space");
  if (content.length === 0) return { preamble: md, units: [] };
  const units: BlockUnit[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const span = content[i];
    const raw = md.slice(span.start, span.end);
    const next = i + 1 < content.length ? content[i + 1].start : md.length;
    units.push({ raw, gap: md.slice(span.end, next), key: blockKey(raw) });
  }
  return { preamble: md.slice(0, content[0].start), units };
}
