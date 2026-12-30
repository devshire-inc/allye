import type { JSONContent } from "@tiptap/core";
import type { Token } from "marked";

// The stable output rules of the shared Markdown adapter (ALY-143.4; AC-04, AC-14, BR-01, D-11, D-21). Pure: no
// React, no editor. They reproduce, byte for byte, what the old serializer (the old library 0.9.0, over
// prosemirror-markdown) wrote for lists and for the end of a document. The golden file is the contract.
//
//  - Lists: the `loose` flag of a list token becomes the `tight` attribute (parse side, `tightFromToken`); the
//    serializer writes `tight` lists with one line between items and loose ones with a blank line, with the marker
//    and indent widths of the old library (`renderListMarkdown`, `renderListItemMarkdown`).
//  - The `-`/`*` alternation of adjacent bullet lists (and `.`/`)` of adjacent ordered lists) lives in exactly ONE
//    place: `prepareDocForSerialization`, the JSON pre-pass the adapter runs before `manager.serialize` (D-11).
//    It writes the run position of every bullet and ordered list as `attrs.runIndex`; the renderers only read it.
//  - The end of the document: `finalizeOutput` is the single string post-pass (D-21), and nothing else here
//    touches text.

/** How the final newline of the output is decided. `follow-input` is the KB convention of the old editor. */
export type FinalNewlineMode = "always" | "follow-input";

export interface OutputRules {
  /** The stable output: bullet markers alternate along a run of adjacent lists and the final newline is normalized. */
  stable: boolean;
  /** Only read when `stable`: `follow-input` keeps a missing final newline missing (v2 and the KB), `always` adds it. */
  finalNewline: FinalNewlineMode;
}

const LIST_TYPES = new Set(["bulletList", "orderedList", "taskList"]);
const isList = (type: string | undefined): boolean => type !== undefined && LIST_TYPES.has(type);

/** True when the whole-document input a parse received had content but no final `\n` (a lone `\r` does not count). */
export const lacksFinalNewline = (markdown: string): boolean => markdown.trim() !== "" && !/\n$/.test(markdown);

/** Strips trailing newlines in one backwards scan (a `/\n+$/` is quadratic on long newline runs). */
function trimTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

/**
 * The single post-pass over the serialized string. Stable: a blank document is empty and the body ends with exactly
 * one newline, unless the rule is `follow-input` and the last parsed document had none. Not stable: untouched.
 */
export function finalizeOutput(markdown: string, rules: OutputRules, inputLacksFinalNewline: boolean): string {
  if (!rules.stable) return markdown;
  if (markdown.trim() === "") return "";
  const body = trimTrailingNewlines(markdown);
  return rules.finalNewline === "follow-input" && inputLacksFinalNewline ? body : `${body}\n`;
}

// ---- the JSON pre-pass ---------------------------------------------------------------------------------------------

const isEmptyParagraph = (node: JSONContent): boolean => node.type === "paragraph" && (node.content === undefined || node.content.length === 0);

/**
 * The pre-pass over `editor.getJSON()`, on a copy:
 *  - `attrs.runIndex` on every bullet and ordered list: its position along the run of adjacent siblings of the same type (counted on
 *    the original siblings, as the old serializer did, so a blank paragraph between two lists breaks the run);
 *  - `attrs.marker` on bullet lists (stable only: `-` then `*`, alternating) and ordered lists (`.` then `)`);
 *  - the blank paragraphs of the document are dropped (the old serializer wrote nothing for them).
 */
export function prepareDocForSerialization(doc: JSONContent, rules: Pick<OutputRules, "stable">): JSONContent {
  const walk = (node: JSONContent, isDoc: boolean): JSONContent => {
    if (!node.content) return node;
    const children = node.content;
    let run = 0;
    const marked = children.map((child, index) => {
      const next = walk(child, false);
      // Position along the run of adjacent siblings of the same type, one running counter for the whole loop.
      run = index > 0 && children[index - 1].type === child.type ? run + 1 : 0;
      // Task lists are left out: the library's task tokenizer ends a list at a blank line, so a loose task list
      // arrives as adjacent lists that must be written back as one blank line apart.
      // The stock task list (no `tight` attribute in the schema) was written loose by the old serializer.
      if (child.type === "taskList" && !rules.stable) return { ...next, attrs: { ...next.attrs, tight: false } };
      if (child.type !== "bulletList" && child.type !== "orderedList") return next;
      const attrs: Record<string, unknown> = { ...next.attrs, runIndex: run };
      if (child.type === "bulletList" && rules.stable) attrs.marker = run % 2 === 1 ? "*" : "-";
      if (child.type === "orderedList") attrs.marker = run % 2 === 1 ? ")" : ".";
      return { ...next, attrs };
    });
    if (!isDoc) return { ...node, content: marked };
    return { ...node, content: marked.filter((child) => !isEmptyParagraph(child)) };
  };
  return walk(doc, true);
}

