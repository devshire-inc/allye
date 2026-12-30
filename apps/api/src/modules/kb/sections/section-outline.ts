/**
 * Heading outline and section splicing of a Markdown page (ALY-42 D-05, AC-20, AC-21). PURE and
 * synchronous, with NO parser import: every function works on the OFFSETS of the isolated block split
 * (`KbContentValidationGate.split`, `heading` blocks) and on the document's own string. Nothing here
 * ever lexes Markdown, so it is safe on the request thread; every loop is linear in the text it
 * touches (heading lines are cut to `HEADING_RAW_MAX_CHARS` before any inline work).
 *
 * Model (documented decisions):
 *  - A heading is a TOP-LEVEL `heading` block (ATX or setext). A heading inside a list item, a
 *    blockquote or a code fence is not a section heading (the split does not expose it).
 *  - A section runs from its heading line to the start of the next heading of the same or a higher
 *    level, or to the end of the page (nested deeper headings belong to it). `text` is the section
 *    INCLUDING its heading line (as the contract example shows); the BODY is everything after the
 *    heading line(s). Writes (replace, append, prepend) change the body only and never the heading.
 *  - The path of a heading is the plain texts of its ancestor chain plus its own text (at most 6
 *    entries). `index` is the zero-based position among the headings with an identical path.
 *  - Plain text: inline markup removed on the heading line only (see `plainHeadingText`: code
 *    spans, matched emphasis, links and images keep their text, reference links resolve against the
 *    page's definitions, entities decoded, escapes resolved), whitespace runs collapsed, truncated
 *    to `HEADING_TEXT_MAX_CHARS`. Paths come from the outline route; clients must not derive them.
 *  - An append to a parent section lands at the end of the WHOLE section, that is inside its last
 *    child section's range (D-05: a section runs to the next heading of the same or a higher level).
 *  - Heading syntax follows the lexer: `\s` after `#` is JavaScript whitespace (NBSP, U+3000,
 *    U+FEFF, ...), line ends are LF, CRLF or a lone CR, and a `heading` block is never skipped (an
 *    unreadable one is `degraded`, best effort).
 */
/** Heading levels of Markdown: a path never has more entries than this. */
export const SECTION_PATH_MAX_ENTRIES = 6;
/** Characters of a plain heading text kept in a path (longer headings are cut; the cut text is the identity). */
export const HEADING_TEXT_MAX_CHARS = 200;
/** Raw characters of a heading line considered for the plain text (bounds all inline work). */
export const HEADING_RAW_MAX_CHARS = 1000;
/** Longest path entry a request may carry. */
export const SECTION_PATH_ENTRY_MAX_CHARS = 1000;
/** Headings of one page the outline accepts (same cap as the merge block cap). */
export const SECTION_MAX_HEADINGS = 5000;

export interface BlockSpanLike {
  type?: string;
  start: number;
  end: number;
}

export interface HeadingEntry {
  level: number;
  /** Plain text. */
  text: string;
  path: string[];
  index: number;
  /** Start of the heading block. */
  start: number;
  /** End of the heading line(s) (after the line break): the body starts here. */
  lineEnd: number;
  /** End of the section: the next heading of the same or higher level, or the end of the page. */
  end: number;
  /** The lexer calls it a heading but its level or text is a best effort. */
  degraded: boolean;
}

interface ParsedHeading {
  level: number;
  rawText: string;
  /** Offset inside the block raw where the heading line(s) end (after the line break). */
  lineEnd: number;
  /** The block is a `heading` for the lexer but this routine could not read it exactly: best effort. */
  degraded: boolean;
}

