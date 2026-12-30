import { Extension, flattenExtensions, getExtensionField, Node as TiptapNode, type AnyExtension, type Editor, type JSONContent, type MarkdownToken } from "@tiptap/core";
import { Markdown, MarkdownManager } from "@tiptap/markdown";
import { Marked, type marked } from "marked";

import { finalizeOutput, isLooseList, protectMarkEdges, restoreMarkEdges, lacksFinalNewline, prepareDocForSerialization, renderListItemMarkdown, renderListMarkdown, withTight, type FinalNewlineMode, type OutputRules } from "./stable-output";
import { assertValidDoc, boundedEmphasisExtension, boundedLinkExtension, conformToSchema, createClipboardPlugin, htmlTargetPolicyOf, inertHtmlExtension, isProtocolRelativeHref, sanitizePastedHtml, kbPolicyOf, linkProtocolsOf, PAYLOAD_SANITIZERS, withSafetyRules, type ClipboardBridge } from "./safety";
import { createFrontMatterExtension, frontMatterExtension, markTrailingBreaks, normalizeInline, withStructureRules } from "./structure";
import { installTextRules, trimInlineEdges, decodeEntitiesExtension } from "./text-rules";
import { clearActiveLexer, collectDefinitions, referenceDefinitionsExtension, restoreRefDefIndent, withReferenceRules, type ReferenceScope } from "./references";
import { withTableRules, type TableDegradeHandler } from "./tables";
import { handledTokenNames, unsupportedBlockExtensions } from "./flatten";

// The shared Markdown adapter over the official @tiptap/markdown (ALY-143.3; D-03, D-04, D-15, D-16, D-19, D-22,
// D-23, AC-03, AC-07, AC-12, AC-16, BR-09). Pure: no React, no import of components, pages or v2.
//
//  - A PRIVATE `new Marked()` per editor is handed to the library: the global `marked` (the v1 editor and the
//    viewers share it) is never configured, extended or read here.
//  - Every parse path (the seed, `setContent`, `insertContent`, paste) goes through `manager.parse`, which this
//    adapter wraps ONCE: size cap, try/catch and the single sanitize choke point (`sanitizeDocJson`).
//  - A parse that fails leaves the editor non-editable and `getEditorMarkdown` keeps returning the ORIGINAL
//    string, so a submit or autosave never sends an empty or partial body.
//  - The compat shim: `editor.storage.markdown.getMarkdown()` and a string `content` given to `new Editor`
//    (parsed as Markdown without `contentType`, the JSON substituted before the document is created).

/** The viewer's `KB_MAX_MARKDOWN_CHARS` (components/kb/editor/sanitize.ts; a test pins the equality). */
export const MAX_MARKDOWN_CHARS = 250_000;

// The block guard (ALY-143.10; NFR-02, AC-17) keeps parsing and writing a document short. One with more than MAX_LINES
// non-blank lines outside fenced code, or MAX_ESTIMATED_BLOCKS estimated blocks, is the "too-large" parse failure
// (original kept, not editable). Lines inside a fence are not counted.
export const MAX_ESTIMATED_BLOCKS = 20_000;
export const MAX_LINES = 25_000;

/** The start of the line after the one ending at `end` (`\n`, `\r\n` or a lone `\r`). */
const nextLine = (markdown: string, end: number): number => (markdown.charCodeAt(end) === 13 && markdown.charCodeAt(end + 1) === 10 ? end + 2 : end + 1);

const isBlankCode = (code: number): boolean => code === 32 || code === 9;

/**
 * Single pass, no allocation, over the lines of the document as marked sees them (`\n`, `\r\n` and a lone `\r`).
 * `blocks` estimates the top-level blocks: a non-blank line after a blank line or at the start, plus every ATX heading,
 * thematic break, setext underline and fence opener (they need no blank line). `lines` counts the non-blank lines
 * outside fenced code; the lines of a fence (up to its closer or the end) are not counted at all.
 */
