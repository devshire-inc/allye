/**
 * Markdown parser wrapper over the `marked` lexer (D-120), shared by the
 * content rules, merge (D-13), sections (D-05), the chunker and links.
 *
 * ## Contract
 *  - Blocks are the top-level tokens. Each one carries `start`/`end` offsets
 *    into the ORIGINAL input and `raw` is that exact slice (CRLF included), so
 *    `blocks.map(b => b.raw).join("") === input` always holds. If the lexer
 *    ever disagrees, the whole source is returned as ONE block of type
 *    `unparsed` (and `onUnparsed` / `getUnparsedCount()` fire; the counter is
 *    process-global) instead of dropping bytes. Child tokens keep marked's own
 *    (LF-normalized) `raw`.
 *  - `marked` drops link reference definitions from the token stream. The text
 *    it skipped is re-inserted as blocks of type `def`. A `def` block is an
 *    OPAQUE slice (it may hold several definitions plus the blank lines around
 *    them, and a trailing newline or not depending on position): a merge MUST
 *    hash it with trailing newlines trimmed. Its `tag`, `href` and `title`
 *    fields are empty placeholders; read definitions from `links` and
 *    `definitions` on the list.
 *  - Front matter is ONE block of type `front_matter` (never `hr` plus a
 *    setext heading) when ALL hold: the first line is exactly `---`, the
 *    second line is not blank, and a closing line that is exactly `---` or
 *    `...` appears within the next 200 lines. Anything else (for example a
 *    document that starts with an hr and uses hrs as separators) is plain
 *    Markdown. The content rules lex the whole text WITHOUT this special
 *    case, so HTML hidden in front matter is still rejected.
 *  - Work is bounded BY CONSTRUCTION (see "Bounds"); a document over a bound
 *    is refused with `MarkdownComplexityError` (`rule:
 *    "limit.content_complexity"`, or `limit.content_size` past 2,000,000
 *    characters; `COMPLEXITY_HINT` is the user-facing hint), never a hang, a
 *    heap abort or a stack overflow. The lexing outcome is deterministic
 *    except for the cooperative CPU deadline below.
 *
 * ## Consumer contract (what the renderer and the other kb slices must keep)
 *  - PRODUCTION WRITE PATHS MUST USE `validateContentIsolated`
 *    (content-guard.isolated.ts): it runs this same guard in a worker thread
 *    with heap limits and a hard wall-clock timeout (default 1,500 ms,
 *    terminate on expiry, fail closed, `limit.content_busy` when the bounded
 *    queue is full), so the request thread never lexes untrusted text and an
 *    unforeseen lexer stall cannot block the event loop. The synchronous
 *    `validateContent` / `parseMarkdown` on the request thread are for tests
 *    and offline tooling. The calling service MUST also cap in-flight
 *    validations per tenant/user (1-2; carried to ALY-42.4 / ALY-42.18) and
 *    keep `@nestjs/throttler` as the first line: the pool queue is global and
 *    FIFO, bounded by size (32) and wait (3,000 ms), not per caller. Worker
 *    heap limits do not bound off-heap memory: size containers for 4 workers
 *    x 256 MB (1 GB) plus buffers. The in-thread deadline is cooperative.
 *  - Render with marked 15.0.12 and the same options (`gfm: true`,
 *    `breaks: false`, `pedantic: false`), or send every output link through
 *    the same scheme allowlist as D-08. The guard judges the token tree
 *    marked produces; a different parser can read the same text differently.
 *  - Escape attribute values and the TITLES of links and reference
 *    definitions: titles are not judged by the guard, and a bare `'` is not
 *    rejected in http(s) targets (it is legitimate in URLs).
 *  - Treat `front_matter`, `def` and `unparsed` blocks as opaque text, never
 *    as renderable Markdown structure.
 *
 *  - Error mapping for the kb layer: merge, sections and links code MUST catch
 *    MarkdownComplexityError and map it (and `limit.content_complexity` /
 *    `limit.content_size`) to KB_LIMIT_EXCEEDED; `limit.content_busy` and
 *    `limit.content_unavailable` (the isolation machinery failed: worker file
 *    missing, spawn failure, crash) are NOT content limits: answer 429 / 503
 *    with retry, never a KB_LIMIT_EXCEEDED naming a limit. The parse deadline
 *    default (1,500 ms) is not below the worker's validation budget (80% of
 *    1,500 ms), so an accepted document cannot make parseMarkdown throw first.
 *  - Tightening any bound later can make STORED content unparseable by
 *    parseMarkdown: a bounds change needs a migration plan (re-validate and
 *    flag, or keep the old bound for reads).
 *  - Hint classes (never the text) for the rules: `*.invisible_character`,
 *    `*.variation_selector`, `content.zero_width` (BOM U+FEFF, U+200B, U+2060),
 *    `*.bidi_control` (RLM/LRM U+200E/F are `invisible_character`),
 *    `content.joiner_run` and `title.zero_width` (joiners in titles) -> "remove
 *    the hidden character"; `secret.*` -> "remove the credential"; `*.tag_character`
 *    -> "remove hidden tag characters"; `limit.*` -> split or shorten.
 *  - `kb-page:` / `http:` schemes are accepted case-insensitively and the href
 *    is rendered unchanged: the consumer that resolves kb-page links must
 *    lower-case the scheme.
 *  - The deadline is a wall-clock backstop (`maxCpuMs` keeps its name), so a
 *    heavily loaded host can false-refuse near the limit; `maxCpuMs` exists
 *    for tests and configuration only, never forward request data into guard
 *    options (invalid values fall back to the default, large ones clamp).
 *  - validateContent and parseMarkdown each lex: a consumer calling both pays
 *    twice.
 *
 * ## Bounds
 * marked is linear on prose but not on every shape, and a stall cannot be caught after the fact. So the work is
 * bounded before and while lexing:
 *  0. Total size: MAX_DOCUMENT_CHARS.
 *  1. Block pre-scan over the lines, before marked runs: container markers, nesting, indent, continuation lines,
 *     table rows, block runs, and a work counter compared with BLOCK_WORK_BUDGET.
 *  2. Inline pre-scan of every inline run (paragraph, heading, cell, item) before any is lexed: size, delimiters,
 *     brackets, whitespace and punctuation runs, and a modelled cost summed over the document and compared with
 *     INLINE_COST_BUDGET. `_` runs are judged on the previous UTF-16 unit, as marked does.
 *  3. A cooperative wall-clock deadline (DEFAULT_MAX_CPU_MS, `maxCpuMs`; `clock: "cpu"` selects process CPU time),
 *     polled at every top-level block and inline run. It cannot interrupt a single lexer call: the hard bound is the
 *     wall-clock timeout of the isolated worker (`validateContentIsolated`), which terminates the thread.
 *
 * The constants were fitted on marked 15.0.12 with the generator in `shape-fuzz.helper.ts`; the unit tests assert
 * machine-independent counters (measureBlockWork, inlineProfile, inlineCost). Run the generator again when marked is
 * upgraded, and size new constants so that the model is at least twice the measured cost.
 */
