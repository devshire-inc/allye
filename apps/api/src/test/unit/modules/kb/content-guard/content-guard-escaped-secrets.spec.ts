import { generateKeyPairSync } from "crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import * as ts from "typescript";
import { Worker } from "worker_threads";
import {
  getValidationPoolConfig,
  KB_CONTENT_RULES,
  MAX_TITLE_CHARS,
  scanSecrets,
  validateContent,
  validateTitle,
} from "../../../../../modules/kb/content-guard/index.js";
import type { KbContentRuleName, KbContentViolation } from "../../../../../modules/kb/content-guard/index.js";
import { checkContentCharacters } from "../../../../../modules/kb/content-guard/content-rules.js";
import { MAX_DOCUMENT_CHARS } from "../../../../../modules/kb/content-guard/markdown.js";
import { renderedText } from "../../../../../modules/kb/content-guard/secret-rules.js";
import { fromContentViolation, KbDomainError } from "../../../../../modules/kb/kb.errors.js";
import { measureScaling, recordMetric, recordScaling, timeMs } from "../../../../test-metrics.js";
import type { Scaling } from "../../../../test-metrics.js";

/**
 * ALY-54 AC-11, BR-05: the secret deny scan judges the text as it renders, so a CommonMark backslash
 * escape (`ghp\_…`, `sk\-…`) or an HTML character reference (`ghp&#95;…`, `ghp&lowbar;…`)
 * cannot hide a secret. Such secrets are rejected with the secret rule (KB_INVALID_CONTENT naming it)
 * and never echoed; ordinary escaped prose and entities are still accepted; the scan stays linear
 * (CPU-time ratio between two input sizes, AC-03).
 */

interface XssFixture {
  name: string;
  markdown: string;
}
const xss = JSON.parse(readFileSync(join(__dirname, "../../../../fixtures/kb/xss-fixtures.json"), "utf8")) as {
  accept: XssFixture[];
};

// Token-like values are assembled at runtime so no secret-shaped literal is committed.
const MIXED = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V2w3X4y5Z6";
const tail = (n: number): string => MIXED.slice(0, n);
const AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE";
const JWT_PARTS = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcDEF123_-xyz"];
const PEM_BODY = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const PEM_LINES = [PEM_BODY.slice(0, 40), PEM_BODY.slice(40)];
const ATTACHMENT_ID = "3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90";