export function estimateBlocks(markdown: string): { blocks: number; lines: number } {
  let blocks = 0;
  let lines = 0;
  let previousBlank = true;
  let fenceChar = 0;
  let fenceLength = 0;
  let index = 0;
  const length = markdown.length;
  while (index <= length) {
    let end = index;
    while (end < length) {
      const code = markdown.charCodeAt(end);
      if (code === 10 || code === 13) break;
      end += 1;
    }
    let start = index;
    let indent = 0;
    while (start < end && isBlankCode(markdown.charCodeAt(start))) {
      indent += markdown.charCodeAt(start) === 9 ? 4 : 1;
      start += 1;
    }
    if (start === end) previousBlank = true;
    else {
      const first = markdown.charCodeAt(start);
      let last = end;
      while (last > start && isBlankCode(markdown.charCodeAt(last - 1))) last -= 1;
      let run = 0;
      if (first === 96 || first === 126) while (start + run < last && markdown.charCodeAt(start + run) === first) run += 1;
      if (fenceChar !== 0) {
        // Inside a fence: only its closer matters (same character, at least as long, nothing else on the line).
        if (first === fenceChar && run >= fenceLength && start + run === last && indent < 4) {
          fenceChar = 0;
          previousBlank = true;
        }
      } else {
        lines += 1;
        let infoHasBacktick = false;
        if (first === 96) for (let at = start + run; !infoHasBacktick && at < end; at += 1) infoHasBacktick = markdown.charCodeAt(at) === 96;
        if (run >= 3 && indent < 4 && !infoHasBacktick) {
          fenceChar = first;
          fenceLength = run;
          blocks += 1;
          previousBlank = false;
        } else {
          let underline = (first === 45 || first === 42 || first === 95) && last - start >= 3;
          for (let at = start + 1; underline && at < last; at += 1) underline = markdown.charCodeAt(at) === first;
          let setext = first === 61;
          for (let at = start + 1; setext && at < last; at += 1) setext = markdown.charCodeAt(at) === first;
          const heading = first === 35;
          if (previousBlank || heading || underline || setext) blocks += 1;
          // A heading, a rule or a setext underline ends its block: the next line starts another one.
          previousBlank = heading || underline || setext;
        }
      }
    }
    index = nextLine(markdown, end);
  }
  return { blocks, lines };
}

export interface MarkdownAdapterOptions {
  /** The stable output rules (v2 and the v1 stable mode): alternating list markers, one trailing newline, empty documents stay empty. */
  stable: boolean;
  /**
   * Only read when `stable`. `always` (default, the v1 stable mode) ends a non-empty document with one newline;
   * `follow-input` (the v2 and KB convention of the old editor) keeps a missing final newline of the last
   * whole-document parse missing.
   */
  finalNewline?: FinalNewlineMode;
  /** Attribute sanitizers by node or mark type, applied by the choke point (later tasks register theirs here). */
  attributeSanitizers?: Readonly<Record<string, AttributeSanitizer>>;
  /**
   * The v1 KB editor only: front matter is also recognized as the first block of a quote that opens the document (the
   * old rule matched on source line 0). The v2 editor keeps "document start only" (D-09).
   */
  legacyNestedFrontMatter?: boolean;
  /** Called with a parse failure (never with the content). */
  onParseFailure?: (failure: ParseFailure) => void;
  /**
   * Called on EVERY table the serializer had to flatten (merged cells, several blocks in a cell, a first row that is
   * not a header, line breaks in a cell); it receives the shape only, never the content (ALY-143.7, D-13).
   */
  onDegrade?: TableDegradeHandler;
}

/** Returns the safe attributes of a node or mark; never receives or returns anything but plain data. */
export type AttributeSanitizer = (attrs: Record<string, unknown>) => Record<string, unknown>;

export type ParseFailureReason = "too-large" | "parse-error";

export interface ParseFailure {
  reason: ParseFailureReason;
  /** The error class name only (`RangeError` for a stack overflow); never the message, which can quote input. */
  errorName?: string;
  length: number;
  /** True for a refused PARTIAL parse (paste, `insertContent`): nothing was inserted and the document is as it was. */
  partial?: boolean;
}

interface FailureState {
  failed: boolean;
  original: string;
  failure: ParseFailure | null;
  /** `editable` as it was before the first failure, restored when a later parse succeeds. */
  editableBefore: boolean;
  /** True only while a WHOLE-document parse runs (the seed, `setContent`); partial parses never touch the state. */
  wholeDocument: boolean;
  /** The last whole-document input had content and no final newline (the `follow-input` rule of `stable-output`). */
  inputLacksFinalNewline: boolean;
}