/** JavaScript `\s` (what the lexer's heading rules use), without a regex. */
function isJsSpace(c: number): boolean {
  return (
    c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

const isEolChar = (c: number): boolean => c === 10 || c === 13;

/** A line ends at `\n`, `\r\n` or a lone `\r`, exactly like the lexer's newline normalization. */
function lineBounds(raw: string, from: number): { end: number; next: number } {
  for (let i = from; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    if (c === 10) return { end: i, next: i + 1 };
    if (c === 13) return { end: i, next: raw.charCodeAt(i + 1) === 10 ? i + 2 : i + 1 };
  }
  return { end: raw.length, next: raw.length };
}

/** ATX line, as the lexer reads it: up to 3 spaces, 1 to 6 `#`, then `\s` or the end of the line. */
function parseAtx(line: string): { level: number; text: string } | null {
  let i = 0;
  while (i < line.length && i < 4 && line.charCodeAt(i) === 32) i += 1;
  if (i > 3) return null;
  let level = 0;
  while (i < line.length && line.charCodeAt(i) === 35) {
    level += 1;
    i += 1;
  }
  if (level < 1 || level > 6) return null;
  if (i < line.length && !isJsSpace(line.charCodeAt(i))) return null;
  let text = line.slice(i).trim();
  if (text.endsWith("#")) {
    let e = text.length;
    while (e > 0 && text.charCodeAt(e - 1) === 35) e -= 1;
    const trimmed = text.slice(0, e);
    if (trimmed === "" || trimmed.endsWith(" ")) text = trimmed.trim();
  }
  return { level, text };
}

/** `=` or `-` underline of a setext heading: up to 3 leading spaces, one repeated character, trailing spaces. */
function setextLevel(line: string): number | null {
  let i = 0;
  while (i < line.length && i < 4 && line.charCodeAt(i) === 32) i += 1;
  if (i > 3 || i >= line.length) return null;
  const c = line.charCodeAt(i);
  if (c !== 61 && c !== 45) return null;
  while (i < line.length && line.charCodeAt(i) === c) i += 1;
  while (i < line.length && line.charCodeAt(i) === 32) i += 1;
  return i === line.length ? (c === 61 ? 1 : 2) : null;
}

/**
 * Reads the level, raw text and heading-line end of a `heading` block raw slice. NEVER null: the
 * lexer said it is a heading, so an unreadable one is returned `degraded` with a best-effort level.
 */
function parseHeadingBlock(raw: string): ParsedHeading {
  const first = lineBounds(raw, 0);
  const atx = parseAtx(raw.slice(0, first.end));
  if (atx) return { level: atx.level, rawText: atx.text, lineEnd: first.next, degraded: false };

  // setext: text line(s), then the underline; blank lines may follow inside the block raw
  const lines: Array<{ from: number; end: number; next: number }> = [];
  let from = 0;
  while (from < raw.length) {
    const b = lineBounds(raw, from);
    lines.push({ from, end: b.end, next: b.next });
    from = b.next;
  }
  let last = lines.length - 1;
  while (last >= 0 && raw.slice(lines[last].from, lines[last].end).trim() === "") last -= 1;
  if (last >= 1) {
    const level = setextLevel(raw.slice(lines[last].from, lines[last].end));
    if (level !== null) {
      const parts: string[] = [];
      let budget = HEADING_RAW_MAX_CHARS;
      for (let i = 0; i < last && budget > 0; i += 1) {
        const text = cutText(raw.slice(lines[i].from, lines[i].end).trim(), budget);
        parts.push(text);
        budget -= text.length + 1;
      }
      return { level, rawText: parts.join(" "), lineEnd: lines[last].next, degraded: false };
    }
  }
  // best effort, never skipped
  const firstText = cutText(raw.slice(0, first.end).trim(), HEADING_RAW_MAX_CHARS);
  let level = 1;
  const lead = /^ {0,3}(#{1,6})/.exec(raw.slice(0, 16));
  if (lead) level = lead[1].length;
  else if (last >= 0) level = raw.slice(lines[last].from, lines[last].end).trim().startsWith("-") ? 2 : 1;
  return { level, rawText: firstText, lineEnd: last >= 0 ? lines[last].next : first.next, degraded: true };
}

/** The first `max` UTF-16 units of `s`, never ending in the high half of a surrogate pair. */
function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max < 0 ? 0 : max;
  if (end > 0) {
    const c = s.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  }
  return s.slice(0, end);
}

const isAsciiPunct = (c: number): boolean =>
  (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
const UNICODE_PUNCT = /[\p{P}\p{S}]/u;
/** Whitespace for flanking: the ends of the text count as whitespace. */
const isFlankSpace = (c: number): boolean => Number.isNaN(c) || isJsSpace(c);
const isFlankPunct = (c: number): boolean =>
  !Number.isNaN(c) && (isAsciiPunct(c) || (c > 127 && UNICODE_PUNCT.test(String.fromCharCode(c))));

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®",
};

/** Decodes one entity body (between `&` and `;`), or `null` when it is not one of the supported set. */
function decodeEntity(body: string): string | null {
  if (body.length === 0 || body.length > 8) return null;
  if (body.charCodeAt(0) === 35) {
    const hex = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88;
    const digits = hex ? body.slice(2) : body.slice(1);
    if (digits.length === 0 || digits.length > (hex ? 6 : 7)) return null;
    if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) return null;
    const cp = parseInt(digits, hex ? 16 : 10);
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
    return String.fromCodePoint(cp);
  }
  return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : null;
}

interface Delim {
  ch: number;
  len: number;
  canOpen: boolean;
  canClose: boolean;
  matched: number;
}

/**
 * Plain text of an inline Markdown fragment (a heading line). One left-to-right pass plus a linear
 * delimiter matching; look-aheads use cached positions (amortized linear). Input is bounded.
 *
 * Aligned with the lexer: backslash escapes, code spans, matched emphasis/strong/strikethrough
 * (unmatched delimiters stay literal), inline links and images, full and collapsed reference links,
 * autolinks, and the entities amp lt gt quot apos nbsp copy reg plus numeric ones.
 * KNOWN DIVERGENCES: reference links resolve independently of definitions (`[t][ref]` and `[t][]`
 * keep the text even without a definition, a shortcut reference `[ref]` stays literal even with
 * one: a path never depends on other blocks of the page), nested brackets inside a link text,
 * emphasis rule-of-3, other named entities (kept literal), inline HTML (rejected by the content
 * guard anyway). Paths come from the outline route: clients MUST NOT derive them from the Markdown.
 */
export function plainHeadingText(source: string): string {
  const s = cutText(source, HEADING_RAW_MAX_CHARS);
  const n = s.length;

  // backtick runs by length
  const runs: Array<{ pos: number; len: number }> = [];
  const byLen = new Map<number, number[]>();
  for (let i = 0; i < n; ) {
    const c = s.charCodeAt(i);
    if (c === 92 && i + 1 < n) {
      i += 2;
    } else if (c === 96) {
      let j = i;
      while (j < n && s.charCodeAt(j) === 96) j += 1;
      const idx = runs.length;
      runs.push({ pos: i, len: j - i });
      const q = byLen.get(j - i);
      if (q) q.push(idx);
      else byLen.set(j - i, [idx]);
      i = j;
    } else {
      i += 1;
    }
  }
  const cursor = new Map<number, number>();
  const runIndexAt = new Map<number, number>();
  runs.forEach((r, idx) => runIndexAt.set(r.pos, idx));

  // cached look-aheads (positions only grow)
  const caches = { paren: -2, angle: -2, close: -2, closeRef: -2 };
  const find = (key: keyof typeof caches, ch: string, from: number): number => {
    const cache = caches[key];
    if (cache !== -2 && (cache === -1 || cache >= from)) return cache;
    caches[key] = s.indexOf(ch, from);
    return caches[key];
  };
  /**
   * `[` at `open`: where its `]` is and where to resume, when it forms a link: an inline link
   * `[t](u)` or a full/collapsed reference `[t][ref]` / `[t][]`. Reference links resolve WITHOUT
   * looking at the page's definitions (a path must not depend on other blocks), so a shortcut
   * reference `[t]` always stays literal.
   */
  const resolveBracket = (open: number): { close: number; resume: number } | null => {
    const j = find("close", "]", open + 1);
    if (j === -1) return null;
    const next = s.charCodeAt(j + 1);
    if (next === 40) {
      const p = find("paren", ")", j + 2);
      if (p !== -1) return { close: j, resume: p + 1 };
    }
    if (next === 91) {
      const k = find("closeRef", "]", j + 2);
      if (k !== -1) return { close: j, resume: k + 1 };
    }
    return null;
  };
  const closeAt = new Map<number, number>();

  const parts: Array<string | Delim> = [];
  let buf = "";
  const flush = (): void => {
    if (buf.length > 0) parts.push(buf);
    buf = "";
  };

  let i = 0;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 92 && i + 1 < n && isAsciiPunct(s.charCodeAt(i + 1))) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === 96) {
      const idx = runIndexAt.get(i);
      let closeIdx = -1;
      if (idx !== undefined) {
        const queue = byLen.get(runs[idx].len) ?? [];
        let p = cursor.get(runs[idx].len) ?? 0;
        while (p < queue.length && queue[p] <= idx) p += 1;
        cursor.set(runs[idx].len, p);
        if (p < queue.length) closeIdx = queue[p];
      }
      if (idx !== undefined && closeIdx !== -1) {
        let inner = s.slice(i + runs[idx].len, runs[closeIdx].pos);
        if (inner.length > 2 && inner[0] === " " && inner[inner.length - 1] === " " && inner.trim() !== "") {
          inner = inner.slice(1, -1);
        }
        buf += inner;
        i = runs[closeIdx].pos + runs[closeIdx].len;
      } else {
        const len = idx !== undefined ? runs[idx].len : 1;
        buf += s.slice(i, i + len);
        i += len;
      }
      continue;
    }
    if (c === 33 && s.charCodeAt(i + 1) === 91) {
      const r = resolveBracket(i + 1);
      if (r) {
        closeAt.set(r.close, r.resume);
        i += 2; // `![` of an image: the alt text stays
        continue;
      }
      buf += "!";
      i += 1;
      continue;
    }
    if (c === 91) {
      const r = resolveBracket(i);
      if (r) {
        closeAt.set(r.close, r.resume);
        i += 1;
        continue;
      }
      buf += "[";
      i += 1;
      continue;
    }
    if (c === 93) {
      const resume = closeAt.get(i);
      if (resume !== undefined) {
        i = resume;
        continue;
      }
      buf += "]";
      i += 1;
      continue;
    }
    if (c === 42 || c === 95 || c === 126) {
      let j = i;
      while (j < n && s.charCodeAt(j) === c) j += 1;
      const len = j - i;
      if (c === 126 && len > 2) {
        buf += s.slice(i, j);
      } else {
        const before = i > 0 ? s.charCodeAt(i - 1) : NaN;
        const after = j < n ? s.charCodeAt(j) : NaN;
        const left = !isFlankSpace(after) && (!isFlankPunct(after) || isFlankSpace(before) || isFlankPunct(before));
        const right = !isFlankSpace(before) && (!isFlankPunct(before) || isFlankSpace(after) || isFlankPunct(after));
        const canOpen = c === 95 ? left && (!right || isFlankPunct(before)) : left;
        const canClose = c === 95 ? right && (!left || isFlankPunct(after)) : right;
        flush();
        parts.push({ ch: c, len, canOpen, canClose, matched: 0 });
      }
      i = j;
      continue;
    }
    if (c === 38) {
      const semi = s.indexOf(";", i + 1);
      if (semi !== -1 && semi - i <= 9) {
        const decoded = decodeEntity(s.slice(i + 1, semi));
        if (decoded !== null) {
          buf += decoded;
          i = semi + 1;
          continue;
        }
      }
    }
    if (c === 60) {
      const close = find("angle", ">", i + 1);
      if (close !== -1) {
        const inner = s.slice(i + 1, close);
        if (inner.length > 0 && inner.length <= 512 && !/[\s<]/.test(inner) && (inner.includes(":") || inner.includes("@"))) {
          buf += inner;
          i = close + 1;
          continue;
        }
      }
    }
    buf += s[i];
    i += 1;
  }
  flush();

  // delimiter matching: a closer pairs with the nearest earlier opener of the same character (and
  // length for `~`); whatever stays unmatched is literal
  const stacks = new Map<string, Delim[]>();
  for (const part of parts) {
    if (typeof part === "string") continue;
    const key = part.ch === 126 ? `~${part.len}` : String(part.ch);
    let stack = stacks.get(key);
    if (part.canClose && stack) {
      while (stack.length > 0 && part.len - part.matched > 0) {
        const opener = stack[stack.length - 1];
        const use = Math.min(opener.len - opener.matched, part.len - part.matched);
        opener.matched += use;
        part.matched += use;
        if (opener.matched >= opener.len) stack.pop();
      }
    }
    if (part.canOpen && part.len - part.matched > 0) {
      if (!stack) {
        stack = [];
        stacks.set(key, stack);
      }
      stack.push(part);
    }
  }
  let out = "";
  for (const part of parts) {
    out += typeof part === "string" ? part : String.fromCharCode(part.ch).repeat(part.len - part.matched);
  }

  // collapse whitespace (linear), trim, cut
  let collapsed = "";
  let pendingSpace = false;
  for (let k = 0; k < out.length && collapsed.length <= HEADING_TEXT_MAX_CHARS; k += 1) {
    const ch = out.charCodeAt(k);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      pendingSpace = collapsed.length > 0;
    } else {
      if (pendingSpace) collapsed += " ";
      pendingSpace = false;
      collapsed += out[k];
    }
  }
  return cutText(collapsed, HEADING_TEXT_MAX_CHARS).trimEnd();
}

