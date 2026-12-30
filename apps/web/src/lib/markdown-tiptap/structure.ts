import { Mark, Node as TiptapNode, type AnyExtension, type JSONContent, type MarkdownParseHelpers, type MarkdownToken } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import type { MarkedExtension, Token, TokenizerThis, TokensList } from "marked";

import { PAYLOAD_PATTERNS } from "./safety";
import { decodeEntities } from "./text-rules";

// The structure rules of the shared Markdown adapter (ALY-143.6; AC-08, AC-11, AC-14, BR-02, D-09, D-10, D-12,
// NFR-02). Pure: no React, no editor. They reproduce what the old pipeline (markdown-it rules + the KB node
// serializers of components/kb/editor/blocks.ts) wrote for front matter, fences, Mermaid, callouts, breaks, setext
// headings and thematic breaks, byte for byte; the golden file is the contract.
//
//  - D-09  Front matter is a block tokenizer of the private Marked that only runs at the very start of the document
//          (it compares the token list it is given with the lexer's own top-level list: nested blocks start empty
//          too), before the thematic break and setext rules. It closes ONLY on a line that is `---` (indentation and
//          trailing blanks ignored, as the old rule did); a block closed by anything else (`...`) is not front matter.
//          The node text can never hold a closer line (dropped at parse AND at render).
//  - D-10  A fenced code block keeps the marker and length of its opening line in the allowlisted `fence` attribute;
//          the writer always outgrows the content (`serializeFence` of the old module, unchanged). A fence whose first
//          info word is `mermaid` is claimed by the `kbMermaid` node (its own `markdownTokenName: 'code'` hook).
//  - D-12  Setext headings (`setext`), thematic-break markup (`markup`), soft breaks (`soft`) and callouts (`kbCallout`)
//          keep their form through attributes the schema already declares (KbMarkdownFidelity); the payload ones are
//          allowlisted by `PAYLOAD_SANITIZERS` (safety.ts) at parse and at render.
//  - NFR-02 Every scan here is one pass over its input (no nested quantifiers, no re-scan per line).

// ---- front matter (D-09) -------------------------------------------------------------------------------------------

const isBlank = (code: number): boolean => code === 32 || code === 9;

/** `---` with up to three spaces before it and any whitespace after it (no tab in the indentation: that is 4+ columns). */
function isFrontMatterOpener(line: string): boolean {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === 32) i += 1;
  return line.startsWith("---", i) && line.slice(i + 3).trim() === "";
}

/** A closer line: blanks (spaces, tabs) before, whitespace after, exactly `---` between. */
export function isFrontMatterCloser(line: string): boolean {
  let i = 0;
  while (i < line.length && isBlank(line.charCodeAt(i))) i += 1;
  return line.startsWith("---", i) && line.slice(i + 3).trim() === "";
}

/** The lines of a text without any closer line: node text can never inject a closer. */
export function withoutCloserLines(text: string): string {
  if (!text.includes("---")) return text;
  return text
    .split("\n")
    .filter((line) => !isFrontMatterCloser(line))
    .join("\n");
}

export interface FrontMatterMatch {
  /** The source consumed: the opener, the body, the closer and the newlines after it. */
  raw: string;
  /** The body lines, verbatim, without the final newline. */
  text: string;
}

/** Matches a front matter block at the start of `src` in one pass over its lines; undefined when it is unclosed. */
export function matchFrontMatter(src: string): FrontMatterMatch | undefined {
  if (src.length < 3 || src.charCodeAt(0) > 45) return undefined;
  const firstEnd = src.indexOf("\n");
  if (firstEnd < 0 || !isFrontMatterOpener(src.slice(0, firstEnd))) return undefined;
  let lineStart = firstEnd + 1;
  while (lineStart <= src.length) {
    const found = src.indexOf("\n", lineStart);
    const lineEnd = found < 0 ? src.length : found;
    if (isFrontMatterCloser(src.slice(lineStart, lineEnd))) {
      let end = lineEnd;
      while (end < src.length && src.charCodeAt(end) === 10) end += 1;
      // The body ends before the newline that precedes the closer; a closer on the second line leaves it empty.
      const text = lineStart - 1 > firstEnd + 1 ? src.slice(firstEnd + 1, lineStart - 1) : "";
      return { raw: src.slice(0, end), text };
    }
    if (found < 0) return undefined;
    lineStart = found + 1;
  }
  return undefined;
}

