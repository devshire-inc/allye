import { MarkdownManager } from "@tiptap/markdown";
import type { JSONContent } from "@tiptap/core";
import { Tokenizer, type MarkedExtension } from "marked";

// The text rules of the shared Markdown adapter (ALY-143.4; AC-13, D-21, BR-01). ONE module, pure: no React, no
// editor. They reproduce what the old serializer wrote for text (the old library 0.9.0 over prosemirror-markdown,
// with the v2 stable text node), byte for byte; the golden file is the contract.
//
// The library renders a text node outside its node hooks: `renderNodeToMarkdown` and `renderNodesWithMarkBoundaries`
// both call `manager.encodeTextForMarkdown(text, node, parentNode)`. That method is the only seam, so the adapter's
// own private manager gets an instance-level override (`installTextRules`); no prototype is patched, and
// `text-rules-seam.test.ts` fails loudly when the pinned library stops exposing it.
//
//  Serialize (per text node, in `encodeText`):
//   - `<` and `>` become `&lt;` and `&gt;` (the entity rule); `&` is written as it is, except when it starts what the
//     parse side reads as an entity (`&lt;` as text, from `&amp;lt;`): that one is `&amp;` so a save keeps the text (ALY-167);
//   - the escape set of prosemirror-markdown (`` ` * \ ~ [ ] _ ``, `_` kept between two word characters) and, at the
//     start of a block, the characters that would open one (`+ `, `-`, `*`, `>`, `#`, `1.`);
//   - stable only: spec anchors (`[AC-01]`, ...) and `[NEEDS CLARIFICATION]` are written verbatim.
//  Parse:
//   - `decodeNamedEntities` (a tokenizer of the private Marked) decodes the named entities the library does not
//     (it handles numeric ones and lt, gt, quot, amp); only the entity text itself is ever decoded;
//   - `trimInlineEdges` trims the first and last text of a paragraph or heading as markdown-it did (JS `trim`: NBSP
//     and BOM included).

/** A link whose text is its own URL is written as an autolink (`<https://x>`). */
export function isPlainUrlLink(href: string, title: unknown, markText: unknown): boolean {
  return !title && /^\w+:/.test(href) && markText === href;
}

/** An entity-shaped run; the `&` of one the parse side decodes (`decodeOne` changes it) must be written `&amp;`. */
const ENTITY_START = /&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;

