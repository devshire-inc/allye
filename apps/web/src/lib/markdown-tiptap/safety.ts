import { Mark, Node as TiptapNode, type AnyExtension, type JSONContent, type MarkdownParseHelpers, type MarkdownToken } from "@tiptap/core";
import { isAllowedUri } from "@tiptap/extension-link";
import { Fragment, Mark as ProseMark, Node as ProseNode, Slice, type NodeType, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { Tokenizer, type MarkedExtension } from "marked";

import { decodeEntities, esc, isPlainUrlLink } from "./text-rules";

// The safety rules of the shared Markdown adapter (ALY-143.5; AC-05, AC-06, BR-03, D-07, D-08, D-22). Pure: no React,
// no import of components, pages or v2. The golden file is the contract:
//
//  - D-07  Raw HTML stays inert like markdown-it's `html: false`: the block `html` and inline `tag` tokenizers of the
//          private Marked never produce a token, so `<div>`, `<script>`, comments and `<b>` are plain text (written
//          back as entities). The paragraph, setext heading and blockquote rules of marked list an HTML block start as
//          an interruption; that alternative is removed from the copies used here, so a `<div>` line stays inside its
//          paragraph (a soft break) and never splits it. The GFM `url` tokenizer is off too (bare URLs are text, as
//          with the old `linkify: false`); `<http://x>` autolinks stay links.
//  - D-08  Link and image targets are judged at PARSE, in two steps that reproduce the old pipeline: (1) markdown-it's
//          `validateLink` on the normalized target (`javascript:`, `vbscript:`, `file:`, `data:` other than gif, png,
//          jpeg, webp; entity-encoded schemes included): a refusal leaves the source as literal text; (2) the policy of
//          the preset (the link mark's own `isAllowedUri`, which is `isAllowedKbLinkTarget` in the kb preset and the
//          stock policy in the base preset; images: `isAllowedImageTarget` of the kb link policy, and `data:` images
//          when `allowBase64` is false in the base preset): a refused link keeps its label only, a refused kb image
//          becomes a `kbRawMarkdown` span, a refused base `data:` image is dropped. The editing guard `KbLinkPolicy`
//          and `stripKbPayloadAttributes` stay as defense in depth.
//  - D-22  Payload attributes are checked by allowlist patterns (`PAYLOAD_SANITIZERS`) by the ONE sanitize choke point,
//          at parse and at render, with a safe default; label-keyed maps are `LabelMap`s.

// ---- D-07: the marked extension --------------------------------------------------------------------------------------

/** The HTML block start alternative of the paragraph, setext heading and blockquote rules of marked (17.x). */
const HTML_INTERRUPT_RE = /\|<\\\/\?\(\?:[^)]*\)\(\?: \+\|\\n\|\\\/\?>\)\|<\(\?:script\|pre\|style\|textarea\|!--\)/;
const LHEADING_HTML_INTERRUPT = "| {0,3}<[^\\n>]+>\\n";

type Rules = Tokenizer["rules"];
type BlockRules = Rules["block"];

/** `source` without any HTML interruption; the same source when marked changed shape (a test pins that it did not). */
export function withoutHtmlInterrupt(source: string): string {
  return source.replace(HTML_INTERRUPT_RE, "").split(LHEADING_HTML_INTERRUPT).join("");
}

const patchedRules = new WeakMap<BlockRules, Rules>();

/** The lexer's rules with the HTML interruption removed from paragraph, lheading and blockquote (cached per rule set). */
function rulesWithoutHtmlInterrupt(rules: Rules): Rules {
  const cached = patchedRules.get(rules.block);
  if (cached) return cached;
  const block = { ...rules.block };
  for (const key of ["paragraph", "lheading", "blockquote"] as const) {
    const original = rules.block[key];
    const source = withoutHtmlInterrupt(original.source);
    if (source !== original.source) block[key] = new RegExp(source, original.flags);
  }
  const patched: Rules = { ...rules, block };
  patchedRules.set(rules.block, patched);
  return patched;
}

/** Runs a stock tokenizer method with the HTML-interrupt-free rules. */
function withPatchedRules<T>(tokenizer: Tokenizer, run: () => T): T {
  const original = tokenizer.rules;
  tokenizer.rules = rulesWithoutHtmlInterrupt(original);
  try {
    return run();
  } finally {
    tokenizer.rules = original;
  }
}

