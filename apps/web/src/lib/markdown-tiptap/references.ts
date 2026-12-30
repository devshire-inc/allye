import { Mark, Node as TiptapNode, type AnyExtension, type JSONContent, type MarkdownParseHelpers, type MarkdownToken } from "@tiptap/core";
import type { Lexer, MarkedExtension, Token, Tokenizer, TokenizerThis, TokensList } from "marked";

import { isAcceptedByMarkdownIt, LabelMap, normalizeLinkTarget } from "./safety";
import { esc } from "./text-rules";

// The reference rules of the shared Markdown adapter (ALY-143.7; AC-09, BR-01, D-22, NFR-02). Pure: no React, no
// editor. They reproduce, byte for byte, what the old pipeline (the reference block rule and the link and image
// rules of components/kb/editor/blocks.ts) wrote for reference definitions and reference-style links and images.
//
//  - Definitions: a block tokenizer of the private Marked claims a run of adjacent definitions (no blank line
//    between them) as ONE `kbRefDefs` token holding their source verbatim, and registers each label in the lexer's
//    own table (first definition wins, as before), so the links that use them still resolve. A definition never
//    interrupts a paragraph (the stock rule of marked then keeps it in the paragraph).
//  - A definition whose target markdown-it refuses (`javascript:`, ...) is not a definition: the line stays a paragraph.
//  - Links and images: the style of the source is read from the token's raw text (`full:<label>`, `collapsed:`,
//    `shortcut:`) into the allowlisted `ref` attribute (D-22: safety.ts `PAYLOAD_PATTERNS.ref`, applied by the one
//    choke point at parse and at render). Target validation is the one of ALY-143.5 (the rules below wrap the
//    already-safe ones and only add the attribute to what they produced).
//  - Output: while the definition a `ref` points to still exists and still matches the target and the title, the
//    link is written back in its original style; otherwise in the inline form. The definitions are those of the
//    document being written, keyed by `LabelMap` (no prototype risk for `__proto__`, `constructor`, ...).

// ---- the block tokenizer -------------------------------------------------------------------------------------------------

const trimTrailingNewlines = (text: string): string => {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end -= 1;
  return end === text.length ? text : text.slice(0, end);
};

/** True when a line may open a definition: up to three spaces, then `[`. */
function mayOpenDefinition(src: string): boolean {
  let i = 0;
  while (i < 3 && src.charCodeAt(i) === 32) i += 1;
  return src.charCodeAt(i) === 91;
}

/**
 * The lexer of the document being parsed. The parse is synchronous, so the token list the library hands to
 * `parseMarkdown` belongs to it; the list rules use it to lex again the inline text of items the library lexed too early.
 */
let activeLexer: Lexer | null = null;

/** Forgets the lexer once a parse is over (the adapter calls it in a `finally`). */
export function clearActiveLexer(): void {
  activeLexer = null;
}

/** The Marked extension that keeps reference definitions as blocks; added by the adapter when the schema has `kbRefDefs`. */
export const referenceDefinitionsExtension: MarkedExtension = {
  extensions: [
    {
      name: "kbRefDefs",
      level: "block",
      // No `start`: the tokenizer never interrupts a paragraph and is never asked for a position.
      tokenizer(this: TokenizerThis, src: string, tokens: Token[] | TokensList) {
        activeLexer = this.lexer;
        if (!mayOpenDefinition(src)) return undefined;
        const previous = tokens[tokens.length - 1];
        // The definition rule of marked folds a definition that follows a paragraph into it; so does markdown-it.
        if (previous && (previous.type === "paragraph" || previous.type === "text")) return undefined;
        const lexer = this.lexer;
        // The lexer's own tokenizer (the private Marked's, with its overrides); the member is `private` in the typings.
        const tokenizer = (lexer as unknown as { tokenizer: Tokenizer }).tokenizer;
        const links = lexer.tokens.links;
        let raw = "";
        let rest = src;
        let blankAfter = false;
        // A run of adjacent definitions is one block; a blank line (the raw of a definition ends with it) ends the run.
        while (rest !== "" && !blankAfter && mayOpenDefinition(rest)) {
          const def = tokenizer.def(rest);
          if (!def) break;
          // markdown-it's rule: a definition whose target `validateLink` refuses is not one, the line is paragraph text.
          if (!isAcceptedByMarkdownIt(normalizeLinkTarget(def.href))) {
            if (raw !== "") break;
            return tokenizer.paragraph(rest) || undefined;
          }
          // Registered like marked does (the first definition of a label wins); a repeated one is kept in the block.
          if (!links[def.tag]) links[def.tag] = { href: def.href, title: def.title };
          raw += def.raw;
          blankAfter = def.raw.endsWith("\n\n");
          rest = rest.slice(def.raw.length);
        }
        return raw === "" ? undefined : { type: "kbRefDefs", raw, text: trimTrailingNewlines(raw) };
      },
    },
  ],
};

