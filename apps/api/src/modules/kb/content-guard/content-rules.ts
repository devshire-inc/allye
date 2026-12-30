import { lexForRules, MAX_TARGET_LENGTH } from "./markdown.js";
import type { GuardOptions } from "./markdown.js";
import type { MarkdownToken } from "./markdown.js";
import { isRedactionPlaceholderTarget } from "./redaction-placeholder.js";
import { renderedText, scanSecrets } from "./secret-rules.js";
import type { KbContentRuleName, KbContentViolation } from "./types.js";

const MAX_DECODE_ROUNDS = 5;

function violation(rule: KbContentRuleName): KbContentViolation {
  return { rule };
}

// --- characters ----------------------------------------------------------
// Rule tables (D-08): extending a rule is a one-line entry here.
//
// Dispositions (D-08 is the binding list; round 3):
//  - NOT added, on purpose: U+180B-U+180D and U+180F (Mongolian free
//    variation selectors, needed by legitimate Mongolian text), U+2065,
//    U+FFF0-U+FFFB, U+17B4/U+17B5, U+1D173-U+1D17A and the whole Unicode
//    "Default_Ignorable_Code_Point" set. They are candidates the spec owner
//    may add; each is a one-line entry in the tables below.
//  - U+180E (Mongolian vowel separator) is in TITLE_ZERO_WIDTH only: D-08
//    lists "every zero-width character" for titles but does not name it, so
//    it is a conservative reading kept for titles and not applied to content.

type CodePointRange = readonly [number, number];

const BIDI_CONTROLS: readonly CodePointRange[] = [
  [0x202a, 0x202e],
  [0x2066, 0x2069],
];
/** Content: ZWJ (U+200D) and ZWNJ (U+200C) stay, one at a time (JOINERS). */
const CONTENT_ZERO_WIDTH: readonly CodePointRange[] = [
  [0x200b, 0x200b],
  [0x2060, 0x2060],
  [0xfeff, 0xfeff],
];
/** Titles: every zero-width character, ZWJ and ZWNJ included. */
const TITLE_ZERO_WIDTH: readonly CodePointRange[] = [
  [0x200b, 0x200d],
  [0x2060, 0x2060],
  [0xfeff, 0xfeff],
  [0x180e, 0x180e],
];
/** Invisible formatting characters (content and titles). */
const INVISIBLE_FORMAT: readonly CodePointRange[] = [
  [0x200e, 0x200f], // LRM, RLM
  [0x061c, 0x061c], // ALM
  [0x2061, 0x2064], // invisible operators
  [0x206a, 0x206f], // deprecated format characters
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f], // combining grapheme joiner
  [0x3164, 0x3164], // Hangul filler
  [0x115f, 0x1160], // Hangul choseong/jungseong fillers
];
/** Variation selectors rejected everywhere (the supplement is a hidden-payload channel). */
const VARIATION_SUPPLEMENT: readonly CodePointRange[] = [[0xe0100, 0xe01ef]];
/** Variation selectors VS1-VS16: accepted only right after an emoji (or a keycap base + U+20E3). */
const VARIATION_BASIC: readonly CodePointRange[] = [[0xfe00, 0xfe0f]];
const JOINERS: readonly CodePointRange[] = [[0x200c, 0x200d]];
const TAG_CHARACTERS: readonly CodePointRange[] = [[0xe0000, 0xe007f]];

const EMOJI_TAG_BASE = 0x1f3f4;
const TAG_CANCEL = 0xe007f;
const TAG_LETTER_FIRST = 0xe0020;
const TAG_LETTER_LAST = 0xe007e;
/** Only RGI subdivision flags (England, Scotland, Wales) count as a valid tag sequence. */
const VALID_TAG_SEQUENCES: readonly string[] = ["gbeng", "gbsct", "gbwls"];
const MAX_TAG_SEQUENCE_LETTERS = 8;
const KEYCAP = 0x20e3;
const EXTENDED_PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;

function inRanges(cp: number, ranges: readonly CodePointRange[]): boolean {
  for (const [from, to] of ranges) {
    if (cp >= from && cp <= to) return true;
  }
  return false;
}

