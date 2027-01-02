import type { KbContentRuleName, KbContentViolation } from "./types.js";

// Every scan below is linear in the input: no unbounded quantifier is retried
// from each start position. Candidates are located with indexOf / one
// non-overlapping regex pass or one pass over the lines, and verified with
// bounded work. Adding a prefixed token format is a one-line entry in
// PREFIXED_TOKENS (rule names are listed in KB_CONTENT_RULES).

type CharClass = "alnum" | "token" | "slack";

interface PrefixedToken {
  prefix: string;
  /** Characters required after the prefix. */
  minTail: number;
  chars: CharClass;
  rule: KbContentRuleName;
  /** Prefix also ends ordinary words ("task-"): see isProseEmbedded. */
  proseSensitive?: boolean;
}

// Matched anywhere in the text (no left boundary), case-sensitive. Accepted
// false positives are listed in the tests.
const PREFIXED_TOKENS: readonly PrefixedToken[] = [
  { prefix: "sk-", minTail: 20, chars: "token", rule: "secret.api_token", proseSensitive: true },
  { prefix: "ghp_", minTail: 30, chars: "token", rule: "secret.api_token" },
  { prefix: "gho_", minTail: 30, chars: "token", rule: "secret.api_token" },
  { prefix: "ghu_", minTail: 30, chars: "token", rule: "secret.api_token" },
  { prefix: "ghs_", minTail: 30, chars: "token", rule: "secret.api_token" },
  { prefix: "ghr_", minTail: 30, chars: "token", rule: "secret.api_token" },
  { prefix: "github_pat_", minTail: 22, chars: "token", rule: "secret.api_token" },
  { prefix: "sk_live_", minTail: 16, chars: "alnum", rule: "secret.stripe_key" },
  { prefix: "pk_live_", minTail: 16, chars: "alnum", rule: "secret.stripe_key" },
  { prefix: "xoxb-", minTail: 10, chars: "slack", rule: "secret.slack_token" },
  { prefix: "xoxp-", minTail: 10, chars: "slack", rule: "secret.slack_token" },
  { prefix: "AIza", minTail: 35, chars: "token", rule: "secret.google_api_key" },
  { prefix: "npm_", minTail: 36, chars: "alnum", rule: "secret.npm_token" },
  { prefix: "glpat-", minTail: 20, chars: "token", rule: "secret.gitlab_token" },
];