const states = new WeakMap<Editor, FailureState>();
const stateOf = (editor: Editor): FailureState => {
  let state = states.get(editor);
  if (!state) {
    state = { failed: false, original: "", failure: null, editableBefore: true, wholeDocument: false, inputLacksFinalNewline: false };
    states.set(editor, state);
  }
  return state;
};

const EMPTY_DOC: JSONContent = { type: "doc", content: [{ type: "paragraph" }] };

/** A fresh Marked instance shaped like the `marked` the library expects (it only calls `use`, `lexer`, `Lexer`, `defaults`). */
export function createPrivateMarked({ frontMatter = false, references = false, nestedFrontMatter }: { frontMatter?: boolean; references?: boolean; nestedFrontMatter?: { current: string } } = {}): typeof marked {
  // The front matter and reference definition tokenizers are only added for a schema that has the node (D-09, AC-09).
  return new Marked(decodeEntitiesExtension, inertHtmlExtension, boundedLinkExtension, boundedEmphasisExtension, ...(frontMatter ? [nestedFrontMatter ? createFrontMatterExtension(nestedFrontMatter) : frontMatterExtension] : []), ...(references ? [referenceDefinitionsExtension] : [])) as unknown as typeof marked;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Plain-data copy of an object without prototype-bearing keys. */
function plainAttrs(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, entry] of Object.entries(value)) if (!FORBIDDEN_KEYS.has(key)) out[key] = entry;
  return out;
}

/**
 * THE sanitize choke point (AC-06): every parse path passes its JSON through here. This is the skeleton: it
 * rebuilds the tree from plain data with explicit picks (`type`, `text`, `attrs`, `content`, `marks`), drops
 * malformed nodes and prototype-bearing keys, applies the payload allowlists (`PAYLOAD_SANITIZERS`: fence, markup,
 * ref, setext, source) and the registered per-type attribute sanitizers. It runs at parse AND before serialization.
 */
export function sanitizeDocJson(node: JSONContent, sanitizers: Readonly<Record<string, AttributeSanitizer>> = {}): JSONContent {
  const sanitizeAttrs = (type: string, raw: unknown): Record<string, unknown> | undefined => {
    const attrs = plainAttrs(raw);
    if (!attrs) return undefined;
    // The payload allowlists (D-22) always run first, then the caller's own sanitizer of the type.
    const payload = Object.hasOwn(PAYLOAD_SANITIZERS, type) ? PAYLOAD_SANITIZERS[type](attrs) : attrs;
    const sanitizer = Object.hasOwn(sanitizers, type) ? sanitizers[type] : undefined;
    return sanitizer ? sanitizer(payload) : payload;
  };
  const walk = (input: JSONContent): JSONContent | null => {
    if (input === null || typeof input !== "object" || typeof input.type !== "string") return null;
    const out: JSONContent = { type: input.type };
    const attrs = sanitizeAttrs(input.type, input.attrs);
    if (attrs) out.attrs = attrs;
    if (typeof input.text === "string") {
      // An empty text node is not valid document content (a refused `data:` image leaves one behind): dropped.
      if (input.text === "" && input.type === "text") return null;
      out.text = input.text;
    }
    if (Array.isArray(input.marks)) {
      const marks = input.marks.flatMap((mark) => {
        if (mark === null || typeof mark !== "object" || typeof mark.type !== "string") return [];
        // A link to another host without a scheme (`//host`, `/\host`) is no link in any preset; its text stays (ALY-167, BR-02).
        if (mark.type === "link" && isProtocolRelativeHref(plainAttrs(mark.attrs)?.href)) return [];
        const markAttrs = sanitizeAttrs(mark.type, mark.attrs);
        return [markAttrs ? { type: mark.type, attrs: markAttrs } : { type: mark.type }];
      });
      if (marks.length > 0) out.marks = marks;
    }
    if (Array.isArray(input.content)) out.content = input.content.flatMap((child) => walk(child) ?? []);
    return out;
  };
  return walk(node) ?? { ...EMPTY_DOC };
}