import { Lexer, Tokenizer } from "marked";
import type { Token, Tokens } from "marked";

export type MarkdownToken = Token;
export type MarkdownDefToken = Tokens.Def;

/** A top-level block with its [start, end) range in the original input. */
export type MarkdownBlock = MarkdownToken & { start: number; end: number };

export interface MarkdownTokenList extends Array<MarkdownBlock> {
  /** Reference definitions marked registered, keyed by normalized label. */
  links: Record<string, { href: string; title?: string | null }>;
  /** Normalized label of EVERY definition seen, in document order. */
  definitions: string[];
}

export const COMPLEXITY_RULE = "limit.content_complexity";
export const SIZE_RULE = "limit.content_size";
/** Actionable hint for the kb layer that maps the rule to KB_LIMIT_EXCEEDED. */
export const COMPLEXITY_HINT =
  "Split the paragraph, list item, quote or table cell into smaller parts (less nesting, fewer unclosed brackets or emphasis markers), or retry.";

/** Thrown when a document exceeds a bound. Carries a rule name only. */
export class MarkdownComplexityError extends Error {
  readonly rule: typeof COMPLEXITY_RULE | typeof SIZE_RULE;
  readonly hint = COMPLEXITY_HINT;
  constructor(rule: typeof COMPLEXITY_RULE | typeof SIZE_RULE = COMPLEXITY_RULE) {
    super(rule);
    this.name = "MarkdownComplexityError";
    this.rule = rule;
  }
}

// --- bounds --------------------------------------------------------------

/** Characters; larger documents are refused before any scan. */
export const MAX_DOCUMENT_CHARS = 2_000_000;
/** Container markers on one line (`- - -`, `> > >`, mixed). */
const MAX_MARKERS_PER_LINE = 30;
/** Blockquote markers on one line (`> > >`). Also bounds recursion depth. */
const MAX_QUOTE_DEPTH = 24;
/** Leading whitespace width of a non-blank line (tab = next multiple of 4). */
const MAX_LINE_INDENT = 160;
/** Unbroken non-marker lines under a container marker (lines and bytes). */
const MAX_CONTINUATION_LINES = 400;
const MAX_CONTINUATION_BYTES = 65_536;
/** List-item and quote-start lines, whole document. */
const MAX_BLOCK_STARTS = 20_000;
/** Container markers over the whole document (each nests a list or quote). */
const MAX_MARKERS_TOTAL = 60_000;
/** Blank-line separated runs plus ATX heading lines (a floor of the block count). */
const MAX_BLOCK_RUNS = 25_000;
/** Table rows (header, delimiter and body), whole document. */
const MAX_TABLE_ROWS = 25_000;
/** Work counter budget of the block pre-scan (see header). */
const BLOCK_WORK_BUDGET = 50_000_000;
/** Weight of lines (blank or indented) inside one list item: itemLines^2 * this. */
const ITEM_WEIGHT = 0.01;
/** Weight of pipe lines outside a valid table: lines^2 * this. */
const STRAY_PIPE_WEIGHT = 5;
/** Multiplier for runs that mix quote and list markers (see header). */
const QUOTE_LIST_FACTOR = 16;

/**
 * Inline run size above which more than MAX_RUN_SPECIALS emphasis/tilde runs
 * plus backtick runs refuse (a run of any size with few of them is cheap).
 */
const MAX_INLINE_RUN = 8192;
/** Failing probing openers above which a run is no longer "sparse" (32 KB cap again). */
const MAX_SPARSE_PROBES = 8;
/** Emphasis/tilde runs plus backtick runs above which a run over MAX_INLINE_RUN is refused. */
const MAX_RUN_DELIMITER_RUNS = 256;
/** Specials per 4 KB below which a run may be as large as MAX_INLINE_RUN_SPARSE. */
const MAX_RUN_SPECIALS = 64;
/** Delimiter characters left unclosed in ONE inline run. */
const MAX_UNCLOSED_OPENERS = 60;
/** Backtick runs without a partner of equal length within 64 characters, per run. */
const MAX_FAR_BACKTICK_RUNS = 1000;
/** Longest run of spaces/tabs inside one inline run. */
const MAX_WHITESPACE_RUN = 256;
/** Longest run of one repeated punctuation character (other than `*` and `_`). */
const MAX_PUNCTUATION_RUN = 512;
/** Longest run of `*` or `_` inside one inline run. */
const MAX_EMPHASIS_RUN = 16;
/** Matched bracket nesting depth in one inline run. */
const MAX_BRACKET_DEPTH = 32;
/** Reference definitions per document. */
const MAX_DEFINITIONS = 1000;
/** Block tokens (paragraphs, headings, list items, quotes, ...) in a whole document. */
const MAX_BLOCK_NODES = 40_000;
/** Inline runs (paragraphs, headings, cells, items) in a whole document. */
const MAX_INLINE_RUNS = 100_000;
/** Modelled microseconds over the whole document (see header). */
const INLINE_COST_BUDGET = 600_000;
/** Multiplier over the fitted terms: the last margin of the >= 2x-measured requirement. */
const INLINE_COST_SAFETY = 2.2;
/** Microseconds charged per squared delimiter character in one inline run. */
const DELIMITER_CHAR_WEIGHT = 0.02;
/** Delimiter characters over the whole document (second line of defence). */
const MAX_DOCUMENT_DELIMITER_CHARS = 100_000;
/** Cooperative CPU deadline, milliseconds (backstop only). */
export const DEFAULT_MAX_CPU_MS = 1500;
/** Largest accepted `maxCpuMs`; anything invalid or larger falls back or clamps. */
export const MAX_CPU_MS_CEILING = 10_000;
/** One inline run, whatever it holds (autolink probing re-scans the rest of the run). */
const MAX_INLINE_RUN_ABSOLUTE = 32_768;
/** The same cap for runs with fewer than MAX_RUN_SPECIALS specials per 4 KB (prose, a few links). */
const MAX_INLINE_RUN_SPARSE = 262_144;
/** Link or image target length (a shared definition href is judged once). */
export const MAX_TARGET_LENGTH = 4096;

export interface BlockWork {
  /** Work counter compared with BLOCK_WORK_BUDGET. */
  work: number;
  maxMarkersPerLine: number;
  /** Longest unbroken sequence of non-marker lines inside a container run. */
  maxContinuation: number;
  /** Most bytes in one such sequence. */
  maxContinuationBytes: number;
  /** Most lazy lines in one run holding quote markers. */
  maxLazyLines: number;
  /** Lines starting a list item or quote. */
  blockStarts: number;
  /** Table rows (header, delimiter, body). */
  tableRows: number;
  /** All container markers in the document. */
  markersTotal: number;
  /** Non-blank runs plus ATX heading lines. */
  blockRuns: number;
  /** True when a per-line or per-unit limit was exceeded. */
  lineLimitExceeded: boolean;
}

