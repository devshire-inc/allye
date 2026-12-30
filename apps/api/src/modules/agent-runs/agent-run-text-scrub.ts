/**
 * ALY-257 D-20, D-21: the one pure text scrubber of the Live timeline. Used by ingest and again by every read, so it is
 * idempotent: `scrubText(scrubText(x)) === scrubText(x)`. The output is one line of at most 140 code points, or null
 * (the app then shows its fixed template). Filtering is best-effort: it never promises that no secret survives.
 *
 * Linear time: every pass is a single scan over the string or the token list; there is no regular expression with a
 * nested quantifier and no backtracking pattern. The input is bounded first (see MAX_INPUT_UNITS).
 *
 * Contract C2 (frozen): `scrubText(input: unknown): string | null`; the shared vectors live in
 * `agent-run-text-vectors.json` as `[{ name, input, expected | null }]`.
 *
 * Deliberate refinement of D-20: a token that holds ANY path separator is a path (the table says "two or more", but
 * that would let `src/app.ts` through), except the exact `word/word` of letters only, at most 24 characters.
 */

const MAX_CODE_POINTS = 140;
const ELLIPSIS = "...";
const MIN_WORDS = 3;
const MIN_CHARS = 8;
/** Digits (with separators) that make one token, or a spaced group of tokens, a phone/card/account shape. */
const MIN_DIGIT_SHAPE = 10;
/** The DTO caps a text at 4 x 512 bytes (at most 2048 UTF-16 units); anything longer is cut before any work. */
const MAX_INPUT_UNITS = 4096;
/** Whole-pipeline reruns until the output is stable (a rerun only ever deletes or shortens). */
const MAX_PASSES = 3;

const STRIP_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}͏︀-️\u{E0100}-\u{E01EF}]/gu;
const SPACE_RUN_RE = /[\s\u0085]+/g;
const XOX_RE = /xox[abprs]-/;
const DRIVE_RE = /^[A-Za-z]:[\\/]/;
const LETTER_WORD_RE = /^[A-Za-z]+\/[A-Za-z]+$/;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const PUNCT_SYMBOL_RE = /[\p{P}\p{S}]/u;
const MARK_RE = /\p{M}/u;
const CAPITALIZED_RE = /^\p{Lu}\p{L}*$/u;
const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d{1,5})?$/;

const SECRET_PREFIXES = ["sk-", "sk_", "pk-", "rk-", "ghp_", "gho_", "ghs_", "github_pat_", "AKIA", "ASIA", "eyJ", "glpat-"];

const KEY_NAMES: ReadonlySet<string> = new Set([
  "password", "passwd", "pwd", "pw", "secret", "token", "apikey", "api_key", "key", "auth", "authorization", "bearer",
  "cookie", "session", "sid", "credential", "passphrase",
]);

const OPENERS = new Set(["\"", "'", "“", "‘", "«", "(", "[", "{", "`"]);
const CLOSER_OF: Readonly<Record<string, string>> = {
  "\"": "\"", "'": "'", "“": "”", "‘": "’", "«": "»", "(": ")", "[": "]", "{": "}", "`": "`",
};
const TRAIL_TRIM = new Set(["\"", "'", ")", "]", "}", ">", "”", "’", "»", ",", ";", "!", "?", "."]);
const LEAD_TRIM = new Set(["\"", "'", "(", "[", "{", "<", "“", "‘", "«"]);

/** Token with leading quotes/brackets and trailing closers/sentence punctuation removed; `/ ~ . :` are kept. */
function bare(raw: string): string {
  let a = 0;
  let b = raw.length;
  while (a < b && LEAD_TRIM.has(raw[a])) a++;
  while (b > a && TRAIL_TRIM.has(raw[b - 1])) b--;
  return raw.slice(a, b);
}

/** Token with every leading and trailing punctuation or symbol character removed, lowercased by the callers. */
function core(raw: string): string {
  let a = 0;
  let b = raw.length;
  while (a < b && PUNCT_SYMBOL_RE.test(raw[a])) a++;
  while (b > a && PUNCT_SYMBOL_RE.test(raw[b - 1])) b--;
  return raw.slice(a, b);
}