/** Every ASCII punctuation character escaped with a backslash: the CommonMark escapable set. */
const escapeAll = (text: string): string => text.replace(/[!-/:-@[-`{-~]/g, (c) => `\\${c}`);
/** Every ASCII punctuation character written as a decimal numeric character reference (`_` → `&#95;`). */
const referenceAll = (text: string): string => text.replace(/[!-/:-@[-`{-~]/g, (c) => `&#${c.charCodeAt(0)};`);

interface EscapedCase {
  name: string;
  rule: KbContentRuleName;
  /** The secret as it renders (the raw scan already rejects it). */
  plain: string;
  /** A Markdown source that renders as `plain` with the escapes the raw scan cannot see through. */
  escaped: string;
  /** A part of the value that must never be surfaced. */
  value: string;
}

const CASES: readonly EscapedCase[] = [
  {
    name: "private key header with escaped dashes",
    rule: "secret.private_key",
    plain: "-----BEGIN " + "RSA PRIVATE KEY-----",
    escaped: "\\-\\-\\-\\-\\-BEGIN " + "RSA PRIVATE KEY\\-\\-\\-\\-\\-",
    value: "BEGIN RSA",
  },
  {
    // the body wrapped at 40 characters, each line behind an escaped blockquote marker
    name: "private key body behind escaped quote markers",
    rule: "secret.pem_body",
    plain: PEM_LINES.map((line) => `> ${line}`).join("\n"),
    escaped: PEM_LINES.map((line) => `\\> ${line}`).join("\n"),
    value: PEM_LINES[0].slice(0, 24),
  },
  {
    // A key id is letters and digits only and a backslash before a letter or digit is NOT an escape
    // (it stays visible), so an escape can only sit next to the key id, never inside it.
    name: "aws access key id between escaped punctuation",
    rule: "secret.aws_access_key",
    plain: `(${AWS_KEY})`,
    escaped: `\\_${AWS_KEY}\\_`,
    value: AWS_KEY,
  },
  {
    name: "ghp token with an escaped underscore",
    rule: "secret.api_token",
    plain: "ghp_" + tail(36),
    escaped: "ghp\\_" + tail(36),
    value: tail(36),
  },
  {
    name: "ghp token with an escape inside the tail",
    rule: "secret.api_token",
    plain: "ghp_" + tail(8) + "-" + tail(30),
    escaped: "ghp_" + tail(8) + "\\-" + tail(30),
    value: tail(30),
  },
  {
    name: "sk token with escaped dashes",
    rule: "secret.api_token",
    plain: "sk-" + "proj-" + tail(24),
    escaped: "sk\\-" + "proj\\-" + tail(24),
    value: tail(24),
  },
  {
    name: "github fine-grained token with escaped underscores",
    rule: "secret.api_token",
    plain: "github_pat_" + tail(30),
    escaped: "github\\_pat\\_" + tail(30),
    value: tail(30),
  },
  {
    name: "stripe live key with escaped underscores",
    rule: "secret.stripe_key",
    plain: "sk_live_" + tail(24),
    escaped: "sk\\_live\\_" + tail(24),
    value: tail(24),
  },
  {
    name: "slack token with escaped dashes",
    rule: "secret.slack_token",
    plain: "xoxb-" + "1234567890-" + tail(12),
    escaped: "xoxb\\-" + "1234567890\\-" + tail(12),
    value: "1234567890",
  },
  {
    name: "google api key with an escape inside the key",
    rule: "secret.google_api_key",
    plain: "AIza" + "Sy" + tail(10) + "-" + tail(24),
    escaped: "AIza" + "Sy" + tail(10) + "\\-" + tail(24),
    value: tail(24),
  },
  {
    name: "npm token with an escaped underscore",
    rule: "secret.npm_token",
    plain: "npm_" + tail(36),
    escaped: "npm\\_" + tail(36),
    value: tail(36),
  },
  {
    name: "gitlab token with an escaped dash",
    rule: "secret.gitlab_token",
    plain: "glpat-" + tail(20),
    escaped: "glpat\\-" + tail(20),
    value: tail(20),
  },
  {
    name: "jwt with escaped dots",
    rule: "secret.jwt",
    plain: JWT_PARTS.join("."),
    escaped: JWT_PARTS.join("\\."),
    value: JWT_PARTS[1],
  },
  {
    name: "credentialed url with an escaped scheme colon",
    rule: "secret.credentialed_url",
    plain: "postgres://admin:" + "hunter2" + "@db.internal:5432/app",
    escaped: "postgres\\://admin:" + "hunter2" + "@db.internal:5432/app",
    value: "hunter2",
  },
  {
    // ALY-54.13 (AC-12, D-05): a # inside the password, escaped like the scheme colon
    name: "credentialed url with an escaped # in the password",
    rule: "secret.credentialed_url",
    plain: "https://admin:" + "hunter2#x" + "@db.example/app",
    escaped: "https\\://admin:" + "hunter2\\#x" + "@db.example/app",
    value: "hunter2",
  },
];

/** Each case in its hand-written form, with EVERY ASCII punctuation character escaped, and referenced. */
const VARIANTS: ReadonlyArray<[string, EscapedCase, string]> = CASES.flatMap((c): Array<[string, EscapedCase, string]> => [
  [c.name, c, c.escaped],
  [`${c.name} (every punctuation escaped)`, c, escapeAll(c.plain)],
  [`${c.name} (every punctuation as a character reference)`, c, referenceAll(c.plain)],
]);

const GUARD_DIR = join(__dirname, "../../../../../modules/kb/content-guard");
const METRICS_SOURCE = join(__dirname, "../../../../test-metrics.ts");

/**
 * Compiles the secret scan (and its type-only import) with the ALY-54.1 metric helper to plain CJS in
 * a temp dir, plus a worker entry that measures `scanSecrets` on a plain and a dense document.
 */
function compileScanWorker(): string {
  const dir = mkdtempSync(join(tmpdir(), "kb-secret-scan-"));
  for (const source of [join(GUARD_DIR, "secret-rules.ts"), join(GUARD_DIR, "types.ts"), METRICS_SOURCE]) {
    const out = ts.transpileModule(readFileSync(source, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(dir, basename(source).replace(/\.ts$/, ".js")), out.outputText);
  }
  writeFileSync(
    join(dir, "scan-worker.js"),
    `const { parentPort, workerData } = require("worker_threads");
const { scanSecrets } = require("./secret-rules.js");
const { measureScaling } = require("./test-metrics.js");
const { plain, dense, maxRatio } = workerData;
const verdicts = [scanSecrets(plain), scanSecrets(dense)];
const scaling = measureScaling(() => scanSecrets(plain), () => scanSecrets(dense), { samples: 5, maxRatio });
parentPort.postMessage({ verdicts, scaling });
`,
  );
  return dir;
}

interface WorkerScan {
  verdicts: Array<KbContentViolation | null>;
  scaling: Scaling;
}

/** Runs the measurement in a worker thread with the validation pool's production resourceLimits. */
function scanInWorker(dir: string, plain: string, dense: string, maxRatio: number): Promise<WorkerScan> {
  const { maxOldGenerationSizeMb, maxYoungGenerationSizeMb } = getValidationPoolConfig();
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(dir, "scan-worker.js"), {
      workerData: { plain, dense, maxRatio },
      resourceLimits: { maxOldGenerationSizeMb, maxYoungGenerationSizeMb },
    });
    // the entry script ends after posting: the worker exits by itself (no terminate() racing that exit)
    worker.once("message", (result: WorkerScan) => resolve(result));
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`scan worker exited with code ${code} before answering`)));
  });
}

/** Escape- and reference-heavy shapes: `make(1)` is the full size, `make(1 / 8)` an eighth of it. */
const LINEAR_SHAPES: ReadonlyArray<[string, (k: number) => string]> = [
  ["escaped underscore run", (k: number) => "\\_".repeat(200_000 * k)],
  ["backslash run", (k: number) => "\\".repeat(400_000 * k)],
  ["escaped backslash then underscore", (k: number) => "\\\\_".repeat(133_000 * k)],
  ["ghp escaped underscore repeated", (k: number) => "ghp\\_".repeat(80_000 * k)],
  ["sk escaped dash repeated", (k: number) => "sk\\-".repeat(100_000 * k)],
  ["eyJ escaped dot repeated", (k: number) => "eyJ\\.".repeat(80_000 * k)],
  ["escaped BEGIN header repeated", (k: number) => "\\-\\-\\-\\-\\-BEGIN ".repeat(16_000 * k)],
  ["escaped scheme separator repeated", (k: number) => "a\\:\\/\\/".repeat(50_000 * k)],
  ["AKIA escaped underscore repeated", (k: number) => "AKIA\\_".repeat(60_000 * k)],
  ["base64 with escaped plus", (k: number) => "M\\+".repeat(130_000 * k)],
  ["joiner and escape repeated", (k: number) => "g\u200dhp\\_".repeat(60_000 * k)],
  ["ampersand run", (k: number) => "&".repeat(400_000 * k)],
  ["decimal reference run", (k: number) => "&#95;".repeat(80_000 * k)],
  ["hex reference run", (k: number) => "&#x5F;".repeat(65_000 * k)],
  ["named reference run", (k: number) => "&lowbar;".repeat(50_000 * k)],
  ["unknown named reference run", (k: number) => "&zz;".repeat(100_000 * k)],
  ["long names without semicolon", (k: number) => ("&" + "a".repeat(31)).repeat(12_500 * k)],
  ["unterminated decimal references", (k: number) => "&#1234567".repeat(44_000 * k)],
  ["invalid code point references", (k: number) => "&#xD800;".repeat(50_000 * k)],
  ["ghp decimal reference repeated", (k: number) => "ghp&#95;".repeat(50_000 * k)],
  ["escape and reference mixed", (k: number) => "\\&#95;\\_".repeat(40_000 * k)],
];

// measured 2.3-2.9 with the typed-array decode; the parts-array decode of round 2 measured 10.8 on the cap-size page
const MAX_DENSE_RATIO = 8;
const DOC_CHARS = 1_900_000;
const fill = (head: string, line: string, foot: string, size = DOC_CHARS): string =>
  (head + line.repeat(Math.ceil(size / line.length))).slice(0, size - foot.length) + foot;
/** A page just under the 2,000,000 cap, one ZWJ emoji and an escape every 4 characters. */
const CAP_DOC_CHARS = 1_998_935;

/** Dense documents near the production size cap. */
const DENSE_DOCS: ReadonlyArray<[string, string]> = [
  ["backslash run", "\\".repeat(DOC_CHARS)],
  [
    "fenced HTML-escaped markup",
    fill("```html\n", "&lt;div class=&quot;note&quot;&gt;Tom &amp; Jerry&apos;s &lt;b&gt;tips&lt;/b&gt;&lt;/div&gt;\n", "```\n"),
  ],
  [
    "ZWJ emoji title and fenced regex lines",
    fill("# Team \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\n\n```\n", "^\\d{3}\\-\\d{4}\\.\\w+\\\\\\[a\\-z\\]\\(x\\|y\\)$\n", "```\n"),
  ],
  ["fenced LaTeX", fill("```latex\n", "\\frac{a\\_1}{b\\_2} \\alpha \\{x\\} \\% \\& \\#\n", "```\n")],
  [
    "cap-size ZWJ emoji and fenced escape every 4 characters",
    fill("# Team \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\n\n```\n", "ab\\*x1\\_".repeat(12) + "ab\\*\n", "```\n", CAP_DOC_CHARS),
  ],
];

/** What a caller could ever see of a rejection: the guard verdict and the HTTP body built from it. */
function surfaced(verdicts: ReadonlyArray<KbContentViolation | null>): string {
  const bodies = verdicts.map((verdict) => (verdict ? fromContentViolation(verdict.rule).getResponse() : null));
  return JSON.stringify([verdicts, bodies]);
}

describe("content guard: Markdown-escaped secrets (ALY-54 AC-11, BR-05)", () => {
  it("has an escaped fixture for every secret rule of the guard", () => {
    const secretRules = KB_CONTENT_RULES.filter((rule) => rule.startsWith("secret."));
    expect([...new Set(CASES.map((c) => c.rule))].sort()).toEqual([...secretRules].sort());
  });

  describe.each(VARIANTS)("%s", (_name, c, escaped) => {
    it("is an escaped form of a secret the raw scan already rejects", () => {
      expect(escaped).toMatch(/\\|&/);
      expect(escaped).not.toBe(c.plain);
      expect(scanSecrets(c.plain)).toEqual({ rule: c.rule });
    });

    it("is rejected by the scan, the title guard and the content guard, naming the rule", () => {
      expect(scanSecrets(escaped)).toEqual({ rule: c.rule });
      expect(validateTitle(escaped)).toEqual({ rule: c.rule });
      expect(validateContent(`# Notes\n\nSee ${escaped} below.\n`)).toEqual({ rule: c.rule });
    });

    it("answers KB_INVALID_CONTENT naming the rule and never echoes the value", () => {
      const verdicts = [scanSecrets(escaped), validateTitle(escaped), validateContent(`${escaped}\n`)];
      for (const verdict of verdicts) expect(verdict === null ? null : Object.keys(verdict)).toEqual(["rule"]);
      const error = fromContentViolation(c.rule);
      expect(error).toBeInstanceOf(KbDomainError);
      expect((error as KbDomainError).code).toBe("KB_INVALID_CONTENT");
      expect(error.getStatus()).toBe(422);
      expect(error.getResponse()).toEqual(expect.objectContaining({ code: "KB_INVALID_CONTENT", details: { rule: c.rule } }));
      const shown = surfaced(verdicts);
      expect(shown).not.toContain(c.value);
      expect(shown).not.toContain(JSON.stringify(escaped).slice(1, -1));
    });
  });

  describe("an escaped secret anywhere in the content", () => {
    const token = "ghp\\_" + tail(36);
    const url = "https\\://admin:" + "hunter2" + "@db.example/app";
    it.each([
      ["link target", `[download](https://example.com/download?token=${token})`, "secret.api_token"],
      ["link target holding a credentialed url", `[db](${url})`, "secret.credentialed_url"],
      ["reference definition target", `[docs][ref]\n\n[ref]: https://example.com/?token=${token}`, "secret.api_token"],
      ["link title", `[docs](https://example.com/docs "${token}")`, "secret.api_token"],
      ["link text", `[${token}](https://example.com/docs)`, "secret.api_token"],
      ["image title", `![diagram](kb-attachment:${ATTACHMENT_ID} "${token}")`, "secret.api_token"],
      ["heading", `# Deploy ${token}`, "secret.api_token"],
      ["table cell", `| key |\n| - |\n| ${token} |`, "secret.api_token"],
      ["emphasis", `*${token}*`, "secret.api_token"],
      ["list item", `- first\n- ${token}`, "secret.api_token"],
    ])("rejects it in: %s", (_name, markdown, rule) => {
      const verdict = validateContent(markdown);
      expect(verdict).toEqual({ rule });
      expect(surfaced([verdict])).not.toContain(tail(36));
    });

    it("rejects an escaped secret also split by a joiner (ZWJ, legal once in content)", () => {
      const split = "gh\u200dp\\_" + tail(36);
      expect(scanSecrets(split)).toEqual({ rule: "secret.api_token" });
      expect(validateContent(`token ${split}`)).toEqual({ rule: "secret.api_token" });
      expect(validateTitle(`token ${split}`)).toEqual({ rule: "secret.api_token" });
    });
  });

  describe("HTML character references", () => {
    it.each([
      ["decimal reference", "ghp&#95;" + tail(36), "secret.api_token", tail(36)],
      ["hex reference", "ghp&#x5F;" + tail(36), "secret.api_token", tail(36)],
      ["upper-case hex marker", "ghp&#X5f;" + tail(36), "secret.api_token", tail(36)],
      ["named &lowbar;", "ghp&lowbar;" + tail(36), "secret.api_token", tail(36)],
      ["named &UnderBar;", "npm&UnderBar;" + tail(36), "secret.npm_token", tail(36)],
      ["decimal references for dashes", "sk&#45;proj&#45;" + tail(24), "secret.api_token", tail(24)],
      ["zero-padded decimal reference", "glpat&#0000045;" + tail(20), "secret.gitlab_token", tail(20)],
      ["named &period; in a jwt", JWT_PARTS.join("&period;"), "secret.jwt", JWT_PARTS[1]],
      ["named &colon; &sol; &commat; in a credentialed url", "postgres&colon;&sol;&sol;admin&colon;" + "hunter2" + "&commat;db.internal/app", "secret.credentialed_url", "hunter2"],
      ["named &fjlig; inside a token", "ghp_" + tail(8) + "&fjlig;" + tail(28), "secret.api_token", tail(28)],
      ["escape and reference together", "sk\\-proj&#45;" + tail(24), "secret.api_token", tail(24)],
      ["escape, reference and joiner together", "gh\u200dp&#95;" + tail(8) + "\\-" + tail(30), "secret.api_token", tail(30)],
    ])("rejects a secret written with a %s and never echoes it", (_name, text, rule, value) => {
      const verdicts = [scanSecrets(text), validateTitle(text), validateContent(`# Notes\n\nSee ${text} below.\n`)];
      expect(verdicts).toEqual([{ rule }, { rule }, { rule }]);
      expect(surfaced(verdicts)).not.toContain(value);
    });

    it("rejects a referenced secret in a link target and in a link title", () => {
      expect(validateContent(`[get](https://example.com/?token=ghp&#95;${tail(36)})`)).toEqual({ rule: "secret.api_token" });
      expect(validateContent(`[get](https://example.com "ghp&lowbar;${tail(36)}")`)).toEqual({ rule: "secret.api_token" });
    });

    // A link target renders its references first, then the URL is percent-decoded
    it.each([
      ["a referenced percent sign (&#37;5F)", `[x](https://example.com/?token=ghp&#37;5F${tail(36)})`],
      ["a named percent sign (&percnt;5F)", `[x](https://example.com/?token=ghp&percnt;5F${tail(36)})`],
      ["the plain percent-encoded form", `[x](https://example.com/?token=ghp%5F${tail(36)})`],
      ["the plain form", `[x](https://example.com/?token=ghp_${tail(36)})`],
    ])("rejects a link target holding a secret through %s", (_name, markdown) => {
      const verdict = validateContent(markdown);
      expect(verdict).toEqual({ rule: "secret.api_token" });
      expect(surfaced([verdict])).not.toContain(tail(36));
    });

    it("decodes &hyphen;, &dash; and &minus; to the characters they render, judged like those characters written literally", () => {
      for (const [entity, char] of [["&hyphen;", "\u2010"], ["&dash;", "\u2010"], ["&minus;", "\u2212"]] as const) {
        const referenced = `sk${entity}proj${entity}${tail(24)}`;
        expect(scanSecrets(referenced)).toEqual(scanSecrets(referenced.split(entity).join(char)));
      }
    });
  });

  describe("references to invisible characters decode to nothing", () => {
    it.each([
      ["&shy; inside the prefix", "gh&shy;p_" + tail(36)],
      ["&#8205; (ZWJ) before the underscore", "ghp&#8205;_" + tail(36)],
      ["&zwj; before the underscore", "ghp&zwj;_" + tail(36)],
      ["&#8203; (zero-width space) inside the prefix", "gh&#8203;p_" + tail(36)],
      ["&#x200D; (ZWJ) inside the prefix", "gh&#x200D;p_" + tail(36)],
      ["&#xFE0F; (variation selector) inside the tail", "ghp_" + tail(10) + "&#xFE0F;" + tail(26)],
      ["&#xE0041; (tag character) inside the tail", "ghp_" + tail(10) + "&#xE0041;" + tail(26)],
      ["&NoBreak; and &InvisibleTimes; inside the prefix", "g&NoBreak;h&InvisibleTimes;p_" + tail(36)],
      ["&#xE0100; (variation selector supplement) inside the prefix", "gh&#xE0100;p_" + tail(36)],
    ])("rejects a secret split by %s", (_name, text) => {
      const verdicts = [scanSecrets(text), validateTitle(text), validateContent(`token ${text}\n`)];
      expect(verdicts).toEqual([{ rule: "secret.api_token" }, { rule: "secret.api_token" }, { rule: "secret.api_token" }]);
      expect(surfaced(verdicts)).not.toContain(tail(26));
    });
  });

  // The characters a reference decodes to nothing (secret-rules DECODES_EMPTY) are exactly
  // the characters the literal rules reject as invisible, zero-width, joiner, variation selector or tag
  // character, read through the rules themselves: a later change to either set fails here.
  // Documented exclusion: bidi controls are rejected as literals but decode to themselves (a
  // follow-up outside ALY-54).
  describe("drift between the literal character rules and the rendered decode", () => {
    const HIDDEN_RULES: ReadonlySet<string> = new Set([
      "title.zero_width", "title.invisible_character", "title.variation_selector", "title.tag_character",
      "content.zero_width", "content.invisible_character", "content.variation_selector", "content.tag_character",
      "content.joiner_run",
    ]);
    const span = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const BIDI_EXCLUDED = [...span(0x202a, 0x202e), ...span(0x2066, 0x2069)];

    it(
      "decodes to nothing every code point the literal rules reject as hidden, and only those",
      () => {
        const hidden: number[] = [];
        const bidi: number[] = [];
        const decodedEmpty: number[] = [];
        for (let cp = 1; cp <= 0x10ffff; cp += 1) {
          if (cp >= 0xd800 && cp <= 0xdfff) continue; // lone surrogates are not characters
          const ch = String.fromCodePoint(cp);
          // titles reject every zero-width character; content rejects a joiner only when doubled.
          // checkContentCharacters is the character pass validateContent runs before the structure.
          const rules = [validateTitle(`a${ch}b`)?.rule, checkContentCharacters(`a${ch}${ch}b`)?.rule];
          if (rules.some((rule) => rule !== undefined && HIDDEN_RULES.has(rule))) hidden.push(cp);
          if (rules.some((rule) => rule !== undefined && rule.endsWith(".bidi_control"))) bidi.push(cp);
          if (renderedText(`&#x${cp.toString(16)};`) === "") decodedEmpty.push(cp);
        }
        expect(bidi).toEqual(BIDI_EXCLUDED);
        expect(decodedEmpty).toEqual([...hidden, ...bidi].sort((a, b) => a - b));
        // the public content guard agrees with the character pass on every hidden code point
        for (const cp of hidden) {
          const ch = String.fromCodePoint(cp);
          expect(validateContent(`a${ch}${ch}b`)).toEqual(checkContentCharacters(`a${ch}${ch}b`));
        }
      },
      120_000,
    );
  });

  describe("fail-closed: the scan ignores Markdown context (code keeps backslashes and entities when rendered)", () => {
    it.each([
      ["code span", "see `ghp\\_" + tail(36) + "` here"],
      ["fenced block", "```\nghp\\_" + tail(36) + "\n```"],
      ["code span with a character reference", "see `ghp&#95;" + tail(36) + "` here"],
    ])("rejects an escaped secret inside a %s", (_name, markdown) => {
      expect(scanSecrets(markdown)).toEqual({ rule: "secret.api_token" });
      expect(validateContent(markdown)).toEqual({ rule: "secret.api_token" });
    });
  });

  describe("ordinary escaped text is still accepted", () => {
    const escapedHtml = xss.accept.find((f) => f.name === "escaped html");

    it("keeps the xss fixture 'escaped html' accepted", () => {
      expect(escapedHtml).toBeDefined();
      const markdown = (escapedHtml as XssFixture).markdown;
      expect(markdown).toContain("\\<");
      expect(scanSecrets(markdown)).toBeNull();
      expect(validateContent(markdown)).toBeNull();
    });

    it.each([
      ["escaped emphasis", "\\*not italic\\*"],
      ["escaped ordered list marker", "1\\. item"],
      ["windows path with escaped backslashes", "C:\\\\path\\\\to\\\\file"],
      ["escaped dunder", "\\_\\_init\\_\\_ and \\_\\_main\\_\\_"],
      ["escaped hyphenated prose", "use sk\\-learn, ask\\-me\\-anything and the task\\-management\\-for\\-small\\-teams\\-guide"],
      ["escaped documentation placeholder", "ghp\\_" + "x".repeat(36)],
      ["escaped url punctuation", "see https\\://example.com/a\\_b and write to team\\@example.com"],
      ["escaped brackets and hashes", "\\[not a link\\](nope) \\# not a heading \\`not code\\`"],
      // a backslash before a letter is not an escape: it stays in the rendered text
      ["a backslash before a letter", "AKIA\\" + "IOSFODNN7EXAMPLE"],
      // an escaped backslash renders one backslash: the text reads ghp\_…, not a token
      ["an escaped backslash before an underscore", "ghp\\\\_" + tail(36)],
      ["entity prose", "Fish &amp; chips &lt;3, a&nbsp;b, &quot;quoted&quot; and &apos;single&apos; &gt; none"],
      ["numeric references", "&#169; 2026 &#x2014; caf&#233; &#8212; 100&#37; &#X41;BC"],
      ["invalid code points and unknown names stay as written", "&#0; &#xD800; &#99999999; &notanentity; &#;"],
      // no double decode: an escaped ampersand and &amp; both render the reference as written (ghp&#95;…)
      ["an escaped ampersand before a reference", "ghp\\&#95;" + tail(36)],
      ["&amp; before a reference", "ghp&amp;#95;" + tail(36)],
    ])("accepts %s", (_name, text) => {
      expect(scanSecrets(text)).toBeNull();
      expect(validateTitle(text)).toBeNull();
      expect(validateContent(text)).toBeNull();
    });

    it("accepts a hard line break (a backslash before a newline is not an escape)", () => {
      const text = "first line\\\nsecond line";
      expect(scanSecrets(text)).toBeNull();
      expect(validateContent(text)).toBeNull();
    });
  });

  describe("renderedText (the decoded copy only the secret scans see)", () => {
    // reference: the functional global replace the exec loop replaced, decoding each
    // match on its own; a copy of the production pattern
    const PATTERN = /\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])|&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g;
    const byReplace = (text: string): string => text.replace(PATTERN, (match) => renderedText(match));
    const samples: string[] = [
      ...VARIANTS.map(([, , text]) => text),
      ...LINEAR_SHAPES.map(([, make]) => make(1 / 8)),
      ...DENSE_DOCS.map(([, doc]) => doc.slice(0, 60_000)),
      "Fish &amp; chips &lt;3 &#169; &#xD800; &#0; &zz; &#; \\a \\\\ \\&#95; &amp;#95; gh&shy;p_ &ThickSpace; &fjlig;",
    ];

    it("gives the same output as a functional replace, and every decode shortens the text", () => {
      for (const text of samples) {
        const rendered = renderedText(text);
        expect(rendered).toBe(byReplace(text));
        if (rendered !== text) expect(rendered.length).toBeLessThan(text.length);
      }
    });

    it("returns the text itself when nothing decodes", () => {
      for (const text of ["plain text", "a \\b c", "&zz; &#0; &#xD800; &#99999999; & ;", ""]) expect(renderedText(text)).toBe(text);
    });

    it("decodes once: an escaped ampersand and &amp; leave the reference after them as written", () => {
      expect(renderedText("\\&#95;")).toBe("&#95;");
      expect(renderedText("&amp;#95;")).toBe("&#95;");
      expect(renderedText("&amp;amp;")).toBe("&amp;");
    });

    it("decodes the fj ligature and the Unicode space names to what they render", () => {
      const names = "&fjlig;&ensp;&emsp;&emsp13;&emsp14;&numsp;&puncsp;&thinsp;&ThinSpace;&hairsp;&VeryThinSpace;&MediumSpace;&ThickSpace;";
      expect(renderedText(names)).toBe("fj\u2002\u2003\u2004\u2005\u2007\u2008\u2009\u2009\u200a\u200a\u205f\u205f\u200a");
    });

    it("decodes references to invisible characters to nothing", () => {
      const names = [
        "shy", "zwj", "zwnj", "ZeroWidthSpace", "NegativeVeryThinSpace", "NegativeThinSpace", "NegativeMediumSpace",
        "NegativeThickSpace", "NoBreak", "lrm", "rlm", "af", "ApplyFunction", "it", "InvisibleTimes", "ic", "InvisibleComma",
      ];
      expect(names).toHaveLength(17);
      expect(renderedText(`a${names.map((n) => `&${n};`).join("")}b`)).toBe("ab");
      const invisible = [
        0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0x2064, 0x206a,
        0x206f, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xe0000, 0xe0041, 0xe007f,
      ];
      for (const cp of invisible) {
        expect(renderedText(`a&#x${cp.toString(16)};b`)).toBe("ab");
        expect(renderedText(`a&#${cp};b`)).toBe("ab");
      }
      // neighbours that render something keep their character
      for (const cp of [0x200a, 0x2065, 0xfe10, 0xe0080]) expect(renderedText(`a&#x${cp.toString(16)};b`)).toBe(`a${String.fromCodePoint(cp)}b`);
    });
  });

  describe("bounds", () => {
    it("keeps the input caps in front of the scan", () => {
      expect(validateContent("\\_".repeat(MAX_DOCUMENT_CHARS / 2 + 1))).toEqual({ rule: "limit.content_size" });
      expect(validateTitle("\\_".repeat(MAX_TITLE_CHARS / 2 + 1))).toEqual({ rule: "limit.content_size" });
      // a title at the cap is scanned whole, escapes included
      const token = "ghp\\_" + tail(36);
      expect(validateTitle("a".repeat(MAX_TITLE_CHARS - token.length) + token)).toEqual({ rule: "secret.api_token" });
      const referenced = "ghp&#95;" + tail(36);
      expect(validateTitle("a".repeat(MAX_TITLE_CHARS - referenced.length) + referenced)).toEqual({ rule: "secret.api_token" });
    });

    // each shape at its full size (k = 1) and at 1/8 of it: linear about 8x, quadratic about 64x (CPU-time ratio, AC-03)
    it.each(LINEAR_SHAPES)("scans escape- and reference-heavy input in linear time: %s", (name, make) => {
      const small = make(1 / 8);
      const large = make(1);
      const scaling = measureScaling(() => scanSecrets(small), () => scanSecrets(large), { samples: 5, maxRatio: 32 });
      recordScaling(`kb.content-guard.scan-secrets.escaped.${name}`, scaling, { chars: large.length });
      expect(scaling.ratio).toBeLessThan(32);
      // the full guard answers a verdict without throwing; its own deadline bounds it (duration recorded)
      const guard = timeMs(() => validateContent(large));
      recordMetric(`kb.content-guard.validate.escaped.${name}`, guard.ms, "ms", { context: { chars: large.length } });
      expect(guard.result === null || typeof guard.result.rule === "string").toBe(true);
    });
  });

  // In the validation worker (production resourceLimits, 32 MB young generation) the
  // rendered pass must not turn a large accepted page into a GC-bound timeout. CPU time of the scan on a
  // dense document vs the same document without `\` and `&` (same length, nothing to decode): before
  // ALY-54.6 about 1.1-1.5, a GC-bound decode 9-50 (round 1) or 10.8 (round 2, cap-size page). No
  // wall-clock assertion (AC-03).
  describe("production worker cost of the rendered pass", () => {
    let dir = "";

    beforeAll(() => {
      dir = compileScanWorker();
    });
    afterAll(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it.each(DENSE_DOCS)(
      "keeps the scan of a dense document under 8x the same document with nothing to decode: %s",
      async (name, dense) => {
        const plain = dense.replace(/[\\&]/g, "x");
        expect(plain.length).toBe(dense.length);
        const { verdicts, scaling } = await scanInWorker(dir, plain, dense, MAX_DENSE_RATIO);
        const { maxOldGenerationSizeMb, maxYoungGenerationSizeMb } = getValidationPoolConfig();
        recordScaling(`kb.content-guard.scan-secrets.worker-dense.${name}`, scaling, {
          chars: dense.length,
          youngMb: maxYoungGenerationSizeMb,
          oldMb: maxOldGenerationSizeMb,
        });
        expect(verdicts).toEqual([null, null]); // both accepted: the whole document is scanned
        expect(scaling.ratio).toBeLessThan(MAX_DENSE_RATIO);
      },
      120_000,
    );
  });
});