const AWS_PREFIXES = ["AKIA", "ASIA", "AGPA", "AIDA", "AROA", "ANPA", "ANVA", "AIPA", "ABIA", "ACCA"];
const AWS_TAIL = 16;
// case-insensitive; the header may be split by newlines/whitespace; bounded label
const PRIVATE_KEY = /-----\s*BEGIN[A-Za-z0-9\s]{0,60}?PRIVATE\s+KEY/i;
const JWT_WORD = /[A-Za-z0-9_.-]+/g;
// The private member of a JSON Web Key: 32 bytes or more in base64url, in a text that also names a key type.
const JWK_KEY_TYPE = /["']kty["']\s{0,20}:/;
const JWK_PRIVATE_MEMBER = /["']d["']\s{0,20}:\s{0,20}["'][A-Za-z0-9_-]{40}/;

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAlnum(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isUpperAlnum(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 90);
}

function inClass(code: number, chars: CharClass): boolean {
  if (chars === "alnum") return isAlnum(code);
  if (chars === "slack") return isAlnum(code) || code === 45;
  return isAlnum(code) || code === 95 || code === 45; // token
}

function hasAwsAccessKey(text: string): boolean {
  // Matched anywhere (no boundary): a prefix letter or a longer run must not hide a key id.
  for (const prefix of AWS_PREFIXES) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(prefix, from);
      if (at < 0) break;
      from = at + 1;
      const end = at + prefix.length + AWS_TAIL;
      if (end > text.length) continue;
      let ok = true;
      for (let i = at + prefix.length; i < end; i += 1) {
        if (!isUpperAlnum(text.charCodeAt(i))) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

/**
 * An embedded `sk-` is skipped only for an English-looking hyphenated phrase:
 * the WHOLE run up to the next non-token character is at most 60 characters
 * and every segment is letters with at most a short trailing digit group (or a
 * short number), never a hex-ish run of 8 or more, never random mixed case.
 * uuid, hex and base36 gateway keys fail (digits inside segments, hex runs).
 */
function isWordLikeRun(text: string, start: number): boolean {
  let end = start;
  while (end < text.length && end - start <= 60 && isTokenChar(text.charCodeAt(end))) end += 1;
  if (end - start > 60) return false;
  const tail = text.slice(start, end);
  for (const segment of tail.split(/[-_]/)) {
    if (segment.length === 0) continue;
    if (/^[0-9]{1,4}$/.test(segment)) continue;
    if (!/^[A-Za-z]+[0-9]{0,4}$/.test(segment)) return false;
    if (segment.length >= 8 && /^[0-9a-fA-F]+$/.test(segment)) return false;
    if (/[A-Z]/.test(segment) && /[a-z]/.test(segment) && !/^[A-Z][a-z]+[0-9]{0,4}$/.test(segment)) return false;
  }
  return true;
}

function isTokenChar(code: number): boolean {
  return isAlnum(code) || code === 95 || code === 45;
}

/** The rule of the first prefixed token found, or null. */
function findPrefixedToken(text: string): KbContentRuleName | null {
  for (const { prefix, minTail, chars, rule, proseSensitive } of PREFIXED_TOKENS) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(prefix, from);
      if (at < 0) break;
      from = at + 1;
      const start = at + prefix.length;
      const limit = Math.min(text.length, start + minTail);
      let count = 0;
      let hasSeparator = false;
      let hasUpper = false;
      let hasLower = false;
      let allSame = true;
      const first = text.charCodeAt(start);
      while (start + count < limit && inClass(text.charCodeAt(start + count), chars)) {
        const c = text.charCodeAt(start + count);
        if (c >= 65 && c <= 90) hasUpper = true;
        if (c >= 97 && c <= 122) hasLower = true;
        if (c === 45 || c === 95) hasSeparator = true;
        if (c !== first) allSame = false;
        count += 1;
      }
      if (count < minTail) continue;
      // documentation placeholder: one repeated character (sk-xxxxxxxx...)
      if (allSame) continue;
      // Embedded in a word ("flask-sqlalchemy-1234-extension" ends in "sk-"):
      // only a tail with mixed case or without separators looks like a token.
      const embedded = at > 0 && isAlnum(text.charCodeAt(at - 1));
      if (proseSensitive && embedded && hasSeparator && isWordLikeRun(text, start)) continue;
      return rule;
    }
  }
  return null;
}

function hasJwt(text: string): boolean {
  JWT_WORD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JWT_WORD.exec(text)) !== null) {
    const word = match[0];
    if (word.indexOf("eyJ") < 0) continue;
    const parts = word.split(".");
    for (let i = 0; i + 2 < parts.length; i += 1) {
      if (parts[i].startsWith("eyJ") && parts[i].length >= 10 && parts[i + 1].startsWith("eyJ") && parts[i + 1].length >= 10) {
        return true;
      }
    }
  }
  return false;
}

function isUrlTerminator(code: number): boolean {
  // whitespace, ) > ] " ' < `
  return code <= 32 || code === 41 || code === 62 || code === 93 || code === 34 || code === 39 || code === 60 || code === 96;
}

/** A half-open span `[start, end)` of the text: `text.slice(start, end)`. */
export interface KbTextSpan {
  start: number;
  end: number;
}

/** RFC 3986 scheme characters (letters, digits, `+`, `-`, `.`): how far a span reaches back. */
function isSchemeChar(code: number): boolean {
  return isAlnum(code) || code === 43 || code === 45 || code === 46;
}

/** `"`, `'`, a backtick and `<`: they end a URL, except in the D-05 window (see closesUrl). */
function isDelimiter(code: number): boolean {
  return code === 34 || code === 39 || code === 96 || code === 60;
}

/**
 * `?`, `#` and the delimiters: what only a password in the D-05 window may hold (as amended). Raw
 * whitespace always ends the URL (isUrlTerminator; RFC 3986 percent-encodes it: `%20`).
 */
function isWindowChar(code: number): boolean {
  return code === 63 || code === 35 || isDelimiter(code);
}

/**
 * Whether the "://" after `before` opens a scheme: any RFC 3986 scheme character, but while a password
 * is pending only a letter, `+` or `.` restarts the match, as before AC-12, so `pass1://` and
 * `pass-://` stay inside the password.
 */
function opensScheme(before: number, passwordPending: boolean): boolean {
  if (!passwordPending) return isSchemeChar(before);
  return (before >= 65 && before <= 90) || (before >= 97 && before <= 122) || before === 43 || before === 46;
}

/** D-05: the longest password (colon to `@`, both excluded) that may hold a window character. */
const PASSWORD_WINDOW = 256;