/**
 * The Marked extension that tokenizes front matter; registered by the adapter only when the schema has the node.
 * `nested` (the v1 KB editor only, "legacy nested front matter"): the old rule matched on source line 0, so the first
 * block inside a quote that opens the document was front matter too. `nested.current` holds the source being parsed.
 */
export function createFrontMatterExtension(nested?: { current: string }): MarkedExtension {
  return {
    extensions: [
      {
        name: "kbFrontMatter",
        level: "block",
        // No `start`: the tokenizer never interrupts a paragraph and is never asked for a position.
        tokenizer(this: TokenizerThis, src: string, tokens: Token[] | TokensList) {
          // Only the very first block of the document: `tokens` is the lexer's own top-level list and still empty.
          if (tokens.length !== 0) return undefined;
          if (tokens !== this.lexer.tokens && !(nested !== undefined && this.lexer.tokens.length === 0 && /^ {0,3}>/.test(nested.current))) return undefined;
          const match = matchFrontMatter(src);
          return match ? { type: "kbFrontMatter", raw: match.raw, text: match.text } : undefined;
        },
      },
    ],
  };
}

export const frontMatterExtension: MarkedExtension = createFrontMatterExtension();

// ---- fences (D-10) --------------------------------------------------------------------------------------------------

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** The marker and length of the opening line of a fenced token (`raw`), when they differ from the default ```` ``` ````. */
export function fenceOfRaw(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = FENCE_OPEN.exec(raw);
  return match && match[1] !== "```" ? match[1] : null;
}

/** The first word of the info string, the way markdown-it named the language class (`mermaid theme=dark` is `mermaid`). */
export function languageOf(lang: unknown): string | null {
  if (typeof lang !== "string") return null;
  const info = decodeEntities(lang).trim();
  if (info === "") return null;
  const end = info.search(/\s/);
  const word = end < 0 ? info : info.slice(0, end);
  // A word that would break the fence line when written back (a backtick, a control character) is not kept.
  return PAYLOAD_PATTERNS.language.test(word) ? word : null;
}

/** True for a fenced token (any marker, also indented in a list) whose first info word is exactly `mermaid`. */
export function isMermaidFence(token: MarkdownToken): boolean {
  return token.type === "code" && token.codeBlockStyle !== "indented" && FENCE_OPEN.test(typeof token.raw === "string" ? token.raw : "") && languageOf(token.lang) === "mermaid";
}

/** The text of a node whose content is text (the code-like blocks). */
export function textOf(node: JSONContent): string {
  let out = "";
  for (const child of node.content ?? []) if (typeof child.text === "string") out += child.text;
  return out;
}

/** The longest run of `char` in `text`, in one pass. */
function longestRun(text: string, char: string): number {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === char) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return longest;
}

/** An opener line, the text verbatim (ending on a newline) and the closer: `ensureNewLine` of the old serializer. */
function block(opener: string, text: string, closer: string): string {
  return `${opener}\n${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${closer}`;
}

/**
 * `serializeFence` of the old module: the wanted marker and length, always longer than any run of it in the text.
 * `plain` (no KB fidelity in the schema, the v1 editors): backticks only and three of them, as the stock writer did, but
 * always longer than any backtick run of the text (ALY-167: a fixed three-backtick fence was cut short by a fence inside
 * the block). The schema of those editors has no `fence` attribute, so the length of the opening line is not kept there.
 */
export function fenceMarkdown(node: JSONContent, plain = false): string {
  const text = textOf(node);
  const attr = node.attrs?.fence;
  const given = typeof attr === "string" && PAYLOAD_PATTERNS.fence.test(attr) ? attr : "```";
  const wanted = plain ? "```" : given;
  const char = wanted[0];
  const fence = char.repeat(Math.max(wanted.length, longestRun(text, char) + 1));
  const language = node.attrs?.language;
  return block(`${fence}${typeof language === "string" && PAYLOAD_PATTERNS.language.test(language) ? language : ""}`, text, fence);
}

