import { Node as TiptapNode, type AnyExtension, type JSONContent, type MarkdownParseHelpers, type MarkdownToken } from "@tiptap/core";

// The table rules of the shared Markdown adapter (ALY-143.7; AC-10, BR-01, D-13, NFR-02). Pure: no React, no editor.
// They reproduce, byte for byte, what the old serializer (components/kb/editor/blocks.ts `serializeTable` over
// the old library) wrote for a simple table, and write every other table flattened, never as `[table]`.
//
//  - Parse: the library's own table tokenizer is replaced by one that never matches; it kept a `|` inside a
//    code span in its cell, markdown-it split there. The stock GFM table tokenizer of marked splits like markdown-it
//    (a `\|` is a literal pipe, rows are padded or cut to the header width). The column alignment is the `kbAlign`
//    attribute of the KB fidelity extension (the old parse rule read `style="text-align"` of the cell).
//  - Simple table (the golden bytes): a header row of `tableHeader`, body rows of `tableCell`, the same width in
//    every row, no span, at most one paragraph per cell with no line break (block images in the cell are written on its
//    line, ALY-167). Rows are `| a | b |` (no padding), the
//    delimiter row is as wide as the header text (at least three dashes) and keeps the alignment colons. A `|` inside
//    the text of a simple cell is written `\|`, as in a flattened one (ALY-167; the old serializer wrote it bare, so a
//    save turned the pipe into a cell boundary).
//  - Any other table is flattened (D-13): blocks of a cell joined with a space, line breaks and control characters
//    written as a space, `|` written `\|`, spans repeated as empty cells, the first row written as the header and the
//    rows padded to the widest one. `onDegrade(info)` is called on EVERY flatten (ALY-137 dedupes it per document).
//  - NFR-02: one pass over the table; the padding of short rows is bounded by the number of cells it started from.

export type TableFlattenReason = "merged-cells" | "multiple-blocks" | "block-content" | "line-break" | "first-row" | "ragged-rows" | "truncated";

/** What a flatten reports: structure only, never the content of the table. */
export interface TableDegradeInfo {
  reasons: TableFlattenReason[];
  rows: number;
  columns: number;
}

export type TableDegradeHandler = (info: TableDegradeInfo) => void;

interface TableRenderHelpers {
  renderChild?: (node: JSONContent, index: number) => string;
  renderChildren: (nodes: JSONContent | JSONContent[], separator?: string) => string;
}

/** Widest table a flatten writes; spans and cells beyond it are dropped (an absurd table, not a real one). */
const MAX_COLUMNS = 1000;
const MAX_SPAN = 1000;
/** Padding of short rows is skipped when it would write more than this many cells over the cells the table has. */
const PADDING_FLOOR = 4096;

const ALIGNMENTS = new Set(["left", "center", "right"]);

// ---- parse -------------------------------------------------------------------------------------------------------------

interface TableCellToken extends MarkdownToken {
  align?: string | null;
}

const alignOf = (value: unknown): "left" | "center" | "right" | null => (typeof value === "string" && ALIGNMENTS.has(value) ? (value as "left" | "center" | "right") : null);

/** The table token of marked as nodes: a header row of `tableHeader`, body rows of `tableCell`, one paragraph per cell. */
export function parseTable(token: MarkdownToken, helpers: MarkdownParseHelpers): JSONContent {
  const alignments = Array.isArray(token.align) ? (token.align as unknown[]) : [];
  const cellsOf = (type: "tableHeader" | "tableCell", cells: TableCellToken[]): JSONContent[] =>
    cells.map((cell, index) => {
      const align = alignOf(alignments[index] ?? cell.align);
      return helpers.createNode(type, align ? { kbAlign: align } : undefined, [helpers.createNode("paragraph", undefined, helpers.parseInline(cell.tokens ?? []))]);
    });
  const rows: JSONContent[] = [];
  const header = Array.isArray(token.header) ? (token.header as TableCellToken[]) : [];
  if (header.length > 0) rows.push(helpers.createNode("tableRow", undefined, cellsOf("tableHeader", header)));
  const body = Array.isArray(token.rows) ? (token.rows as TableCellToken[][]) : [];
  for (const row of body) rows.push(helpers.createNode("tableRow", undefined, cellsOf("tableCell", row)));
  return helpers.createNode("table", undefined, rows);
}

// ---- text helpers --------------------------------------------------------------------------------------------------------

/** The text of a node as ProseMirror's `textContent` sees it (text nodes only), one pass. */
function textContentOf(node: JSONContent): string {
  if (typeof node.text === "string") return node.text;
  let out = "";
  for (const child of node.content ?? []) out += textContentOf(child);
  return out;
}