function isHex(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
}

function hasHexRun(raw: string): boolean {
  let n = 0;
  for (const ch of raw) {
    if (isHex(ch)) {
      n++;
      if (n >= 16) return true;
    } else if (ch !== "-" && ch !== ":" && ch !== "." && ch !== "_") {
      n = 0;
    }
  }
  return false;
}

function hasBase64Run(raw: string): boolean {
  let len = 0;
  let digit = false;
  for (let i = 0; i <= raw.length; i++) {
    const ch = i < raw.length ? raw[i] : "";
    const isDigit = ch >= "0" && ch <= "9";
    const inSet = isDigit || (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "+" || ch === "/" || ch === "=" || ch === "_" || ch === "-";
    if (inSet) {
      len++;
      if (isDigit) digit = true;
    } else {
      if (len >= 20 && digit) return true;
      len = 0;
      digit = false;
    }
  }
  return false;
}

function isIPv6(b: string): boolean {
  if (b.length < 3) return false;
  let colons = 0;
  for (const ch of b) {
    if (ch === ":") colons++;
    else if (!isHex(ch) && ch !== ".") return false;
  }
  return colons >= 2 && (b.includes("::") || colons === 7);
}

function isHostname(b: string): boolean {
  const lower = b.toLowerCase();
  if (lower.endsWith(".internal") || lower.endsWith(".local") || lower.endsWith(".corp")) return true;
  const labels = lower.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0) return false;
    for (const ch of label) {
      if (!((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "-")) return false;
    }
  }
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || tld.length > 24) return false;
  for (const ch of tld) if (ch < "a" || ch > "z") return false;
  return true;
}

function isPath(b: string): boolean {
  if (b.startsWith("./") || b.startsWith("~") || b.startsWith("/") || DRIVE_RE.test(b)) return true;
  if (!b.includes("/") && !b.includes("\\")) return false;
  return !(b.length <= 24 && LETTER_WORD_RE.test(b));
}

/** Digits, separators and brackets only (phone, CPF, CNPJ, card, account id shapes). */
function digitShape(b: string): number {
  let digits = 0;
  for (const ch of b) {
    if (ch >= "0" && ch <= "9") digits++;
    else if (!"()+-./".includes(ch)) return -1;
  }
  return digits;
}

interface TokenFlags {
  dropped: boolean;
  path: boolean;
}

const PIECE_SPLIT_RE = /[=,;[\]()|]/;
const PORT_SUFFIX_RE = /:\d{1,5}$/;

/** Network and identifier shapes of one piece (host, address, URL, e-mail, digit shape); no path or prefix rules. */
function isIdentifierShape(b: string): boolean {
  if (b.length === 0) return false;
  const lower = b.toLowerCase();
  if (b.includes("@") && b.includes(".")) return true;
  if (IPV4_RE.test(b) || isIPv6(b)) return true;
  if (lower.includes("://") || lower.includes("www.") || lower.startsWith("arn:")) return true;
  return isHostname(b) || digitShape(b) >= MIN_DIGIT_SHAPE;
}

/**
 * A token such as `host=10.0.0.5`, `10.0.0.1,10.0.0.2`, `[::1]:8080`, `db.internal:5432` or `10.0.0.5:` is
 * split on `= , ; [ ] ( ) |`; each piece is tested whole, without leading/trailing `:` and without a `:port` suffix.
 * One pass over the characters per variant: linear.
 */
function pieceIsIdentifier(raw: string): boolean {
  for (const piece of raw.split(PIECE_SPLIT_RE)) {
    const b = bare(piece);
    if (isIdentifierShape(b)) return true;
    let a = 0;
    let e = b.length;
    while (a < e && b[a] === ":") a++;
    while (e > a && b[e - 1] === ":") e--;
    const trimmed = b.slice(a, e);
    if (isIdentifierShape(trimmed)) return true;
    const noPort = trimmed.replace(PORT_SUFFIX_RE, "");
    if (noPort !== trimmed && isIdentifierShape(noPort)) return true;
  }
  return false;
}