export const BLOCK_LIMITS = {
  maxMarkersPerLine: MAX_MARKERS_PER_LINE,
  maxQuoteDepth: MAX_QUOTE_DEPTH,
  maxLineIndent: MAX_LINE_INDENT,
  maxContinuationLines: MAX_CONTINUATION_LINES,
  maxContinuationBytes: MAX_CONTINUATION_BYTES,
  maxBlockStarts: MAX_BLOCK_STARTS,
  maxTableRows: MAX_TABLE_ROWS,
  maxMarkersTotal: MAX_MARKERS_TOTAL,
  maxBlockRuns: MAX_BLOCK_RUNS,
  workBudget: BLOCK_WORK_BUDGET,
  maxInlineRun: MAX_INLINE_RUN,
  maxInlineRunAbsolute: MAX_INLINE_RUN_ABSOLUTE,
  maxInlineRunSparse: MAX_INLINE_RUN_SPARSE,
  maxRunDelimiterRuns: MAX_RUN_DELIMITER_RUNS,
  maxTargetLength: MAX_TARGET_LENGTH,
  maxRunSpecials: MAX_RUN_SPECIALS,
  maxUnclosed: MAX_UNCLOSED_OPENERS,
  maxEmphasisRun: MAX_EMPHASIS_RUN,
  maxPunctuationRun: MAX_PUNCTUATION_RUN,
  maxWhitespaceRun: MAX_WHITESPACE_RUN,
  maxBracketDepth: MAX_BRACKET_DEPTH,
  maxFarBackticks: MAX_FAR_BACKTICK_RUNS,
  maxDefinitions: MAX_DEFINITIONS,
  maxInlineRuns: MAX_INLINE_RUNS,
  maxDocumentDelimiterChars: MAX_DOCUMENT_DELIMITER_CHARS,
  maxBlockNodes: MAX_BLOCK_NODES,
  inlineCostBudget: INLINE_COST_BUDGET,
} as const;

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

/**
 * Linear pass over an LF-normalized text computing the block counters. Never
 * throws; `preScan` applies the limits. Exported for machine-independent
 * assertions in tests.
 */
export function measureBlockWork(source: string): BlockWork {
  const result: BlockWork = {
    work: 0,
    maxMarkersPerLine: 0,
    maxContinuation: 0,
    maxContinuationBytes: 0,
    maxLazyLines: 0,
    blockStarts: 0,
    tableRows: 0,
    markersTotal: 0,
    blockRuns: 0,
    lineLimitExceeded: false,
  };
  const length = source.length;
  let runBytes = 0;
  let runSeenMarker = false;
  let runHasQuote = false;
  let runHasList = false;
  let runQuoteDepth = 0;
  let runLazy = 0;
  let runStray = 0;
  let runBlockLines = 0; // ATX headings and thematic breaks / setext underlines of the run
  let runPlainLines = 0;
  let sequence = 0;
  let sequenceBytes = 0;
  // an open list item: indented lines and blank lines after its marker keep it open
  let itemOpen = false;
  let itemLines = 0;
  let previousBlank = false;
  // GFM table: after a `|---|---|` delimiter row every non-blank line is a row
  let inTable = false;
  let previousCells = 0;

  const closeItem = (): void => {
    result.work += ITEM_WEIGHT * itemLines * itemLines;
    itemLines = 0;
    itemOpen = false;
  };
  const closeSequence = (): void => {
    if (sequence > result.maxContinuation) result.maxContinuation = sequence;
    if (sequenceBytes > result.maxContinuationBytes) result.maxContinuationBytes = sequenceBytes;
    result.work += sequence * sequenceBytes;
    sequence = 0;
    sequenceBytes = 0;
  };
  const closeRun = (): void => {
    closeSequence();
    if (runHasQuote && runLazy > result.maxLazyLines) result.maxLazyLines = runLazy;
    if (runSeenMarker && runHasQuote && runLazy > 0) {
      result.work += runLazy * runBytes * Math.max(1, runQuoteDepth) * (runHasList ? QUOTE_LIST_FACTOR : 1);
    }
    // pipe lines that are not part of a valid table: marked probes each against
    // the following lines
    result.work += STRAY_PIPE_WEIGHT * runStray * runStray;
    runStray = 0;
    result.blockRuns += runBlockLines + (runPlainLines > 0 ? 1 : 0);
    runBlockLines = 0;
    runPlainLines = 0;
    runBytes = 0;
    runSeenMarker = false;
    runHasQuote = false;
    runHasList = false;
    runQuoteDepth = 0;
    runLazy = 0;
  };

  let lineStart = 0;
  while (lineStart <= length) {
    let lineEnd = source.indexOf("\n", lineStart);
    if (lineEnd < 0) lineEnd = length;

    // leading whitespace
    let pos = lineStart;
    let width = 0;
    while (pos < lineEnd) {
      const c = source.charCodeAt(pos);
      if (c === 32) width += 1;
      else if (c === 9) width += 4 - (width % 4);
      else break;
      pos += 1;
    }
    if (pos >= lineEnd) {
      closeRun(); // blank line
      if (itemOpen) itemLines += 1;
      previousBlank = true;
      inTable = false;
      previousCells = 0;
      lineStart = lineEnd + 1;
      continue;
    }
    if (width > MAX_LINE_INDENT) result.lineLimitExceeded = true;

    // container markers
    let markers = 0;
    let quotes = 0;
    let lists = 0;
    const firstChar = source.charCodeAt(pos);
    for (;;) {
      while (pos < lineEnd && isSpaceOrTab(source.charCodeAt(pos))) pos += 1;
      if (pos >= lineEnd) break;
      const c = source.charCodeAt(pos);
      if (c === 62) {
        markers += 1;
        quotes += 1;
        pos += 1;
      } else if (c === 45 || c === 42 || c === 43) {
        const next = pos + 1 < lineEnd ? source.charCodeAt(pos + 1) : 32;
        if (!isSpaceOrTab(next)) break;
        markers += 1;
        lists += 1;
        pos += 1;
      } else if (c >= 48 && c <= 57) {
        let end = pos;
        while (end < lineEnd && end - pos < 10 && source.charCodeAt(end) >= 48 && source.charCodeAt(end) <= 57) end += 1;
        const delimiter = end < lineEnd ? source.charCodeAt(end) : 0;
        if (end - pos > 9 || (delimiter !== 46 && delimiter !== 41)) break;
        const after = end + 1 < lineEnd ? source.charCodeAt(end + 1) : 32;
        if (!isSpaceOrTab(after)) break;
        markers += 1;
        lists += 1;
        pos = end + 1;
      } else break;
      if (markers > MAX_MARKERS_PER_LINE) {
        result.lineLimitExceeded = true;
        result.maxMarkersPerLine = markers;
        return result;
      }
    }
    if (markers > result.maxMarkersPerLine) result.maxMarkersPerLine = markers;
    if (quotes > MAX_QUOTE_DEPTH) result.lineLimitExceeded = true;
    let pipes = 0;
    let onlyRuleChars = true;
    let lastChar = 0;
    for (let k = pos; k < lineEnd; k += 1) {
      const ch = source.charCodeAt(k);
      if (ch === 124) pipes += 1;
      else if (ch !== 45 && ch !== 58 && ch !== 32 && ch !== 9) onlyRuleChars = false;
      if (ch !== 32 && ch !== 9) lastChar = ch;
    }
    const hasPipe = pipes > 0;
    // GFM cells of this line: pipes + 1, minus a leading and a trailing pipe
    const cells = hasPipe ? pipes + 1 - (source.charCodeAt(pos) === 124 ? 1 : 0) - (lastChar === 124 ? 1 : 0) : 0;
    // a delimiter row opens a table only when its cell count equals the header's
    const delimiterRow = hasPipe && onlyRuleChars && previousCells > 0 && cells === previousCells;
    if (markers > 0) result.blockStarts += 1;
    result.markersTotal += markers;
    let blockLine = false;
    if (firstChar === 35 && markers === 0 && width < 4) blockLine = true;
    if (markers === 0 && (firstChar === 45 || firstChar === 42 || firstChar === 95 || firstChar === 61) && width < 4) {
      // thematic break / setext underline: each is a block
      let rule = true;
      let count = 0;
      for (let k = pos; k < lineEnd; k += 1) {
        const ch = source.charCodeAt(k);
        if (ch === firstChar) count += 1;
        else if (ch !== 32 && ch !== 9) {
          rule = false;
          break;
        }
      }
      if (rule && count >= 3) blockLine = true;
    }
    if (blockLine) runBlockLines += 1;
    else runPlainLines += 1;
    if (inTable || (firstChar === 124 && markers === 0) || delimiterRow) result.tableRows += 1;
    if (hasPipe && !inTable && !delimiterRow) runStray += 1;
    if (delimiterRow) inTable = true;
    previousCells = cells;

    if (markers > 0 && width < 2) {
      if (itemOpen) closeItem();
      itemOpen = true;
      itemLines = 1;
    } else if (itemOpen) {
      if (width >= 2 || markers > 0 || !previousBlank) itemLines += 1;
      else closeItem();
    }
    previousBlank = false;

    const lineBytes = lineEnd - lineStart + 1;
    runBytes += lineBytes;
    if (markers > 0) {
      closeSequence();
      runSeenMarker = true;
      if (quotes > 0) runHasQuote = true;
      if (lists > 0) runHasList = true;
      if (quotes > runQuoteDepth) runQuoteDepth = quotes;
    } else if (runSeenMarker) {
      sequence += 1;
      sequenceBytes += lineBytes;
      runLazy += 1;
      if (sequence > MAX_CONTINUATION_LINES || sequenceBytes > MAX_CONTINUATION_BYTES) result.lineLimitExceeded = true;
    }
    lineStart = lineEnd + 1;
  }
  closeRun();
  if (itemOpen) closeItem();
  if (result.maxLazyLines > MAX_CONTINUATION_LINES) result.lineLimitExceeded = true;
  return result;
}