/** True when a node holds a line break (`hardBreak`, soft or hard) at any depth. */
function hasBreak(node: JSONContent): boolean {
  if (node.type === "hardBreak") return true;
  return (node.content ?? []).some(hasBreak);
}

/** True when a node holds an inline atom that has no text but is written (a raw Markdown span). */
function hasWrittenAtom(node: JSONContent): boolean {
  if (node.type === "kbRawMarkdown") return true;
  return (node.content ?? []).some(hasWrittenAtom);
}

/**
 * True when the blocks of a cell read as one line of inline content: a paragraph, or several blocks that are paragraphs
 * and block images with no two paragraphs side by side (the parse moves an image out of its paragraph, so `a ![x](u) b`
 * is paragraph, image, paragraph). Such a cell is written on one line, images included (ALY-167).
 */
function isInlineSequence(blocks: readonly JSONContent[]): boolean {
  if (blocks.length <= 1) return true;
  let images = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const type = blocks[i].type;
    if (type === "image") images += 1;
    else if (type !== "paragraph" || blocks[i - 1]?.type === "paragraph") return false;
  }
  return images > 0;
}

const spanOf = (value: unknown): number => {
  const number = typeof value === "number" ? Math.floor(value) : 1;
  return Number.isFinite(number) && number > 1 ? Math.min(number, MAX_SPAN) : 1;
};

const alignAttr = (cell: JSONContent): "left" | "center" | "right" | null => alignOf(cell.attrs?.kbAlign);

/** A newline or a control character written as a space (a cell is one line of a row). */
const isLineControl = (code: number): boolean => code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;

/** True when a text holds a newline or any other control character. */
function hasLineControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (isLineControl(text.charCodeAt(i))) return true;
  return false;
}

/** The text with every run of newlines and control characters written as one space (a cell is one line of a row), one pass. */
function oneLine(text: string): string {
  if (!hasLineControl(text)) return text;
  let out = "";
  let inRun = false;
  for (let i = 0; i < text.length; i += 1) {
    if (isLineControl(text.charCodeAt(i))) {
      if (!inRun) out += " ";
      inRun = true;
    } else {
      out += text[i];
      inRun = false;
    }
  }
  return out;
}

/** The delimiter cell of a column: as wide as the header text (at least three), with the alignment colons. */
function delimiterOf(width: number, align: "left" | "center" | "right" | null): string {
  const size = Math.max(3, width);
  if (align === "center") return `:${"-".repeat(size - 2)}:`;
  if (align === "left") return `:${"-".repeat(size - 1)}`;
  if (align === "right") return `${"-".repeat(size - 1)}:`;
  return "-".repeat(size);
}

/** A `|` of a rendered cell is a literal pipe (also inside a code span): `\|`, which the GFM reader turns back into `|`. */
const escapePipes = (text: string): string => text.replace(/\|/g, "\\|");

const rowLine = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;

// ---- the simple table (the golden bytes) -----------------------------------------------------------------------------

/** The rows of a simple table as cell texts, or null when the table must be flattened. Also returns the header widths. */
function simpleRows(node: JSONContent, h: TableRenderHelpers): { rows: string[][]; widths: number[]; aligns: ("left" | "center" | "right" | null)[] } | null {
  const rows: string[][] = [];
  const widths: number[] = [];
  const aligns: ("left" | "center" | "right" | null)[] = [];
  const tableRows = node.content ?? [];
  let columns = -1;
  for (let r = 0; r < tableRows.length; r += 1) {
    const row = tableRows[r];
    const cells = row.content ?? [];
    if (row.type !== "tableRow" || cells.length === 0 || (columns >= 0 && cells.length !== columns)) return null;
    columns = cells.length;
    const expected = r === 0 ? "tableHeader" : "tableCell";
    const texts: string[] = [];
    for (const cell of cells) {
      if (cell.type !== expected || spanOf(cell.attrs?.colspan) > 1 || spanOf(cell.attrs?.rowspan) > 1) return null;
      const blocks = cell.content ?? [];
      if (!isInlineSequence(blocks)) return null;
      const parts: string[] = [];
      let plain = "";
      for (const block of blocks) {
        const blockText = textContentOf(block);
        plain += blockText;
        if (hasBreak(block)) return null;
        // A block image is written as its own Markdown, on the line of the cell (the old serializer wrote an empty cell).
        if (block.type === "image") {
          parts.push(h.renderChild ? h.renderChild(block, 0) : h.renderChildren([block]));
          continue;
        }
        if (block.type !== "paragraph" && blockText.trim() !== "") return null;
        if (blockText.trim() !== "" || hasWrittenAtom(block)) {
          if (block.type !== "paragraph") return null;
          parts.push(h.renderChild ? h.renderChild(block, 0) : h.renderChildren([block]));
        }
      }
      let text = parts.join(" ");
      if (hasLineControl(text)) return null;
      text = escapePipes(text);
      if (r === 0) widths.push(plain.length);
      if (r === 0) aligns.push(alignAttr(cell));
      texts.push(text);
    }
    rows.push(texts);
  }
  return rows.length > 0 ? { rows, widths, aligns } : null;
}