/**
 * The headings of `md` from the isolated block split (`spans` tile `md`). Every `heading` block is
 * returned (an unreadable one is `degraded`, never skipped). Throws `RangeError` with the message
 * `heading_count` above `maxHeadings` (default `SECTION_MAX_HEADINGS`; the caller maps it to the limit
 * error). The chunker passes `Infinity`: a stored page keeps being indexed whatever its heading count
 * (ALY-54 D-04, the index of a search hit is counted by this function).
 */
export function buildHeadings(md: string, spans: readonly BlockSpanLike[], maxHeadings: number = SECTION_MAX_HEADINGS): HeadingEntry[] {
  const entries: HeadingEntry[] = [];
  const open: HeadingEntry[] = [];
  const seen = new Map<string, number>();
  for (const span of spans) {
    if (span.type !== "heading") continue;
    const parsed = parseHeadingBlock(md.slice(span.start, span.end));
    if (entries.length >= maxHeadings) throw new RangeError("heading_count");
    const text = plainHeadingText(parsed.rawText);
    while (open.length > 0 && open[open.length - 1].level >= parsed.level) {
      (open.pop() as HeadingEntry).end = span.start;
    }
    const path = [...open.map((h) => h.text), text];
    const key = JSON.stringify(path);
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    const entry: HeadingEntry = {
      level: parsed.level,
      text,
      path,
      index,
      start: span.start,
      lineEnd: span.start + parsed.lineEnd,
      end: md.length,
      degraded: parsed.degraded,
    };
    entries.push(entry);
    open.push(entry);
  }
  return entries;
}

