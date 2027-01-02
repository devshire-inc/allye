/**
 * ALY-62.2 (AC-10, D-23, D-24): the credentialed-URL locator shares the state machine of the guard's
 * rule. Every case of the shared fixture table (also read by the SQL predicate test of ALY-62.4) gets
 * the same verdict from the guard (`scanSecrets`), the rule (`hasCredentialedUrl`, raw text) and the
 * locator. Fixture values are synthetic.
 *
 * Joiner decision (D-23 "joiner behavior"): `locateCredentialedUrls` works on the RAW text, so it
 * agrees exactly with `hasCredentialedUrl`. A credentialed URL that only appears once ZWJ/ZWNJ are
 * removed (the second pass of `scanSecrets`) is located by `locateCredentialedUrlsIgnoringJoiners`,
 * which locates on the stripped text and maps each span back to the original indices (the span then
 * covers the joiners inside it). The redaction script redacts the union of both, so it never leaves a
 * credential that `scanSecrets` would still find.
 *
 * ALY-54.13 (AC-12, D-05 as amended): any RFC 3986 scheme opens the rule (while a password is pending,
 * only a letter, + or . before :// restarts it), and after a colon that is not a port the password may
 * hold `?`, `#`, quotes, a backtick and `<` (the window): a password starting with a digit or `/` reads as a port and never does,
 * a later `/` (a path) closes the window, at most 256 characters, ending at `@` and a letter or digit of
 * any script, `[` or `%`. A quote that closes the text around the URL ends it, and so does raw
 * whitespace (RFC 3986 percent-encodes it); `%20` and `%22` are ordinary password characters. The known limits are pinned below
 * ("known D-05 limits"). The rendered passes of `scanSecrets` (Markdown escapes, character references;
 * the ALY-54.6 hand-off) are located by `locateCredentialedUrlsAsRendered`, mapped back to exact raw
 * spans; escaped forms are tested here inline, never in the shared table (P and the raw locator never
 * see them).
 *
 * Fixture fields: `credentialed` is the TS guard verdict (raw or joiner-stripped, as `scanSecrets`).
 * `sqlConservative: true` (absent elsewhere) marks the shapes where the D-23 SQL predicate P is a
 * deliberate superset of the TS guard: TS says false and the locator finds nothing, while the SQL test
 * of ALY-62.4 asserts P = true. `sqlMisses: true` (absent elsewhere) marks the AC-12 shapes (D-05) the
 * guard rejects and the immutable P of 202610141300 does not match: TS says true, P false. On every
 * other case TS, locator and P agree.
 */
import * as fs from "fs";
import * as path from "path";
import { scanSecrets, validateContent } from "../../../../../modules/kb/content-guard/index.js";
import {
  hasCredentialedUrl,
  locateCredentialedUrls,
  locateCredentialedUrlsAsRendered,
  locateCredentialedUrlsIgnoringJoiners,
} from "../../../../../modules/kb/content-guard/secret-rules.js";
import { REDACTION_PLACEHOLDER } from "../../../../../modules/kb/content-guard/redaction-placeholder.js";
import { redactText } from "../../../../../modules/kb/versions/redact.service.js";

interface FixtureCase {
  id: string;
  text: string;
  credentialed: boolean;
  sqlConservative?: boolean;
  sqlMisses?: boolean;
}

const FIXTURE = path.resolve(__dirname, "../../../../fixtures/secrets/credentialed-url-cases.json");
const CASES: FixtureCase[] = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
const JOINERS = /[\u200C\u200D]/g;
/** The D-23 predicate P of the immutable migration, read (never copied) from its single $re$ literal. */
const ARCHIVE_SQL = path.resolve(__dirname, "../../../../../../db/migrations/202610141300_drop_legacy_documentation/00_archive.post.sql");

type Span = { start: number; end: number };