/** A letter or digit of any script, judged on one code point. */
const HOST_LETTER = /^[\p{L}\p{N}]$/u;

function isLetterOrDigit(text: string, at: number): boolean {
  const code = text.codePointAt(at);
  if (code === undefined) return false;
  return code < 0x80 ? isAlnum(code) : HOST_LETTER.test(String.fromCodePoint(code));
}

/** Whether the code point that ends just before `end` is a letter or digit of any script. */
function endsWithLetterOrDigit(text: string, end: number): boolean {
  const low = text.charCodeAt(end - 1);
  return isLetterOrDigit(text, low >= 0xdc00 && low <= 0xdfff ? end - 2 : end - 1);
}

/** A quote, punctuation of a list or an object, then the quote that opens the next string: `","`, `":"`, `"},{"`. */
const BETWEEN_STRINGS = /["'`][\\,;:=|(){}[\]]{1,8}["'`]/y;

/**
 * Whether the delimiter at `at`, inside a password, closes the text around the URL instead: a quote
 * between two strings, the quote written right before the scheme (`opener`) unless a letter, a digit or
 * `@` follows it, that same quote right after the colon (`"https://host:"`), a quote right after the
 * colon around a shell variable (`user:"$PASS"@host`), or the start of an HTML comment. Bounded work.
 */
function closesUrl(text: string, at: number, opener: number, startsPassword: boolean): boolean {
  const code = text.charCodeAt(at);
  if (code === 60) return text.startsWith("<!--", at);
  if (startsPassword && text.charCodeAt(at + 1) === 36) return true;
  BETWEEN_STRINGS.lastIndex = at;
  if (BETWEEN_STRINGS.test(text)) return true;
  return code === opener && (startsPassword || (text.charCodeAt(at + 1) !== 64 && !isLetterOrDigit(text, at + 1)));
}

const ADDRESS_HOST = /[A-Za-z0-9_.-]{1,253}/y;

/**
 * Whether the `@` at `at` belongs to an address enclosed on its own after a URL (`<me@host.example>`,
 * `"me@host.example"`): the delimiter at `delimiterAt`, the last one before the `@`, does not open the
 * URL itself, its counterpart comes right after the host, and a quote does not follow a letter or a
 * digit (`p"w` is one password). Bounded work.
 */
function isEnclosedAddress(text: string, at: number, delimiterAt: number, opener: number): boolean {
  if (delimiterAt < 0) return false;
  const delimiter = text.charCodeAt(delimiterAt);
  if (delimiter === opener || (delimiter !== 60 && endsWithLetterOrDigit(text, delimiterAt))) return false;
  ADDRESS_HOST.lastIndex = at + 1;
  return ADDRESS_HOST.test(text) && text.charCodeAt(ADDRESS_HOST.lastIndex) === (delimiter === 60 ? 62 : delimiter);
}

/**
 * D-05: what may follow the `@` that ends such a password: a letter or digit of any script (an IDN
 * written in Unicode), the `[` of an IP literal or the `%` of a percent-encoded name. Symbols
 * and spaces are no host: the redaction placeholder (U+2588) after an `@` never completes a password.
 */
function isHostStart(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  return code === 91 || code === 37 || isLetterOrDigit(text, at);
}

/**
 * `scheme://user:password@`: any RFC 3986 scheme (a scheme character right before "://"; see
 * opensScheme while a password is pending), user may be empty, the password may contain `/`.
 * ALY-54.13 (AC-12, D-05 as amended): after a userinfo colon that is not a port, the password may also
 * hold `?`, `#` and the delimiters `"`, `'`, backtick and `<` (the D-05 window). Whether it may is decided by its first character: a digit or `/`
 * reads as a port (`localhost:8080?user=a@b`, `host:/api?e=a@b`) and opens no window, a window
 * character may start it. A later `/` (a path: `HOST:PORT/api?e=a@b`) closes the window. Outside the window
 * they end the authority or the URL, as before AC-12, and so does a delimiter that closes the text around
 * the URL (closesUrl); an address enclosed on its own ends no password (isEnclosedAddress). A password in the window is at most PASSWORD_WINDOW
 * characters and ends at an `@` followed by a host character (isHostStart). A password without them
 * keeps the AC-10 rule: any `@` ends it, no window. Raw whitespace ends the URL everywhere
 * (isUrlTerminator): it is not valid in a URL. One pass, constant state, so linear however many "://"
 * the text holds. Stops after `limit` spans; each span runs from the first scheme character to the end
 * of the URL (the next terminator or the end of the text), and scanning resumes there. A nested scheme
 * restarts the match but not the span: it starts at the scheme of the outermost URL still open, so a
 * redaction also removes the outer userinfo.
 */
function scanCredentialedUrls(text: string, limit: number): KbTextSpan[] {
  const spans: KbTextSpan[] = [];
  let afterScheme = -1; // index just after the latest "://" of the current URL, -1 outside one
  let chainStart = -1; // first scheme character of the outermost URL still open (a nested scheme keeps it)
  let colon = -1;
  let digitsOnly = false; // everything after the colon so far is a digit (a port, or nothing yet)
  let windowOk = false; // the D-05 characters may come (decided by the first password character, closed by "/")
  let windowed = false; // the password holds one of them (D-05 window and host rules)
  let opener = -1; // the character right before the latest scheme (NaN at the start of the text)
  let delimiterAt = -1; // index of the last delimiter the password holds
  let floor = 0; // end of the previous span: a span never reaches back into it
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 58 && text.charCodeAt(i + 1) === 47 && text.charCodeAt(i + 2) === 47 && opensScheme(text.charCodeAt(i - 1), afterScheme >= 0 && colon >= 0 && delimiterAt < 0)) {
      // the runs walked back over are disjoint (each ends at its own "://"): linear in total
      let schemeStart = i;
      while (schemeStart > floor && isSchemeChar(text.charCodeAt(schemeStart - 1))) schemeStart -= 1;
      opener = text.charCodeAt(schemeStart - 1);
      if (afterScheme < 0) chainStart = schemeStart;
      afterScheme = i + 3;
      colon = -1;
      digitsOnly = false;
      windowOk = false;
      windowed = false;
      delimiterAt = -1;
      i += 2;
      continue;
    }
    if (afterScheme < 0) continue;
    if (colon >= 0) {
      if (i === colon + 1) windowOk = !isDigit(c) && c !== 47;
      else if (c === 47) windowOk = false;
      if (windowOk && isWindowChar(c) && i - colon <= PASSWORD_WINDOW && !(isDelimiter(c) && closesUrl(text, i, opener, i === colon + 1))) {
        windowed = true;
        if (isDelimiter(c)) delimiterAt = i;
        digitsOnly = false;
        continue;
      }
    }
    if (isUrlTerminator(c)) {
      afterScheme = -1;
      continue;
    }
    if (c === 47) {
      if (colon < 0) afterScheme = -1; // a path began: no userinfo
      // `host:8443/@me`: the digits are a port and the authority ended at "/"
      else if (digitsOnly && i > colon + 1) afterScheme = -1;
    } else if (c === 63 || c === 35) afterScheme = -1;
    else if (c === 58 && colon < 0) {
      colon = i;
      digitsOnly = true;
    } else if (c === 64) {
      const passwordEnds = !windowed || (i - colon - 1 <= PASSWORD_WINDOW && isHostStart(text, i + 1) && !isEnclosedAddress(text, i, delimiterAt, opener));
      if (colon >= 0 && i > colon + 1 && passwordEnds) {
        let end = i + 1;
        while (end < text.length && !isUrlTerminator(text.charCodeAt(end))) end += 1;
        spans.push({ start: chainStart, end });
        if (spans.length >= limit) return spans;
        floor = end;
        i = end - 1; // the terminator at `end` (if any) resets the state on the next step
      }
      afterScheme = -1;
    } else if (colon >= 0 && !isDigit(c)) digitsOnly = false;
  }
  return spans;
}