/** The Marked extension of the private instance that keeps raw HTML inert (D-07). */
export const inertHtmlExtension: MarkedExtension = {
  tokenizer: {
    html: () => undefined,
    tag: () => undefined,
    url: () => undefined,
    paragraph(this: Tokenizer, src: string) {
      return withPatchedRules(this, () => Tokenizer.prototype.paragraph.call(this, src));
    },
    lheading(this: Tokenizer, src: string) {
      return withPatchedRules(this, () => Tokenizer.prototype.lheading.call(this, src));
    },
    blockquote(this: Tokenizer, src: string) {
      return withPatchedRules(this, () => Tokenizer.prototype.blockquote.call(this, src));
    },
  },
};

// ---- bounded links ---------------------------------------------------------------------------------------

/** Longest label, destination and title of an inline link or image; beyond these the construct stays plain text. */
export const LINK_LIMITS = { label: 1000, destination: 2000, title: 1200, space: 100, openers: 8, ticks: 32 } as const;

/**
 * Keeps marked's inline `link` rule linear. Before the
 * stock tokenizer runs, the construct is measured in linear time: a label of at most `label` characters ending at the
 * first `](`, at most `ticks` backticks in it, then a destination run of at most `destination` characters holding at
 * most `openers` of `(`, `"` and `'` (the characters the title alternatives start with). A construct within the caps
 * is lexed by the stock tokenizer on a window that cannot exceed the caps, so it is byte-identical to the stock result;
 * anything beyond them is not a link and its characters stay in the text. Returns the window, or undefined.
 */
export function boundedLinkWindow(src: string): string | undefined {
  const start = src.startsWith("![") ? 2 : src.startsWith("[") ? 1 : -1;
  if (start < 0) return undefined;
  const anchor = src.slice(start, start + LINK_LIMITS.label + 2).indexOf("](");
  if (anchor < 0) return undefined;
  let ticks = 0;
  for (let i = start; i < start + anchor; i += 1) if (src.charCodeAt(i) === 96 && (ticks += 1) > LINK_LIMITS.ticks) return undefined;
  let p = start + anchor + 2;
  let spaces = 0;
  while (p < src.length && /\s/.test(src[p])) {
    p += 1;
    if ((spaces += 1) > LINK_LIMITS.space) return undefined;
  }
  let openers = 0;
  let end = p;
  while (end < src.length && end - p <= LINK_LIMITS.destination + 1) {
    const code = src.charCodeAt(end);
    if (code <= 32) break;
    if (code === 40 || code === 34 || code === 39) openers += 1;
    end += 1;
  }
  if (openers > LINK_LIMITS.openers) return undefined;
  // A destination in angle brackets may be longer than its first word (it may hold spaces) but must close in range.
  const angled = src[p] === "<" && src.slice(p, p + LINK_LIMITS.destination + 2).includes(">");
  // The closing parenthesis is part of the run.
  if (end - p > LINK_LIMITS.destination + 1 && !angled) return undefined;
  return src.slice(0, p + LINK_LIMITS.destination + LINK_LIMITS.title + 2 * LINK_LIMITS.space + 4);
}

/** The private Marked's inline `link` (links and images): measured first, so it is linear. */
export const boundedLinkExtension: MarkedExtension = {
  tokenizer: {
    link(this: Tokenizer, src: string) {
      const window = boundedLinkWindow(src);
      return window === undefined ? undefined : Tokenizer.prototype.link.call(this, window);
    },
  },
};

// ---- bounded emphasis --------------------------------------------------------------------------------------------

/** Failed emphasis scans one inline source (a paragraph, a cell) may spend before the rest of it stays literal text. */
export const EMPHASIS_SCAN_BUDGET = 64;

interface BudgetEntry {
  /** Scans that found no closing delimiter. */
  failed: number;
  /** Length of the unread rest at the last call: it only shrinks while one source is lexed. */
  rest: number;
}

const emphasisBudgets = new WeakMap<object, Map<string, BudgetEntry>>();

/**
 * Bounds marked's `emStrong`, which scans the rest of the paragraph for every opener. The stock tokenizer always runs on the full source (so every result is byte-identical to stock and
 * long spans keep working), but each inline source gets a budget of `EMPHASIS_SCAN_BUDGET` FAILED scans (a scan that
 * returns no token). Once spent, no further emphasis is attempted in that source and its remaining delimiters stay
 * literal text. A successful scan, and a delimiter that stock rejects without scanning (intraword `_`, a space after
 * the opener), spend nothing, so prose with a few unmatched stars behaves exactly as stock. The budget belongs to one
 * lexer and one inline source (keyed by its masked text; a longer rest than at the previous call means the same text
 * is being lexed again, a new source).
 */