function redactSpans(text: string, spans: Span[]): string {
  // D-24: through redactText, longest needle first so a shorter needle never splits a longer one.
  const needles = [...new Set(spans.map((s) => text.slice(s.start, s.end)))].sort((a, b) => b.length - a.length);
  let out = text;
  for (const needle of needles) {
    const result = redactText(out, needle);
    expect(result.complete).toBe(true);
    out = result.text;
  }
  return out;
}

/** What a redaction removes: the raw, joiner and rendered (escape-aware) spans. */
function allSpans(text: string): Span[] {
  return [...locateCredentialedUrls(text), ...locateCredentialedUrlsIgnoringJoiners(text), ...locateCredentialedUrlsAsRendered(text)];
}

/** Every ASCII punctuation character escaped with a backslash, or written as a decimal character reference. */
const escapeAll = (text: string): string => text.replace(/[!-/:-@[-`{-~]/g, (c) => `\\${c}`);
const referenceAll = (text: string): string => text.replace(/[!-/:-@[-`{-~]/g, (c) => `&#${c.charCodeAt(0)};`);

describe("credentialed-URL locator (AC-10, D-23)", () => {
  it("the fixture table covers every AC-10 bullet, both ways", () => {
    const ids = new Set(CASES.map((c) => c.id));
    for (const id of [
      "port-then-slash-at",
      "port-like-password-with-slash",
      "empty-user",
      "query-terminator-in-password",
      "fragment-terminator-in-password",
      "several-schemes",
      "several-schemes-clean",
      "nested-scheme-in-password",
      "nested-scheme-in-password-clean",
      "plus-scheme",
      "dot-scheme",
      "nbsp-in-password",
      "del-in-password",
      "nel-in-password",
      "zwnj-splits-separator",
      "zwj-splits-separator",
      "zwj-user-only",
    ]) {
      expect(ids.has(id)).toBe(true);
    }
    expect(ids.size).toBe(CASES.length);
    expect(CASES.some((c) => c.credentialed)).toBe(true);
    expect(CASES.some((c) => !c.credentialed)).toBe(true);
  });

  it("the fixture table covers every AC-12 shape (D-05): positives for each, ordinary ? and # URLs, JSON and prose negatives", () => {
    const verdict = new Map(CASES.map((c) => [c.id, c.credentialed]));
    for (const id of [
      "digit-before-separator",
      "hyphen-scheme",
      "percent-encoded-space-in-password",
      "percent-encoded-quote-in-password",
      "query-terminator-in-password",
      "fragment-terminator-in-password",
      "query-and-fragment-in-password",
      "digit-ending-nested-scheme",
      "digit-separator-in-password",
      "hyphen-separator-in-password",
      "query-starts-password",
      "fragment-starts-password",
      "idn-host-after-query-password",
      "percent-host-after-fragment-password",
      "double-quote-in-password",
      "single-quote-in-password",
      "backtick-in-password",
      "less-than-in-password",
      "quote-starts-password",
    ]) {
      expect([id, verdict.get(id)]).toEqual([id, true]);
    }
    for (const id of [
      "query-terminator-before-userinfo",
      "query-email",
      "port-then-query-email",
      "empty-port-then-path-query-email",
      "fragment-terminator-before-userinfo",
      "space-starts-password",
      "space-in-password",
      "passphrase-in-password",
      "placeholder-port-then-npm-scope",
      "template-host-port-then-email",
      "empty-port-fragment-then-mention",
      "json-url-and-email",
      "json-url-with-port-and-email",
      "prose-url-then-email",
      "prose-url-with-port-then-email",
      "port-period-then-email",
      "port-comma-then-email",
      "bold-port-then-email",
      "emphasis-port-then-email",
      "table-port-then-email",
      "port-semicolon-then-email",
      "port-exclamation-then-email",
      "json-escaped-url-with-port-and-email",
      "port-placeholder-path-then-email",
      "json-url-placeholder-port-and-email",
    ]) {
      expect([id, verdict.get(id)]).toEqual([id, false]);
    }
  });

  it.each(CASES.map((c) => [c.id, c] as const))("%s: guard, rule and locator agree", (_id, c) => {
    const guard = scanSecrets(c.text);
    expect(guard === null ? false : guard.rule === "secret.credentialed_url").toBe(c.credentialed);
    if (guard) expect(guard.rule).toBe("secret.credentialed_url");

    // Raw invariant: the locator finds spans exactly when the rule matches.
    const raw = locateCredentialedUrls(c.text);
    expect(raw.length > 0).toBe(hasCredentialedUrl(c.text));
    // Guard-level verdict (raw or joiner-stripped) equals the fixture verdict.
    expect(allSpans(c.text).length > 0).toBe(c.credentialed);
    const stripped = c.text.replace(JOINERS, "");
    expect(hasCredentialedUrl(c.text) || hasCredentialedUrl(stripped)).toBe(c.credentialed);
  });

  it.each(CASES.map((c) => [c.id, c] as const))("%s: spans are ascending, non-overlapping and half-open", (_id, c) => {
    for (const spans of [locateCredentialedUrls(c.text), locateCredentialedUrlsIgnoringJoiners(c.text), locateCredentialedUrlsAsRendered(c.text)]) {
      let previousEnd = 0;
      for (const span of spans) {
        expect(span.start).toBeGreaterThanOrEqual(previousEnd);
        expect(span.end).toBeGreaterThan(span.start);
        expect(span.end).toBeLessThanOrEqual(c.text.length);
        previousEnd = span.end;
      }
    }
  });

  it("sqlConservative cases: the TS guard says false and the locator finds nothing (P is a superset)", () => {
    const conservative = CASES.filter((c) => c.sqlConservative === true);
    expect(conservative.map((c) => c.id).sort()).toEqual(["sql-conservative-nested-empty-userinfo"]);
    for (const c of conservative) {
      expect(c.credentialed).toBe(false);
      expect(hasCredentialedUrl(c.text)).toBe(false);
      expect(scanSecrets(c.text)).toBeNull();
      expect(allSpans(c.text)).toEqual([]);
    }
    for (const c of CASES.filter((x) => x.sqlConservative !== true)) expect(c.sqlConservative ?? false).toBe(false);
  });

  it("sqlMisses cases (AC-12): the TS guard rejects them and the locator finds them, while P does not match", () => {
    const misses = CASES.filter((c) => c.sqlMisses === true);
    expect(misses.map((c) => c.id).sort()).toEqual([
      "backtick-in-password",
      "digit-before-separator",
      "double-quote-in-password",
      "fragment-starts-password",
      "fragment-terminator-in-password",
      "hyphen-scheme",
      "idn-host-after-query-password",
      "less-than-in-password",
      "percent-host-after-fragment-password",
      "query-and-fragment-in-password",
      "query-starts-password",
      "query-terminator-in-password",
      "quote-starts-password",
      "quoted-url-with-quote-in-password",
      "single-quote-in-password",
    ]);
    for (const c of misses) {
      expect(c.credentialed).toBe(true);
      expect(c.sqlConservative ?? false).toBe(false);
      expect(scanSecrets(c.text)).toEqual({ rule: "secret.credentialed_url" });
      expect(allSpans(c.text).length).toBeGreaterThan(0);
    }
    for (const c of CASES.filter((x) => x.sqlMisses !== true)) expect(c.sqlMisses ?? false).toBe(false);
  });

  it("the markers match P read from the migration (a local JS mirror of the CI-only SQL check of ALY-62.4)", () => {
    const literals = [...fs.readFileSync(ARCHIVE_SQL, "utf8").matchAll(/\$re\$([\s\S]*?)\$re\$/g)];
    expect(literals).toHaveLength(1);
    const p = new RegExp(literals[0][1]);
    const mismatches: string[] = [];
    for (const c of CASES) {
      const hit = p.test(c.text) || p.test(c.text.replace(JOINERS, ""));
      const expected = c.sqlConservative ? true : c.sqlMisses ? false : c.credentialed;
      if (hit !== expected) mismatches.push(`${c.id}: P=${hit}, expected ${expected}`);
    }
    expect(mismatches).toEqual([]);
  });

  describe("a password holding ?, # or a delimiter (AC-12, D-05 bounds, as amended)", () => {
    const url = (password: string) => `https://user:${password}@db.example`;
    /** A password of `length` characters whose second character is `char`. */
    const holding = (char: string, length: number) => `p${char}${"x".repeat(length - 2)}`;

    it.each(["?", "#", '"', "'", "`", "<"])("%j: detected up to a 256-character password, not beyond (the fixed window)", (char) => {
      expect(holding(char, 256)).toHaveLength(256);
      expect(hasCredentialedUrl(url(holding(char, 256)))).toBe(true);
      expect(hasCredentialedUrl(url(holding(char, 257)))).toBe(false);
      // the character itself past the window ends the URL, as before AC-12
      expect(hasCredentialedUrl(url(`${"x".repeat(256)}${char}y`))).toBe(false);
      expect(locateCredentialedUrls(url(holding(char, 257)))).toEqual([]);
    });

    it.each([" ", "\t", "\n"])("a raw %j is not valid in a URL (RFC 3986 percent-encodes it): it ends the URL, window or not", (char) => {
      for (const text of [url(holding(char, 10)), url(`p?w${char}x`), url(`p#w${char}x`)]) {
        expect(hasCredentialedUrl(text)).toBe(false);
        expect(scanSecrets(text)).toBeNull();
        expect(allSpans(text)).toEqual([]);
      }
    });

    it.each(['"', "'", "`", "<"])("%j in a password: the span covers the whole URL, also quoted, and redaction leaves nothing", (char) => {
      const credentialed = `postgres://admin:S3nha${char}Forte9@db.example.com/app`;
      for (const [before, after] of [["see ", " now"], ['"', '"'], ["'", "'"], ["`", "`"], ["<", ">"], ["[db](", ")"]]) {
        const text = `${before}${credentialed}${after}`;
        expect(scanSecrets(text)).toEqual({ rule: "secret.credentialed_url" });
        expect(locateCredentialedUrls(text).map((s) => text.slice(s.start, s.end))).toEqual([credentialed]);
        const redacted = redactSpans(text, allSpans(text));
        expect(redacted).toBe(`${before}${REDACTION_PLACEHOLDER}${after}`);
        expect(scanSecrets(redacted)).toBeNull();
      }
    });

    it.each(['"', "'", "`"])("%j around a URL with a port or a placeholder port still closes it", (q) => {
      for (const port of ["8080", "PORT", "", "${PORT}"]) {
        const url = `${q}http://localhost:${port}${q}`;
        for (const rest of [",a@b.example", `,${q}a@b.example${q}`, `:${q}@nestjs/core${q}`, ";a@b.example", "/@alice", " @alice"]) {
          expect([url + rest, scanSecrets(url + rest)]).toEqual([url + rest, null]);
        }
      }
    });

    it("a URL with any scheme after a delimiter is still found", () => {
      expect(hasCredentialedUrl('http://host:PORT"s3://u:pw@')).toBe(true);
      expect(hasCredentialedUrl(`http://host:PORT"s3://u:${"x".repeat(300)}@h.example`)).toBe(true);
    });

    it("a password without them keeps the AC-10 rule: no window", () => {
      expect(hasCredentialedUrl(url("x".repeat(300)))).toBe(true);
    });

    it("a password starting with ? or # is no port: digits and a / after it stay in the password", () => {
      expect(hasCredentialedUrl("https://user:?123/x@host.example")).toBe(true);
      expect(hasCredentialedUrl("https://user:#123/x@host.example")).toBe(true);
    });

    it("ends at @ followed by a host character: a letter or digit of any script, the [ of an IP literal or a %", () => {
      expect(hasCredentialedUrl("https://user:p?w@db.example")).toBe(true);
      expect(hasCredentialedUrl("https://user:p?w@10.0.0.7:5432/app")).toBe(true);
      expect(hasCredentialedUrl("https://user:p#w@[::1]:5432/app")).toBe(true);
      expect(hasCredentialedUrl("https://user:p?w@-x")).toBe(false);
      // a symbol is no host: the redaction placeholder (U+2588) after the @ never completes a password
      expect(hasCredentialedUrl(`https://user:p?w@${REDACTION_PLACEHOLDER}`)).toBe(false);
      expect(hasCredentialedUrl("https://user:p?w@\u00a0x")).toBe(false);
      expect(hasCredentialedUrl('https://user:p?w@"')).toBe(false);
      expect(hasCredentialedUrl("https://user:p#w@")).toBe(false);
      // without ? or #, any @ still ends a non-empty password (AC-10, unchanged)
      expect(hasCredentialedUrl("https://user:pw@")).toBe(true);
    });

    describe("known D-05 limits, pinned", () => {
      it.each([
        // an empty port before a query reads exactly like a password starting with ? (D-05 lets it start with ? or #)
        ["an empty port before a query holding an @", "https://host.example:?x=a@b.example"],
        // `PORT` is no port (a letter follows the colon), so `PORT?user=a` reads as a password holding ?
        ["a placeholder port before a query holding an email", "http://localhost:PORT?user=a@b.example"],
      ])("accepted false positive (fail-closed): %s", (_name, text) => {
        expect(scanSecrets(text)).toEqual({ rule: "secret.credentialed_url" });
      });

      it.each([
        // a colon followed by a digit is a port for the window: `localhost:8080?user=a@b`
        ["a password starting with a digit, then a ?", "https://u:1p?w@h.example"],
        // a / right after the colon is an empty port: `host:/api?e=a@b`
        ["a password starting with /, then a ?", "https://u:/p?w@h.example"],
        // a / later in the password closes the window (the price of `HOST:PORT/api?e=a@b`)
        ["a / then a # in the password", "https://u:p/w#x@h.example"],
        ["a / then a ? in the password", "https://u:p/w?x@h.example"],
      ])("accepted miss: %s", (_name, text) => {
        expect(scanSecrets(text)).toBeNull();
        expect(allSpans(text)).toEqual([]);
      });

      it("the ordinary shapes stay accepted: a port, a path, no colon, prose after a placeholder port", () => {
        expect(scanSecrets("see https://example.com:8080 and mail a@b.example")).toBeNull();
        expect(scanSecrets("see https://example.com/a:b and mail a@b.example")).toBeNull();
        expect(scanSecrets("see https://example.com and mail a@b.example")).toBeNull();
        // false positives of the first AC-12 rule (raw spaces in a password), gone with the amendment
        expect(scanSecrets("see https://example.com:abc and mail a@b.example")).toBeNull();
        expect(scanSecrets("Open http://localhost:PORT and log in with admin@example.com")).toBeNull();
      });
    });

    it("the AC-12 positives are rejected without echoing the value", () => {
      for (const c of CASES.filter((x) => x.sqlMisses === true)) {
        const verdict = scanSecrets(c.text);
        expect(verdict).toEqual({ rule: "secret.credentialed_url" });
        expect(JSON.stringify(verdict)).not.toContain(c.text.slice(c.text.indexOf("://") + 3, c.text.indexOf("@")));
      }
    });
  });

  it("a span runs from the first scheme character to the end of the URL", () => {
    const text = "connect with postgres://user:pw@db.example:5432/app then run";
    const spans = locateCredentialedUrls(text);
    expect(spans).toEqual([{ start: 13, end: 13 + "postgres://user:pw@db.example:5432/app".length }]);
    expect(text.slice(spans[0].start, spans[0].end)).toBe("postgres://user:pw@db.example:5432/app");

    const link = "[db](postgres://user:pw@db.example/app)";
    const [inLink] = locateCredentialedUrls(link);
    expect(link.slice(inLink.start, inLink.end)).toBe("postgres://user:pw@db.example/app");

    const plus = "x mongodb+srv://u:pw@cluster.example/app";
    const [p] = locateCredentialedUrls(plus);
    expect(plus.slice(p.start, p.end)).toBe("mongodb+srv://u:pw@cluster.example/app");
  });

  it("several credentialed URLs give one span each", () => {
    const text = "see https://example.com/a and ftp://u:pw@files.example and redis://:pw2@cache.example:6379 now";
    const spans = locateCredentialedUrls(text);
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual(["ftp://u:pw@files.example", "redis://:pw2@cache.example:6379"]);
  });

  it("a nested scheme restarts the match, and the span starts at the outer scheme so it covers the outer userinfo too", () => {
    const text = "https://u:x+y://v:pw@host.example";
    const spans = locateCredentialedUrls(text);
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual(["https://u:x+y://v:pw@host.example"]);
    // after a reset (here the space) the next URL starts a new span
    const two = "https://u:1 x+y://v:pw@host.example";
    expect(locateCredentialedUrls(two).map((s) => two.slice(s.start, s.end))).toEqual(["x+y://v:pw@host.example"]);
  });

  it.each([
    "https://u:a(b+x://v:pw@h.example and mail me at x@y.example",
    "https://u:a b c+x://v:pw@h.example then write to x@y.example",
    "https://u:x+y://v:pw@host.example or ask x@y.example",
    // the outer @ is followed by no host, so only the inner URL is a span; its placeholder must not become a host
    "https://u:p?w@+x://v:pw@h.example then x@y.example",
  ])("redacting a URL nested in a pending password leaves nothing, also with prose and an email after it: %s", (text) => {
    const spans = allSpans(text);
    expect(spans.length).toBeGreaterThan(0);
    const redacted = redactSpans(text, spans);
    expect(allSpans(redacted)).toEqual([]);
    expect(scanSecrets(redacted)).toBeNull();
  });

  describe("escaped credentialed URLs: the rendered pass (ALY-54.6 hand-off; kept out of the shared table)", () => {
    it.each([
      ["an escaped scheme colon and an escaped # in the password", "see https\\://user:pw\\#x@host.example now", "https\\://user:pw\\#x@host.example"],
      [
        "named character references",
        "x postgres&colon;&sol;&sol;admin&colon;pw&commat;db.example/app y",
        "postgres&colon;&sol;&sol;admin&colon;pw&commat;db.example/app",
      ],
      ["a decimal reference for the ? in the password", "[db](https\\://u:p&#63;w@h.example)", "https\\://u:p&#63;w@h.example"],
      ["a reference that renders two characters (fj)", "a &fjlig;://u:pw@h.example b", "&fjlig;://u:pw@h.example"],
      ["an escape and a joiner together", "x https\\:\u200d//u:p\\#w@h.example y", "https\\:\u200d//u:p\\#w@h.example"],
    ])("%s: the raw and joiner locators miss it; the rendered locator maps it back to the raw text", (_name, text, slice) => {
      expect(locateCredentialedUrls(text)).toEqual([]);
      expect(locateCredentialedUrlsIgnoringJoiners(text)).toEqual([]);
      expect(scanSecrets(text)).toEqual({ rule: "secret.credentialed_url" });
      const spans = locateCredentialedUrlsAsRendered(text);
      expect(spans.map((s) => text.slice(s.start, s.end))).toEqual([slice]);
      const redacted = redactSpans(text, allSpans(text));
      expect(allSpans(redacted)).toEqual([]);
      expect(scanSecrets(redacted)).toBeNull();
      expect(validateContent(redacted)).toBeNull();
    });

    it("leaves out what the raw and joiner locators already report, and finds nothing when nothing decodes", () => {
      expect(locateCredentialedUrlsAsRendered("postgres://u:pw@db.example and a\\_b")).toEqual([]);
      expect(locateCredentialedUrlsAsRendered("x https:/\u200d/u:pw@db.example and a\\_b")).toEqual([]);
      expect(locateCredentialedUrlsAsRendered("postgres://u:pw@db.example")).toEqual([]);
    });

    it.each(CASES.flatMap((c) => [[`${c.id} (every punctuation escaped)`, c, escapeAll(c.text)] as const, [`${c.id} (every punctuation referenced)`, c, referenceAll(c.text)] as const]))(
      "%s: the locators find it exactly when the guard does, and redaction leaves nothing",
      (_id, c, text) => {
        expect(locateCredentialedUrls(text)).toEqual([]);
        expect(scanSecrets(text) === null ? false : scanSecrets(text)?.rule === "secret.credentialed_url").toBe(c.credentialed);
        expect(allSpans(text).length > 0).toBe(c.credentialed);
        if (!c.credentialed) return;
        const redacted = redactSpans(text, allSpans(text));
        expect(allSpans(redacted)).toEqual([]);
        expect(scanSecrets(redacted)).toBeNull();
      },
    );
  });

  it("joiners: the raw locator ignores a joiner-only hit; the joiner-aware locator maps it back", () => {
    const text = "x https:/\u200D/user:pw@host.example y";
    expect(locateCredentialedUrls(text)).toEqual([]);
    const spans = locateCredentialedUrlsIgnoringJoiners(text);
    expect(spans).toHaveLength(1);
    expect(text.slice(spans[0].start, spans[0].end)).toBe("https:/\u200D/user:pw@host.example");
    // a raw hit is not reported again by the joiner-aware locator
    expect(locateCredentialedUrlsIgnoringJoiners("https://user:pw@host.example")).toEqual([]);
  });

  it.each(CASES.filter((c) => c.credentialed).map((c) => [c.id, c] as const))(
    "%s: after redaction the rule and the full guard find nothing (D-24)",
    (_id, c) => {
      const redacted = redactSpans(c.text, allSpans(c.text));
      expect(redacted).toContain(REDACTION_PLACEHOLDER);
      expect(allSpans(redacted)).toEqual([]);
      expect(hasCredentialedUrl(redacted)).toBe(false);
      expect(scanSecrets(redacted)).toBeNull();
      expect(validateContent(redacted)).toBeNull();
    },
  );

  it("a page saved with the placeholder passes the guard again on an edit-save (D-24)", () => {
    const original = "# Setup\n\nThe [database](postgres://user:pw@db.example/app) and <https://:pw@host.example>.\n";
    const redacted = redactSpans(original, allSpans(original));
    expect(redacted).toBe(`# Setup\n\nThe [database](${REDACTION_PLACEHOLDER}) and <${REDACTION_PLACEHOLDER}>.\n`);
    expect(validateContent(redacted)).toBeNull();
    const edited = `${redacted}\nA new paragraph added by an edit.\n`;
    expect(validateContent(edited)).toBeNull();
  });

  it.each([
    ["https://", 60_000, false],
    ["a://b:", 80_000, false],
    ["a://b:c@", 50_000, true], // one span over the whole text
  ])("handles adversarial input: %s repeated (full size and 1/8)", (unit, times, whole) => {
    const small = unit.repeat(times / 8);
    const large = unit.repeat(times);
    for (const text of [small, large]) {
      expect(locateCredentialedUrls(text)).toEqual(whole ? [{ start: 0, end: text.length }] : []);
      expect(locateCredentialedUrlsIgnoringJoiners(`${text}\u200D`)).toEqual([]);
    }
  });

  // AC-12 (D-05): the password characters, ports, @ without a host and many spans; `make(1)` is the full
  // size, `make(1 / 8)` an eighth of it. Each runs through the four passes: a joiner and an escape are appended.
  const AC12_SHAPES: ReadonlyArray<[string, (k: number) => string]> = [
    ["spaces after a password colon", (k) => "a://b:c" + " ".repeat(400_000 * k)],
    ["? after a password colon", (k) => "a://b:c" + "?".repeat(400_000 * k)],
    ["# after a password colon", (k) => "a://b:c" + "#".repeat(400_000 * k)],
    ["double quotes after a password colon", (k) => "a://b:c" + '"'.repeat(400_000 * k)],
    ["single quotes after a password colon", (k) => "a://b:c" + "'".repeat(400_000 * k)],
    ["colons after a scheme", (k) => "a://b" + ":".repeat(400_000 * k)],
    ["@ after a spaced password", (k) => "a://b:c d" + "@".repeat(400_000 * k)],
    ["mixed password characters repeated", (k) => "a://b:c" + ':@?#"\' x'.repeat(60_000 * k)],
    ["spaced password chain repeated", (k) => "a://b:c d".repeat(50_000 * k)],
    ["credentialed URL with a ? in the password repeated", (k) => "a://b:c?d@e ".repeat(35_000 * k)],
    ["@ without a host repeated", (k) => "a://b:c d@ ".repeat(40_000 * k)],
    // correction round 1: the walk-back at a chain start, pending-password separators, delimiters, any-script hosts
    ["long scheme run before ://", (k) => "a".repeat(400_000 * k) + "://b:c d@e"],
    ["digit separators in a pending password", (k) => "a://b:c" + "1://".repeat(100_000 * k)],
    ["quoted URLs with a quote in the password", (k) => '"a://b:c"d@e '.repeat(30_000 * k)],
    ["enclosed addresses after a URL repeated", (k) => "a://b:c<d@e>".repeat(30_000 * k)],
    ["quotes and list punctuation repeated", (k) => "a://b:c" + '",,,,,,,,'.repeat(40_000 * k)],
    ["passwords with a # before an IDN host repeated", (k) => "a://b:c#d@\u30c9 ".repeat(35_000 * k)],
  ];

  // spans the raw locator finds per shape (each 11 characters long); other shapes have none.
  // For the delimiter shapes the test only requires that every pass completes.
  const COMPLETION_ONLY = ["@ after a spaced password", "spaced password chain repeated", "@ without a host repeated"];
  const AC12_SPANS: Record<string, (k: number) => number> = {
    "mixed password characters repeated": () => 1,
    "credentialed URL with a ? in the password repeated": (k) => 35_000 * k,
    "passwords with a # before an IDN host repeated": (k) => 35_000 * k,
    "quoted URLs with a quote in the password": (k) => 30_000 * k,
  };

  it.each(AC12_SHAPES)("handles the AC-12 shapes in every locator and the guard scan: %s (full size and 1/8)", (name, make) => {
    const small = `${make(1 / 8)}\u200D\\_`;
    const large = `${make(1)}\u200D\\_`;
    for (const [text, k] of [[small, 1 / 8], [large, 1]] as const) {
      if (COMPLETION_ONLY.includes(name)) {
        for (const locate of [locateCredentialedUrls, locateCredentialedUrlsIgnoringJoiners, locateCredentialedUrlsAsRendered]) {
          expect(() => locate(text)).not.toThrow();
        }
        expect(() => scanSecrets(text)).not.toThrow();
        continue;
      }
      const count = AC12_SPANS[name]?.(k) ?? 0;
      const spans = locateCredentialedUrls(text);
      expect(spans).toHaveLength(count);
      expect(spans.every((span) => span.end - span.start === 11)).toBe(true);
      expect(locateCredentialedUrlsIgnoringJoiners(text)).toEqual([]);
      expect(locateCredentialedUrlsAsRendered(text)).toEqual([]);
      expect(scanSecrets(text)).toEqual(count > 0 ? { rule: "secret.credentialed_url" } : null);
    }
  });
});