/**
 * Longest run of one repeated punctuation or whitespace character in the
 * source (alnum, newline and the rule characters `- = . | # /` are exempt:
 * measured linear). A fence marker or delimiter run this long is never
 * legitimate; inside a blockquote it is bounded.
 */
export function longestPunctuationRun(source: string): number {
  let longest = 0;
  let run = 0;
  let previous = -1;
  for (let i = 0; i < source.length; i += 1) {
    const c = source.charCodeAt(i);
    if (c === previous) run += 1;
    else {
      previous = c;
      run = 1;
    }
    if (run > longest && c !== 10 && c < 128 && !isAlnumCode(c) && !isRunExempt(c)) longest = run;
  }
  return longest;
}

function preScan(source: string): void {
  const stats = measureBlockWork(source);
  if (longestPunctuationRun(source) > MAX_PUNCTUATION_RUN) throw new MarkdownComplexityError();
  if (
    stats.lineLimitExceeded ||
    stats.blockStarts > MAX_BLOCK_STARTS ||
    stats.tableRows > MAX_TABLE_ROWS ||
    stats.markersTotal > MAX_MARKERS_TOTAL ||
    stats.blockRuns > MAX_BLOCK_RUNS ||
    stats.work > BLOCK_WORK_BUDGET
  ) {
    throw new MarkdownComplexityError();
  }
}

// --- inline bound ---------------------------------------------------------

export interface InlineProfile {
  length: number;
  /** `[ ] ( ) * _ ~` backtick `<` and backslash characters. */
  specials: number;
  /** Delimiter characters that open something and never close in this run. */
  unclosed: number;
  /** Delimiter runs, brackets, backtick runs and `<`: bounded-cost constructs. */
  constructs: number;
  /** Backtick runs unmatched or whose partner of equal length is > 64 chars away. */
  farBackticks: number;
  backslashes: number;
  /** Nesting depth of MATCHED bracket pairs only. */
  maxBracketDepth: number;
  /** Longest run of spaces/tabs. */
  maxWhitespaceRun: number;
  /** Longest run of one repeated punctuation character (see isRunExempt). */
  maxPunctuationRun: number;
  /** Longest run of `*` or `_`. */
  maxEmphasisRun: number;
  /** Runs of `*`, `_` or `~`. */
  delimiterRuns: number;
  /** Backtick runs. */
  backtickRuns: number;
  /** `<` characters. */
  angles: number;
  /** `!` characters. */
  bangs: number;
  /** Occurrences of `www.`, `://` and `@`: each re-scans the rest of the run (GFM autolink backpedal). */
  autolinks: number;
  /** `[` count: potential reference-style constructs. */
  brackets: number;
  /** `_`/`*` runs touching a non-ASCII code unit (marked judges the previous UNIT, not the character). */
  ambiguousRuns: number;
  /** Squared count of intraword `_` per word. */
  intrawordSquares: number;
  /** Openers that probe the rest of the run and fail: unclosed `[` and link destinations (code spans NOT excluded), far backticks, `<`, escapes/2. */
  probingOpeners: number;
  /** Sum over unclosed `[`, destinations and far backticks of the length of the run after them (marked re-scans it). */
  probeRemaining: number;
  /** Sum over backslashes of the length of the run after them. */
  escapeRemaining: number;
  /** All intraword `_` characters (linear cost, ~1.3 us per character measured). */
  intrawordUnderscores: number;
  /** Delimiter characters (`_ * ~ backtick [ ] ( ) < !`) touching another one, outside code spans; priced quadratically. */
  delimiterChars: number;
}

const WHITESPACE_OR_EDGE = -1;

/** `-`, `=`, `.`, `|`, `#`, `/` form rules and separators and measured linear. */
function isRunExempt(code: number): boolean {
  return code === 45 || code === 61 || code === 46 || code === 124 || code === 35 || code === 47;
}

function isAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespaceCode(code: number): boolean {
  return code === WHITESPACE_OR_EDGE || code === 32 || code === 9 || code === 10 || code === 13 || code === 0xa0;
}

const LETTER_OR_NUMBER = /^[\p{L}\p{N}]$/u;

/** Letter or number as marked tests a single UTF-16 unit (lone surrogates are neither). */
function isLetterOrNumberUnit(code: number): boolean {
  if (code < 128) return isAlnumCode(code);
  return LETTER_OR_NUMBER.test(String.fromCharCode(code));
}

function isPunctuationCode(code: number): boolean {
  return (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126);
}