// ---- spaces at the edge of a link or a code span -------------------------------------------------------------------

// The library moves the spaces at the edge of a marked text outside every mark. The old serializer did that for
// emphasis, strong and strike only: a link and a code span kept their spaces (`[a ](url)`, `` `  x` ``). The spaces at
// the edge of such a text are swapped for private-use characters while the library writes, then swapped back.
const PROTECTED_MARKS = new Set(["link", "code"]);
const SPACE = "\uE000";
const TAB = "\uE001";
const PROTECTED_CHARS = /[\uE000\uE001]/;

const hasProtectedMark = (node: JSONContent): boolean => (node.marks ?? []).some((mark) => PROTECTED_MARKS.has(typeof mark === "string" ? mark : mark.type));
const protectEdge = (run: string): string => run.replace(/ /g, SPACE).replace(/\t/g, TAB);

/** True when the document already holds a private-use character the swap would confuse with its own (text, attributes, mark attributes). */
function holdsSentinel(node: JSONContent): boolean {
  if (typeof node.text === "string" && PROTECTED_CHARS.test(node.text)) return true;
  if (node.attrs && PROTECTED_CHARS.test(JSON.stringify(node.attrs))) return true;
  if (node.marks && PROTECTED_CHARS.test(JSON.stringify(node.marks))) return true;
  return (node.content ?? []).some(holdsSentinel);
}

/**
 * `doc` with the edge spaces of link and code texts protected (on a copy). `swapped` is false when nothing was
 * replaced, or when the document already holds a sentinel and cannot be protected safely: the output must then be left as it is.
 */
export function protectMarkEdges(doc: JSONContent): { doc: JSONContent; swapped: boolean } {
  if (holdsSentinel(doc)) return { doc, swapped: false };
  let swapped = false;
  const walk = (node: JSONContent): JSONContent => {
    if (node.type === "text" && typeof node.text === "string" && hasProtectedMark(node)) {
      const text = node.text.replace(/^[ \t]+/, protectEdge).replace(/[ \t]+$/, protectEdge);
      if (text === node.text) return node;
      swapped = true;
      return { ...node, text };
    }
    return node.content ? { ...node, content: node.content.map(walk) } : node;
  };
  const protectedDoc = walk(doc);
  return { doc: protectedDoc, swapped };
}

/** Puts the protected spaces back. */
export const restoreMarkEdges = (markdown: string): string => markdown.replace(/\uE000/g, " ").replace(/\uE001/g, "\t");

// ---- list rendering --------------------------------------------------------------------------------------------------

/** The slice of the library's render helpers the list renderers use. */
export interface ListRenderHelpers {
  renderChild?: (node: JSONContent, index: number) => string;
  renderChildren: (nodes: JSONContent | JSONContent[], separator?: string) => string;
}

const renderChildOf = (h: ListRenderHelpers, node: JSONContent, index: number): string => (h.renderChild ? h.renderChild(node, index) : h.renderChildren([node]));

export interface ListRenderContext {
  meta?: { parentAttrs?: Record<string, unknown> };
}

const isTight = (attrs: Record<string, unknown> | undefined): boolean => attrs?.tight !== false;

interface ListTokenLike {
  type?: string;
  loose?: boolean;
  raw?: string;
  items?: ListItemTokenLike[];
  tokens?: Token[];
}
interface ListItemTokenLike {
  raw?: string;
  tokens?: Token[];
  nestedTokens?: Token[];
}

const looseCache = new WeakMap<object, boolean>();

/** True when a block inside a list item would be rendered with a `<p>` (a quote's paragraph, a loose nested list). */
function holdsParagraph(tokens: readonly Token[] | undefined): boolean {
  return (tokens ?? []).some((token) => {
    if (token.type === "paragraph") return true;
    if (token.type === "list" || token.type === "taskList") return isLooseList(token);
    return holdsParagraph((token as { tokens?: Token[] }).tokens);
  });
}