/**
 * The guard's credentialed-URL rule on the raw text only. `scanSecrets` also applies it to the
 * joiner-stripped text and to both as rendered (Markdown escapes and character references decoded); the
 * locators below cover the four passes: raw, joiners (`locateCredentialedUrlsIgnoringJoiners`) and
 * rendered (`locateCredentialedUrlsAsRendered`).
 */
export function hasCredentialedUrl(text: string): boolean {
  return scanCredentialedUrls(text, 1).length > 0;
}

/**
 * ALY-62 (D-23): every credentialed URL the rule accepts, as ascending, non-overlapping, half-open
 * spans from the first scheme character to the end of the URL. Same state machine as
 * `hasCredentialedUrl`, so `locateCredentialedUrls(t).length > 0 === hasCredentialedUrl(t)`.
 * Raw text only: see `locateCredentialedUrlsIgnoringJoiners` for the joiner pass.
 */
export function locateCredentialedUrls(text: string): KbTextSpan[] {
  return scanCredentialedUrls(text, Number.POSITIVE_INFINITY);
}

/**
 * The credentialed URLs that only exist once ZWJ/ZWNJ are removed (the second pass of
 * `scanSecrets`): located on the stripped text and mapped back to spans of the ORIGINAL text (a span
 * covers the joiners inside it). Spans inside a raw span are left out, so redacting the raw spans and
 * these leaves nothing the raw and joiner passes would still find. The rendered passes are
 * `locateCredentialedUrlsAsRendered`.
 */