export const boundedEmphasisExtension: MarkedExtension = {
  tokenizer: {
    emStrong(this: Tokenizer, src: string, maskedSrc: string, prevChar = "") {
      const stock = () => Tokenizer.prototype.emStrong.call(this, src, maskedSrc, prevChar);
      const rules = this.rules.inline;
      // The stock entry conditions, repeated so only a call that would really scan is counted.
      const left = rules.emStrongLDelim.exec(src);
      if (!left || (left[3] && this.rules.other.unicodeAlphaNumeric.test(prevChar))) return undefined;
      if ((left[1] || left[2] || "") && prevChar && !rules.punctuation.test(prevChar)) return undefined;
      let byLexer = emphasisBudgets.get(this.lexer);
      if (!byLexer) emphasisBudgets.set(this.lexer, (byLexer = new Map()));
      let entry = byLexer.get(maskedSrc);
      if (!entry || src.length > entry.rest) byLexer.set(maskedSrc, (entry = { failed: 0, rest: src.length }));
      entry.rest = src.length;
      if (entry.failed >= EMPHASIS_SCAN_BUDGET) return undefined;
      const token = stock();
      if (!token) entry.failed += 1;
      return token;
    },
  },
};

// ---- D-08: link and image targets ------------------------------------------------------------------------------------

const SAFE_URL_CHARS = new Set(";/?:@&=+$,-_.!~*'()#");
const HEX = /^[0-9a-fA-F]{2}$/;
const textEncoder = new TextEncoder();

/** mdurl's `encode` with the default exclude set, keeping valid `%XX` escapes (what markdown-it's `normalizeLink` ends with). */
export function encodeUrl(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    const code = value.charCodeAt(i);
    if (char === "%" && HEX.test(value.slice(i + 1, i + 3))) {
      out += value.slice(i, i + 3);
      i += 2;
    } else if (/[A-Za-z0-9]/.test(char) || SAFE_URL_CHARS.has(char)) {
      out += char;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) {
      out += encodeBytes(value.slice(i, i + 2));
      i += 1;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      out += "%EF%BF%BD";
    } else {
      out += encodeBytes(char);
    }
  }
  return out;
}

