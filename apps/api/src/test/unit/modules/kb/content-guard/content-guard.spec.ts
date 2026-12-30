import {
  COMPLEXITY_RULE,
  MAX_CPU_MS_CEILING,
  MarkdownComplexityError,
  parseMarkdown,
  scanSecrets,
  validateContent,
  validateTitle,
} from "../../../../../modules/kb/content-guard/index.js";
import { readFileSync } from "fs";
import { join } from "path";
import { measureScaling, recordMetric, recordScaling, timeMs } from "../../../../test-metrics.js";

/** Guard options for pinned verdicts: a CPU-time deadline at the ceiling, never reached by a loaded runner's waits. */
const CPU_CEILING = { clock: "cpu", maxCpuMs: MAX_CPU_MS_CEILING } as const;

interface FixtureCase {
  name: string;
  markdown: string;
  rule: string;
}
const fixtures = JSON.parse(
  readFileSync(join(__dirname, "../../../../fixtures/kb/xss-fixtures.json"), "utf8"),
) as { reject: FixtureCase[]; accept: FixtureCase[]; rejectText: FixtureCase[] };

// Token-like values are assembled at runtime so no secret-shaped literal is committed.
const AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE";
const SK_TOKEN = "sk-" + "proj-" + "a1B2c3D4e5F6g7H8i9J0";
const GH_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const JWT =
  "eyJhbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0" + "." + "abcDEF123_-xyz";
const PEM = "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----";