function isDelimiterCode(code: number): boolean {
  // _ * ~ ` [ ] ( ) < !
  return code === 95 || code === 42 || code === 126 || code === 96 || code === 91 || code === 93 || code === 40 || code === 41 || code === 60 || code === 33;
}

function isSpecialCode(code: number): boolean {
  // [ ] ( ) * _ ~ ` < \
  return (
    code === 91 || code === 93 || code === 40 || code === 41 || code === 42 || code === 95 || code === 126 || code === 96 || code === 60 || code === 92
  );
}

/** Linear profile of one inline run. Exported for tests. */
export function inlineProfile(src: string): InlineProfile {
  const length = src.length;
  const profile: InlineProfile = {
    length,
    specials: 0,
    unclosed: 0,
    constructs: 0,
    farBackticks: 0,
    backslashes: 0,
    maxBracketDepth: 0,
    maxWhitespaceRun: 0,
    maxPunctuationRun: 0,
    maxEmphasisRun: 0,
    delimiterRuns: 0,
    backtickRuns: 0,
    angles: 0,
    bangs: 0,
    autolinks: 0,
    brackets: 0,
    delimiterChars: 0,
    ambiguousRuns: 0,
    intrawordSquares: 0,
    intrawordUnderscores: 0,
    probingOpeners: 0,
    probeRemaining: 0,
    escapeRemaining: 0,
  };
  for (let i = 0; i < length; i += 1) {
    if (isSpecialCode(src.charCodeAt(i))) profile.specials += 1;
  }
  for (const needle of ["www.", "://", "@"]) {
    let at = src.indexOf(needle);
    while (at >= 0) {
      profile.autolinks += 1;
      at = src.indexOf(needle, at + needle.length);
    }
  }

  // 1. backtick runs and code spans (their content is not analysed further)
  const runStart: number[] = [];
  const runLength: number[] = [];
  for (let i = 0; i < length; i += 1) {
    if (src.charCodeAt(i) !== 96) continue;
    let end = i + 1;
    while (end < length && src.charCodeAt(end) === 96) end += 1;
    runStart.push(i);
    runLength.push(end - i);
    i = end - 1;
  }
  profile.backtickRuns = runStart.length;
  for (const l of runLength) profile.delimiterChars += l;
  let inCode: Uint8Array | null = null;
  if (runStart.length > 0) {
    inCode = new Uint8Array(length);
    const nextSame = new Int32Array(runStart.length).fill(-1);
    const latestOfLength = new Map<number, number>();
    for (let r = runStart.length - 1; r >= 0; r -= 1) {
      const found = latestOfLength.get(runLength[r]);
      if (found !== undefined) nextSame[r] = found;
      latestOfLength.set(runLength[r], r);
    }
    for (let q = 0; q < runStart.length; q += 1) {
      const partner = nextSame[q];
      const gap = partner < 0 ? length - (runStart[q] + runLength[q]) : runStart[partner] - (runStart[q] + runLength[q]);
      if (partner < 0 || gap > 64) {
        profile.farBackticks += 1;
        profile.probeRemaining += length - runStart[q];
      }
    }
    let r = 0;
    while (r < runStart.length) {
      const closer = nextSame[r];
      profile.constructs += 1;
      if (closer < 0) {
        profile.unclosed += 1;
        r += 1;
        continue;
      }
      inCode.fill(1, runStart[r], runStart[closer] + runLength[closer]);
      profile.constructs += 1;
      r = closer + 1;
    }
  }

  // 1b. probing attempts, code spans NOT excluded (marked sees an escaped
  //     backtick as plain text and still tries the bracket before it)
  {
    const openBrackets: number[] = [];
    const openDestinations: number[] = [];
    for (let i = 0; i < length; i += 1) {
      const c = src.charCodeAt(i);
      if (c === 92) {
        profile.backslashes += 0; // counted in pass 2
        profile.escapeRemaining += length - i;
        i += 1;
      } else if (c === 91) openBrackets.push(i);
      else if (c === 93) {
        if (openBrackets.length > 0) {
          openBrackets.pop();
          if (i + 1 < length && src.charCodeAt(i + 1) === 40) {
            openDestinations.push(i + 1);
            i += 1;
          }
        }
      } else if (c === 40) {
        if (openDestinations.length > 0) openDestinations.push(i);
      } else if (c === 41) {
        if (openDestinations.length > 0) openDestinations.pop();
      }
    }
    for (const at of openBrackets) profile.probeRemaining += length - at;
    for (const at of openDestinations) profile.probeRemaining += length - at;
    profile.probingOpeners += openBrackets.length + openDestinations.length;
  }

  // 2. brackets (matched pairs give the depth), link destinations, emphasis
  //    delimiters (with run lengths), backslashes, punctuation runs
  const stackChildDepth: number[] = [];
  let destinationOpen = 0;
  let runCovered = 0;
  let wordUnderscores = 0; // intraword `_` in the current space-delimited word
  const emphasisOpen: Record<number, number> = { 42: 0, 95: 0, 126: 0 };
  for (let i = 0; i < length; i += 1) {
    if (inCode !== null && inCode[i] === 1) continue;
    const c = src.charCodeAt(i);
    if (isDelimiterCode(c)) {
      // only delimiters touching another delimiter are priced (closed `[a]` is linear)
      const before = i > 0 ? src.charCodeAt(i - 1) : 0;
      const after = i + 1 < length ? src.charCodeAt(i + 1) : 0;
      const linkJoin = (c === 93 && after === 40) || (c === 40 && before === 93); // the `](` of a link
      if (!linkJoin && (isDelimiterCode(before) || isDelimiterCode(after))) profile.delimiterChars += 1;
    }
    if (c < 128 && !isAlnumCode(c) && c !== 92 && c !== 42 && c !== 95 && !isRunExempt(c) && i >= runCovered) {
      let end = i + 1;
      while (end < length && src.charCodeAt(end) === c) end += 1;
      if (end - i > profile.maxPunctuationRun) profile.maxPunctuationRun = end - i;
      runCovered = end;
    }
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      profile.intrawordSquares += wordUnderscores * wordUnderscores;
      wordUnderscores = 0;
    }
    if (c === 32 || c === 9) {
      let end = i + 1;
      while (end < length && (src.charCodeAt(end) === 32 || src.charCodeAt(end) === 9)) end += 1;
      if (end - i > profile.maxWhitespaceRun) profile.maxWhitespaceRun = end - i;
      i = end - 1;
    } else if (c === 92) {
      profile.backslashes += src.charCodeAt(i + 1) === 92 ? 2 : 1;
      i += 1;
    } else if (c === 91) {
      stackChildDepth.push(0);
      profile.brackets += 1;
      profile.constructs += 1;
    } else if (c === 93) {
      profile.constructs += 1;
      if (stackChildDepth.length > 0) {
        const depth = 1 + (stackChildDepth.pop() as number);
        if (stackChildDepth.length > 0) {
          if (depth > stackChildDepth[stackChildDepth.length - 1]) stackChildDepth[stackChildDepth.length - 1] = depth;
        } else if (depth > profile.maxBracketDepth) profile.maxBracketDepth = depth;
        if (i + 1 < length && src.charCodeAt(i + 1) === 40) {
          destinationOpen += 1;
          i += 1;
        }
      }
    } else if (c === 40) {
      if (destinationOpen > 0) destinationOpen += 1;
    } else if (c === 41) {
      if (destinationOpen > 0) destinationOpen -= 1;
    } else if (c === 33) {
      profile.bangs += 1;
    } else if (c === 60) {
      profile.angles += 1;
      profile.constructs += 1;
    } else if (c === 42 || c === 95 || c === 126) {
      let end = i + 1;
      while (end < length && src.charCodeAt(end) === c) end += 1;
      const size = end - i;
      profile.delimiterChars += size - 1; // the loop head counted the first character
      if (c !== 126 && size > profile.maxEmphasisRun) profile.maxEmphasisRun = size;
      if (c === 126 && size > profile.maxPunctuationRun) profile.maxPunctuationRun = size;
      const before = i > 0 ? src.charCodeAt(i - 1) : WHITESPACE_OR_EDGE;
      const after = end < length ? src.charCodeAt(end) : WHITESPACE_OR_EDGE;
      if (c === 95 && isLetterOrNumberUnit(before) && isLetterOrNumberUnit(after)) {
        // intraword `_`: marked cannot open or close emphasis here; priced per word
        wordUnderscores += size;
        profile.intrawordUnderscores += size;
        i = end - 1;
        continue;
      }
      if ((c === 95 || c === 42) && (before >= 128 || after >= 128)) profile.ambiguousRuns += 1;
      const beforeSpace = isWhitespaceCode(before);
      const afterSpace = isWhitespaceCode(after);
      // marked slices the previous character by ONE UTF-16 unit: a lone
      // surrogate, a combining mark or a private-use character is not a
      // letter or number, so an `_` after it may open
      const beforePunct = !beforeSpace && !isLetterOrNumberUnit(before);
      const afterPunct = !afterSpace && !isLetterOrNumberUnit(after);
      const left = !afterSpace && (!afterPunct || beforeSpace || beforePunct);
      const right = !beforeSpace && (!beforePunct || afterSpace || afterPunct);
      let canOpen = left;
      let canClose = right;
      if (c === 95) {
        canOpen = left && (!right || beforePunct);
        canClose = right && (!left || afterPunct);
      }
      profile.constructs += 1;
      profile.delimiterRuns += 1;
      let remainder = size;
      if (canClose && emphasisOpen[c] > 0) {
        const consumed = Math.min(size, emphasisOpen[c]);
        emphasisOpen[c] -= consumed;
        remainder = size - consumed;
      }
      if (remainder > 0 && canOpen) emphasisOpen[c] += remainder;
      i = end - 1;
    }
  }
  profile.intrawordSquares += wordUnderscores * wordUnderscores;
  // unmatched `[` pass the depth of their matched children up to the enclosing pair
  for (let s = stackChildDepth.length - 1; s >= 0; s -= 1) {
    const depth = stackChildDepth[s];
    if (s > 0) {
      if (depth > stackChildDepth[s - 1]) stackChildDepth[s - 1] = depth;
    } else if (depth > profile.maxBracketDepth) profile.maxBracketDepth = depth;
  }
  profile.probingOpeners += profile.farBackticks + (profile.backslashes >> 1) + profile.angles;
  profile.unclosed += stackChildDepth.length + destinationOpen + emphasisOpen[42] + emphasisOpen[95] + emphasisOpen[126];
  return profile;
}