/**
 * The flag of a list token without one (the ordered and task tokenizers of the library): from its items, in one
 * pass, without lexing again. Items are loose when one that is not the last ends with a blank line, or when one
 * holds two paragraphs. (Their inline paragraph is always a `paragraph` token, so it says nothing by itself.)
 */
function ownLooseness(token: ListTokenLike): boolean {
  if (token.loose !== undefined) return token.loose;
  const items = token.items ?? [];
  return items.some((item, index) => (index < items.length - 1 && typeof item.raw === "string" && item.raw.endsWith("\n")) || (item.tokens ?? []).filter((child) => child.type === "paragraph").length > 1);
}

/**
 * The `loose` flag of a list token, as the old editor saw it (D-11): the old parser asked the rendered HTML
 * whether the list holds any `<p>`, at any depth, so a list is loose when its own token is loose OR a block inside
 * one of its items (a nested loose list, a quote) holds a paragraph. Computed once per token (memoized), so a deep
 * nesting is linear. The inline paragraph directly under an item is the item's own text and says nothing.
 */
export function isLooseList(listToken: object): boolean {
  const cached = looseCache.get(listToken);
  if (cached !== undefined) return cached;
  const token = listToken as ListTokenLike;
  const loose =
    ownLooseness(token) ||
    (token.items ?? []).some((item) => [...(item.tokens ?? []), ...(item.nestedTokens ?? [])].some((child) => child.type !== "paragraph" && child.type !== "text" && holdsParagraph([child])));
  looseCache.set(listToken, loose);
  return loose;
}

/** Adds `tight` (the negation of the token's `loose` flag, D-11; no flag means tight) to the parsed list node(s). */
export function withTight<T>(result: T, loose: boolean): T {
  const apply = (node: unknown): unknown => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return node;
    const json = node as JSONContent;
    if (!isList(json.type)) return node;
    return { ...json, attrs: { ...json.attrs, tight: !loose } };
  };
  return (Array.isArray(result) ? result.map(apply) : apply(result)) as T;
}

/** Indents every non-empty line (blank lines stay empty, as the old serializer wrote them). */
const indentLines = (lines: string[], indent: string): string[] => lines.map((line) => (line === "" ? "" : indent + line));

/**
 * A whole list: each item is prefixed with its marker and its continuation lines are indented by the marker width;
 * items are separated by a line break when the list is tight and by a blank line when it is loose. A list that
 * follows a list of the same type gets one more line break (the old serializer wrote two blank lines).
 */
export function renderListMarkdown(node: JSONContent, h: ListRenderHelpers): string {
  const items = node.content ?? [];
  if (items.length === 0) return "";
  const ordered = node.type === "orderedList";
  const start = typeof node.attrs?.start === "number" && node.attrs.start > 0 ? node.attrs.start : 1;
  const width = ordered ? String(start + items.length - 1).length : 0;
  const bulletMarker = node.type === "bulletList" && node.attrs?.marker === "*" ? "*" : "-";
  const delimiter = node.attrs?.marker === ")" ? ")" : ".";
  const rendered = items.map((item, index) => {
    const number = String(start + index);
    const prefix = ordered ? `${" ".repeat(width - number.length)}${number}${delimiter} ` : `${bulletMarker} `;
    const [first = "", ...rest] = renderChildOf(h, item, index).split("\n");
    return [prefix + first, ...indentLines(rest, " ".repeat(ordered ? width + 2 : 2))].join("\n");
  });
  const body = rendered.join(isTight(node.attrs) ? "\n" : "\n\n");
  return typeof node.attrs?.runIndex === "number" && node.attrs.runIndex > 0 ? `\n${body}` : body;
}

/**
 * The content of one list item (no marker, no indent: the list adds them). Blocks are separated by a blank line,
 * except a list that follows another block inside a tight list, which follows it directly. A task item starts
 * with its checkbox.
 */
export function renderListItemMarkdown(node: JSONContent, h: ListRenderHelpers, ctx: ListRenderContext): string {
  const blocks = node.content ?? [];
  const tight = isTight(ctx.meta?.parentAttrs);
  let out = "";
  let previousType: string | undefined;
  blocks.forEach((block, index) => {
    const text = renderChildOf(h, block, index);
    if (text === "") return;
    if (previousType !== undefined) out += isList(block.type) && tight && previousType !== block.type ? "\n" : "\n\n";
    out += text;
    previousType = block.type;
  });
  if (node.type !== "taskItem") return out;
  return `${node.attrs?.checked ? "[x]" : "[ ]"} ${out}`;
}