/** The Mermaid fence of the old module: backticks only, longer than any backtick run of the diagram. */
export function mermaidMarkdown(node: JSONContent): string {
  const text = textOf(node);
  const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1));
  return block(`${fence}mermaid`, text, fence);
}

/** Front matter: `---`, the body verbatim (without any closer line), `---`. */
export function frontMatterMarkdown(node: JSONContent): string {
  return block("---", withoutCloserLines(textOf(node)), "---");
}

// ---- callouts (D-12) ------------------------------------------------------------------------------------------------

export const CALLOUT_KINDS = ["note", "tip", "important", "warning", "caution"] as const;
const CALLOUT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;

export interface CalloutMatch {
  kind: string;
  /** The block tokens of the callout body: the quote's tokens without the marker line. */
  tokens: MarkdownToken[];
}

/**
 * A quote whose first paragraph starts with a marker line is a callout. The old rule looked at the first DOM text node
 * of the paragraph (a run of text and escaped characters, up to the first element), so that run is what is matched; the
 * marker is removed from it and a paragraph left empty is dropped.
 */
export function calloutOf(token: MarkdownToken): CalloutMatch | undefined {
  const first = token.tokens?.[0];
  if (first?.type !== "paragraph" || !first.tokens || first.tokens.length === 0) return undefined;
  const inline = first.tokens;
  let runEnd = 0;
  let joined = "";
  while (runEnd < inline.length && (inline[runEnd].type === "text" || inline[runEnd].type === "escape")) {
    joined += typeof inline[runEnd].text === "string" ? (inline[runEnd].text as string) : "";
    runEnd += 1;
  }
  if (runEnd === 0) return undefined;
  const match = CALLOUT_MARKER.exec(joined);
  if (!match) return undefined;
  // Remove the marker's characters from the run: whole tokens first, then the start of the token that holds the rest.
  let remaining = match[0].length;
  const kept: MarkdownToken[] = [];
  for (let i = 0; i < runEnd; i += 1) {
    const text = typeof inline[i].text === "string" ? (inline[i].text as string) : "";
    if (remaining >= text.length) {
      remaining -= text.length;
      continue;
    }
    const rest = text.slice(remaining);
    remaining = 0;
    kept.push({ ...inline[i], text: rest, raw: rest });
  }
  const content = [...kept, ...inline.slice(runEnd)];
  const body = token.tokens?.slice(1) ?? [];
  const paragraph = content.length === 0 ? [] : [{ ...first, tokens: content }];
  return { kind: match[1].toLowerCase(), tokens: [...paragraph, ...body] };
}

interface RenderHelpers {
  renderChild?: (node: JSONContent, index: number) => string;
  renderChildren: (nodes: JSONContent | JSONContent[], separator?: string) => string;
}

/** `> [!KIND]` then the body as a quote; blocks are one `>` line apart. */
export function calloutMarkdown(node: JSONContent, h: RenderHelpers): string {
  const attr = node.attrs?.kind;
  const kind = typeof attr === "string" && (CALLOUT_KINDS as readonly string[]).includes(attr) ? attr : "note";
  const blocks = (node.content ?? []).map((child, index) => (h.renderChild ? h.renderChild(child, index) : h.renderChildren([child]))).filter((text) => text !== "");
  const lines = [`[!${kind.toUpperCase()}]`];
  blocks.forEach((text, index) => {
    if (index > 0) lines.push("");
    lines.push(...text.split("\n"));
  });
  return lines.map((line) => (line.trim() === "" ? ">" : `> ${line}`)).join("\n");
}

// ---- headings, thematic breaks, breaks ---------------------------------------------------------------------------------

const ATX_OPEN = /^ {0,3}#/;

/** `=` or `-` for a setext heading token (its source does not open with `#`), else null. */
export function setextOfHeading(token: MarkdownToken): string | null {
  if (typeof token.raw !== "string" || ATX_OPEN.test(token.raw.slice(0, 4))) return null;
  return token.depth === 1 ? "=" : token.depth === 2 ? "-" : null;
}

