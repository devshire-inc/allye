/**
 * Heading-aware page chunker (ALY-43 AC-01, D-31). Pure and deterministic: no
 * Nest, Prisma, SDK or IO, so the same input always yields the same chunks.
 *
 * ## Rules
 *  - Token estimate is `ceil(characters / 4)` of the chunk text (no tokenizer).
 *    The breadcrumb is not counted in the window.
 *  - Sections split at H1-H3 (ATX or setext). H4+ stay inside their section.
 *    Headings inside code fences are code, not headings (the block structure
 *    comes from `parseMarkdown` of content-guard, read-only reuse).
 *  - Text before the first heading is its own chunk (heading path `[]`).
 *  - A section with no body (heading only, or whitespace only) is skipped.
 *  - The 200-token floor is best-effort: a block that fits the window is never
 *    split to reach it (non-last chunks can fall under 200 tokens).
 *  - Blocks are packed greedily up to MAX_TOKENS (500). Code fences (Mermaid is
 *    a fence) and tables are atomic, even above the cap. A table above the cap
 *    splits by rows; every part repeats the header and delimiter lines. Other
 *    blocks above the cap split on line boundaries (never inside a fence).
 *  - A last chunk of a section under MIN_TAIL_TOKENS (80) merges into the
 *    previous chunk of the same section, never across sections and never onto
 *    or from a table part. A tail is only the LAST chunk of a section: a short
 *    chunk before a table part, or a short block right after one, is never
 *    merged (pinned by tests). The heading line shares the first chunk of its
 *    section and is reserved from the window only when a block must be split;
 *    a block that fits the window alone is not split for it. Bound: a chunk
 *    holds at most 500 + H + 79 tokens (H = tokens of the section heading line
 *    in that chunk) unless it contains an atomic piece that is above the cap by
 *    itself (code fence, one oversized table row, a heading line, a line that
 *    sits inside a fence).
 *  - Chunk text is NEVER capped: an atomic fence, row or heading line can be
 *    large, so the embedding step (ALY-43.2 and later) must bound its input.
 *  - Titles are capped at CHUNK_MAX_TITLE_CHARS (200, ellipsis) in the
 *    breadcrumb (headingPath follows the outline cut, see below); the whole breadcrumb at
 *    CHUNK_MAX_BREADCRUMB_CHARS (1000): middle ancestors are dropped first
 *    (marked by "…"), then the string is truncated. Chunk text is never capped.
 *  - A table whose header + delimiter lines exceed a quarter of the window is
 *    not repeated; it splits on lines like any other block.
 *  - Page without content (or only whitespace): one chunk whose text is the
 *    page title as given (not clipped). A page whose sections are all empty: one chunk with the whole
 *    content.
 *  - breadcrumb = space > ancestor titles > page title > section heading
 *    texts, joined with " > ". contentHash = sha256(breadcrumb + NUL + text) as hex, one \u0000
 *    delimiter (spec ALY-43 v4), so a boundary shift cannot collide. The breadcrumb heading texts are
 *    the lexer's heading text, trimmed and clipped (empty ones left out), exactly as before ALY-54.16,
 *    so the hash of an unchanged chunk never changes (D-04: no re-embedding).
 *
 * ## Heading path and index (ALY-54 AC-07, D-04)
 * `headingPath` and `headingIndex` are the `path` and `index` of the section outline
 * (section-outline.ts `buildHeadings`, the function the section routes use, over the same block
 * split): `locateSection(outline, headingPath, headingIndex)` finds the H1-H3 heading that opens the
 * chunk's section, and that section's text holds the chunk. Rules:
 *  - The path is the outline path: plain heading text (markup removed, entities decoded, setext lines
 *    joined, whitespace collapsed, cut at 200 characters without ellipsis), empty entries kept. It can
 *    differ from the heading texts of the breadcrumb, which stay as indexed (above).
 *  - The index counts HEADINGS, not chunks: every heading of the page with an identical path counts,
 *    whatever its level (an H4 at the top of the page has a one-entry path too) and whether its
 *    section is empty (no chunk) or not; the chunks of a split section share its index.
 *  - H4 and deeper stay inside the chunk of their nearest H1-H3 section (the section route returns
 *    that section with its sub headings).
 *  - Text before the first H1-H3 heading, a title-only page and a page whose sections are all empty
 *    have the path `[]` and the index 0 (no section: a client links to the page).
 *  - A degraded heading (see section-outline.ts) is best effort, as in the outline.
 *  - No heading cap here: the outline cap (5,000) belongs to the section routes, a stored page is
 *    indexed whatever its heading count.
 *
 * ## "Concatenation restores content"
 * Chunk texts are exact, contiguous slices of the input (no trimming, no
 * normalisation, CRLF kept). Joining `text` of all chunks in ordinal order
 * returns the input with exactly these removals:
 *   1. skipped empty sections (heading-only or whitespace-only slices),
 *   2. the title-only case, where the input has no non-whitespace content,
 *   3. the repeated header + delimiter lines at the start of every table part
 *      after the first one of the same table.
 * Ordinals are dense, 0-based, in document order.
 *
 * ## Duplicates
 * Two sections of one page with the same breadcrumb and text get the same
 * contentHash. Consumers (ALY-43.2) must match old and new chunks as a
 * multiset of hashes (or by ordinal), never assume hashes are unique per page.
 *
 * ## Failure
 * `parseMarkdown` throws MarkdownComplexityError for content the guard refuses
 * (stored content already passed the guard); it is not swallowed so the caller
 * keeps the page dirty.
 *
 * ## Cuts
 * Titles, the breadcrumb and long-line splits never cut a surrogate pair;
 * line splits stay contiguous slices, so restoration is exact.
 */