// ---- the flattened table ------------------------------------------------------------------------------------------------

/** One cell of a flattened table as a single line: blocks joined with a space, `|` written `\|`. */
function flatCell(cell: JSONContent, h: TableRenderHelpers): { text: string; width: number } {
  const parts: string[] = [];
  const plain: string[] = [];
  for (const block of cell.content ?? []) {
    // A line break inside a paragraph is a space in a cell.
    const flat: JSONContent = hasBreak(block) ? withoutBreaks(block) : block;
    const text = textContentOf(flat);
    if (text.trim() === "" && !hasWrittenAtom(flat) && flat.type !== "image") continue;
    const rendered = h.renderChild ? h.renderChild(flat, 0) : h.renderChildren([flat]);
    parts.push(rendered);
    plain.push(text);
  }
  const text = escapePipes(oneLine(parts.join(" "))).trim();
  return { text, width: oneLine(plain.join(" ")).length };
}

/** A copy of a node with every line break replaced by a space. */
function withoutBreaks(node: JSONContent): JSONContent {
  if (!node.content) return node;
  return { ...node, content: node.content.map((child) => (child.type === "hardBreak" ? { type: "text", text: " " } : withoutBreaks(child))) };
}

interface Flattened {
  grid: string[][];
  widths: number[];
  aligns: ("left" | "center" | "right" | null)[];
  columns: number;
  sourceCells: number;
  /** A span was not expanded because the cells it would write exceed the budget. */
  truncated: boolean;
}

/** The most cells the spans of a table may add: as many as the padding budget (max(4096, 4 x the cells it has)). */
const spanBudget = (sourceCells: number): number => Math.max(PADDING_FLOOR, 4 * sourceCells);

/** The grid of a table: spans repeated as empty cells, columns cut at `MAX_COLUMNS`. */
function toGrid(node: JSONContent, h: TableRenderHelpers): Flattened {
  const grid: string[][] = [];
  const widths: number[] = [];
  const aligns: ("left" | "center" | "right" | null)[] = [];
  let carry: number[] = [];
  let columns = 0;
  let sourceCells = 0;
  for (const row of node.content ?? []) sourceCells += row.content?.length ?? 0;
  const budget = spanBudget(sourceCells);
  let extra = 0;
  let truncated = false;
  (node.content ?? []).forEach((row, r) => {
    const cells = row.type === "tableRow" ? (row.content ?? []) : [];
    const line: string[] = [];
    const next: number[] = [];
    let c = 0;
    // The slots a rowspan of an earlier row still holds are empty cells here.
    const skipHeld = () => {
      while (c < MAX_COLUMNS && (carry[c] ?? 0) > 0) {
        line[c] = "";
        if (carry[c] > 1) next[c] = carry[c] - 1;
        c += 1;
      }
    };
    for (const cell of cells) {
      skipHeld();
      if (c >= MAX_COLUMNS) break;
      let colspan = spanOf(cell.attrs?.colspan);
      let rowspan = spanOf(cell.attrs?.rowspan);
      // The empty cells a span writes are bounded in total; past the budget a span stays one cell.
      const cost = colspan - 1 + (rowspan > 1 ? colspan * (rowspan - 1) : 0);
      if (cost > 0) {
        if (extra + cost > budget) {
          colspan = 1;
          rowspan = 1;
          truncated = true;
        } else {
          extra += cost;
        }
      }
      const { text, width } = flatCell(cell, h);
      line[c] = text;
      if (r === 0) {
        widths[c] = width;
        aligns[c] = alignAttr(cell);
      }
      for (let k = 1; k < colspan && c + k < MAX_COLUMNS; k += 1) line[c + k] = "";
      if (rowspan > 1) for (let k = 0; k < colspan && c + k < MAX_COLUMNS; k += 1) next[c + k] = rowspan - 1;
      c += colspan;
    }
    skipHeld();
    // Slots held below the last cell of the row.
    for (let k = c; k < carry.length && k < MAX_COLUMNS; k += 1) {
      if ((carry[k] ?? 0) > 0) {
        line[k] = "";
        if (carry[k] > 1) next[k] = carry[k] - 1;
      }
    }
    carry = next;
    columns = Math.max(columns, line.length);
    grid.push(line);
  });
  return { grid, widths, aligns, columns, sourceCells, truncated };
}