/** Modelled cost in microseconds of lexing one inline run (see header). */
export function inlineCost(profile: InlineProfile, length: number = profile.length): number {
  return (
    INLINE_COST_SAFETY *
      (
    2 +
    length * 0.3 +
    profile.constructs * 0.25 * Math.pow(Math.max(length, 1), 0.45) +
    0.15 * profile.unclosed * profile.unclosed * profile.unclosed +
    0.005 * Math.pow(profile.farBackticks, 2.7) +
    // dense emphasis/tilde and backtick runs: 0.025 measured (450 ms for 4,096
    // of them), 0.035 charged for margin
    0.1 * (profile.delimiterRuns + profile.backtickRuns) * (profile.delimiterRuns + profile.backtickRuns) +
    // quadratic over delimiter characters: marked is ~quadratic in them; fitted
    // so that the model is >= 2x measured on the recorded sweep (header)
    DELIMITER_CHAR_WEIGHT * profile.delimiterChars * profile.delimiterChars +
    1e-3 * profile.backslashes * profile.backslashes +
    0.003 * profile.angles * profile.angles +
    0.005 * profile.bangs * profile.bangs +
    2 * profile.ambiguousRuns * profile.ambiguousRuns +
    0.01 * profile.intrawordSquares +
    1.5 * profile.intrawordUnderscores +
    // failed `[` / `](` / backtick / escape attempts re-scan the rest of the run (110-180 ns per opener per character measured; 0.36 charged: 1.2x margin for the dense 100-120-probe corner)
    0.36 * profile.probeRemaining +
    0.0012 * profile.escapeRemaining +
    // autolink probing next to unclosed constructs is ~cubic
    (profile.unclosed > 0 ? 0.15 * profile.autolinks * profile.autolinks * profile.autolinks : 0) +
    0.002 * length * profile.autolinks)
  );
}

/** True when one inline run breaks a per-run cap (hard bounds by construction). */
export function exceedsInlineCaps(profile: InlineProfile): boolean {
  const specials =
    profile.delimiterRuns + profile.backtickRuns + profile.autolinks + profile.brackets + profile.angles + profile.bangs;
  // dense runs (>= 64 specials per 4 KB) stay under 32 KB; sparse prose may be larger
  // sparse = few specials AND few failing probes
  const sparse = specials * 4096 < MAX_RUN_SPECIALS * profile.length && profile.probingOpeners <= MAX_SPARSE_PROBES;
  return (
    profile.length > (sparse ? MAX_INLINE_RUN_SPARSE : MAX_INLINE_RUN_ABSOLUTE) ||
    (profile.length > MAX_INLINE_RUN && profile.delimiterRuns + profile.backtickRuns > MAX_RUN_DELIMITER_RUNS) ||
    profile.unclosed > MAX_UNCLOSED_OPENERS ||
    profile.farBackticks > MAX_FAR_BACKTICK_RUNS ||
    profile.maxWhitespaceRun > MAX_WHITESPACE_RUN ||
    profile.maxPunctuationRun > MAX_PUNCTUATION_RUN ||
    profile.maxEmphasisRun > MAX_EMPHASIS_RUN ||
    profile.maxBracketDepth > MAX_BRACKET_DEPTH
  );
}

// --- lexing --------------------------------------------------------------

const LEXER_OPTIONS = { gfm: true, breaks: false, pedantic: false } as const;
const NEWLINES = /\r\n|\r/g;

/** Cooperative deadline over process CPU time, checked between units of work. */
/**
 * `maxCpuMs` is for tests and configuration only: never forward request data
 * into guard options. Invalid values (NaN, Infinity, strings, zero, negative)
 * use the default; large values are clamped to MAX_CPU_MS_CEILING.
 */