/**
 * The list rules of the old serializer, as a per-editor overlay of the extensions the manager reads (the schema is
 * untouched): the list tokens' `loose` flag becomes `tight` (D-11), and the list nodes write their own markers,
 * indent and spacing. The `-`/`*` alternation is NOT here: it is the JSON pre-pass (`prepareDocForSerialization`).
 */
function withListRules(extension: AnyExtension, refDefs: boolean): AnyExtension {
  if (!(extension instanceof TiptapNode)) return extension;
  switch (extension.name) {
    case "bulletList":
    case "orderedList":
    case "taskList": {
      const stock = extension.config.parseMarkdown;
      const stockTokenizer = extension.name === "orderedList" || extension.name === "taskList" ? extension.config.markdownTokenizer : undefined;
      const ordered = extension.name === "orderedList";
      return extension.extend({
        ...(stockTokenizer
          ? {
              markdownTokenizer: {
                ...stockTokenizer,
                tokenize: (src: string, tokens: MarkdownToken[], lexer: Parameters<typeof stockTokenizer.tokenize>[2]) =>
                  ordered ? tokenizeAlignedOrderedList(stockTokenizer.tokenize, src, tokens, lexer) : startsTaskItem(src) ? stockTokenizer.tokenize(src, tokens, lexer) : undefined,
              },
            }
          : {}),
        parseMarkdown: stock
          ? function parseMarkdown(token, helpers) {
              // A definition inside an item keeps the indentation of its source line (the tokens are the lexer's own).
              if (refDefs) restoreRefDefIndent(token);
              return withTight(stock.call(this, token, helpers), isLooseList(token));
            }
          : undefined,
        renderMarkdown: (node, helpers) => renderListMarkdown(node, helpers),
      });
    }
    case "heading": {
      // An empty heading is still written (`### `); the library writes nothing for it.
      const stock = extension.config.renderMarkdown;
      return stock
        ? extension.extend({
            renderMarkdown(node, helpers, ctx) {
              return node.content?.length ? stock.call(this, node, helpers, ctx) : `${"#".repeat(Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 6))} `;
            },
          })
        : extension;
    }
    case "listItem":
    case "taskItem":
      return extension.extend({ renderMarkdown: (node, helpers, ctx) => renderListItemMarkdown(node, helpers, ctx) });
    default:
      return extension;
  }
}

// ---- task list tokenizer: no whole-source work unless a task item starts here (ALY-143.10; NFR-02) -----------------------
//
// The library's task list tokenizer is asked at EVERY top-level block and starts with `src.split("\n")` of the whole
// remaining source, so a document of N blocks cost O(N^2) (250 KB of `a\n\n`: 146 s). It returns nothing unless the first
// non-blank line matches its item pattern, so that line alone is tested first: the same answer, in time proportional
// to the blank lines and the first line.
const TASK_ITEM_LINE = /^(\s*)([-+*])\s+\[([ xX])\]\s+(.*)$/;

export function startsTaskItem(src: string): boolean {
  let at = 0;
  while (at <= src.length) {
    let end = src.indexOf("\n", at);
    if (end === -1) end = src.length;
    const line = src.slice(at, end);
    if (line.trim() !== "") return TASK_ITEM_LINE.test(line);
    at = end + 1;
  }
  return false;
}

// ---- ordered lists written with aligned markers (ALY-143.10; BR-02, AC-17) -------------------------------------------
//
// The old writer pads the numbers of an ordered list so the dots line up (` 9. a` above `10. b`). The library's
// ordered list tokenizer takes the indent of the FIRST marker line as the level of the list and drops every later
// item that is less indented (and nests the more indented ones): reopening a list the editor itself wrote lost its
// items from the tenth on. The padding is the only thing that differs between those siblings, so the marker lines that
// end at the same column as the first one (same dot column, same delimiter, at most three spaces of indent) are
// brought to the smallest indent of the group before the library reads them; the lines that belong to an item lose
// the same number of spaces, so its content keeps the alignment the library slices it with. The token is then given
// the raw text of the ORIGINAL lines (the lexer cuts the source by `raw.length`).

const ORDERED_MARKER_LINE = /^( {0,3})(\d{1,9})([.)])(?:[ \t]|$)/;

function expandLeadingTabs(line: string): string {
  const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
  if (!lead.includes("\t")) return line;
  let column = 0;
  for (const char of lead) column = char === "\t" ? column + 4 - (column % 4) : column + 1;
  return " ".repeat(column) + line.slice(lead.length);
}