export function locateCredentialedUrlsIgnoringJoiners(text: string): KbTextSpan[] {
  if (!JOINERS.test(text)) return [];
  return notCovered(locateIn(withoutJoiners(text)), locateCredentialedUrls(text));
}

/**
 * A text derived from a raw text (joiners removed, rendered) with, per code unit k, the half-open raw
 * range `[from[k], to[k])` it comes from: one raw character, or the whole escape or character reference
 * it decodes from (both code units of a two-unit decode share it).
 */
interface DerivedText {
  readonly text: string;
  readonly from: Int32Array;
  readonly to: Int32Array;
}

function identityText(text: string): DerivedText {
  const from = new Int32Array(text.length);
  const to = new Int32Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    from[i] = i;
    to[i] = i + 1;
  }
  return { text, from, to };
}

/** The text without ZWJ/ZWNJ, as the second pass of `scanSecrets` sees it. */
function withoutJoiners(text: string): DerivedText {
  const stripped = text.replace(JOINERS_ALL, "");
  const from = new Int32Array(stripped.length);
  const to = new Int32Array(stripped.length);
  let size = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 0x200c || c === 0x200d) continue;
    from[size] = i;
    to[size] = i + 1;
    size += 1;
  }
  return { text: stripped, from, to };
}

/** The credentialed URLs of a derived text, as spans of the raw text it comes from (ascending, non-overlapping). */
function locateIn(derived: DerivedText): KbTextSpan[] {
  return locateCredentialedUrls(derived.text).map((span) => ({ start: derived.from[span.start], end: derived.to[span.end - 1] }));
}

/** The spans of `candidates` not inside one span of `reported`, both ascending and non-overlapping: one merge pass. */
function notCovered(candidates: readonly KbTextSpan[], reported: readonly KbTextSpan[]): KbTextSpan[] {
  const out: KbTextSpan[] = [];
  let r = 0;
  for (const span of candidates) {
    while (r + 1 < reported.length && reported[r + 1].start <= span.start) r += 1;
    const cover = reported[r];
    if (cover === undefined || cover.start > span.start || cover.end < span.end) out.push(span);
  }
  return out;
}

/** The union of two ascending, non-overlapping span lists: ascending, overlapping spans joined into one. */
function unionOfSpans(a: readonly KbTextSpan[], b: readonly KbTextSpan[]): KbTextSpan[] {
  const out: KbTextSpan[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const next = j >= b.length || (i < a.length && a[i].start <= b[j].start) ? a[i++] : b[j++];
    const previous = out[out.length - 1];
    if (previous !== undefined && next.start < previous.end) previous.end = Math.max(previous.end, next.end);
    else out.push({ start: next.start, end: next.end });
  }
  return out;
}

function base64Value(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return -1;
}

/**
 * True when the base64 text starting at `at` decodes to the head of a DER
 * private key: SEQUENCE, a length, then INTEGER 0 or 1 (PKCS#1 `30 82 xx xx
 * 02 01 00`, PKCS#8 `30 82 .. 02 01 00 30`, Ed25519 `30 2e 02 01 00`, SEC1 EC
 * `30 77 02 01 01`). Certificates, public keys and CSRs open with SEQUENCE
 * SEQUENCE (or SEQUENCE INTEGER-with-long-length) and do not match.
 */
function isDerPrivateKeyHead(buf: Uint8Array, at: number): boolean {
  const bytes: number[] = [];
  for (let k = 0; k < 12; k += 4) {
    const v0 = base64Value(buf[at + k]);
    const v1 = base64Value(buf[at + k + 1]);
    const v2 = base64Value(buf[at + k + 2]);
    const v3 = base64Value(buf[at + k + 3]);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return false;
    bytes.push((v0 << 2) | (v1 >> 4), ((v1 & 15) << 4) | (v2 >> 2), ((v2 & 3) << 6) | v3);
  }
  if (bytes[0] !== 0x30) return false;
  let index = 2;
  if (bytes[1] === 0x82) index = 4;
  else if (bytes[1] === 0x81) index = 3;
  else if (bytes[1] >= 0x80) return false;
  return bytes[index] === 0x02 && bytes[index + 1] === 0x01 && (bytes[index + 2] === 0 || bytes[index + 2] === 1);
}