export type LocateResult =
  | { kind: "found"; position: number; heading: HeadingEntry }
  | { kind: "not_found" }
  | { kind: "ambiguous" };

/** Finds a heading by path and optional zero-based index among identical paths. */
export function locateSection(headings: readonly HeadingEntry[], path: readonly string[], index: number | undefined): LocateResult {
  const matches: number[] = [];
  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i];
    if (h.path.length !== path.length) continue;
    let same = true;
    for (let k = 0; k < path.length; k += 1) {
      if (h.path[k] !== path[k]) {
        same = false;
        break;
      }
    }
    if (same) matches.push(i);
  }
  if (matches.length === 0) return { kind: "not_found" };
  if (index === undefined) {
    if (matches.length > 1) return { kind: "ambiguous" };
    return { kind: "found", position: matches[0], heading: headings[matches[0]] };
  }
  const position = matches[index];
  if (position === undefined) return { kind: "not_found" };
  return { kind: "found", position, heading: headings[position] };
}

export type SectionMode = "replace" | "append" | "prepend";

/** The line break style of the heading line, else of the first line break of the page, else LF. */
function eolOf(head: string, md: string): string {
  if (head.endsWith("\r\n")) return "\r\n";
  if (head.endsWith("\n")) return "\n";
  if (head.endsWith("\r")) return "\r";
  for (let i = 0; i < md.length; i += 1) {
    const c = md.charCodeAt(i);
    if (c === 10) return "\n";
    if (c === 13) return md.charCodeAt(i + 1) === 10 ? "\r\n" : "\r";
  }
  return "\n";
}