describe("content guard", () => {
  describe("scanSecrets", () => {
    it.each([
      ["private key block", PEM, "secret.private_key"],
      ["private JSON Web Key", '{"kty":"EC","crv":"P-256","d":"' + "A1b2C3d4_-".repeat(5) + '"}', "secret.private_key"],
      ["openssh private key", "-----BEGIN " + "OPENSSH PRIVATE KEY-----", "secret.private_key"],
      ["aws access key id", `key ${AWS_KEY} here`, "secret.aws_access_key"],
      ["sk token", `token: ${SK_TOKEN}`, "secret.api_token"],
      ["ghp token", `x ${GH_TOKEN} y`, "secret.api_token"],
      ["jwt", `Authorization ${JWT}`, "secret.jwt"],
      ["credentialed url", "postgres://admin:hunter2@db.internal:5432/app", "secret.credentialed_url"],
    ])("detects %s and names the rule", (_name, text, rule) => {
      expect(scanSecrets(text)).toEqual({ rule });
    });

    it("never echoes the offending value", () => {
      const result = scanSecrets(`a ${SK_TOKEN} b`);
      expect(JSON.stringify(result)).not.toContain(SK_TOKEN);
      expect(Object.keys(result as object)).toEqual(["rule"]);
    });

    it("returns null for ordinary text", () => {
      expect(scanSecrets("# Notes\n\nsk-learn is a library, ask-me-anything, see https://example.com/a:b")).toBeNull();
      expect(scanSecrets("https://user@example.com/path")).toBeNull();
    });

    it("scans code fences too", () => {
      expect(scanSecrets("```\n" + AWS_KEY + "\n```")).toEqual({ rule: "secret.aws_access_key" });
    });

    // each shape at its full size (k = 1) and at 1/8 of it, with the full guard's verdict on the large one
    const PATHOLOGICAL: Array<[string, (k: number) => string, string]> = [
      ["eyJ repeated", (k) => "eyJ".repeat(150_000 * k), COMPLEXITY_RULE],
      ["sk- repeated", (k) => "sk-".repeat(150_000 * k), "secret.api_token"],
      ["a run", (k) => "a".repeat(450_000 * k), COMPLEXITY_RULE],
      ["ghp_ repeated", (k) => "ghp_".repeat(120_000 * k), "secret.api_token"],
      ["-----BEGIN repeated", (k) => "-----BEGIN ".repeat(40_000 * k), COMPLEXITY_RULE],
      [":// repeated", (k) => "://".repeat(150_000 * k), COMPLEXITY_RULE],
      ["a run :// b run", (k) => "a".repeat(200_000 * k) + "://" + "b".repeat(200_000 * k), COMPLEXITY_RULE],
      ["AKIA repeated", (k) => "AKIA".repeat(100_000 * k), "secret.aws_access_key"],
      ["eyJ. repeated", (k) => "eyJ.".repeat(100_000 * k), COMPLEXITY_RULE],
    ];

    // linear about 8x, quadratic about 64x (AC-03, CPU-time ratio)
    it.each(PATHOLOGICAL)("runs in linear time on pathological input: %s", (name, make, verdict) => {
      const small = make(1 / 8);
      const large = make(1);
      const scaling = measureScaling(() => scanSecrets(small), () => scanSecrets(large), { samples: 5, maxRatio: 32 });
      recordScaling(`kb.content-guard.scan-secrets.${name}`, scaling, { chars: large.length });
      expect(scaling.ratio).toBeLessThan(32);
      // the full guard's verdict, pinned: a CPU-time deadline at the ceiling gives the same answer on any runner
      const guard = timeMs(() => validateContent(large, CPU_CEILING));
      recordMetric(`kb.content-guard.validate.${name}`, guard.ms, "ms", { context: { chars: large.length } });
      expect(guard.result).toEqual({ rule: verdict });
    });

    // refused by the complexity bound: the refusal itself stays linear (deadline and models give the same rule)
    it.each(PATHOLOGICAL.filter(([, , verdict]) => verdict === COMPLEXITY_RULE))(
      "refuses pathological input in linear time: %s (8x the input, ratio)",
      (name, make) => {
        const small = make(1 / 8);
        const large = make(1);
        const refusal = measureScaling(() => validateContent(small, CPU_CEILING), () => validateContent(large, CPU_CEILING), {
          samples: 5,
          warmup: 1,
          maxRatio: 32,
        });
        recordScaling(`kb.content-guard.validate-scaling.${name}`, refusal, { chars: large.length });
        expect(refusal.ratio).toBeLessThan(32);
      },
    );
  });

  describe("validateContent", () => {
    it("runs the secret scan on content", () => {
      expect(validateContent(`see ${GH_TOKEN}`)).toEqual({ rule: "secret.api_token" });
    });

    describe("shared XSS fixtures", () => {
      it.each(fixtures.reject.map((f) => [f.name, f.markdown, f.rule]))("rejects %s", (_n, markdown, rule) => {
        expect(validateContent(markdown)).toEqual({ rule });
      });
      it.each(fixtures.accept.map((f) => [f.name, f.markdown]))("accepts %s", (_n, markdown) => {
        expect(validateContent(markdown)).toBeNull();
      });
      it.each(fixtures.rejectText.map((f) => [f.name, f.markdown, f.rule]))("rejects %s", (_n, markdown, rule) => {
        expect(validateContent(markdown)).toEqual({ rule });
      });
    });

    it("rejects bidi controls U+202A-202E and U+2066-2069", () => {
      for (const cp of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
        expect(validateContent(`a${String.fromCodePoint(cp)}b`)).toEqual({ rule: "content.bidi_control" });
      }
    });

    it("keeps ZWJ and ZWNJ, rejects U+200B U+2060 U+FEFF", () => {
      expect(validateContent("a‍b")).toBeNull();
      expect(validateContent("a‌b")).toBeNull();
      for (const cp of [0x200b, 0x2060, 0xfeff]) {
        expect(validateContent(`a${String.fromCodePoint(cp)}b`)).toEqual({ rule: "content.zero_width" });
      }
    });

    it("reports the rule only, never the text", () => {
      const result = validateContent("<script>secret-marker</script>");
      expect(JSON.stringify(result)).not.toContain("secret-marker");
    });

    it("accepts a used reference definition with title case differences", () => {
      expect(validateContent("[Text][Ref]\n\n[ref]: https://example.com")).toBeNull();
      expect(validateContent("[ref]\n\n[ref]: https://example.com")).toBeNull();
      expect(validateContent("[ref][]\n\n[ref]: https://example.com")).toBeNull();
    });

    it("rejects an unused definition among used ones", () => {
      expect(validateContent("[a]\n\n[a]: https://a.example\n[b]: https://b.example")).toEqual({
        rule: "content.unused_reference",
      });
    });
  });

  describe("validateTitle", () => {
    it("accepts a normal title with emoji (ZWJ is rejected in titles)", () => {
      expect(validateTitle("Planning 2026")).toBeNull();
      expect(validateTitle("Tutorial \uD83D\uDC69\uD83D\uDC67")).toBeNull();
    });

    it.each([0x200b, 0x200c, 0x200d, 0x2060, 0xfeff].map((cp) => [`U+${cp.toString(16).toUpperCase()}`, cp] as const))(
      "rejects zero-width %s",
      (_name, cp) => {
        expect(validateTitle(`a${String.fromCodePoint(cp)}b`)).toEqual({ rule: "title.zero_width" });
      },
    );

    it("rejects bidi controls", () => {
      expect(validateTitle("a‮b")).toEqual({ rule: "title.bidi_control" });
      expect(validateTitle("a⁧b")).toEqual({ rule: "title.bidi_control" });
    });

    it("rejects every tag character, including a flag sequence", () => {
      expect(validateTitle("a󠁉b")).toEqual({ rule: "title.tag_character" });
      expect(validateTitle("🏴󠁧󠁿")).toEqual({ rule: "title.tag_character" });
    });

    it("applies the secret scan", () => {
      expect(validateTitle(AWS_KEY)).toEqual({ rule: "secret.aws_access_key" });
    });
  });

  describe("parseMarkdown", () => {
    it("yields top-level tokens whose raw slices rebuild the input", () => {
      const md = "# H\n\npara one\nline two\n\n- a\n  - nested\n- b\n\n```js\ncode\n```\n\n| a |\n| - |\n| 1 |\n";
      const tokens = parseMarkdown(md);
      expect(tokens.map((t) => t.raw).join("")).toBe(md);
      expect(tokens.filter((t) => t.type !== "space").map((t) => t.type)).toEqual([
        "heading",
        "paragraph",
        "list",
        "code",
        "table",
      ]);
    });

    it("keeps link reference definitions in the raw slices", () => {
      const md = "para\n\n[a]: https://example.com\n\n[x][a]\r\n";
      const tokens = parseMarkdown(md);
      expect(tokens.map((t) => t.raw).join("")).toBe(md);
      expect(tokens.some((t) => t.type === "def" && t.raw.includes("[a]: https://example.com"))).toBe(true);
      expect(Object.keys(tokens.links)).toEqual(["a"]);
    });

    it("is deterministic", () => {
      const md = "a\n\n[x]: https://example.com\n\n> q";
      expect(parseMarkdown(md)).toEqual(parseMarkdown(md));
    });
  });
});