function classify(raw: string): TokenFlags {
  if (raw.includes("`")) return { dropped: true, path: false };
  for (const prefix of SECRET_PREFIXES) if (raw.includes(prefix)) return { dropped: true, path: false };
  if (XOX_RE.test(raw)) return { dropped: true, path: false };
  if (isPath(bare(raw))) return { dropped: true, path: true };
  if (hasHexRun(raw) || hasBase64Run(raw)) return { dropped: true, path: false };
  if (pieceIsIdentifier(raw)) return { dropped: true, path: false };
  return { dropped: false, path: false };
}

function endsWithPunct(raw: string): boolean {
  const last = raw[raw.length - 1];
  return last === "," || last === "." || last === ";" || last === ":" || last === "!" || last === "?" || last === ")";
}

function isCapitalizedWord(raw: string): boolean {
  let b = raw.length;
  while (b > 1 && ",.;:!?)".includes(raw[b - 1])) b--;
  return CAPITALIZED_RE.test(raw.slice(0, b));
}

/** Index after the value that starts at `j` (a quoted or parenthesised value may span tokens). */
function endOfValue(tokens: readonly string[], j: number): number {
  const first = tokens[j][0];
  let end = j + 1;
  if (OPENERS.has(first)) {
    const closer = CLOSER_OF[first];
    const closed = (t: string): boolean => {
      let b = t.length;
      while (b > 0 && (t[b - 1] === "," || t[b - 1] === ";" || t[b - 1] === "." || t[b - 1] === "!" || t[b - 1] === "?")) b--;
      return b > 0 && t[b - 1] === closer;
    };
    if (!(tokens[j].length > 1 && closed(tokens[j]))) {
      end = tokens.length;
      for (let k = j + 1; k < tokens.length; k++) {
        if (closed(tokens[k])) {
          end = k + 1;
          break;
        }
      }
    }
    return end;
  }
  while (end < tokens.length && KEY_NAMES.has(core(tokens[end - 1]).toLowerCase())) end++;
  return end;
}

/**
 * D-20 secret key names: returns the index after the group to drop (key, separator, value), or -1 when the token at `i`
 * is not a key in a `k=v`, `k: v`, `k = v` or `<word> is <value>` form. A key with no value after it is left alone.
 */
function keyGroupEnd(tokens: readonly string[], i: number): number {
  const raw = tokens[i];
  const sepAt = raw.search(/[=:]/);
  if (sepAt > 0 && KEY_NAMES.has(core(raw.slice(0, sepAt)).toLowerCase())) {
    const rest = raw.slice(sepAt + 1).replace(/^[=:]+/, "");
    if (rest.length > 0) return i + 1;
    return i + 1 < tokens.length ? endOfValue(tokens, i + 1) : -1;
  }
  if (!KEY_NAMES.has(core(raw).toLowerCase()) || i + 1 >= tokens.length) return -1;
  const next = tokens[i + 1];
  if (next[0] === "=" || next[0] === ":") {
    if (next.replace(/^[=:]+/, "").length > 0) return i + 2;
    return i + 2 < tokens.length ? endOfValue(tokens, i + 2) : -1;
  }
  if (core(next).toLowerCase() === "is" && i + 2 < tokens.length) return endOfValue(tokens, i + 2);
  return -1;
}