function alignPaddedOrderedList(src: string): string | undefined {
  const first = ORDERED_MARKER_LINE.exec(src.slice(0, src.indexOf("\n") === -1 ? src.length : src.indexOf("\n")));
  if (!first) return undefined;
  const dotColumn = first[1].length + first[2].length;
  const delimiter = first[3];
  // The extent of the list: up to the first blank line that is followed by an unindented line that is no marker.
  const lines: string[] = [];
  let at = 0;
  while (at <= src.length) {
    let end = src.indexOf("\n", at);
    if (end === -1) end = src.length;
    const line = src.slice(at, end);
    const previous = lines[lines.length - 1];
    if (previous !== undefined && previous.trim() === "" && line.trim() !== "" && !/^[ \t]/.test(line) && !ORDERED_MARKER_LINE.test(line)) break;
    lines.push(line);
    at = end + 1;
  }
  const members = new Map<number, number>();
  let smallest = Infinity;
  lines.forEach((line, index) => {
    const marker = ORDERED_MARKER_LINE.exec(line);
    if (marker && marker[3] === delimiter && marker[1].length + marker[2].length === dotColumn) {
      members.set(index, marker[1].length);
      smallest = Math.min(smallest, marker[1].length);
    }
  });
  if (![...members.values()].some((indent) => indent !== smallest)) return undefined;
  let removed = 0;
  const aligned = lines.map((line, index) => {
    if (members.has(index)) {
      removed = (members.get(index) as number) - smallest;
      return line.slice(removed);
    }
    if (ORDERED_MARKER_LINE.test(line)) removed = 0;
    else if (removed > 0) {
      // A tab in the leading whitespace counts as the columns up to the next multiple of four (as CommonMark): expanded to
      // spaces first, so removing `removed` spaces below cannot turn a tab-indented sublist into a code block.
      const expanded = expandLeadingTabs(line);
      const leading = expanded.length - expanded.trimStart().length;
      return expanded.slice(Math.min(leading, removed));
    }
    return line;
  });
  return aligned.join("\n") + src.slice(lines.join("\n").length);
}

function tokenizeAlignedOrderedList<Lexer>(stock: (src: string, tokens: MarkdownToken[], lexer: Lexer) => MarkdownToken | undefined | void, src: string, tokens: MarkdownToken[], lexer: Lexer): MarkdownToken | undefined | void {
  const aligned = alignPaddedOrderedList(src);
  const token = stock(aligned ?? src, tokens, lexer);
  if (!aligned || !token || typeof token.raw !== "string") return token;
  // Same lines, fewer spaces: the original raw is the same number of lines of the original source.
  const count = token.raw.split("\n").length;
  return { ...token, raw: src.split("\n", count).join("\n") };
}

/**
 * The extensions the manager reads, with the list overlay applied. The tree is flattened here (a kit such as
 * StarterKit only holds its children, and the manager flattens whatever it is given), then the containers that only
 * group other extensions are dropped so the manager does not expand the stock children a second time.
 */
function managerExtensions(editor: Editor, scope: ReferenceScope, onDegrade: TableDegradeHandler | undefined): AnyExtension[] {
  const flat = flattenExtensions(editor.extensionManager.baseExtensions);
  const safety = { kbPolicy: kbPolicyOf(flat), linkProtocols: linkProtocolsOf(flat) };
  // No KB fidelity in the schema (the v1 editors outside the KB): the old library's stock writers for fences, code spans and images.
  const plain = !flat.some((extension) => extension.name === "kbMarkdownFidelity");
  const structure = { callout: flat.some((extension) => extension.name === "kbCallout"), plain };
  const refDefs = flat.some((extension) => extension.name === "kbRefDefs");
  const references = { scope, refAttribute: editor.schema.marks.link?.spec.attrs?.ref !== undefined };
  return flat
    .filter((extension) => extension.type !== "extension" || !getExtensionField(extension, "addExtensions", { name: extension.name, options: extension.options, storage: extension.storage }))
    .map((extension) => withListRules(extension, refDefs))
    .map((extension) => withStructureRules(extension, structure))
    .map((extension) => withSafetyRules(extension, safety))
    .map((extension) => withReferenceRules(extension, references))
    .map((extension) => withTableRules(extension, onDegrade, plain));
}