/** The marker characters of a thematic break source, spaces dropped (`- - -` is `---`); null for the default `---`. */
export function markupOfRaw(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const line = raw.trim();
  const char = line[0];
  if (char !== "-" && char !== "*" && char !== "_") return null;
  let count = 0;
  for (let i = 0; i < line.length; i += 1) if (line[i] === char) count += 1;
  const markup = char.repeat(count);
  return markup === "---" ? null : markup;
}

/** A setext heading: the text, then an underline as wide as its last written line (at least three). */
export function setextMarkdown(content: string, setext: string): string {
  const width = Math.max(3, content.length - (content.lastIndexOf("\n") + 1));
  return `${content}\n${setext.repeat(width)}`;
}

/**
 * The JSON pre-pass of the serializer (on a copy): a hard break that only hard breaks follow ends its block and writes
 * nothing (`hard_break` of prosemirror-markdown); it is marked `trailing` for the renderer.
 */
export function markTrailingBreaks(node: JSONContent): JSONContent {
  const children = node.content;
  if (!children) return node;
  let changed = false;
  let onlyBreaksAfter = true;
  const content = children.slice();
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    const next = child.content ? markTrailingBreaks(child) : child;
    if (child.type === "hardBreak") {
      if (onlyBreaksAfter && child.attrs?.soft !== true) {
        content[i] = { ...child, attrs: { ...child.attrs, trailing: true } };
        changed = true;
      }
    } else {
      onlyBreaksAfter = false;
      if (next !== child) {
        content[i] = next;
        changed = true;
      }
    }
  }
  return changed ? { ...node, content } : node;
}

// ---- the extension overlay ---------------------------------------------------------------------------------------------

export interface StructureContext {
  /** The schema has the `kbCallout` node: a quote that starts with a marker line becomes one. */
  callout: boolean;
  /** No KB fidelity in the schema (the v1 editors): the stock writers of the old library for fences, images and code spans. */
  plain?: boolean;
}