import { createHash } from "crypto";
import { parseMarkdown } from "../content-guard/markdown.js";
import { buildHeadings } from "../sections/section-outline.js";

export interface ChunkInput {
  spaceName: string;
  ancestorTitles: string[];
  pageTitle: string;
  contentMarkdown: string;
}

export interface ChunkDraft {
  ordinal: number;
  /** Outline path of the chunk's section (see "Heading path and index"); `[]` when there is none. */
  headingPath: string[];
  /** Zero-based index of `headingPath` among the identical outline paths of the page; 0 for `[]`. */
  headingIndex: number;
  breadcrumb: string;
  text: string;
  contentHash: string;
}

export const CHUNK_MAX_TOKENS = 500;
export const CHUNK_MIN_TAIL_TOKENS = 80;
export const CHUNK_MAX_TITLE_CHARS = 200;
export const CHUNK_MAX_BREADCRUMB_CHARS = 1000;
export const BREADCRUMB_SEPARATOR = " > ";
const ELLIPSIS = "…";

interface Unit {
  text: string;
  heading: boolean;
  blank: boolean;
  tablePart: boolean;
}

interface Piece {
  text: string;
  tablePart: boolean;
}

interface Section {
  /** Outline path and index of the section heading (ALY-54 D-04). */
  headingPath: string[];
  headingIndex: number;
  /** Heading texts of the breadcrumb, as indexed before ALY-54.16 (the content hash depends on them). */
  breadcrumbPath: string[];
  units: Unit[];
}

/** Largest cut index <= `at` that does not split a surrogate pair. */
function safeCut(text: string, at: number): number {
  if (at <= 0 || at >= text.length) return Math.max(0, Math.min(at, text.length));
  const code = text.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff ? at - 1 : at;
}

function clipTitle(title: string): string {
  if (title.length <= CHUNK_MAX_TITLE_CHARS) return title;
  return title.slice(0, safeCut(title, CHUNK_MAX_TITLE_CHARS - 1)) + ELLIPSIS;
}

/** Single pass over the ancestors with a running length (O(A) per call). */
function buildBreadcrumb(space: string, ancestors: string[], page: string, headingPath: string[]): string {
  const sepLen = BREADCRUMB_SEPARATOR.length;
  let length = space.length + sepLen + page.length;
  for (const h of headingPath) length += sepLen + h.length;
  for (const a of ancestors) length += sepLen + a.length;
  let frontEnd = Math.ceil(ancestors.length / 2); // kept: [0, frontEnd)
  let backStart = frontEnd; // kept: [backStart, n)
  const n = ancestors.length;
  let dropped = false;
  while (length > CHUNK_MAX_BREADCRUMB_CHARS && frontEnd + (n - backStart) > 0) {
    if (frontEnd >= n - backStart) {
      frontEnd -= 1;
      length -= sepLen + ancestors[frontEnd].length;
    } else {
      length -= sepLen + ancestors[backStart].length;
      backStart += 1;
    }
    if (!dropped) {
      dropped = true;
      length += sepLen + ELLIPSIS.length;
    }
  }
  const parts = [space, ...ancestors.slice(0, frontEnd)];
  if (dropped) parts.push(ELLIPSIS);
  parts.push(...ancestors.slice(backStart), page, ...headingPath);
  const out = parts.join(BREADCRUMB_SEPARATOR);
  if (out.length <= CHUNK_MAX_BREADCRUMB_CHARS) return out;
  return out.slice(0, safeCut(out, CHUNK_MAX_BREADCRUMB_CHARS - 1)) + ELLIPSIS;
}