// ---- the indentation of a definition inside a list ---------------------------------------------------------------------

const indented = new WeakSet<object>();
const countNewlines = (text: unknown): number => {
  if (typeof text !== "string") return 0;
  let count = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) count += 1;
  return count;
};

interface ListItemLike {
  type?: string;
  raw?: unknown;
  text?: unknown;
  tokens?: MarkdownToken[];
}

/**
 * The old rule wrote a definition from the start of its source line, so inside a list item it kept the indentation of
 * the item (`- a` then `  [x]: u` wrote `  [x]: u` under the item's own indent). marked strips that indentation from
 * the lines of an item; this puts it back on the lines of every `kbRefDefs` token under the list, once, from the raw
 * and the stripped text of each item. Quotes restart the offsets (the old rule started after the quote marker). Items
 * without a stripped text (the library's own ordered and task list tokenizers) are left as they are.
 */
export function restoreRefDefIndent(list: MarkdownToken): void {
  if (indented.has(list)) return;
  walkBlocks([list], () => "");
}

/** Four columns of indentation make a line indented code, not a definition: the old reader dropped such a definition. */
const MAX_DEFINITION_INDENT = 3;

function walkBlocks(tokens: readonly MarkdownToken[], prefixAt: (line: number) => string): void {
  let line = 0;
  for (const token of tokens) {
    if (token.type === "kbRefDefs") {
      if (!indented.has(token) && typeof token.text === "string") {
        indented.add(token);
        const first = line;
        const lines = token.text.split("\n");
        const prefix = first > 0 ? prefixAt(first) : "";
        const lead = /^ */.exec(lines[0])?.[0].length ?? 0;
        // A definition that would reach four columns keeps its own indentation only (it stays a definition).
        if (prefix !== "" && prefix.length + lead <= MAX_DEFINITION_INDENT) {
          token.text = lines.map((text, index) => (first + index > 0 ? prefixAt(first + index) : "") + text).join("\n");
        }
      }
    } else if (Array.isArray(token.items)) {
      if (!indented.has(token)) {
        indented.add(token);
        let itemLine = line;
        for (const item of token.items as ListItemLike[]) {
          relexInline(item);
          const rawLines = typeof item.raw === "string" ? item.raw.split("\n") : [];
          const textLines = typeof item.text === "string" ? item.text.split("\n") : [];
          const start = itemLine;
          const itemPrefix = (index: number): string => {
            // The marker line has no stripped indentation (the old rule did not look at it either).
            if (index === 0) return "";
            const source = rawLines[index];
            const stripped = textLines[index];
            const own = source !== undefined && stripped !== undefined && source.endsWith(stripped) ? source.slice(0, source.length - stripped.length) : "";
            return prefixAt(start + index) + own;
          };
          if (Array.isArray(item.tokens) && textLines.length > 0 && item.type !== "taskItem") walkBlocks(item.tokens, itemPrefix);
          itemLine += countNewlines(item.raw);
        }
      }
    } else if (token.type === "blockquote" && Array.isArray(token.tokens)) {
      walkBlocks(token.tokens as MarkdownToken[], () => "");
    }
    line += countNewlines(token.raw);
  }
}

/**
 * The library's own ordered and task list tokenizers lex the inline text of an item the moment they meet it, before a
 * definition further down is known, so a reference link in such an item stayed text. Once the whole document is lexed
 * (the parse of the list) that text is lexed again with the definitions in place.
 */