/** The code span of the old serializer: the backtick run outgrows the longest run inside the text, padded with a space when there is one. */
export function codeSpanMarkdown(
  node: JSONContent,
  helpers: { renderChildren: (nodes: JSONContent | JSONContent[], separator?: string) => string },
  context?: { meta?: { markText?: unknown } },
): string {
  if (!node.content) return "";
  const markText = typeof context?.meta?.markText === "string" ? context.meta.markText : "";
  let longest = 0;
  for (const run of markText.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(longest + 1);
  const padding = longest > 0 ? " " : "";
  return `${fence}${padding}${helpers.renderChildren(node.content)}${padding}${fence}`;
}

/** The structure rules for the core nodes the library owns; every other extension is returned as it is. */
export function withStructureRules(extension: AnyExtension, context: StructureContext): AnyExtension {
  // The stock code mark writes `a ` b` without the padding the old serializer added.
  if (extension instanceof Mark && extension.name === "code" && context.plain) {
    return extension.extend({ renderMarkdown: (node, helpers, ctx) => codeSpanMarkdown(node, helpers, ctx) });
  }
  if (!(extension instanceof TiptapNode)) return extension;
  switch (extension.name) {
    case "codeBlock":
      return extension.extend({
        // Owned in full: the stock rule drops a fence indented by one to three spaces and keeps the whole info string.
        parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
          if (token.type !== "code") return [];
          const indented = token.codeBlockStyle === "indented";
          const fence = indented ? null : fenceOfRaw(token.raw);
          const attrs = { language: indented ? null : languageOf(token.lang), ...(fence ? { fence } : {}) };
          return helpers.createNode("codeBlock", attrs, token.text ? [helpers.createTextNode(String(token.text))] : []);
        },
        renderMarkdown: (node) => fenceMarkdown(node, context.plain),
      });
    case "horizontalRule":
      return extension.extend({
        parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
          const markup = markupOfRaw(token.raw);
          return helpers.createNode("horizontalRule", markup ? { markup } : undefined);
        },
        renderMarkdown: (node) => {
          const markup = node.attrs?.markup;
          return typeof markup === "string" && PAYLOAD_PATTERNS.markup.test(markup) ? markup : "---";
        },
      });
    case "heading": {
      const stock = extension.config.parseMarkdown;
      const render = extension.config.renderMarkdown;
      return extension.extend({
        parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
          const result = stock?.call(this, token, helpers);
          if (!result || typeof result !== "object" || Array.isArray(result)) return result;
          let heading = result as JSONContent;
          // A level the schema does not offer (the stock editor has 1-3) is a paragraph, as the DOM parser made it.
          const levels = (this.options as { levels?: number[] } | undefined)?.levels;
          if (levels && !levels.includes(Number(heading.attrs?.level))) heading = { type: "paragraph", content: heading.content };
          const setext = setextOfHeading(token);
          if (!setext || heading.type !== "heading") return heading;
          return { ...heading, attrs: { ...heading.attrs, setext } };
        },
        renderMarkdown(node, helpers, ctx) {
          const setext = node.attrs?.setext;
          const level = Number(node.attrs?.level);
          const hasText = (node.content ?? []).some((child) => typeof child.text === "string" && child.text !== "");
          if (hasText && ((level === 1 && setext === "=") || (level === 2 && setext === "-"))) return setextMarkdown(helpers.renderChildren(node.content ?? []), setext);
          return render ? render.call(this, node, helpers, ctx) : "";
        },
      });
    }
    case "doc":
      // The old writer of the table did not close its block: a table that ends the document ends with a newline. (The old
      // writer of the block image did not close it either, so the next block was glued to the image: no longer, ALY-167.)
      if (!context.plain) return extension;
      return extension.extend({
        renderMarkdown: (node, helpers) => {
          const blocks = node.content ?? [];
          let out = "";
          blocks.forEach((child, index) => {
            const text = helpers.renderChild ? helpers.renderChild(child, index) : helpers.renderChildren([child]);
            if (index > 0) out += "\n\n";
            out += text;
          });
          return blocks[blocks.length - 1]?.type === "table" ? `${out}\n` : out;
        },
      });
    case "hardBreak":
      return extension.extend({
        // The source form is not kept: the old serializer wrote a backslash break; a soft break is a plain newline.
        renderMarkdown: (node) => (node.attrs?.soft === true ? "\n" : node.attrs?.trailing === true ? "" : "\\\n"),
      });
    case "blockquote": {
      if (!context.callout) return extension;
      const stock = extension.config.parseMarkdown;
      if (!stock) return extension;
      return extension.extend({
        parseMarkdown(token: MarkdownToken, helpers: MarkdownParseHelpers) {
          const callout = calloutOf(token);
          if (!callout) return stock.call(this, token, helpers);
          const parseBlocks = helpers.parseBlockChildren ?? helpers.parseChildren;
          return helpers.createNode("kbCallout", { kind: callout.kind }, parseBlocks(callout.tokens));
        },
      });
    }
    default:
      return extension;
  }
}

// ---- inline whitespace and soft breaks (D-12) -------------------------------------------------------------------------

const SOFT_BREAK_TEXT = /\S[ \t]*\n[ \t]*\S/;
const HTML_WHITESPACE_RUN = /[ \t\r\n\f]+/g;
const HTML_WHITESPACE_START = /^[ \t\r\n\f]/;
const HTML_WHITESPACE_END = /[ \t\r\n\f]$/;

/** Strips trailing blanks (space, tab) in one backwards scan. */
function trimTrailingBlanks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

type Marks = JSONContent["marks"];
const hasCode = (marks: Marks, codeMarks: ReadonlySet<string>): boolean => (marks ?? []).some((mark) => codeMarks.has(typeof mark === "string" ? mark : mark.type));
const sameMarks = (a: Marks, b: Marks): boolean => (a?.length ?? 0) === (b?.length ?? 0) && JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/**
 * The text of a textblock as the old pipeline left it (markdown-it's HTML parsed by ProseMirror's DOM parser):
 *  - adjacent text of the same marks is one DOM text node; a newline between two non-blank characters of it becomes a
 *    soft break (a hard break node with `soft`) and the blanks around the newline are dropped, as `updateDOM` of the
 *    KB fidelity extension did (only when the schema declares `soft`);
 *  - every other run of ASCII whitespace (tab, newline, form feed, repeated spaces) is one space, and a leading space is
 *    dropped at the start of the block, after a break and after a text that ends with a space. Text with a code mark is
 *    left as it is.
 */