// Shortest private key body: Ed25519 PKCS#8 is 48 bytes = 64 base64 characters.
const PEM_MIN_RUN = 60;

/**
 * A PEM private key body without its header, whatever the layout. The text is
 * reduced to its base64 characters while skipping whitespace, line markers
 * (`>` `-` `*` `|`), quotes, backticks and the escape `\n`; any other
 * character ends a segment. A segment holding `M` followed by 59 more base64
 * characters whose first bytes are a DER private key head is a key. One pass.
 */
function hasPrivateKeyBody(text: string): boolean {
  const length = text.length;
  const buf = new Uint8Array(length);
  let size = 0;
  const flush = (): boolean => {
    if (size >= PEM_MIN_RUN) {
      const lastStart = size - PEM_MIN_RUN;
      for (let i = 0; i <= lastStart; i += 1) {
        if (buf[i] === 77 && isDerPrivateKeyHead(buf, i)) return true;
      }
    }
    size = 0;
    return false;
  };
  for (let i = 0; i < length; i += 1) {
    const c = text.charCodeAt(i);
    if (base64Value(c) >= 0 || c === 61) {
      buf[size] = c;
      size += 1;
    } else if (c === 92) {
      const next = text.charCodeAt(i + 1);
      if (next === 110 || next === 114 || next === 116) i += 1; // \n \r \t escapes
      else if (flush()) return true;
    } else if (c <= 32 || c === 62 || c === 45 || c === 42 || c === 124 || c === 96 || c === 34 || c === 39) {
      // layout: whitespace, quote/list/table markers, quotes, code ticks
    } else if (flush()) return true;
  }
  return flush();
}

function scanPlain(text: string): KbContentViolation | null {
  if (PRIVATE_KEY.test(text)) return { rule: "secret.private_key" };
  if (JWK_KEY_TYPE.test(text) && JWK_PRIVATE_MEMBER.test(text)) return { rule: "secret.private_key" };
  if (hasAwsAccessKey(text)) return { rule: "secret.aws_access_key" };
  const token = findPrefixedToken(text);
  if (token) return { rule: token };
  if (hasJwt(text)) return { rule: "secret.jwt" };
  if (hasCredentialedUrl(text)) return { rule: "secret.credentialed_url" };
  if (hasPrivateKeyBody(text)) return { rule: "secret.pem_body" };
  return null;
}

/** ZWJ/ZWNJ are legal in content, so they must not be usable to split a secret. */
const JOINERS = /[‌‍]/;
const JOINERS_ALL = /[‌‍]/g;

/**
 * What a renderer decodes, in ONE left-to-right pass of non-overlapping matches, each at most 34
 * characters long (linear):
 *  1. a CommonMark backslash escape, the escape set of marked 15 (`escape` in marked.cjs): a backslash
 *     before ASCII punctuation is dropped and the character kept (`\_` renders `_`, `\\` renders `\`);
 *     before anything else it stays. An escaped `\&` keeps the reference after it literal, as rendered;
 *  2. an HTML character reference: decimal `&#1;`-`&#9999999;` and hex `&#x1;`-`&#x10FFFF;` of a
 *     valid code point, or a name of NAMED_REFERENCES. Invalid code points and other names stay as written.
 */
const RENDERED = /\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])|&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g;

/**
 * HTML named character references that decode to the characters a token, key or URL is made of
 * (punctuation, layout, spaces, the `fj` ligature), plus the dashes. Each decodes to what it renders:
 * `&hyphen;` and `&dash;` are U+2010 and `&minus;` is U+2212, judged like those characters written
 * literally; the invisible formatting names (soft hyphen, zero-width, joiners, directional marks,
 * invisible operators) render nothing and decode to "" like their numeric references (DECODES_EMPTY).
 */