export function resolveMaxCpuMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.min(value, MAX_CPU_MS_CEILING);
  return DEFAULT_MAX_CPU_MS;
}

export class CpuBudget {
  private readonly start: number;
  private calls = 0;
  private readonly limitMs: number;
  private readonly wall: boolean;
  /**
   * @param wallClock use the monotonic wall clock (default) instead of
   *   process-wide CPU time, which also counts worker threads
   */
  constructor(limitMs: number, wallClock = true) {
    this.limitMs = resolveMaxCpuMs(limitMs);
    this.wall = wallClock;
    this.start = this.now();
  }

  private now(): number {
    if (this.wall) return performance.now();
    const usage = process.cpuUsage();
    return (usage.user + usage.system) / 1000;
  }

  check(force = false): void {
    this.calls += 1;
    if (!force && (this.calls & 15) !== 0) return;
    if (this.now() - this.start > this.limitMs) throw new MarkdownComplexityError();
  }
}

/** Block tokens of the tree (table rows are cells of ONE token and are not counted). */
function countBlockNodes(tokens: readonly Token[]): number {
  let count = 0;
  const stack: unknown[] = [...tokens];
  while (stack.length > 0) {
    const node = stack.pop() as { tokens?: unknown; items?: unknown } | undefined;
    if (!node || typeof node !== "object") continue;
    count += 1;
    if (count > MAX_BLOCK_NODES) return count;
    if (Array.isArray(node.tokens)) stack.push(...(node.tokens as unknown[]));
    if (Array.isArray(node.items)) stack.push(...(node.items as unknown[]));
  }
  return count;
}

interface InlineItem {
  src: string;
  tokens: Token[];
}

/** A top-level extent [start, end) of the lexed text and the token it became. */
interface Extent {
  start: number;
  end: number;
  /** Index into the lexer's top-level tokens, or -1 for a skipped definition. */
  tokenIndex: number;
}

interface Lexed {
  /** The deadline of this call, for the walk that follows the lexing. */
  budget: CpuBudget;
  tokens: Token[];
  links: MarkdownTokenList["links"];
  definitions: string[];
  extents: Extent[];
}

interface Step {
  type: string;
  start: number;
  length: number;
  /** A definition that marked appended to the previous paragraph/text token. */
  absorbed: boolean;
}

const BLOCK_METHODS = [
  "space",
  "code",
  "fences",
  "heading",
  "hr",
  "blockquote",
  "list",
  "html",
  "def",
  "table",
  "lheading",
  "paragraph",
  "text",
] as const;

type BlockMethod = (src: string) => (Token & { raw: string; tag?: string }) | undefined;

/**
 * Observes the top-level block loop of `marked` so extents come from what the
 * lexer actually CONSUMED, not from `token.raw` (which marked rewrites: merged
 * newlines, trailing whitespace, absorbed definitions, and a "\n" appended to
 * a lazily continued quote item at the end of the input). Each top-level
 * tokenizer hit is a step of `raw.length` consumed characters, clamped to the
 * source that remains; whether a step became a new token or was merged into
 * the previous one is read from the growth of `lexer.tokens` at the next
 * top-level call. Nested block lexing (list items, blockquotes) runs at
 * depth > 0 and is ignored. The CPU budget is checked at every top-level call.
 */
class RecordingTokenizer extends Tokenizer {
  readonly tags: string[] = [];
  readonly extents: Extent[] = [];
  private depth = 0;
  private pending: Step | null = null;
  private position = 0;
  private knownTokens = 0;

  constructor(
    private readonly sourceLength: number,
    private readonly budget: CpuBudget,
  ) {
    super();
    const proto = Tokenizer.prototype as unknown as Record<string, BlockMethod>;
    const self = this as unknown as Record<string, BlockMethod>;
    for (const name of BLOCK_METHODS) {
      const original = proto[name];
      self[name] = (src: string) => this.track(name, () => original.call(this, src));
    }
  }

  private topTokens(): Token[] {
    return (this as unknown as { lexer: { tokens: Token[] } }).lexer.tokens;
  }

  private track(name: string, call: () => ReturnType<BlockMethod>): ReturnType<BlockMethod> {
    const top = this.depth === 0;
    if (top) {
      this.budget.check(); // every 16th attempt; forced once per consumed block below
      this.resolve();
    }
    this.depth += 1;
    let result: ReturnType<BlockMethod>;
    try {
      result = call();
    } finally {
      this.depth -= 1;
    }
    if (result && name === "def" && typeof result.tag === "string") this.tags.push(result.tag);
    if (top && result) {
      this.budget.check(true);
      const tokens = this.topTokens();
      const last = tokens.length > 0 ? tokens[tokens.length - 1].type : "";
      const length = Math.min(result.raw.length, this.sourceLength - this.position);
      this.pending = {
        type: name,
        start: this.position,
        length,
        absorbed: name === "def" && (last === "paragraph" || last === "text"),
      };
      this.position += length;
    }
    return result;
  }

  /** Classifies the pending step now that the lexer has pushed or merged it. */
  resolve(): void {
    const step = this.pending;
    if (!step) return;
    this.pending = null;
    const tokens = this.topTokens();
    const end = step.start + step.length;
    const previous = this.extents[this.extents.length - 1];
    if (step.type === "def" && !step.absorbed) {
      this.extents.push({ start: step.start, end, tokenIndex: -1 });
    } else if (tokens.length > this.knownTokens || !previous) {
      this.extents.push({ start: step.start, end, tokenIndex: tokens.length - 1 });
    } else {
      previous.end = end; // merged into the previous token
    }
    this.knownTokens = tokens.length;
  }
}

export interface GuardOptions {
  /** Cooperative CPU deadline in milliseconds (default DEFAULT_MAX_CPU_MS). Tests/config only. */
  maxCpuMs?: number;
  /** Deadline clock: "wall" (default, monotonic) or "cpu" (process-wide CPU time, counts worker threads). */
  clock?: "cpu" | "wall";
  /** Internal: a budget started by the caller so the deadline covers the whole call. */
  budget?: CpuBudget;
}