function relexInline(item: ListItemLike): void {
  const lexer = activeLexer;
  if (!lexer || Object.keys(lexer.tokens.links).length === 0) return;
  if (item.type === "taskItem" && typeof item.text === "string") {
    item.tokens = lexer.inlineTokens(item.text) as MarkdownToken[];
  } else if (item.type === "list_item" && item.text === undefined) {
    for (const child of item.tokens ?? []) if (child.type === "paragraph" && typeof child.raw === "string") child.tokens = lexer.inlineTokens(child.raw) as MarkdownToken[];
  }
}

// ---- the style of a reference link ---------------------------------------------------------------------------------------

/**
 * `full:<label>` (`[text][label]`), `collapsed:` (`[text][]`) or `shortcut:` (`[text]`) for the source of a link or image
 * token that ends with a closing bracket; null for an inline link. One backwards search, no pattern.
 */
export function referenceStyleOf(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length < 2 || raw.charCodeAt(raw.length - 1) !== 93) return null;
  const close = raw.length >= 3 ? raw.lastIndexOf("]", raw.length - 2) : -1;
  if (close < 0 || raw.charCodeAt(close + 1) !== 91) return "shortcut:";
  const label = raw.slice(close + 2, raw.length - 1);
  return label === "" ? "collapsed:" : `full:${label}`;
}

// ---- the definitions of a document ---------------------------------------------------------------------------------------

export interface ReferenceDefinition {
  /** The label as written. */
  label: string;
  dest: string;
  title: string;
}

/** The definitions the document holds, by label. Shared by the writer and the adapter that fills it before each write. */
export interface ReferenceScope {
  definitions: LabelMap<ReferenceDefinition> | null;
}

/** Unambiguous (linear): titles are length-bounded, so an unclosed quote never scans on. */
const DEFINITION =
  /^ {0,3}\[([^\][\n]+)\]:[ \t]*(<[^<>\n]*>|[^\s<>]+)(?:(?:[ \t]*\n[ \t]*|[ \t]+)(?:"([^"]{0,1000})"|'([^']{0,1000})'|\(([^)]{0,1000})\)))?[ \t]*$/gm;

/** The definitions of a text (a title may sit on the next line), in order; the first of a label wins. */
function definitionsOfText(source: string, into: LabelMap<ReferenceDefinition>): void {
  for (const match of source.matchAll(DEFINITION)) {
    // A title never spans a blank line.
    if (/\n[ \t]*\n/.test(match[0])) continue;
    into.define(match[1], {
      label: match[1],
      dest: match[2].startsWith("<") ? match[2].slice(1, -1) : match[2],
      title: match[3] ?? match[4] ?? match[5] ?? "",
    });
  }
}

/** The definitions held by the `kbRefDefs` blocks of a document JSON, anywhere in it; the first of a label wins. */
export function collectDefinitions(doc: JSONContent): LabelMap<ReferenceDefinition> {
  const map = new LabelMap<ReferenceDefinition>();
  const stack: JSONContent[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop() as JSONContent;
    if (node.type === "kbRefDefs") {
      let text = "";
      for (const child of node.content ?? []) if (typeof child.text === "string") text += child.text;
      definitionsOfText(text, map);
    } else if (node.content) {
      // Reverse, so the first definition in document order is the first one defined.
      for (let i = node.content.length - 1; i >= 0; i -= 1) stack.push(node.content[i]);
    }
  }
  return map;
}

function sameDestination(a: string, b: string): boolean {
  const norm = (value: string) => {
    try {
      return encodeURI(decodeURI(value));
    } catch {
      return value;
    }
  };
  return norm(a) === norm(b);
}

/**
 * The closing of a reference-style label (`]`, `][]` or `][label]`) while its definition still matches the target and
 * the title; null means: write the inline form.
 */
export function referenceTail(ref: string, text: string, href: string, title: string, defs: LabelMap<ReferenceDefinition> | null): string | null {
  if (!defs) return null;
  const colon = ref.indexOf(":");
  const style = colon === -1 ? "" : ref.slice(0, colon);
  if (!style) return null;
  const label = style === "full" ? ref.slice(colon + 1) : text;
  const def = defs.get(label);
  if (!def || !sameDestination(def.dest, href) || title !== def.title) return null;
  if (style === "full") return `][${ref.slice(colon + 1)}]`;
  if (style === "collapsed" && LabelMap.key(text) === LabelMap.key(def.label)) return "][]";
  if (style === "shortcut" && LabelMap.key(text) === LabelMap.key(def.label)) return "]";
  // The text was edited since the load: the full form keeps the link pointing at its definition.
  return `][${def.label}]`;
}