const NAMED_REFERENCES: ReadonlyMap<string, string> = new Map([
  ["lowbar", "_"], ["UnderBar", "_"], ["hyphen", "\u2010"], ["dash", "\u2010"], ["minus", "\u2212"],
  ["period", "."], ["colon", ":"], ["sol", "/"], ["bsol", "\\"], ["commat", "@"], ["plus", "+"], ["equals", "="],
  ["amp", "&"], ["AMP", "&"], ["lt", "<"], ["LT", "<"], ["gt", ">"], ["GT", ">"], ["quot", '"'], ["QUOT", '"'],
  ["apos", "'"], ["num", "#"], ["percnt", "%"], ["excl", "!"], ["quest", "?"], ["dollar", "$"], ["comma", ","],
  ["semi", ";"], ["ast", "*"], ["midast", "*"], ["lpar", "("], ["rpar", ")"], ["lsqb", "["], ["lbrack", "["],
  ["rsqb", "]"], ["rbrack", "]"], ["lcub", "{"], ["lbrace", "{"], ["rcub", "}"], ["rbrace", "}"], ["verbar", "|"],
  ["vert", "|"], ["VerticalLine", "|"], ["Hat", "^"], ["grave", "`"], ["DiacriticalGrave", "`"],
  ["nbsp", "\u00a0"], ["NonBreakingSpace", "\u00a0"], ["Tab", "\t"], ["NewLine", "\n"], ["fjlig", "fj"],
  ["ensp", "\u2002"], ["emsp", "\u2003"], ["emsp13", "\u2004"], ["emsp14", "\u2005"], ["numsp", "\u2007"],
  ["puncsp", "\u2008"], ["thinsp", "\u2009"], ["ThinSpace", "\u2009"], ["hairsp", "\u200a"],
  ["VeryThinSpace", "\u200a"], ["MediumSpace", "\u205f"], ["ThickSpace", "\u205f\u200a"],
  ["shy", ""], ["zwj", ""], ["zwnj", ""], ["ZeroWidthSpace", ""], ["NegativeVeryThinSpace", ""],
  ["NegativeThinSpace", ""], ["NegativeMediumSpace", ""], ["NegativeThickSpace", ""], ["NoBreak", ""],
  ["lrm", ""], ["rlm", ""], ["af", ""], ["ApplyFunction", ""], ["it", ""], ["InvisibleTimes", ""],
  ["ic", ""], ["InvisibleComma", ""],
]);

/**
 * Code points the content guard rejects when written (content-rules.ts: invisible formatting,
 * zero-width, joiners, variation selectors VS1-VS16 and the supplement, tag characters) decode to NOTHING here, so a
 * reference to one cannot split a secret; bidi controls the same.
 */
const DECODES_EMPTY: ReadonlyArray<readonly [number, number]> = [
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];