function dropTokens(text: string): string {
  const tokens = text.split(" ");
  const n = tokens.length;
  const flags = tokens.map(classify);
  const drop = flags.map((f) => f.dropped);

  // Spaced digit groups (card, phone): 2+ tokens of digits and separators, 10 or more digits in all.
  const runDigits = (token: string): number => {
    const t = bare(token);
    const d = digitShape(t);
    return d >= 2 || (d === 1 && t[0] === "+") ? d : 0;
  };
  for (let i = 0; i < n; ) {
    if (drop[i] || runDigits(tokens[i]) === 0) {
      i++;
      continue;
    }
    let j = i;
    let digits = 0;
    while (j < n && !drop[j]) {
      const d = runDigits(tokens[j]);
      if (d === 0) break;
      digits += d;
      j++;
    }
    if (j - i >= 2 && digits >= MIN_DIGIT_SHAPE) for (let k = i; k < j; k++) drop[k] = true;
    i = Math.max(j, i + 1);
  }

  // After a dropped path, the adjacent Capitalized words up to the next punctuation (a directory name with spaces).
  for (let i = 0; i < n; i++) {
    if (!flags[i].path) continue;
    let stop = endsWithPunct(tokens[i]);
    for (let j = i + 1; !stop && j < n && isCapitalizedWord(tokens[j]); j++) {
      drop[j] = true;
      stop = endsWithPunct(tokens[j]);
    }
  }

  for (let i = 0; i < n; ) {
    if (drop[i]) {
      i++;
      continue;
    }
    const end = keyGroupEnd(tokens, i);
    if (end < 0) {
      i++;
      continue;
    }
    for (let k = i; k < end; k++) drop[k] = true;
    i = end;
  }

  const kept: string[] = [];
  for (let i = 0; i < n; i++) if (!drop[i]) kept.push(tokens[i]);
  return kept.join(" ");
}

function removeBackticked(text: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const a = text.indexOf("`", i);
    if (a < 0) return out + text.slice(i);
    const b = text.indexOf("`", a + 1);
    if (b < 0) return out + text.slice(i);
    out += `${text.slice(i, a)} `;
    i = b + 1;
  }
}

function acceptable(text: string, minChars = MIN_CHARS, minWords = MIN_WORDS): boolean {
  if ([...text].length < minChars) return false;
  let words = 0;
  for (const token of text.split(" ")) {
    if (WORD_CHAR_RE.test(token) && ++words >= minWords) return true;
  }
  return false;
}

function cut(text: string, maxCodePoints = MAX_CODE_POINTS): string {
  const cps = [...text];
  if (cps.length <= maxCodePoints) return text;
  const limit = maxCodePoints - ELLIPSIS.length;
  let at = -1;
  for (let k = limit; k > 0; k--) {
    if (cps[k] === " ") {
      at = k;
      break;
    }
  }
  if (at < 0) {
    at = limit;
    while (at > 0 && MARK_RE.test(cps[at])) at--;
  }
  return cps.slice(0, at).join("").trimEnd() + ELLIPSIS;
}

interface ScrubShape {
  minChars: number;
  minWords: number;
  maxCodePoints: number;
}
const ACTIVITY_SHAPE: ScrubShape = { minChars: MIN_CHARS, minWords: MIN_WORDS, maxCodePoints: MAX_CODE_POINTS };

function scrubOnce(input: string, shape: ScrubShape = ACTIVITY_SHAPE): string | null {
  let text = (input.length > MAX_INPUT_UNITS ? input.slice(0, MAX_INPUT_UNITS) : input).normalize("NFKC");
  text = text.replace(SPACE_RUN_RE, " ").replace(STRIP_RE, "");
  text = removeBackticked(text).replace(SPACE_RUN_RE, " ").trim();
  for (let i = 0; i < MAX_PASSES; i++) {
    const next = dropTokens(text);
    if (next === text) break;
    text = next;
  }
  if (!acceptable(text, shape.minChars, shape.minWords)) return null;
  const cutText = cut(text, shape.maxCodePoints);
  return acceptable(cutText, shape.minChars, shape.minWords) ? cutText : null;
}

function scrubWith(input: unknown, shape: ScrubShape): string | null {
  if (typeof input !== "string") return null;
  let current = scrubOnce(input, shape);
  for (let i = 0; i < MAX_PASSES && current !== null; i++) {
    const next = scrubOnce(current, shape);
    if (next === current) break;
    current = next;
  }
  return current;
}

export function scrubText(input: unknown): string | null {
  return scrubWith(input, ACTIVITY_SHAPE);
}

/**
 * The same normalization and secret/path filters for a short display text (a request phrase, a question, an option label):
 * one word is enough, the cut is `maxCodePoints`. ALY-268 AC-03. Idempotent like scrubText; null means "does not survive".
 */
export function scrubDisplayText(input: unknown, maxCodePoints: number): string | null {
  return scrubWith(input, { minChars: 1, minWords: 1, maxCodePoints });
}