// ---- the extension overlay -------------------------------------------------------------------------------------------------

export interface ReferenceContext {
  scope: ReferenceScope;
  /** The schema has the `ref` attribute on links and images (the KB fidelity extension). */
  refAttribute: boolean;
}

interface RenderHelpers {
  renderChildren: (nodes: JSONContent | JSONContent[], separator?: string) => string;
}

interface RenderContext {
  meta?: { markText?: unknown };
}

const asMarkResult = (value: unknown): { mark: string; content: JSONContent[]; attrs?: Record<string, unknown> } | null =>
  value !== null && typeof value === "object" && "mark" in value ? (value as { mark: string; content: JSONContent[]; attrs?: Record<string, unknown> }) : null;

const asNode = (value: unknown): JSONContent | null => (value !== null && typeof value === "object" && !Array.isArray(value) && !("mark" in value) ? (value as JSONContent) : null);

const stringAttr = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The reference rules for the nodes and marks they touch; every other extension is returned as it is. Applied AFTER the
 * safety rules, so the target validation of ALY-143.5 has already judged what these add the `ref` attribute to.
 */
export function withReferenceRules(extension: AnyExtension, context: ReferenceContext): AnyExtension {
  const { scope, refAttribute } = context;
  if (extension instanceof TiptapNode && extension.name === "kbRefDefs") {
    return extension.extend({
      markdownTokenName: "kbRefDefs",
      parseMarkdown: (token: MarkdownToken, helpers: MarkdownParseHelpers) =>
        helpers.createNode("kbRefDefs", undefined, typeof token.text === "string" && token.text !== "" ? [helpers.createTextNode(token.text)] : []),
      // Written verbatim, as before.
      renderMarkdown: (node) => (node.content ?? []).map((child: JSONContent) => (typeof child.text === "string" ? child.text : "")).join(""),
    });
  }
  if (extension instanceof Mark && extension.name === "link") {
    const parse = extension.config.parseMarkdown;
    const render = extension.config.renderMarkdown;
    if (!parse || !render) return extension;
    return extension.extend({
      parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
        const result = parse.call(this, token, helpers);
        const mark = refAttribute ? asMarkResult(result) : null;
        const ref = mark?.mark === "link" ? referenceStyleOf(token.raw) : null;
        return mark && ref ? { ...mark, attrs: { ...mark.attrs, ref } } : result;
      },
      renderMarkdown(node, helpers: RenderHelpers, ctx: RenderContext) {
        const ref = stringAttr(node.attrs?.ref);
        if (ref) {
          const tail = referenceTail(ref, stringAttr(ctx?.meta?.markText), stringAttr(node.attrs?.href), stringAttr(node.attrs?.title), scope.definitions);
          if (tail !== null) return `[${helpers.renderChildren(node)}${tail}`;
        }
        return render.call(this, node, helpers, ctx);
      },
    });
  }
  if (extension instanceof TiptapNode && extension.name === "image") {
    const parse = extension.config.parseMarkdown;
    const render = extension.config.renderMarkdown;
    if (!parse || !render) return extension;
    return extension.extend({
      parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
        const result = parse.call(this, token, helpers);
        const node = refAttribute ? asNode(result) : null;
        const ref = node?.type === "image" ? referenceStyleOf(token.raw) : null;
        return node && ref ? { ...node, attrs: { ...node.attrs, ref } } : result;
      },
      renderMarkdown(node, helpers, ctx) {
        const ref = stringAttr(node.attrs?.ref);
        if (ref) {
          const alt = stringAttr(node.attrs?.alt);
          const tail = referenceTail(ref, alt, stringAttr(node.attrs?.src), stringAttr(node.attrs?.title), scope.definitions);
          if (tail !== null) return `![${esc(alt, false)}${tail}`;
        }
        return render.call(this, node, helpers, ctx);
      },
    });
  }
  return extension;
}