function codePointText(codePoint: number, written: string): string {
  if (codePoint <= 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return written;
  for (const [from, to] of DECODES_EMPTY) {
    if (codePoint >= from && codePoint <= to) return "";
  }
  return String.fromCodePoint(codePoint);
}

/** What one RENDERED match decodes to; the match itself when it does not decode (kept as written). */
function decodeMatch(match: RegExpExecArray): string {
  if (match[1] !== undefined) return match[1];
  if (match[2] !== undefined) return codePointText(Number.parseInt(match[2], 10), match[0]);
  if (match[3] !== undefined) return codePointText(Number.parseInt(match[3], 16), match[0]);
  return NAMED_REFERENCES.get(match[4]) ?? match[0];
}

/** Code units per `String.fromCharCode` call when the rendered text is built. */
const RENDER_CHUNK = 8192;

/** `String.fromCharCode` over typed code units (apply takes any array-like; its typed signature asks for number[]). */
function fromCodeUnits(units: Uint16Array): string {
  return String.fromCharCode.apply(null, units as unknown as number[]);
}

/**
 * The text as a renderer shows it (RENDERED decoded), for the secret scans only: never stored, never
 * fed to the structure or character rules. Returns `text` itself when nothing decodes, else a shorter
 * string: every decode shortens (an escape, `&#N;`, `&#xN;` or `&name;` of 2+ characters becomes at
 * most 2 code units, or none), so the code units fit one Uint16Array of the input's length. One exec
 * loop whose match arrays die young; the output is built from 8,192-unit chunks joined once, with no
 * per-match string kept alive, because the validation worker has a small young generation. Same output as
 * `text.replace(RENDERED, decode)`, lone surrogates included.
 */
export function renderedText(text: string): string {
  if (text.indexOf("\\") < 0 && text.indexOf("&") < 0) return text;
  let out: Uint16Array | null = null; // allocated at the first decode
  let size = 0;
  let last = 0;
  RENDERED.lastIndex = 0;
  for (let match = RENDERED.exec(text); match !== null; match = RENDERED.exec(text)) {
    const decoded = decodeMatch(match);
    if (decoded === match[0]) continue; // kept as written: copied with the next slice
    if (out === null) out = new Uint16Array(text.length);
    for (let i = last; i < match.index; i += 1) {
      out[size] = text.charCodeAt(i);
      size += 1;
    }
    for (let i = 0; i < decoded.length; i += 1) {
      out[size] = decoded.charCodeAt(i);
      size += 1;
    }
    last = RENDERED.lastIndex;
  }
  if (out === null) return text;
  for (let i = last; i < text.length; i += 1) {
    out[size] = text.charCodeAt(i);
    size += 1;
  }
  const chunks: string[] = [];
  for (let at = 0; at < size; at += RENDER_CHUNK) chunks.push(fromCodeUnits(out.subarray(at, Math.min(size, at + RENDER_CHUNK))));
  return chunks.join("");
}

/**
 * `source` as rendered: the text of `renderedText`, each code unit mapped to the raw range of the
 * escape or reference it decodes from (same RENDERED matches and decodeMatch, one more linear pass).
 * Null when nothing decodes.
 */
function renderedDerived(source: DerivedText): DerivedText | null {
  const input = source.text;
  const text = renderedText(input);
  if (text.length === input.length) return null;
  const from = new Int32Array(text.length);
  const to = new Int32Array(text.length);
  let size = 0;
  let last = 0;
  RENDERED.lastIndex = 0;
  for (let match = RENDERED.exec(input); match !== null; match = RENDERED.exec(input)) {
    const decoded = decodeMatch(match);
    if (decoded === match[0]) continue; // kept as written, like renderedText: copied with the next slice
    for (let i = last; i < match.index; i += 1) {
      from[size] = source.from[i];
      to[size] = source.to[i];
      size += 1;
    }
    for (let k = 0; k < decoded.length; k += 1) {
      from[size] = source.from[match.index];
      to[size] = source.to[RENDERED.lastIndex - 1];
      size += 1;
    }
    last = RENDERED.lastIndex;
  }
  for (let i = last; i < input.length; i += 1) {
    from[size] = source.from[i];
    to[size] = source.to[i];
    size += 1;
  }
  if (size !== text.length) throw new Error("rendered offsets out of step with renderedText");
  return { text, from, to };
}

/**
 * ALY-54.13 (the ALY-54.6 hand-off): the credentialed URLs that only exist as rendered, the third and
 * fourth passes of `scanSecrets` (Markdown escapes and character references decoded, on the text and on
 * the joiner-stripped text). Located on the rendered text and mapped back to EXACT spans of the original
 * text, escapes and references included (`https\://u:pw\#x@h.example` is one span over all of it).
 * Spans inside a raw or joiner span are left out; the rest is ascending and non-overlapping (spans of
 * the two rendered passes that overlap are joined). Redacting the raw, joiner and rendered spans
 * removes every credentialed URL the four passes see. Linear: at most two renders and four scans.
 */
export function locateCredentialedUrlsAsRendered(text: string): KbTextSpan[] {
  if (text.indexOf("\\") < 0 && text.indexOf("&") < 0) return [];
  const reported = [locateCredentialedUrls(text), locateCredentialedUrlsIgnoringJoiners(text)];
  const sources = JOINERS.test(text) ? [identityText(text), withoutJoiners(text)] : [identityText(text)];
  let out: KbTextSpan[] = [];
  for (const source of sources) {
    const rendered = renderedDerived(source);
    if (rendered === null) continue;
    let found = locateIn(rendered);
    for (const spans of [...reported, out]) found = notCovered(found, spans);
    out = unionOfSpans(out, found);
  }
  return out;
}

/**
 * ALY-54 BR-05: scans the text as it renders (escapes and character references decoded). Context-free on purpose (also inside code, where Markdown
 * keeps both as written): it fails closed. Null when nothing decodes (no `\` or `&`: no extra pass).
 */
function scanRendered(text: string): KbContentViolation | null {
  const rendered = renderedText(text);
  return rendered.length === text.length ? null : scanPlain(rendered);
}

/**
 * Deny scan for secrets. Applies to the whole text, code fences included, again
 * to the text with joiner characters removed, and to both as rendered (Markdown
 * escapes and HTML character references decoded): at most four linear passes.
 * Returns the first matching rule name or null; never the matched value.
 * Non-string input fails closed with `content.invalid_input`.
 */
export function scanSecrets(text: string): KbContentViolation | null {
  if (typeof text !== "string") return { rule: "content.invalid_input" };
  const found = scanPlain(text);
  if (found) return found;
  const stripped = JOINERS.test(text) ? text.replace(JOINERS_ALL, "") : null;
  if (stripped === null) return scanRendered(text);
  return scanPlain(stripped) ?? scanRendered(text) ?? scanRendered(stripped);
}