function isEmojiBase(cp: number): boolean {
  return cp >= 0xa9 && EXTENDED_PICTOGRAPHIC.test(String.fromCodePoint(cp));
}

function isKeycapBase(cp: number): boolean {
  return (cp >= 0x30 && cp <= 0x39) || cp === 0x23 || cp === 0x2a;
}

/**
 * Invisible-character rules of D-08 over a whole text (code included: these
 * characters are never legitimate and are a code-review spoofing vector).
 *  - tag characters: only U+1F3F4 + the tag spelling of VALID_TAG_SEQUENCES +
 *    U+E007F is accepted, in content; titles accept none;
 *  - U+FE00-FE0F only immediately after an emoji (\p{Extended_Pictographic})
 *    or after [0-9#*] when U+20E3 follows (keycap); U+E0100-E01EF never;
 *  - content accepts a single ZWJ or ZWNJ, never two in a row (mixed too);
 *    titles reject both outright.
 */
function checkCharacters(text: string, mode: "content" | "title"): KbContentViolation | null {
  const title = mode === "title";
  const zeroWidth = mode === "content" ? CONTENT_ZERO_WIDTH : TITLE_ZERO_WIDTH;
  let previous = -1;
  let joinerRun = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    if (mode === "content" && cp === EMOJI_TAG_BASE) {
      let j = i + width;
      let letters = "";
      let count = 0;
      for (;;) {
        const next = text.codePointAt(j) ?? 0;
        if (next < TAG_LETTER_FIRST || next > TAG_LETTER_LAST) break;
        count += 1;
        if (count <= MAX_TAG_SEQUENCE_LETTERS) letters += String.fromCharCode(next - 0xe0000);
        j += 2;
      }
      if (count > 0 && (text.codePointAt(j) ?? 0) === TAG_CANCEL && VALID_TAG_SEQUENCES.includes(letters)) {
        previous = TAG_CANCEL;
        joinerRun = 0;
        i = j + 2;
        continue;
      }
    }
    if (inRanges(cp, JOINERS) && mode === "content") {
      joinerRun += 1;
      if (joinerRun > 1) return violation("content.joiner_run");
    } else {
      joinerRun = 0;
    }
    if (inRanges(cp, BIDI_CONTROLS)) return violation(title ? "title.bidi_control" : "content.bidi_control");
    if (inRanges(cp, zeroWidth)) return violation(title ? "title.zero_width" : "content.zero_width");
    if (inRanges(cp, INVISIBLE_FORMAT)) return violation(title ? "title.invisible_character" : "content.invisible_character");
    if (inRanges(cp, VARIATION_SUPPLEMENT)) return violation(title ? "title.variation_selector" : "content.variation_selector");
    if (inRanges(cp, VARIATION_BASIC)) {
      const afterEmoji = previous >= 0 && isEmojiBase(previous);
      const keycap = previous >= 0 && isKeycapBase(previous) && (text.codePointAt(i + width) ?? 0) === KEYCAP;
      if (!afterEmoji && !keycap) return violation(title ? "title.variation_selector" : "content.variation_selector");
    }
    if (inRanges(cp, TAG_CHARACTERS)) return violation(title ? "title.tag_character" : "content.tag_character");
    previous = cp;
    i += width;
  }
  return null;
}

export function checkContentCharacters(text: string): KbContentViolation | null {
  return checkCharacters(text, "content");
}

export function checkTitleCharacters(title: string): KbContentViolation | null {
  return checkCharacters(title, "title");
}

// --- link targets --------------------------------------------------------