/** sha256 hex of breadcrumb + one NUL byte + text (ALY-43 v4, AC-01/D-31). */
export function chunkContentHash(breadcrumb: string, text: string): string {
  return createHash("sha256").update(`${breadcrumb}\u0000${text}`).digest("hex");
}

const estimateTokens = (text: string): number => Math.ceil(text.length / 4);
const MAX_CHARS = CHUNK_MAX_TOKENS * 4;
const FENCE_LINE = /^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)*)(`{3,}|~{3,})(.*)$/;

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * Splits an oversized non-atomic block on line boundaries, never inside a
 * fence and never inside a surrogate pair. `prefixChars` is the section heading
 * that will share the first piece (ignored when it is half the window or more).
 */
function splitOnLines(text: string, prefixChars = 0): string[] {
  const out: string[] = [];
  let cur = "";
  let budget = prefixChars < MAX_CHARS / 2 ? MAX_CHARS - prefixChars : MAX_CHARS;
  let fence: { char: string; len: number } | null = null;
  const flush = (): void => {
    if (cur !== "") out.push(cur);
    cur = "";
    budget = MAX_CHARS;
  };
  for (const line of splitLines(text)) {
    // Boundary decisions use the state BEFORE this line, so a closing fence
    // always stays with its body.
    const outside = fence === null;
    const m = FENCE_LINE.exec(line.replace(/\r?\n$/, ""));
    if (m) {
      const char = m[2][0];
      if (fence === null) fence = { char, len: m[2].length };
      else if (char === fence.char && m[2].length >= fence.len && m[3].trim() === "") fence = null;
    }
    if (outside && cur !== "" && cur.length + line.length > budget) flush();
    if (outside && line.length > budget) {
      let i = 0;
      while (i < line.length) {
        const end = i + budget >= line.length ? line.length : safeCut(line, i + budget);
        cur = line.slice(i, end);
        i = end;
        if (i < line.length) flush();
      }
      continue;
    }
    cur += line;
  }
  flush();
  return out;
}

/** Splits an oversized table by rows, repeating header + delimiter on each part. */
function splitTable(raw: string, prefixChars: number): Piece[] {
  const lines = splitLines(raw);
  const plain = (): Piece[] => splitOnLines(raw, prefixChars).map((text) => ({ text, tablePart: false }));
  if (lines.length < 3) return plain();
  const header = lines[0] + lines[1];
  if (header.length > MAX_CHARS / 4) return plain();
  const parts: string[] = [];
  let cur = header;
  let hasRow = false;
  let budget = MAX_CHARS - prefixChars;
  for (let i = 2; i < lines.length; i += 1) {
    const line = lines[i];
    if (hasRow && cur.length + line.length > budget) {
      parts.push(cur);
      cur = header;
      hasRow = false;
      budget = MAX_CHARS;
    }
    cur += line;
    hasRow = true;
  }
  parts.push(cur);
  // The first part is a plain slice; later parts start with the repeated header.
  return parts.map((text) => ({ text, tablePart: true }));
}

function toPieces(type: string, raw: string, prefixChars: number): Piece[] {
  if (estimateTokens(raw) <= CHUNK_MAX_TOKENS) return [{ text: raw, tablePart: false }];
  if (type === "code") return [{ text: raw, tablePart: false }];
  if (type === "table") {
    return splitTable(raw, prefixChars);
  }
  return splitOnLines(raw, prefixChars).map((text) => ({ text, tablePart: false }));
}

function buildSections(content: string): { preamble: Section; sections: Section[] } {
  const blocks = parseMarkdown(content);
  // Every heading block of the outline (the section routes' split and counting), by block start.
  const outline = new Map(buildHeadings(content, blocks, Number.POSITIVE_INFINITY).map((h) => [h.start, h]));
  const preamble: Section = { headingPath: [], headingIndex: 0, breadcrumbPath: [], units: [] };
  const sections: Section[] = [];
  const stack: { depth: number; text: string }[] = [];
  let current = preamble;
  for (const block of blocks) {
    const type = block.type as string;
    const raw = block.raw;
    if (raw === "") continue;
    const depth = type === "heading" ? (block as unknown as { depth: number }).depth : 0;
    if (type === "heading" && depth <= 3) {
      const title = clipTitle(((block as unknown as { text?: string }).text ?? "").trim());
      while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
      stack.push({ depth, text: title });
      const entry = outline.get(block.start);
      // buildHeadings returns every `heading` block of the same split: a miss is a bug, never a guess.
      if (!entry) throw new Error("kb chunker: heading block missing from the outline");
      current = {
        headingPath: entry.path,
        headingIndex: entry.index,
        breadcrumbPath: stack.map((s) => s.text).filter((t) => t !== ""),
        units: [],
      };
      sections.push(current);
      current.units.push({ text: raw, heading: true, blank: false, tablePart: false });
      continue;
    }
    if (raw.trim() === "") {
      current.units.push({ text: raw, heading: false, blank: true, tablePart: false });
      continue;
    }
    // Heading text shares the first chunk of a section until body content arrives.
    const prefixChars = current.units.some((u) => !u.heading && !u.blank)
      ? 0
      : current.units.reduce((n, u) => n + u.text.length, 0);
    for (const piece of toPieces(type, raw, prefixChars)) {
      current.units.push({ text: piece.text, heading: false, blank: false, tablePart: piece.tablePart });
    }
  }
  return { preamble, sections };
}

interface Packed {
  text: string;
  tablePart: boolean;
}

function packSection(units: Unit[]): Packed[] {
  const chunks: Packed[] = [];
  let cur = "";
  let hasBody = false;
  const flush = (): void => {
    if (cur !== "") chunks.push({ text: cur, tablePart: false });
    cur = "";
    hasBody = false;
  };
  for (const unit of units) {
    if (unit.blank) {
      if (cur !== "") cur += unit.text;
      else if (chunks.length > 0) chunks[chunks.length - 1].text += unit.text;
      else cur += unit.text;
      continue;
    }
    if (unit.tablePart) {
      if (hasBody) flush();
      chunks.push({ text: cur + unit.text, tablePart: true });
      cur = "";
      hasBody = false;
      continue;
    }
    if (hasBody && estimateTokens(cur) + estimateTokens(unit.text) > CHUNK_MAX_TOKENS) flush();
    cur += unit.text;
    if (!unit.heading) hasBody = true;
  }
  flush();
  if (chunks.length >= 2) {
    const tail = chunks[chunks.length - 1];
    if (!tail.tablePart && !chunks[chunks.length - 2].tablePart && estimateTokens(tail.text) < CHUNK_MIN_TAIL_TOKENS) {
      chunks.pop();
      chunks[chunks.length - 1].text += tail.text;
    }
  }
  return chunks;
}

const hasBody = (section: Section): boolean => section.units.some((u) => !u.heading && !u.blank);

export function chunkPage(input: ChunkInput): ChunkDraft[] {
  const { spaceName, ancestorTitles, pageTitle, contentMarkdown } = input;
  const space = clipTitle(spaceName);
  const ancestors = ancestorTitles.map(clipTitle);
  const page = clipTitle(pageTitle);
  const drafts: ChunkDraft[] = [];
  const noSection: Omit<Section, "units"> = { headingPath: [], headingIndex: 0, breadcrumbPath: [] };
  const push = (section: Omit<Section, "units">, text: string, breadcrumb: string): void => {
    drafts.push({
      ordinal: drafts.length,
      headingPath: section.headingPath,
      headingIndex: section.headingIndex,
      breadcrumb,
      text,
      contentHash: chunkContentHash(breadcrumb, text),
    });
  };

  if (contentMarkdown.trim() === "") {
    push(noSection, pageTitle, buildBreadcrumb(space, ancestors, page, []));
    return drafts;
  }

  const { preamble, sections } = buildSections(contentMarkdown);
  for (const section of [preamble, ...sections]) {
    if (!hasBody(section)) continue;
    const breadcrumb = buildBreadcrumb(space, ancestors, page, section.breadcrumbPath);
    for (const chunk of packSection(section.units)) push(section, chunk.text, breadcrumb);
  }
  if (drafts.length === 0) push(noSection, contentMarkdown, buildBreadcrumb(space, ancestors, page, []));
  return drafts;
}