/** Lexes LF-normalized text under the bounds. Throws only MarkdownComplexityError. */
function lexBounded(source: string, options: GuardOptions = {}): Lexed {
  if (source.length > MAX_DOCUMENT_CHARS) throw new MarkdownComplexityError(SIZE_RULE);
  const budget = options.budget ?? new CpuBudget(options.maxCpuMs ?? DEFAULT_MAX_CPU_MS, options.clock !== "cpu");
  preScan(source);
  const recorder = new RecordingTokenizer(source.length, budget);
  const lexer = new Lexer({ ...LEXER_OPTIONS, tokenizer: recorder });
  try {
    lexer.blockTokens(source, lexer.tokens);
    recorder.resolve();
    if (recorder.tags.length > MAX_DEFINITIONS) throw new MarkdownComplexityError();
    if (countBlockNodes(lexer.tokens) > MAX_BLOCK_NODES) throw new MarkdownComplexityError();
    const queue = (lexer as unknown as { inlineQueue: InlineItem[] }).inlineQueue;
    if (queue.length > MAX_INLINE_RUNS) throw new MarkdownComplexityError();
    // pass 1: every run is profiled and capped before any of them is lexed
    let cost = 0;
    let brackets = 0;
    let delimiterChars = 0;
    for (let i = 0; i < queue.length; i += 1) {
      const profile = inlineProfile(queue[i].src);
      if (exceedsInlineCaps(profile)) throw new MarkdownComplexityError();
      cost += inlineCost(profile);
      brackets += profile.brackets;
      delimiterChars += profile.delimiterChars;
      if (delimiterChars > MAX_DOCUMENT_DELIMITER_CHARS) throw new MarkdownComplexityError();
      if (cost > INLINE_COST_BUDGET) throw new MarkdownComplexityError();
      budget.check();
    }
    // definitions x reference constructs (marked tests every reference against the table)
    // a reference that resolves costs 12-15 us measured (token, definition lookup, walk); marked also tests each against the table
    const resolved = recorder.tags.length > 0 ? 45 * brackets : 0;
    if (resolved + 0.14 * recorder.tags.length * brackets + cost > INLINE_COST_BUDGET) throw new MarkdownComplexityError();
    // pass 2: lexing, with the cooperative deadline between runs
    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i];
      lexer.inlineTokens(item.src, item.tokens);
      budget.check(true); // every run: overshoot is at most one unit
    }
    budget.check(true);
  } catch (error) {
    if (error instanceof MarkdownComplexityError) throw error;
    // e.g. RangeError from pathological nesting: fail closed, never throw it
    throw new MarkdownComplexityError();
  }
  return {
    budget,
    tokens: lexer.tokens,
    links: { ...lexer.tokens.links },
    definitions: recorder.tags.map((tag) => tag.replace(/\s+/g, " ").trim().toLowerCase()),
    extents: recorder.extents,
  };
}

/** LF-normalized lex of the whole text (no front matter special case). */
export function lexForRules(md: string, rawOptions: GuardOptions = {}): Lexed {
  const options = normaliseOptions(rawOptions) as GuardOptions;
  if (md.length > MAX_DOCUMENT_CHARS) throw new MarkdownComplexityError(SIZE_RULE);
  return lexBounded(md.replace(NEWLINES, "\n"), options);
}

// --- front matter --------------------------------------------------------

const MAX_FRONT_MATTER_LINES = 200;

/** End offset (exclusive, before the line break) of a leading front matter block. */
function frontMatterEnd(source: string): number {
  if (!source.startsWith("---\n")) return -1;
  let lineStart = 4;
  const secondEnd = source.indexOf("\n", lineStart);
  const second = source.slice(lineStart, secondEnd < 0 ? source.length : secondEnd);
  if (second.trim() === "") return -1;
  for (let line = 0; line < MAX_FRONT_MATTER_LINES && lineStart <= source.length; line += 1) {
    let lineEnd = source.indexOf("\n", lineStart);
    if (lineEnd < 0) lineEnd = source.length;
    const text = source.slice(lineStart, lineEnd);
    if (text === "---" || text === "...") return lineEnd;
    lineStart = lineEnd + 1;
  }
  return -1;
}

/** null, non-object and throwing-getter options become safe defaults (never throws). */
function normaliseOptions<T extends GuardOptions & { onUnparsed?: () => void }>(raw: T | null | undefined): T {
  const safe: Record<string, unknown> = {};
  try {
    if (raw !== null && raw !== undefined && typeof raw === "object") {
      if (typeof raw.maxCpuMs === "number") safe.maxCpuMs = raw.maxCpuMs;
      if (raw.clock === "cpu" || raw.clock === "wall") safe.clock = raw.clock;
      if (typeof raw.onUnparsed === "function") safe.onUnparsed = raw.onUnparsed;
      if (raw.budget instanceof CpuBudget) safe.budget = raw.budget;
    }
  } catch {
    // hostile getters: keep what was read so far
  }
  return safe as T;
}

// --- public API ----------------------------------------------------------

let unparsedCount = 0;

/** Number of times a document degraded to one `unparsed` block (process-wide). */
export function getUnparsedCount(): number {
  return unparsedCount;
}

export interface ParseMarkdownOptions extends GuardOptions {
  /** Called (with no argument, nothing logged) when a document degrades to `unparsed`. */
  onUnparsed?: () => void;
}

/**
 * Parses Markdown into top-level blocks (see the header comment for the
 * contract). Throws MarkdownComplexityError when a bound is exceeded.
 */
export function parseMarkdown(md: string, rawOptions: ParseMarkdownOptions = {}): MarkdownTokenList {
  if (typeof md !== "string") throw new TypeError("parseMarkdown expects a string");
  const options = normaliseOptions(rawOptions);
  if (md.length > MAX_DOCUMENT_CHARS) throw new MarkdownComplexityError(SIZE_RULE);
  const source = md.replace(NEWLINES, "\n");
  // normalized offset -> original offset
  let toOriginal: Int32Array | null = null;
  if (source.length !== md.length) {
    toOriginal = new Int32Array(source.length + 1);
    let i = 0;
    let j = 0;
    while (i < md.length) {
      toOriginal[j] = i;
      if (md.charCodeAt(i) === 13 && md.charCodeAt(i + 1) === 10) i += 2;
      else i += 1;
      j += 1;
    }
    toOriginal[j] = md.length;
  }
  const original = (offset: number): number => (toOriginal ? toOriginal[offset] : offset);

  const blocks = [] as unknown as MarkdownTokenList;
  const push = (token: Token, from: number, to: number): void => {
    blocks.push({ ...token, raw: md.slice(original(from), original(to)), start: original(from), end: original(to) });
  };

  const fmEnd = frontMatterEnd(source);
  const bodyStart = fmEnd >= 0 ? fmEnd : 0;
  const lexed = lexBounded(source.slice(bodyStart), options);
  blocks.links = lexed.links;
  blocks.definitions = lexed.definitions;

  if (fmEnd >= 0) {
    push({ type: "front_matter", raw: "", text: source.slice(4, fmEnd) } as Token, 0, fmEnd);
  }
  for (const extent of lexed.extents) {
    const from = bodyStart + extent.start;
    const to = bodyStart + extent.end;
    if (extent.tokenIndex < 0) push({ type: "def", raw: "", tag: "", href: "", title: "" } as Token, from, to);
    else push(lexed.tokens[extent.tokenIndex], from, to);
  }

  // Integrity: contiguous blocks that rebuild the original exactly.
  let ok = true;
  let expected = 0;
  let joined = "";
  for (const block of blocks) {
    if (block.start !== expected) {
      ok = false;
      break;
    }
    expected = block.end;
    joined += block.raw;
  }
  ok = ok && expected === md.length && joined === md;
  if (!ok) {
    unparsedCount += 1;
    if (options.onUnparsed) options.onUnparsed();
    const whole = [] as unknown as MarkdownTokenList;
    whole.push({ type: "unparsed", raw: md, start: 0, end: md.length } as MarkdownBlock);
    whole.links = {};
    whole.definitions = [];
    return whole;
  }
  return blocks;
}