function flattenedMarkdown(node: JSONContent, h: TableRenderHelpers, onDegrade: TableDegradeHandler | undefined, reasons: Set<TableFlattenReason>): string {
  const { grid, widths, aligns, columns, sourceCells, truncated } = toGrid(node, h);
  if (truncated) reasons.add("truncated");
  if (columns === 0) return "";
  onDegrade?.({ reasons: [...reasons], rows: grid.length, columns });
  // Short rows are padded to the widest one unless that would write far more cells than the table has (a table of
  // one very wide row and many short ones); a missing trailing cell is an empty cell for the reader of the table anyway.
  const padAll = grid.length * columns <= spanBudget(sourceCells);
  const lines = grid.map((line, r) => {
    const size = r === 0 || padAll ? columns : line.length;
    const cells: string[] = [];
    for (let c = 0; c < size; c += 1) cells.push(line[c] ?? "");
    return rowLine(cells);
  });
  const delimiters: string[] = [];
  for (let c = 0; c < columns; c += 1) delimiters.push(delimiterOf(widths[c] ?? 0, aligns[c] ?? null));
  lines.splice(1, 0, `| ${delimiters.join(" | ")} |`);
  return lines.join("\n");
}

/** Why a table is not simple, for the report of the flatten. */
function reasonsOf(node: JSONContent): Set<TableFlattenReason> {
  const reasons = new Set<TableFlattenReason>();
  const rows = node.content ?? [];
  const width = rows[0]?.content?.length ?? 0;
  const merged = rows.some((row) => (row.content ?? []).some((cell) => spanOf(cell.attrs?.colspan) > 1 || spanOf(cell.attrs?.rowspan) > 1));
  rows.forEach((row, r) => {
    const cells = row.content ?? [];
    // Spans make rows hold fewer cells on purpose; only a table without them is ragged.
    if (cells.length !== width && !merged) reasons.add("ragged-rows");
    for (const cell of cells) {
      if (cell.type !== (r === 0 ? "tableHeader" : "tableCell")) reasons.add("first-row");
      if (spanOf(cell.attrs?.colspan) > 1 || spanOf(cell.attrs?.rowspan) > 1) reasons.add("merged-cells");
      const blocks = cell.content ?? [];
      if (!isInlineSequence(blocks)) reasons.add("multiple-blocks");
      if (blocks.some((block) => block.type !== "paragraph" && textContentOf(block).trim() !== "")) reasons.add("block-content");
      if (blocks.some(hasBreak)) reasons.add("line-break");
    }
  });
  // A table that is simple except for what the written text turned out to hold (a control character).
  if (reasons.size === 0) reasons.add("line-break");
  return reasons;
}

/**
 * The Markdown of a `table` node: the golden bytes for a simple table, the flattened form (and `onDegrade`) for any
 * other. The two never share state; the result has no trailing newline (the library separates blocks).
 */
export function renderTable(node: JSONContent, h: TableRenderHelpers, onDegrade?: TableDegradeHandler, plain = false): string {
  const simple = simpleRows(node, h);
  if (!simple) return flattenedMarkdown(node, h, onDegrade, reasonsOf(node));
  const { rows, widths, aligns } = simple;
  const lines = rows.map(rowLine);
  // The stock writer (no KB fidelity) wrote `---` under every column.
  lines.splice(1, 0, `| ${widths.map((width, c) => (plain ? "---" : delimiterOf(width, aligns[c]))).join(" | ")} |`);
  return lines.join("\n");
}

/** The table extension with the adapter's parse and render rules; every other extension is returned as it is. */
export function withTableRules(extension: AnyExtension, onDegrade: TableDegradeHandler | undefined, plain = false): AnyExtension {
  if (!(extension instanceof TiptapNode) || extension.name !== "table") return extension;
  const safeDegrade: TableDegradeHandler | undefined = onDegrade
    ? (info) => {
        try {
          onDegrade(info);
        } catch {
          // A failing observer never changes what is written.
        }
      }
    : undefined;
  return extension.extend({
    // The stock tokenizer keeps a `|` of a code span inside its cell; marked's own GFM table splits there, like
    // markdown-it. An undefined field would fall back to the parent's, so the tokenizer is replaced by one that
    // never matches (the Markdown manager registers it as a marked extension).
    markdownTokenizer: { name: "kbTableStock", level: "block" as const, start: () => -1, tokenize: () => undefined },
    parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) => parseTable(token, helpers),
    renderMarkdown: (node, helpers) => renderTable(node, helpers, safeDegrade, plain),
  });
}