const endsWithEol = (s: string): boolean => s.length > 0 && isEolChar(s.charCodeAt(s.length - 1));

/** True when `s` ends with a blank line (an empty line after a line break; LF, CRLF or CR). */
function endsWithBlankLine(s: string): boolean {
  let t: string;
  if (s.endsWith("\r\n")) t = s.slice(0, -2);
  else if (endsWithEol(s)) t = s.slice(0, -1);
  else return false;
  return t.length === 0 || endsWithEol(t);
}

/** True when the first line of `s` is blank (only spaces and tabs before its line break). */
function startsWithBlankLine(s: string): boolean {
  let i = 0;
  while (i < s.length && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i += 1;
  return i < s.length && isEolChar(s.charCodeAt(i));
}

/**
 * Splices `text` into the body of the section at `heading`. Bytes outside the section body are
 * returned untouched (identical slices of `md`): `result.slice(0, heading.lineEnd)` and the text
 * from the section end on. Line breaks added here follow the heading line's style (LF, CRLF or CR);
 * the inserted text itself is never rewritten. A blank line is guaranteed between inserted text and
 * whatever follows or precedes it, and a blank line the old body had under the heading is kept. A
 * whitespace-only append or prepend changes nothing.
 */
export function spliceSection(md: string, heading: HeadingEntry, mode: SectionMode, text: string): string {
  let head = md.slice(0, heading.lineEnd);
  const body = md.slice(heading.lineEnd, heading.end);
  const tail = md.slice(heading.end);
  const eol = eolOf(head, md);
  const oldBlank = startsWithBlankLine(body);

  if (mode === "replace") {
    if (text.trim().length === 0) return head + tail;
    if (!endsWithEol(head)) head += eol;
    let next = endsWithEol(text) ? text : text + eol;
    if (tail.length > 0 && !endsWithBlankLine(next)) next += eol;
    const lead = oldBlank && !startsWithBlankLine(text) ? eol : "";
    return head + lead + next + tail;
  }

  if (text.trim().length === 0) return md;

  if (mode === "append") {
    if (!endsWithEol(head)) head += eol;
    let before = body;
    if (before.length > 0 && before.trim().length > 0) {
      if (!endsWithEol(before)) before += eol;
      if (!endsWithBlankLine(before)) before += eol;
    }
    let next = endsWithEol(text) ? text : text + eol;
    if (tail.length > 0 && !endsWithBlankLine(next)) next += eol;
    return head + before + next + tail;
  }

  // prepend
  if (!endsWithEol(head)) head += eol;
  let next = endsWithEol(text) ? text : text + eol;
  const followed = body.length > 0 || tail.length > 0;
  if (followed && !startsWithBlankLine(body) && !endsWithBlankLine(next)) next += eol;
  const lead = oldBlank ? eol : "";
  return head + lead + next + body + tail;
}

export type StructureVerdict = "ok" | "heading_level" | "structure";
/** Why a splice was `structure`: a code fence left open or closed, an indented code block that grew, or anything else. */
export type StructureReason = "open_fence" | "indented_code" | "other";

interface ContentBlock {
  type: string;
  start: number;
  /** End without trailing line breaks (a block may or may not carry them). */
  end: number;
}

function contentBlocks(md: string, spans: readonly BlockSpanLike[]): ContentBlock[] {
  const out: ContentBlock[] = [];
  for (const s of spans) {
    if (s.type === "space") continue;
    let end = s.end;
    while (end > s.start && isEolChar(md.charCodeAt(end - 1))) end -= 1;
    out.push({ type: s.type ?? "", start: s.start, end });
  }
  return out;
}

const sameBlock = (a: ContentBlock, b: ContentBlock, shift: number): boolean =>
  a.type === b.type && a.start + shift === b.start && a.end + shift === b.end;

/**
 * Checks the spliced document against the original on the BLOCK structure (both from the isolated
 * split): the blocks before the target and the target heading block are unchanged, the blocks of
 * the tail (everything from the section end on) are the same blocks, shifted, with a block boundary
 * at the splice point, and for append and prepend the old body blocks (sub headings included) keep
 * their types and extents in order. An unterminated fence, a continuation into a following
 * paragraph or any construct that swallows or reshapes a neighbour is `structure`. Then every
 * heading that appeared in the inserted region must be deeper than the section's (`heading_level`).
 */
export function verifySplice(
  a: {
    mode: SectionMode;
    heading: HeadingEntry;
    before: string;
    beforeSpans: readonly BlockSpanLike[];
    after: string;
    afterSpans: readonly BlockSpanLike[];
  },
  explain?: { reason?: StructureReason },
): StructureVerdict {
  const { heading: h } = a;
  const b0 = contentBlocks(a.before, a.beforeSpans);
  const b1 = contentBlocks(a.after, a.afterSpans);
  const delta = a.after.length - a.before.length;
  const tailStart1 = h.end + delta;

  /** A rejection; `old` / `now` are the blocks that disagree (their kind gives the hint). */
  const reject = (old?: ContentBlock, now?: ContentBlock): StructureVerdict => {
    if (explain) {
      const code = old?.type === "code" ? { md: a.before, b: old } : now?.type === "code" ? { md: a.after, b: now } : null;
      if (code) {
        const c = code.md.charCodeAt(code.b.start);
        explain.reason = c === 32 || c === 9 ? "indented_code" : "open_fence";
      } else {
        explain.reason = "other";
      }
    }
    return "structure";
  };

  const head0 = b0.filter((b) => b.start < h.start);
  const targetIndex = head0.length;
  if (b0[targetIndex]?.start !== h.start) return reject();
  for (let i = 0; i <= targetIndex; i += 1) {
    const x = b1[i];
    if (!x || x.type !== b0[i].type || x.start !== b0[i].start) return reject(b0[i], x);
    if (i < targetIndex && x.end !== b0[i].end) return reject(b0[i], x);
  }
  if (b1[targetIndex].type !== "heading") return reject(b0[targetIndex], b1[targetIndex]);

  const tail0 = b0.filter((b) => b.start >= h.end);
  const tail1 = b1.filter((b) => b.start >= tailStart1);
  if (tail0.length !== tail1.length) {
    // the inserted text swallowed (or produced) blocks of the tail: blame a code block when one is involved
    const swallowed = b1.slice(targetIndex + 1).find((b) => b.type === "code" && b.start < tailStart1);
    return reject(undefined, swallowed);
  }
  for (let i = 0; i < tail0.length; i += 1) {
    if (!sameBlock(tail0[i], tail1[i], delta)) return reject(tail0[i], tail1[i]);
  }

  if (a.mode !== "replace") {
    const old0 = b0.slice(targetIndex + 1, b0.length - tail0.length);
    const region1 = b1.slice(targetIndex + 1, b1.length - tail1.length);
    if (region1.length < old0.length) return reject(old0[0], region1[0]);
    // A list or a blockquote may legitimately absorb an adjacent inserted one of its own kind
    // (append: it grows at its end; prepend: it starts earlier). Any other block must be the same
    // block: a code block that grew is an open fence (or an indented code block) that swallowed
    // the inserted text.
    const mergeable = (type: string): boolean => type === "list" || type === "blockquote";
    if (a.mode === "append") {
      for (let i = 0; i < old0.length; i += 1) {
        const o = old0[i];
        const n = region1[i];
        if (n.type !== o.type || n.start !== o.start) return reject(o, n);
        const grows = i === old0.length - 1 && mergeable(o.type) && n.end >= o.end;
        if (n.end !== o.end && !grows) return reject(o, n);
      }
    } else {
      const offset = region1.length - old0.length;
      for (let i = 0; i < old0.length; i += 1) {
        const o = old0[i];
        const n = region1[offset + i];
        if (n.type !== o.type || n.end !== o.end + delta) return reject(o, n);
        const earlier = i === 0 && mergeable(o.type) && n.start <= o.start + delta;
        if (n.start !== o.start + delta && !earlier) return reject(o, n);
      }
    }
  }

  for (const heading of buildHeadings(a.after, a.afterSpans)) {
    if (heading.start > h.start && heading.start < tailStart1 && heading.level <= h.level) return "heading_level";
  }
  return "ok";
}

/** Text of a section as read: the heading line(s) and the body, up to the end of the section. */
export function sectionText(md: string, heading: HeadingEntry): string {
  return md.slice(heading.start, heading.end);
}