/** `tight` on bullet and ordered lists (editor-created lists are tight; task lists already carry it in the v2 schema). */
const MarkdownListTightness = Extension.create({
  name: "markdownListTightness",
  addGlobalAttributes() {
    return [
      {
        types: ["bulletList", "orderedList"],
        attributes: {
          tight: {
            default: true,
            parseHTML: (element: HTMLElement) => element.getAttribute("data-tight") === "true" || !element.querySelector("p"),
            renderHTML: (attributes: { tight?: boolean }) => ({ "data-tight": attributes.tight ? "true" : null }),
          },
        },
      },
    ];
  },
});

/**
 * Task lists keep their tightness in the stable configurations (the base `tight` attribute is only declared for
 * bullet and ordered lists). Part of the stable preset of every editor that runs the adapter with `stable: true`.
 */
export const StableTaskListTightness = Extension.create({
  name: "stableTaskListTightness",
  addGlobalAttributes() {
    return [
      {
        types: ["taskList"],
        attributes: {
          tight: {
            default: true,
            parseHTML: (element: HTMLElement) => element.getAttribute("data-tight") === "true" || !element.querySelector("p"),
            renderHTML: (attributes: { tight?: boolean }) => ({ "data-tight": attributes.tight ? "true" : null }),
          },
        },
      },
    ];
  },
});

interface MarkdownShimStorage {
  manager: MarkdownManager;
  getMarkdown: () => string;
}

const shimStorage = (editor: Editor): MarkdownShimStorage | undefined =>
  (editor.storage as unknown as { markdown?: MarkdownShimStorage }).markdown;

/**
 * The current Markdown of an editor, the single reader of every v1 and v2 call site (it reads the compat shim
 * `storage.markdown.getMarkdown`); returns the ORIGINAL string when the document failed to parse.
 */
export function getEditorMarkdown(editor: Editor): string {
  const state = states.get(editor);
  if (state?.failed) return state.original;
  const storage = shimStorage(editor);
  if (!storage?.getMarkdown) throw new Error("The editor has no Markdown extension");
  return storage.getMarkdown();
}

/** True when the last parse of the editor failed (non-editable; `getEditorMarkdown` returns the original). */
export function isMarkdownParseFailed(editor: Editor): boolean {
  return states.get(editor)?.failed === true;
}

/** The failure of the last parse, without content, for the screen to show. */
export function markdownParseFailure(editor: Editor): ParseFailure | null {
  return states.get(editor)?.failure ?? null;
}

/** Logs a failure WITHOUT the content (class name and size only). */
function logFailure(failure: ParseFailure): void {
  console.error("[markdown] the document could not be parsed", { reason: failure.reason, errorName: failure.errorName, length: failure.length });
}

/**
 * The Markdown extension of the new library, configured by the adapter: a private Marked, the guarded parse, the
 * compat shim. One extension per editor build; `stable` is explicit.
 */