export function normalizeInlineContent(children: JSONContent[], { soft, codeMarks }: { soft: boolean; codeMarks: ReadonlySet<string> }): JSONContent[] {
  const merged: JSONContent[] = [];
  for (const child of children) {
    const last = merged[merged.length - 1];
    if (child.type === "text" && last?.type === "text" && typeof child.text === "string" && typeof last.text === "string" && sameMarks(child.marks, last.marks)) {
      merged[merged.length - 1] = { ...last, text: last.text + child.text };
    } else {
      merged.push(child);
    }
  }
  const out: JSONContent[] = [];
  /** Appends a text whose whitespace is already collapsed, dropping a leading space the DOM parser would drop. */
  const place = (node: JSONContent, collapsed: string): void => {
    let value = collapsed;
    const before = out[out.length - 1];
    if (HTML_WHITESPACE_START.test(value) && (!before || before.type === "hardBreak" || (before.type === "text" && HTML_WHITESPACE_END.test(before.text ?? "")))) value = value.slice(1);
    if (value !== "") out.push({ ...node, text: value });
  };
  const push = (node: JSONContent): void => {
    if (node.type === "text" && !hasCode(node.marks, codeMarks) && typeof node.text === "string") place(node, node.text.replace(HTML_WHITESPACE_RUN, " "));
    else out.push(node);
  };
  for (const child of merged) {
    const text = child.type === "text" ? child.text : undefined;
    if (soft && typeof text === "string" && !hasCode(child.marks, codeMarks) && SOFT_BREAK_TEXT.test(text)) {
      const marked = (child.marks?.length ?? 0) > 0;
      const parts = text.split("\n").map((part, index, all) => {
        const trimmed = index === all.length - 1 ? part : trimTrailingBlanks(part);
        return index === 0 ? trimmed : trimmed.replace(/^[ \t]+/, "");
      });
      if (marked) {
        // Inside a mark (a link label, emphasis) a node would close and reopen the mark around the break, which would
        // split a link in two: the newline stays in the text, with the blanks around it dropped.
        place(child, parts.map((part) => part.replace(HTML_WHITESPACE_RUN, " ")).join("\n"));
        continue;
      }
      parts.forEach((content, index) => {
        if (content !== "") push({ type: "text", text: content });
        if (index < parts.length - 1) out.push({ type: "hardBreak", attrs: { soft: true } });
      });
    } else {
      push(child);
    }
  }
  // The DOM parser dropped the whitespace that ends a textblock whatever its marks (a code span written with a space before its closer).
  const last = out[out.length - 1];
  if (last?.type === "text" && typeof last.text === "string" && hasCode(last.marks, codeMarks)) {
    const text = last.text.replace(/[ \t\r\n\f]+$/, "");
    if (text === "") out.pop();
    else out[out.length - 1] = { ...last, text };
  }
  return out;
}

/** Applies `normalizeInlineContent` to every textblock of a document that is not a code block. */
export function normalizeInline(doc: JSONContent, schema: Schema): JSONContent {
  const soft = schema.nodes.hardBreak?.spec.attrs?.soft !== undefined;
  const codeMarks = new Set(Object.values(schema.marks).filter((mark) => mark.spec.code === true).map((mark) => mark.name));
  const walk = (node: JSONContent): JSONContent => {
    if (!node.content) return node;
    const type = node.type ? schema.nodes[node.type] : undefined;
    if (type?.inlineContent) return type.spec.code === true ? node : { ...node, content: normalizeInlineContent(node.content, { soft, codeMarks }) };
    return { ...node, content: node.content.map(walk) };
  };
  return walk(doc);
}