function decodePercent(value: string): string {
  return value.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function stripBlanks(value: string): string {
  return value.replace(/[\s\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * Judged form of a target: repeatedly percent-decoded and stripped of
 * whitespace and control characters until stable. Null when it never settles
 * (deep encoding is itself rejected).
 */
function judgedTarget(raw: string): string | null {
  let value = stripBlanks(raw);
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    const next = stripBlanks(decodePercent(value));
    if (next === value) return value;
    value = next;
  }
  return null;
}

/** Never legitimate unencoded in a link target; markup/attribute breakers. */
const FORBIDDEN_TARGET_CHARS = /["<>`]/;
const KB_PAGE_ID = /^[2-9A-HJ-NP-Za-km-np-z]{10}(?:#.*)?$/;
const KB_ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_TARGET = /^https?:\/\/[^/\\?#]/i;
const MAILTO_TARGET = /^mailto:./i;

function schemeRest(value: string, scheme: string): string | null {
  return value.slice(0, scheme.length).toLowerCase() === scheme ? value.slice(scheme.length) : null;
}

function isKbAttachmentTarget(value: string): boolean {
  const rest = schemeRest(value, "kb-attachment:");
  return rest !== null && KB_ATTACHMENT_ID.test(rest);
}

function isKbPageTarget(value: string): boolean {
  const rest = schemeRest(value, "kb-page:");
  return rest !== null && KB_PAGE_ID.test(rest); // id is case-sensitive
}

/**
 * The short id a link target points at (`kb-page:<short_id>`, optional `#fragment`), judged exactly as
 * the guard judges it (percent-decoded, blanks and controls removed), or null for any other target.
 * Used by the link extraction (ALY-42.11): the same decision as `content.link_target`.
 */
export function kbPageShortIdOfTarget(raw: string): string | null {
  if (typeof raw !== "string" || raw.length > MAX_TARGET_LENGTH) return null;
  const value = judgedTarget(raw);
  if (value === null || FORBIDDEN_TARGET_CHARS.test(value)) return null;
  const rest = schemeRest(value, "kb-page:");
  if (rest === null || !KB_PAGE_ID.test(rest)) return null;
  const hash = rest.indexOf("#");
  return hash < 0 ? rest : rest.slice(0, hash);
}

/**
 * The attachment id (lower case uuid) a link or image target points at (`kb-attachment:<uuid>`), judged
 * exactly as the guard judges it (repeatedly percent-decoded, blanks and controls removed), or null for
 * any other target. Used by the orphan sweep (ALY-42.13): a reference the guard ACCEPTS is a reference
 * the sweep sees, whatever its spelling (`kb%2Dattachment:`, embedded blanks, upper case).
 */
export function kbAttachmentIdOfTarget(raw: string): string | null {
  if (typeof raw !== "string" || raw.length > MAX_TARGET_LENGTH) return null;
  const value = judgedTarget(raw);
  if (value === null || FORBIDDEN_TARGET_CHARS.test(value)) return null;
  const rest = schemeRest(value, "kb-attachment:");
  if (rest === null || !KB_ATTACHMENT_ID.test(rest)) return null;
  return rest.toLowerCase();
}

/** Returns a rule name when the target is refused, else null. */
function checkTarget(raw: string, kind: "link" | "image"): KbContentRuleName | null {
  const refused: KbContentRuleName = kind === "link" ? "content.link_target" : "content.image_target";
  if (raw.length > MAX_TARGET_LENGTH) return refused;
  // A redaction left exactly its placeholder as the target: inert text, not a navigable URL (the link
  // and attachment extractors below never match it, so it yields no link row and no attachment id).
  if (isRedactionPlaceholderTarget(raw)) return null;
  const value = judgedTarget(raw);
  if (value === null) return refused;
  const secret = scanSecrets(value);
  if (secret) return secret.rule;
  // As rendered, character references decode BEFORE the URL is percent-decoded
  // (`ghp&#37;5F…` is `ghp%5F…`, then `ghp_…`). One more bounded decode of a value <= MAX_TARGET_LENGTH.
  const rendered = renderedText(raw);
  if (rendered !== raw) {
    const renderedValue = judgedTarget(rendered);
    if (renderedValue === null) return refused;
    const renderedSecret = scanSecrets(renderedValue);
    if (renderedSecret) return renderedSecret.rule;
  }
  if (FORBIDDEN_TARGET_CHARS.test(value)) return refused;
  if (kind === "image") return isKbAttachmentTarget(value) ? null : refused;
  const allowed =
    HTTP_TARGET.test(value) ||
    MAILTO_TARGET.test(value) ||
    isKbPageTarget(value) ||
    isKbAttachmentTarget(value) ||
    value.startsWith("#");
  return allowed ? null : refused;
}

// --- structure -----------------------------------------------------------

type AnyToken = MarkdownToken & {
  block?: boolean;
  href?: string;
  tag?: string;
  text?: string;
  tokens?: unknown;
  items?: unknown;
  header?: unknown;
  rows?: unknown;
};

interface WalkState {
  violation: KbContentViolation | null;
  usedReferences: Set<string>;
  /** Verdict per distinct target (reference links share the definition's href). */
  verdicts: Map<string, KbContentRuleName | null>;
  check: () => void;
}

function judgeOnce(state: WalkState, href: string, kind: "link" | "image"): KbContentRuleName | null {
  const key = `${kind}:${href}`;
  const known = state.verdicts.get(key);
  if (known !== undefined) return known;
  const verdict = checkTarget(href, kind);
  state.verdicts.set(key, verdict);
  return verdict;
}

const CHILD_KEYS = ["tokens", "items", "header", "rows"] as const;

function normalizeTag(tag: string): string {
  return tag.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Reference label of a `[text][ref]`, `[ref][]` or `[ref]` link or image. */
function referenceLabel(token: AnyToken): string | null {
  const raw = token.raw;
  const start = raw.startsWith("![") ? 2 : 1;
  if (!(raw.startsWith("[") || raw.startsWith("![")) || !raw.endsWith("]")) return null;
  const open = raw.lastIndexOf("[");
  if (open < start - 1) return null;
  const label = raw.slice(open + 1, -1);
  if (open === start - 1) return label; // shortcut form [ref]
  return label === "" ? (token.text ?? "") : label;
}

function walk(nodes: unknown, state: WalkState): void {
  if (state.violation) return;
  state.check();
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      walk(node, state);
      if (state.violation) return;
    }
    return;
  }
  if (nodes === null || typeof nodes !== "object") return;
  const token = nodes as AnyToken;

  // Table cells carry no `type` but hold inline tokens; descend into them.
  switch (typeof token.type === "string" ? token.type : "") {
    case "html": {
      const isComment = token.raw.trimStart().startsWith("<!--");
      if (isComment) state.violation = violation("content.html_comment");
      else if (token.block) state.violation = violation("content.html_block");
      else state.violation = violation("content.html_inline");
      return;
    }
    case "link": {
      const refused = judgeOnce(state, token.href ?? "", "link");
      if (refused) {
        state.violation = violation(refused);
        return;
      }
      const label = referenceLabel(token);
      if (label !== null) state.usedReferences.add(normalizeTag(label));
      break;
    }
    case "image": {
      const refused = judgeOnce(state, token.href ?? "", "image");
      if (refused) {
        state.violation = violation(refused);
        return;
      }
      const label = referenceLabel(token);
      if (label !== null) state.usedReferences.add(normalizeTag(label));
      break;
    }
    case "def":
      return; // text skipped by the lexer; registered labels live in `links`
    default:
      break;
  }

  for (const key of CHILD_KEYS) {
    const child = token[key];
    if (child !== undefined) {
      walk(child, state);
      if (state.violation) return;
    }
  }
}

/**
 * Raw HTML, link and image targets, duplicate and unused reference
 * definitions. May throw MarkdownComplexityError (caller maps it).
 */
export function checkContentStructure(md: string, options: GuardOptions = {}): KbContentViolation | null {
  const lexed = lexForRules(md, options);
  const state: WalkState = {
    violation: null,
    usedReferences: new Set(),
    verdicts: new Map(),
    check: () => lexed.budget.check(),
  };
  walk(lexed.tokens, state);
  if (state.violation) return state.violation;
  // A repeated label is flagged on its later definition: marked keeps the
  // first one silently, which would hide a different target from the author.
  const seen = new Set<string>();
  for (const tag of lexed.definitions) {
    if (seen.has(tag)) return violation("content.duplicate_reference");
    seen.add(tag);
  }
  for (const tag of Object.keys(lexed.links).map(normalizeTag)) {
    if (!state.usedReferences.has(tag)) return violation("content.unused_reference");
  }
  return null;
}