export function createMarkdownExtension(options: MarkdownAdapterOptions) {
  const sanitizers = options.attributeSanitizers ?? {};
  const rules: OutputRules = { stable: options.stable, finalNewline: options.finalNewline ?? "always" };
  return Markdown.extend({
    addExtensions() {
      return [MarkdownListTightness];
    },
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [...(this.parent?.() ?? []), createClipboardPlugin(() => (editor.storage as unknown as { markdown?: { clipboard?: ClipboardBridge } }).markdown?.clipboard)];
    },
    addCommands() {
      const stock = this.parent?.();
      const editor = this.editor;
      // The compat shim (D-16): a string inserted into the editor is Markdown unless the caller names another content type
      // (the old library parsed every such string as Markdown; core would read it as HTML). As the old library did, the
      // first paragraph is unwrapped into inline content with the blanks at the edges of the string kept (so a single typed
      // space or word is inserted as it is), and the other blocks stay blocks. The parse is the guarded one.
      const asMarkdown = (value: unknown, options: { contentType?: unknown } | undefined): JSONContent | JSONContent[] | undefined | null => {
        if (typeof value !== "string" || (options?.contentType !== undefined && options.contentType !== "markdown")) return undefined;
        if (value === "") return [];
        if (value.trim() === "" && !value.includes("\n")) return { type: "text", text: value };
        const manager = editor.markdown;
        if (!manager) return undefined;
        const lead = /^[ \t]+/.exec(value)?.[0] ?? "";
        const trail = /[ \t]+$/.exec(value.trim() === "" ? "" : value)?.[0] ?? "";
        const blocks = (manager.parse(value.trim()) as JSONContent | JSONContent[]) ?? [];
        // A refused parse (over a limit, a failure): `null`, the command does nothing (the selection is NOT replaced by nothing).
        if (Array.isArray(blocks) && blocks.length === 0) return null;
        const content = Array.isArray(blocks) ? blocks : (blocks.content ?? []);
        if (content.length === 1 && content[0].type === "paragraph") {
          const edge = (text: string): JSONContent[] => (text ? [{ type: "text", text }] : []);
          return [...edge(lead), ...(content[0].content ?? []), ...edge(trail)];
        }
        return content;
      };
      const withoutContentType = <T extends { contentType?: unknown }>(options: T | undefined): T | undefined => {
        if (!options) return options;
        const { contentType: _contentType, ...rest } = options;
        return rest as unknown as T;
      };
      return {
        ...stock,
        insertContent: (value, options) => (props) => {
          const parsed = asMarkdown(value, options);
          if (parsed === null) return false;
          return stock?.insertContent?.(parsed ?? value, parsed === undefined ? options : withoutContentType(options))(props) ?? false;
        },
        insertContentAt: (position, value, options) => (props) => {
          const parsed = asMarkdown(value, options);
          if (parsed === null) return false;
          return stock?.insertContentAt?.(position, parsed ?? value, parsed === undefined ? options : withoutContentType(options))(props) ?? false;
        },
        // `setContent` replaces the whole document: its parse drives the failure state.
        setContent:
          (content, setOptions) =>
          (props) => {
            const state = stateOf(editor);
            state.wholeDocument = true;
            try {
              // The compat shim (D-16): a string is Markdown unless the caller names another content type.
              const options = typeof content === "string" && setOptions?.contentType === undefined ? { ...setOptions, contentType: "markdown" as const } : setOptions;
              return stock?.setContent?.(content, options)(props) ?? false;
            } finally {
              state.wholeDocument = false;
            }
          },
      };
    },
    onBeforeCreate() {
      const editor = this.editor;
      if (editor.markdown) {
        console.error("[markdown] the editor already has a markdown manager");
        return;
      }
      const references: ReferenceScope = { definitions: null };
      const extensions = managerExtensions(editor, references, options.onDegrade);
      const nestedFrontMatter = options.legacyNestedFrontMatter ? { current: "" } : undefined;
      const privateMarked = createPrivateMarked({
        frontMatter: extensions.some((extension) => extension.name === "kbFrontMatter"),
        references: extensions.some((extension) => extension.name === "kbRefDefs"),
        nestedFrontMatter,
      });
      const manager = new MarkdownManager({
        marked: privateMarked,
        indentation: this.options.indentation,
        // The block tokens the schema has no node for (the comment input) are flattened to the text it can hold.
        extensions: [...extensions, ...unsupportedBlockExtensions(handledTokenNames(extensions), privateMarked, editor.schema, htmlTargetPolicyOf(flattenExtensions(editor.extensionManager.baseExtensions)))],
      });
      installTextRules(manager, rules);
      const state = stateOf(editor);
      const libraryParse = manager.parse.bind(manager);

      const setEditable = (editable: boolean) => {
        if (editor.isInitialized) editor.setEditable(editable, false);
        else editor.options.editable = editable;
      };

      const fail = (markdown: string, failure: ParseFailure): JSONContent => {
        if (!state.failed) state.editableBefore = editor.options.editable;
        state.failed = true;
        state.original = markdown;
        state.failure = failure;
        logFailure(failure);
        options.onParseFailure?.(failure);
        setEditable(false);
        return { ...EMPTY_DOC };
      };

      // The single guarded parse: size cap, try/catch, sanitize choke point (D-23, AC-06, AC-16). Only a WHOLE-document
      // parse (the seed, `setContent`) drives the failure state; a partial parse (`insertContent`, paste) that fails
      // logs content-free and inserts nothing, leaving the document, `original` and `editable` as they were.
      manager.parse = (markdown: string): JSONContent => {
        const whole = state.wholeDocument;
        const reject = (failure: ParseFailure): JSONContent => {
          if (whole) return fail(markdown, failure);
          logFailure(failure);
          options.onParseFailure?.({ ...failure, partial: true });
          // The callers tell a refused partial parse by this EMPTY ARRAY (a parsed document is an object): the insert
          // commands return false and the paste handler swallows the paste, so the selection is never replaced by nothing.
          return [] as unknown as JSONContent;
        };
        try {
          if (typeof markdown !== "string") throw new TypeError("Markdown input must be a string");
          if (whole) state.inputLacksFinalNewline = lacksFinalNewline(markdown);
          if (markdown.length > MAX_MARKDOWN_CHARS) return reject({ reason: "too-large", length: markdown.length });
          // Fewer characters than blocks or lines of the caps cannot trip the guard: skip the pass for short documents.
          if (markdown.length > MAX_ESTIMATED_BLOCKS) {
            const { blocks, lines } = estimateBlocks(markdown);
            if (blocks > MAX_ESTIMATED_BLOCKS || lines > MAX_LINES) return reject({ reason: "too-large", length: markdown.length });
          }
          // Schema first (block images leave their textblock), then the edges, the choke point and the validation: a
          // document that still does not fit the schema is a parse failure, never an invalid editor state.
          if (nestedFrontMatter) nestedFrontMatter.current = markdown;
          const json = sanitizeDocJson(normalizeInline(trimInlineEdges(conformToSchema(libraryParse(markdown), editor.schema)), editor.schema), sanitizers);
          assertValidDoc(json, editor.schema);
          if (whole && state.failed) {
            state.failed = false;
            state.failure = null;
            setEditable(state.editableBefore);
          }
          return json;
        } catch (error) {
          return reject({ reason: "parse-error", errorName: error instanceof Error ? error.name : typeof error, length: typeof markdown === "string" ? markdown.length : 0 });
        } finally {
          clearActiveLexer();
        }
      };
      const parseWhole = (markdown: string): JSONContent => {
        state.wholeDocument = true;
        try {
          return manager.parse(markdown);
        } finally {
          state.wholeDocument = false;
        }
      };
      this.storage.manager = manager;
      editor.markdown = manager;
      // The render side of the choke point: the payload allowlists run again on the JSON about to be written.
      const serializeJson = (json: JSONContent): string => {
        const clean = sanitizeDocJson(json, sanitizers);
        // The definitions the links are checked against are those of the document being written.
        references.definitions = collectDefinitions(clean);
        try {
          const edges = protectMarkEdges(prepareDocForSerialization(clean, rules));
          const written = manager.serialize(markTrailingBreaks(edges.doc));
          return finalizeOutput(edges.swapped ? restoreMarkEdges(written) : written, rules, state.inputLacksFinalNewline);
        } finally {
          references.definitions = null;
        }
      };
      const serialize = (): string => {
        if (state.failed) return state.original;
        return serializeJson(editor.getJSON());
      };
      const htmlPolicy = htmlTargetPolicyOf(flattenExtensions(editor.extensionManager.baseExtensions));
      (this.storage as unknown as { clipboard: ClipboardBridge }).clipboard = {
        parse: (markdown) => manager.parse(markdown),
        serialize: (json) => (state.failed ? null : serializeJson(json)),
        sanitizeHtml: htmlPolicy ? (html) => sanitizePastedHtml(html, htmlPolicy) : undefined,
      };
      editor.getMarkdown = serialize;
      // The compat shim (AC-12, D-16): the storage API of the old library, delegating to the new one.
      (this.storage as unknown as MarkdownShimStorage).getMarkdown = serialize;

      // A string `content` is Markdown (the old library parsed it so); the parsed JSON replaces it before the
      // document is created. An explicit `contentType: 'html' | 'json'` is the caller's choice and is left alone.
      const { content, contentType } = editor.options;
      if (typeof content === "string" && (contentType === undefined || contentType === "markdown")) {
        const json = parseWhole(content);
        editor.options.content = json.content?.length ? json : "";
        editor.options.contentType = undefined;
      }
    },
  });
}