function encodeBytes(chars: string): string {
  return Array.from(textEncoder.encode(chars), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

/** The destination as markdown-it normalized it: entities decoded, scheme and host lower-cased, percent-encoded. */
export function normalizeLinkTarget(raw: string): string {
  let value = decodeEntities(raw).trim();
  const authority = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(\/\/)([^/?#]*)([\s\S]*)$/.exec(value);
  if (authority) {
    const [, scheme, slashes, hostPart, rest] = authority;
    const at = hostPart.lastIndexOf("@");
    const host = hostPart.slice(at + 1);
    const lowered = host.startsWith("[") ? host : host.toLowerCase();
    value = `${scheme.toLowerCase()}${slashes}${hostPart.slice(0, at + 1)}${lowered}${rest}`;
  } else {
    value = value.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:/, (scheme) => scheme.toLowerCase());
  }
  return encodeUrl(value);
}

/** Leading blanks and control characters, which a browser strips from a URL before it reads the scheme or the slashes. */
const URL_LEADING_JUNK = "[\\s\\u0000-\\u001f]*";
const PROTOCOL_RELATIVE_SOURCE = new RegExp(`^${URL_LEADING_JUNK}(?:\\/\\/|\\/\\\\)`);
const PROTOCOL_RELATIVE_JSON = new RegExp(`^${URL_LEADING_JUNK}[/\\\\]{2}`);

/** A browser deletes tab, LF and CR anywhere in a URL before it reads it (`/\n/host` is `//host`). */
const stripUrlWhitespace = (value: string): string => value.replace(/[\t\n\r]/g, "");

/**
 * True for a Markdown link target that a browser resolves to another host: `//host` and `/\host` (a backslash is a
 * slash in a URL). It reads the source target (entities decoded), because `normalizeLinkTarget` rewrites `/\host` to
 * `/%5Chost` first (ALY-167, BR-01).
 */
export function isProtocolRelativeSource(raw: string): boolean {
  return PROTOCOL_RELATIVE_SOURCE.test(stripUrlWhitespace(decodeEntities(raw)));
}

/** The same judgment for an `href` already in a document: any two leading slashes or backslashes (BR-02). */
export function isProtocolRelativeHref(href: unknown): boolean {
  return typeof href === "string" && PROTOCOL_RELATIVE_JSON.test(stripUrlWhitespace(href));
}

const BAD_PROTOCOL = /^(?:vbscript|javascript|file|data):/;
const GOOD_DATA = /^data:image\/(?:gif|png|jpeg|webp);/;

/** markdown-it's `validateLink` on a normalized target. */
export function isAcceptedByMarkdownIt(normalized: string): boolean {
  const value = normalized.trim().toLowerCase();
  return BAD_PROTOCOL.test(value) ? GOOD_DATA.test(value) : true;
}

const KB_RAW_IMAGE_LITERAL = /^!\[[^\]\r\n]*\]\([^\s()<>]*(?: "[^"\r\n]*")?\)$/;

const text = (value: string): JSONContent => ({ type: "text", text: value });
const unescapePunctuation = (value: string): string => value.replace(/\\([!-/:-@[-`{-~])/g, "$1");

function plainText(tokens: MarkdownToken[] | undefined): string {
  return (tokens ?? []).map((token) => (token.tokens ? plainText(token.tokens) : typeof token.text === "string" ? token.text : "")).join("");
}

/** The source of a refused link or image as literal text: opener, parsed label, the rest of the source. */
function literalSource(token: MarkdownToken, helpers: MarkdownParseHelpers, opener: string): JSONContent[] {
  const raw = typeof token.raw === "string" ? token.raw : "";
  // `<javascript:alert(1)>`: an autolink has no label to keep.
  if (raw.startsWith("<")) return [text(raw)];
  const label = typeof token.text === "string" ? token.text : "";
  const rest = raw.slice(opener.length + label.length);
  return [text(opener), ...helpers.parseInline(token.tokens ?? []), text(decodeEntities(unescapePunctuation(rest)))];
}

interface LinkOptions {
  isAllowedUri?: (url: string, context: { defaultValidate: (url: string) => boolean; protocols: unknown; defaultProtocol: string }) => boolean;
  protocols?: Parameters<typeof isAllowedUri>[1];
  defaultProtocol?: string;
}

interface ImageOptions {
  allowBase64?: boolean;
}

interface KbPolicyOptions {
  isAllowedImageTarget?: (src: string) => boolean;
}

export interface SafetyContext {
  /** The kb link policy extension's options when the editor has one (the kb preset), else undefined (base preset). */
  kbPolicy?: KbPolicyOptions;
  /** The link mark's `protocols` (the base preset adds `kb-page` and `kb-attachment` to the stock ones). */
  linkProtocols?: Parameters<typeof isAllowedUri>[1];
}

export function linkProtocolsOf(extensions: readonly AnyExtension[]): SafetyContext["linkProtocols"] {
  return (extensions.find((extension) => extension.name === "link")?.options as LinkOptions | undefined)?.protocols;
}

/** The `kbLinkPolicy` options of an editor's extensions (their presence is the kb preset). */
export function kbPolicyOf(extensions: readonly AnyExtension[]): KbPolicyOptions | undefined {
  const policy = extensions.find((extension) => extension.name === "kbLinkPolicy");
  return policy ? (policy.options as KbPolicyOptions) : undefined;
}

/** The link mark's own policy on a normalized target (kb: `isAllowedKbLinkTarget`; base: the stock one). */
function linkAllowed(options: LinkOptions, href: string): boolean {
  const protocols = options.protocols;
  return options.isAllowedUri
    ? options.isAllowedUri(href, { defaultValidate: (url) => !!isAllowedUri(url, protocols), protocols, defaultProtocol: options.defaultProtocol ?? "http" })
    : !!isAllowedUri(href, protocols);
}

type ImageVerdict = "ok" | "drop" | "refuse";

/**
 * The base preset's judgment of a normalized image target: `data:` images are dropped unless `allowBase64` (the old
 * image rule), and any other target must pass the stock policy (with the link mark's protocols). With `allowBase64`
 * a `data:image/*` target stays: markdown-it already limited it to gif, png, jpeg and webp.
 */
function baseImageVerdict(options: ImageOptions, protocols: SafetyContext["linkProtocols"], src: string): ImageVerdict {
  if (/^data:/i.test(src)) return options.allowBase64 === true ? "ok" : "drop";
  return isAllowedUri(src, protocols) ? "ok" : "refuse";
}

/** Link and image `parseMarkdown` of the adapter's manager (D-08); every other extension is returned as it is. */
export function withSafetyRules(extension: AnyExtension, context: SafetyContext): AnyExtension {
  if (extension instanceof Mark && extension.name === "link") {
    const stock = extension.config.parseMarkdown;
    if (!stock) return extension;
    return extension.extend({
      // prosemirror-markdown's link mark: `<url>` when the text is the URL itself, else `[text](url "title")` with
      // the parentheses and quotes of the target escaped.
      renderMarkdown(node, helpers, ctx) {
        const href = typeof node.attrs?.href === "string" ? node.attrs.href : "";
        const title = typeof node.attrs?.title === "string" ? node.attrs.title : "";
        const inner = helpers.renderChildren(node);
        if (isPlainUrlLink(href, title, ctx?.meta?.markText)) return `<${inner}>`;
        return `[${inner}](${href.replace(/[()"]/g, "\\$&")}${title ? ` "${title.replace(/"/g, '\\"')}"` : ""})`;
      },
      parseMarkdown(token, helpers) {
        // `//host` and `/\host` leave the site in every preset (ALY-167): the label stays, the link does not.
        if (isProtocolRelativeSource(typeof token.href === "string" ? token.href : "")) return helpers.parseInline(token.tokens ?? []);
        const href = normalizeLinkTarget(typeof token.href === "string" ? token.href : "");
        if (!isAcceptedByMarkdownIt(href)) return literalSource(token, helpers, "[");
        // A refused target keeps its label as plain text.
        if (!linkAllowed(this.options as LinkOptions, href)) return helpers.parseInline(token.tokens ?? []);
        const title = typeof token.title === "string" ? decodeEntities(token.title) : token.title;
        return stock.call(this, { ...token, href, title }, helpers);
      },
    });
  }
  if (extension instanceof TiptapNode && extension.name === "paragraph") {
    // The stock paragraph lifts a lone image to the (block) image node. An image the policy refused is not an image
    // (a raw span, text or nothing): inline content that stays in its paragraph; a dropped one leaves no block. Block
    // images among other inline content are moved out of their textblock by `conformToSchema`.
    const stock = extension.config.parseMarkdown;
    if (!stock) return extension;
    return extension.extend({
      parseMarkdown(token, helpers) {
        const tokens = token.tokens ?? [];
        if (tokens.length !== 1 || tokens[0].type !== "image") return stock.call(this, token, helpers);
        const inline = helpers.parseInline(tokens);
        if (inline.length === 1 && inline[0].type === "image") return inline[0];
        return inline.length === 0 ? [] : helpers.createNode("paragraph", undefined, inline);
      },
    });
  }
  if (extension instanceof TiptapNode && extension.name === "image") {
    const stock = extension.config.parseMarkdown;
    if (!stock) return extension;
    return extension.extend({
      renderMarkdown(node) {
        const src = typeof node.attrs?.src === "string" ? node.attrs.src : "";
        const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt : "";
        const title = typeof node.attrs?.title === "string" ? node.attrs.title : "";
        return `![${esc(alt, false)}](${src.replace(/[()]/g, "\\$&")}${title ? ` "${title.replace(/"/g, '\\"')}"` : ""})`;
      },
      parseMarkdown(token, helpers) {
        const src = normalizeLinkTarget(typeof token.href === "string" ? token.href : "");
        if (!isAcceptedByMarkdownIt(src)) return literalSource(token, helpers, "![");
        const alt = decodeEntities(plainText(token.tokens) || (typeof token.text === "string" ? token.text : ""));
        const title = typeof token.title === "string" && token.title !== "" ? decodeEntities(token.title) : null;
        if (context.kbPolicy) {
          const allowedImage = context.kbPolicy.isAllowedImageTarget;
          if (allowedImage && allowedImage(src)) return stock.call(this, { ...token, href: src, text: alt, title }, helpers);
          // A target outside D-08 stays visible and is written back as its own Markdown.
          const literal = `![${alt}](${src}${title ? ` "${title}"` : ""})`;
          return KB_RAW_IMAGE_LITERAL.test(literal) ? helpers.createNode("kbRawMarkdown", { source: literal }) : [text(literal)];
        }
        const verdict = baseImageVerdict(this.options as ImageOptions, context.linkProtocols, src);
        if (verdict === "drop") return [];
        if (verdict === "refuse") return literalSource(token, helpers, "![");
        return stock.call(this, { ...token, href: src, text: alt, title }, helpers);
      },
    });
  }
  return extension;
}

// ---- base preset pasted HTML -----------------------------------------------------------------------------------

export interface HtmlTargetPolicy {
  link: (normalized: string) => boolean;
  image: (normalized: string) => boolean;
}

/** The base preset's target policy for pasted HTML; undefined in the kb preset (its own plugin strips and guards). */
export function htmlTargetPolicyOf(extensions: readonly AnyExtension[]): HtmlTargetPolicy | undefined {
  if (kbPolicyOf(extensions)) return undefined;
  const link = (extensions.find((extension) => extension.name === "link")?.options ?? {}) as LinkOptions;
  const image = (extensions.find((extension) => extension.name === "image")?.options ?? {}) as ImageOptions;
  return { link: (href) => linkAllowed(link, href), image: (src) => baseImageVerdict(image, link.protocols, src) === "ok" };
}

/**
 * Pasted HTML with the same target judgment as the Markdown parse: a link markdown-it or the policy would refuse is
 * unwrapped to its text, an image likewise removed; accepted targets are written back normalized.
 */
export function sanitizePastedHtml(html: string, policy: HtmlTargetPolicy): string {
  if (typeof window === "undefined") return "";
  const doc = new window.DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("a[href]").forEach((anchor) => {
    const href = normalizeLinkTarget(anchor.getAttribute("href") ?? "");
    if (!isProtocolRelativeSource(anchor.getAttribute("href") ?? "") && isAcceptedByMarkdownIt(href) && policy.link(href)) anchor.setAttribute("href", href);
    else anchor.replaceWith(...Array.from(anchor.childNodes));
  });
  doc.querySelectorAll("img").forEach((image) => {
    const src = normalizeLinkTarget(image.getAttribute("src") ?? "");
    if (isAcceptedByMarkdownIt(src) && policy.image(src)) image.setAttribute("src", src);
    else image.remove();
  });
  return doc.body.innerHTML;
}

// ---- documents that fit the schema -----------------------------------------------------------------------------

/**
 * Makes a parsed document conform to the schema, then the caller validates it. A block node (the block `image`) that the
 * parse left inside a textblock (a paragraph, a heading, a list item's paragraph) is moved out: the textblock is
 * split around it (the pieces after it are paragraphs) and the parent takes it, with the nodes its content model
 * requires (a list item starts with a paragraph) filled in. Whatever still does not fit is left for `check()` to refuse.
 */
export function conformToSchema(doc: JSONContent, schema: Schema): JSONContent {
  const isBlockNode = (node: JSONContent): boolean => node.type !== undefined && node.type !== "text" && schema.nodes[node.type]?.isBlock === true;

  const splitTextblock = (node: JSONContent, children: JSONContent[]): JSONContent[] => {
    if (!children.some(isBlockNode)) return [{ ...node, content: children }];
    const pieces: JSONContent[] = [];
    let run: JSONContent[] = [];
    let kept = false;
    const flush = () => {
      if (run.length > 0) {
        pieces.push(!kept || node.type === "paragraph" ? { ...node, content: run } : { type: "paragraph", content: run });
        kept = true;
      }
      run = [];
    };
    for (const child of children) {
      if (isBlockNode(child)) {
        flush();
        pieces.push(child);
        kept = true;
      } else {
        run.push(child);
      }
    }
    flush();
    return pieces;
  };

  const fill = (type: NodeType, children: JSONContent[]): JSONContent[] => {
    let match = type.contentMatch;
    const out: JSONContent[] = [];
    for (const child of children) {
      const childType = child.type ? schema.nodes[child.type] : undefined;
      if (!childType || childType.isText) {
        out.push(child);
        continue;
      }
      let next = match.matchType(childType);
      if (!next) {
        const before = match.fillBefore(Fragment.from(childType.create()), false);
        if (before) {
          before.forEach((node) => {
            out.push(node.toJSON() as JSONContent);
            match = match.matchType(node.type) ?? match;
          });
          next = match.matchType(childType);
        }
      }
      out.push(child);
      if (next) match = next;
    }
    if (!match.validEnd) match.fillBefore(Fragment.empty, true)?.forEach((node) => out.push(node.toJSON() as JSONContent));
    return out;
  };

  // A text node's marks as the DOM parser would have kept them: a mark that excludes another (the code mark excludes
  // all) removes it, so `[`code`](url)` is the code mark alone and the document passes `check()`.
  const settle = (node: JSONContent): JSONContent => {
    const marks = node.marks;
    if (!Array.isArray(marks) || marks.length < 2) return node;
    let set = ProseMark.none;
    for (const mark of marks) {
      const type = typeof mark?.type === "string" ? schema.marks[mark.type] : undefined;
      if (type) set = type.create(mark.attrs ?? undefined).addToSet(set);
    }
    if (set.length === marks.length) return node;
    const kept = marks.filter((mark) => set.some((entry) => entry.type.name === mark.type));
    return kept.length > 0 ? { ...node, marks: kept } : { type: node.type, ...(node.attrs ? { attrs: node.attrs } : {}), ...(node.text !== undefined ? { text: node.text } : {}) };
  };

  const fix = (node: JSONContent): JSONContent[] => {
    const type = node.type ? schema.nodes[node.type] : undefined;
    if (type?.isText) return [settle(node)];
    if (!type || !Array.isArray(node.content)) return [node];
    const children = node.content.flatMap(fix);
    return type.inlineContent ? splitTextblock(node, children) : [{ ...node, content: fill(type, children) }];
  };

  const [fixed] = fix(doc);
  return fixed ?? doc;
}

/** Throws when the JSON is not a valid document of the schema (the adapter turns that into the parse-failure state). */
export function assertValidDoc(json: JSONContent, schema: Schema): void {
  schema.nodeFromJSON(json).check();
}

// ---- D-22: payload allowlists and label maps -------------------------------------------------------------------------

type Attrs = Record<string, unknown>;

/** Replaces `key` by `fallback` unless its value is a string matching `pattern`. */
function allow(attrs: Attrs, key: string, pattern: RegExp, fallback: unknown): Attrs {
  if (!Object.hasOwn(attrs, key)) return attrs;
  const value = attrs[key];
  return typeof value === "string" && pattern.test(value) ? attrs : { ...attrs, [key]: fallback };
}

/** The allowlist patterns of the attributes written verbatim to the Markdown (the ones the old parse rules accepted). */
export const PAYLOAD_PATTERNS = {
  fence: /^(?:`{3,}|~{3,})$/,
  // The info word written after a fence: no whitespace, control character, line separator or backtick.
  language: /^[^\s\p{Cc}\u2028\u2029`]*$/u,
  markup: /^([-*_])(?: ?\1){2,}$/,
  ref: /^(?:full:[^[\]\n\r]+|collapsed:|shortcut:)$/,
  setext: /^[=-]$/,
  source: KB_RAW_IMAGE_LITERAL,
} as const;

/** Safe attributes by node or mark type; an invalid payload falls back to the default (null, '' or false). */
export const PAYLOAD_SANITIZERS: Readonly<Record<string, (attrs: Attrs) => Attrs>> = Object.freeze({
  codeBlock: (attrs) => allow(allow(attrs, "fence", PAYLOAD_PATTERNS.fence, null), "language", PAYLOAD_PATTERNS.language, null),
  horizontalRule: (attrs) => allow(attrs, "markup", PAYLOAD_PATTERNS.markup, null),
  heading: (attrs) => allow(attrs, "setext", PAYLOAD_PATTERNS.setext, null),
  link: (attrs) => allow(attrs, "ref", PAYLOAD_PATTERNS.ref, null),
  image: (attrs) => allow(attrs, "ref", PAYLOAD_PATTERNS.ref, null),
  kbRawMarkdown: (attrs) => allow(attrs, "source", PAYLOAD_PATTERNS.source, ""),
  hardBreak: (attrs) => (Object.hasOwn(attrs, "soft") && typeof attrs.soft !== "boolean" ? { ...attrs, soft: false } : attrs),
});

/** A map keyed by reference labels, without prototype risk (`__proto__`, `constructor`, `hasOwnProperty`). */
export class LabelMap<V> {
  private readonly entries = new Map<string, V>();

  static key(label: string): string {
    return label.trim().replace(/\s+/g, " ").toLowerCase();
  }

  set(label: string, value: V): this {
    this.entries.set(LabelMap.key(label), value);
    return this;
  }

  get(label: string): V | undefined {
    return this.entries.get(LabelMap.key(label));
  }

  has(label: string): boolean {
    return this.entries.has(LabelMap.key(label));
  }

  /** First definition wins (CommonMark): returns false when the label was already defined. */
  define(label: string, value: V): boolean {
    if (this.has(label)) return false;
    this.set(label, value);
    return true;
  }

  get size(): number {
    return this.entries.size;
  }
}

// ---- AC-15: paste and copy -------------------------------------------------------------------------------------------

/** What the clipboard plugin needs from the adapter's manager (the guarded parse and the stable serializer). */
export interface ClipboardBridge {
  /** The manager's guarded parse: size cap, try/catch and the sanitize choke point. */
  parse: (markdown: string) => JSONContent;
  /** The Markdown of a document JSON as `getMarkdown` writes it; null when the editor holds an unparsed document. */
  serialize: (json: JSONContent) => string | null;
  /** The base preset's target judgment for pasted HTML; undefined in the kb preset. */
  sanitizeHtml?: (html: string) => string;
}

export const CLIPBOARD_PLUGIN_KEY = new PluginKey("markdownClipboard");

const isFragmentList = (json: JSONContent): boolean => Array.isArray(json);

/**
 * Paste and copy as Markdown. @tiptap/markdown 3.32.0 has no clipboard hook, so the adapter owns this plugin:
 *  - `clipboardTextParser`: pasted plain text is parsed as blocks by the manager's guarded parse (so it goes through
 *    the single sanitize choke point and the HTML, link and image rules of the parse) and becomes a slice; a
 *    shift-paste (plain) and a parse that produced nothing keep the text as paragraphs of literal text;
 *  - `clipboardTextSerializer`: a copied selection is written with the same serializer as `getMarkdown`.
 * Pasted HTML goes through the schema's parse rules (links by the mark's `isAllowedUri`, images by the node) and, in
 * the kb preset, `KbLinkPolicy`'s `transformPastedHTML` (`stripKbPayloadAttributes`) and its transaction guard.
 */
export function createClipboardPlugin(bridge: () => ClipboardBridge | undefined): Plugin {
  const literalSlice = (view: EditorView, value: string): Slice => {
    const { schema } = view.state;
    const paragraphs = value.split(/\r\n?|\n/).map((line) => schema.nodes.paragraph.create(null, line ? schema.text(line) : undefined));
    return new Slice(Fragment.from(paragraphs), paragraphs.length === 1 ? 1 : 0, paragraphs.length === 1 ? 1 : 0);
  };
  // A refused plain-text paste (over a limit, a failure): ProseMirror would still replace the selection with the empty
  // slice, deleting it. The parser marks the paste and `handlePaste`/`handleDrop` (called synchronously right after,
  // in the same event) report it handled, so no transaction runs and the document and selection stay as they were.
  let refused = false;
  const swallowRefused = (): boolean => {
    const was = refused;
    refused = false;
    return was;
  };
  return new Plugin({
    key: CLIPBOARD_PLUGIN_KEY,
    props: {
      handlePaste: swallowRefused,
      handleDrop: swallowRefused,
      transformPastedHTML(html) {
        const sanitize = bridge()?.sanitizeHtml;
        return sanitize ? sanitize(html) : html;
      },
      clipboardTextParser(value, _context, plain, view) {
        const api = bridge();
        if (plain || !api) return literalSlice(view, value);
        try {
          const json = api.parse(value);
          // A refused parse (over the cap, a failure) is an empty fragment: nothing is pasted.
          if (isFragmentList(json)) {
            refused = true;
            queueMicrotask(() => {
              refused = false;
            });
            return Slice.empty;
          }
          if (!json.content?.length) return literalSlice(view, value);
          const doc = ProseNode.fromJSON(view.state.schema, json);
          const single = doc.childCount === 1 && doc.firstChild?.isTextblock === true;
          return new Slice(doc.content, single ? 1 : 0, single ? 1 : 0);
        } catch {
          return literalSlice(view, value);
        }
      },
      clipboardTextSerializer(slice) {
        const api = bridge();
        const fallback = () => slice.content.textBetween(0, slice.content.size, "\n\n");
        if (!api) return fallback();
        try {
          const markdown = api.serialize({ type: "doc", content: slice.content.toJSON() as JSONContent[] });
          if (markdown === null) return fallback();
          // A selection inside one textblock is an inline fragment: no block separator after it.
          return slice.openStart > 0 && slice.content.childCount === 1 ? markdown.replace(/\n+$/, "") : markdown;
        } catch {
          return fallback();
        }
      },
    },
  });
}