/** Markers kept verbatim: spec anchors and `[NEEDS CLARIFICATION]` (not before `(`, `:` or `[`). */
const VERBATIM_RE = /\[(?:(?:BR|AC|D|NFR|Q)-\d{2,}|NEEDS CLARIFICATION)\](?![(:[])/gi;

/** prosemirror-markdown `MarkdownSerializerState.esc`, without `escapeExtraCharacters` (never set by the old editor). */
export function esc(str: string, startOfLine: boolean): string {
  let out = str.replace(/[`*\\~[\]_]/g, (match, index: number) => (match === "_" && index > 0 && index + 1 < str.length && /\w/.test(str[index - 1]) && /\w/.test(str[index + 1]) ? match : `\\${match}`));
  if (startOfLine) out = out.replace(/^(\+[ ]|[-*>])/, "\\$&").replace(/^(\s*)(#{1,6})(\s|$)/, "$1\\$2$3").replace(/^(\s*\d+)\.\s/, "$1\\. ");
  return out;
}

export interface TextRuleOptions {
  /** Stable output: spec anchors and `[NEEDS CLARIFICATION]` stay unescaped. */
  verbatimAnchors: boolean;
  /** The text starts a line: the first inline content of its block, or right after a hard break. */
  atBlockStart: boolean;
  /**
   * The first character the next sibling will write (`(`, `:` or `[` after an anchor would turn it into a link or a
   * definition, so that anchor is escaped). Known limit: only an unmarked next text or a link mark is seen; a sibling
   * that is not a text (an image, an inline node) is not inspected.
   */
  nextChar?: string;
}

/**
 * The Markdown of one text node (not code). Every line of the text after an embedded newline starts a line, so the
 * block openers (`# `, `- `, `1.`, ...) are escaped there too; the first line starts one only when `atBlockStart`.
 */
export function encodeText(text: string, { verbatimAnchors, atBlockStart, nextChar }: TextRuleOptions): string {
  const value = text.replace(ENTITY_START, (match) => (decodeOne(match) === match ? match : "&amp;" + match.slice(1))).replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let start = atBlockStart;
  let out = "";
  const write = (chunk: string, escape: boolean) => {
    if (!chunk) return;
    out += escape ? chunk.split("\n").map((line, index) => esc(line, index > 0 || start)).join("\n") : chunk;
    start = chunk.endsWith("\n");
  };
  if (!verbatimAnchors) {
    write(value, true);
    return out;
  }
  let last = 0;
  for (const match of value.matchAll(VERBATIM_RE)) {
    write(value.slice(last, match.index), true);
    const end = match.index + match[0].length;
    // The lookahead of the pattern only sees this node: at its end, the next sibling decides.
    write(match[0], end === value.length && nextChar !== undefined && "(:[".includes(nextChar));
    last = end;
  }
  write(value.slice(last), true);
  return out;
}

interface TextSeam {
  codeTypes?: ReadonlySet<string>;
  encodeTextForMarkdown: (text: string, node: JSONContent, parentNode?: JSONContent) => string;
}

/**
 * Installs the text rules on ONE manager instance (the adapter's own private one): an own property that shadows the
 * library's `encodeTextForMarkdown`, so no prototype is patched. The method is `private` in the library's typings,
 * hence the cast; `text-rules-seam.test.ts` pins that it exists and is the call path. Text inside code (a code
 * block, a code mark) is left untouched, as the library does.
 */
export function installTextRules(manager: MarkdownManager, rules: { stable: boolean }): void {
  const seam = manager as unknown as TextSeam;
  // Position of a node among its siblings, built once per parent (a linear scan per text would be quadratic).
  const positions = new WeakMap<object, Map<JSONContent, number>>();
  const indexIn = (siblings: JSONContent[], node: JSONContent): number => {
    let map = positions.get(siblings);
    if (!map) {
      map = new Map(siblings.map((sibling, index) => [sibling, index]));
      positions.set(siblings, map);
    }
    return map.get(node) ?? -1;
  };
  const firstCharOf = (sibling: JSONContent | undefined): string | undefined => {
    if (sibling?.type !== "text") return undefined;
    const marks = sibling.marks ?? [];
    if (marks.some((mark) => (typeof mark === "string" ? mark : mark.type) === "link")) return "[";
    return marks.length === 0 ? sibling.text?.[0] : undefined;
  };
  seam.encodeTextForMarkdown = (text, node, parentNode) => {
    const codeTypes = seam.codeTypes;
    const inCode = (parentNode?.type !== undefined && codeTypes?.has(parentNode.type) === true) || (node.marks ?? []).some((mark) => codeTypes?.has(typeof mark === "string" ? mark : mark.type) === true);
    if (inCode) return text;
    // The text of an autolink is the URL, written unescaped between `<` and `>`.
    const link = (node.marks ?? []).find((mark) => typeof mark !== "string" && mark.type === "link");
    if (link && typeof link !== "string" && isPlainUrlLink(String(link.attrs?.href ?? ""), link.attrs?.title, text)) return text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const siblings = parentNode?.content;
    const index = siblings ? indexIn(siblings, node) : -1;
    // An ATX heading writes its `#` prefix first, so its inline content is not at the start of a block (a setext heading is).
    const setext = parentNode?.attrs?.setext;
    const atxHeading = parentNode?.type === "heading" && !((Number(parentNode.attrs?.level) === 1 && setext === "=") || (Number(parentNode.attrs?.level) === 2 && setext === "-"));
    const atBlockStart = (index === 0 && !atxHeading) || (index > 0 && siblings?.[index - 1].type === "hardBreak");
    return encodeText(text, { verbatimAnchors: rules.stable, atBlockStart, nextChar: index >= 0 ? firstCharOf(siblings?.[index + 1]) : undefined });
  };
}

// ---- parse side -----------------------------------------------------------------------------------------------------

const BASIC_ENTITIES = new Set(["lt", "gt", "quot", "amp"]);
let decoder: HTMLTextAreaElement | null = null;
const decoded = new Map<string, string>();

/** The character of one named entity such as `&copy;`, or the entity itself when it is unknown (or there is no DOM). */
function decodeOne(entity: string): string {
  const known = decoded.get(entity);
  if (known !== undefined) return known;
  if (typeof document === "undefined") return entity;
  decoder ??= document.createElement("textarea");
  // `entity` is `&` + letters/digits + `;`: nothing that could open a tag ever reaches the parser.
  decoder.innerHTML = entity;
  const value = decoder.value.length > 0 ? decoder.value : entity;
  if (decoded.size < 4096) decoded.set(entity, value);
  return value;
}

/** Decodes every entity of a string (numeric and named), as markdown-it's `unescapeAll` did for link destinations. */
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match) => decodeOne(match));
}

/**
 * Decodes the named entities of a text other than the four the library decodes itself (it matches them in lower
 * case only). `&LT;`, `&GT;`, `&QUOT;` and `&AMP;` are rewritten to the lower-case form so the library decodes them
 * exactly once, as the old DOM-based parser did: `&AMP;lt;` must not become `<`.
 */
export function decodeNamedEntities(text: string): string {
  return text.replace(/&([a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, name: string) => {
    const lower = name.toLowerCase();
    if (BASIC_ENTITIES.has(lower)) return `&${lower};`;
    return decodeOne(match);
  });
}

const STRIKE_SCAN_BUDGET = 64;
const strikeBudgets = new WeakMap<object, { failed: number; rest: number }>();

/**
 * The Marked extension of the private instance: the inline text tokenizer decodes named entities. (`walkTokens` is not
 * run by the lexer the library drives, so the tokenizer itself is wrapped; the default one still does the work.)
 */
export const decodeEntitiesExtension: MarkedExtension = {
  tokenizer: {
    // markdown-it's strikethrough needs `~~`; marked (GFM) also takes `~x~`, which stays literal text here.
    // Linear time (ALY-143.10; NFR-02). Like the emphasis rule
    // (safety.ts), each lexer and inline source gets STRIKE_SCAN_BUDGET FAILED scans (the source is told apart by a
    // longer rest than at the previous call); a successful scan and an opener the rule rejects outright spend nothing,
    // and once the budget is spent the remaining tildes stay literal text.
    del(this: Tokenizer, src: string) {
      if (!/^~~[^\s~]/.test(src)) return undefined;
      let entry = strikeBudgets.get(this.lexer);
      if (!entry || src.length > entry.rest) strikeBudgets.set(this.lexer, (entry = { failed: 0, rest: src.length }));
      entry.rest = src.length;
      if (entry.failed >= STRIKE_SCAN_BUDGET) return undefined;
      const token = Tokenizer.prototype.del.call(this, src);
      if (token && token.raw.startsWith("~~")) return token;
      entry.failed += 1;
      return undefined;
    },
    inlineText(this: Tokenizer, src: string) {
      const token = Tokenizer.prototype.inlineText.call(this, src);
      if (token && token.text.includes("&")) token.text = decodeNamedEntities(token.text);
      return token;
    },
  },
};

const TRIMMED_BLOCKS = new Set(["paragraph", "heading"]);

/**
 * Trims the start of the first text and the end of the last text of every paragraph and heading, when that text
 * carries no mark: markdown-it trimmed the raw source line, so a leading code span or a trailing link keeps its
 * spaces.
 */
export function trimInlineEdges(node: JSONContent): JSONContent {
  if (!node.content) return node;
  const content = node.content.map(trimInlineEdges);
  if (node.type === undefined || !TRIMMED_BLOCKS.has(node.type) || content.length === 0) return { ...node, content };
  const trimmed = [...content];
  const plain = (child: JSONContent): boolean => child.type === "text" && typeof child.text === "string" && (child.marks ?? []).length === 0;
  const first = trimmed[0];
  if (plain(first)) trimmed[0] = { ...first, text: (first.text as string).trimStart() };
  const lastIndex = trimmed.length - 1;
  const last = trimmed[lastIndex];
  if (plain(last)) trimmed[lastIndex] = { ...last, text: (trimmed[lastIndex].text as string).trimEnd() };
  return { ...node, content: trimmed.filter((child) => child.type !== "text" || (child.text ?? "") !== "") };
}
