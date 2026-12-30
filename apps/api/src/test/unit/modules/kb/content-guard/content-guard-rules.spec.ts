import * as crypto from "crypto";
import { Lexer } from "marked";
import {
  COMPLEXITY_RULE,
  KB_CONTENT_RULES,
  MAX_CPU_MS_CEILING,
  scanSecrets,
  validateContent,
  validateTitle,
} from "../../../../../modules/kb/content-guard/index.js";
import { lexForRules } from "../../../../../modules/kb/content-guard/markdown.js";
import type { KbContentRuleName } from "../../../../../modules/kb/content-guard/index.js";
import { measureScaling, recordMetric, recordScaling, timeMs } from "../../../../test-metrics.js";

/** Guard options for pinned verdicts: a CPU-time deadline at the ceiling, never reached by a loaded runner's waits. */
const CPU_CEILING = { clock: "cpu", maxCpuMs: MAX_CPU_MS_CEILING } as const;

const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const tags = (text: string): string =>
  Array.from(text)
    .map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0)))
    .join("");
const hex = (n: number): string => `U+${n.toString(16).toUpperCase().padStart(4, "0")}`;
const ALNUM = "aB3dE5gH7jK9mN1pQ2sT4uV6wX8yZ0cF";
const alnum = (n: number): string => ALNUM.repeat(Math.ceil(n / ALNUM.length)).slice(0, n);
const token = (n: number): string => (alnum(n) + "_-".repeat(n)).slice(0, n).replace(/(.{7})./g, "$1_");

describe("invisible characters (D-08, AC-54)", () => {
  const invisible = [0x200e, 0x200f, 0x061c, 0x2061, 0x2062, 0x2063, 0x2064, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0x00ad, 0x034f, 0x3164, 0x115f, 0x1160];

  it.each(invisible.map((c) => [hex(c), c] as const))("rejects %s in content and titles", (_name, code) => {
    expect(validateContent(`a${cp(code)}b`)).toEqual({ rule: "content.invisible_character" });
    expect(validateTitle(`a${cp(code)}b`)).toEqual({ rule: "title.invisible_character" });
  });

  it("rejects it inside code too", () => {
    expect(validateContent("```\nx‎y\n```")).toEqual({ rule: "content.invisible_character" });
  });

  it("variation selectors U+E0100-U+E01EF are always rejected", () => {
    for (const code of [0xe0100, 0xe0150, 0xe01ef]) {
      expect(validateContent(`a${cp(code)}`)).toEqual({ rule: "content.variation_selector" });
      expect(validateContent(`\u{1F600}${cp(code)}`)).toEqual({ rule: "content.variation_selector" });
      expect(validateTitle(`a${cp(code)}`)).toEqual({ rule: "title.variation_selector" });
    }
    expect(validateContent(`a${cp(0xe01f0)}`)).toBeNull(); // outside the listed range, nothing else matches
  });

  describe("U+FE00-U+FE0F only after an emoji", () => {
    it("accepts VS16 and VS15 right after an emoji", () => {
      expect(validateContent("heart ❤️ and \u{1F600}️")).toBeNull();
      expect(validateContent("text style ❤︎")).toBeNull();
      expect(validateTitle("Plan ❤️")).toBeNull();
    });

    it("accepts a keycap sequence", () => {
      expect(validateContent("1️⃣ and #️⃣ and *️⃣")).toBeNull();
    });

    it.each([
      ["after a letter", "a️"],
      ["after a digit without a keycap", "1️"],
      ["after a letter with a keycap mark", "a️⃣"],
      ["in a CJK context", "一︀"],
      ["at the start", "️"],
      ["twice after an emoji", "❤️️"],
      ["after a space", "❤ ️"],
    ])("rejects %s", (_name, text) => {
      expect(validateContent(text)).toEqual({ rule: "content.variation_selector" });
      expect(validateTitle(text)).toEqual({ rule: "title.variation_selector" });
    });
  });

  describe("joiners in content", () => {
    it("keeps single ZWJ and ZWNJ between characters", () => {
      expect(validateContent("\u{1F469}‍\u{1F469}‍\u{1F467}")).toBeNull();
      expect(validateContent("می‌خواهم")).toBeNull();
      expect(validateContent("a‍b‍c‌d")).toBeNull();
    });

    it.each([
      ["two ZWJ", "a‍‍b"],
      ["two ZWNJ", "a‌‌b"],
      ["ZWJ then ZWNJ", "a‍‌b"],
      ["ZWNJ then ZWJ", "a‌‍b"],
      ["a long run", "a" + "‍".repeat(50) + "b"],
    ])("rejects %s", (_name, text) => {
      expect(validateContent(text)).toEqual({ rule: "content.joiner_run" });
    });

    it("titles reject every joiner", () => {
      expect(validateTitle("a‍b")).toEqual({ rule: "title.zero_width" });
      expect(validateTitle("a‌b")).toEqual({ rule: "title.zero_width" });
    });
  });

  it("table entries stay one line each (rule tables are data)", () => {
    // the tables are module constants; this documents that a new range is one entry:
    expect(KB_CONTENT_RULES).toContain("content.invisible_character");
    expect(KB_CONTENT_RULES).toContain("content.variation_selector");
    expect(KB_CONTENT_RULES).toContain("content.joiner_run");
  });
});

describe("new secret rules (AC-26, D-23)", () => {
  const cases: Array<{ name: string; rule: string; hit: string; miss: string[] }> = [
    {
      name: "Stripe live keys",
      rule: "secret.stripe_key",
      hit: "sk_live_" + alnum(16),
      miss: ["sk_live_" + alnum(15), "SK_LIVE_" + alnum(16), "sk_test_" + alnum(16), "the sk_live_ prefix is documented"],
    },
    {
      name: "Stripe publishable live keys",
      rule: "secret.stripe_key",
      hit: "pk_live_" + alnum(24),
      miss: ["pk_live_" + alnum(15), "PK_live_" + alnum(16)],
    },
    {
      name: "Slack bot tokens",
      rule: "secret.slack_token",
      hit: "xoxb-123456789012-1234567890123-" + alnum(24),
      miss: ["xoxb-" + "1234567-9", "XOXB-123456789012-1234567890123", "xoxb- tokens look like this"],
    },
    {
      name: "Slack user tokens",
      rule: "secret.slack_token",
      hit: "xoxp-" + "1234567890",
      miss: ["xoxp-" + "123456789", "xoxa-1234567890123"],
    },
    {
      name: "Google API keys",
      rule: "secret.google_api_key",
      hit: "AIza" + token(35),
      miss: ["AIza" + token(34), "aiza" + token(35), "AIzaSy is the prefix"],
    },
    {
      name: "npm tokens",
      rule: "secret.npm_token",
      hit: "npm_" + alnum(36),
      miss: ["npm_" + alnum(35), "NPM_" + alnum(36), "npm_config_registry", "set npm_ vars"],
    },
    {
      name: "GitLab tokens",
      rule: "secret.gitlab_token",
      hit: "glpat-" + token(20),
      miss: ["glpat-" + token(19), "GLPAT-" + token(20), "glpat- prefix"],
    },
  ];

  it.each(cases)("$name: detects the shape and its near misses pass", ({ rule, hit, miss }) => {
    expect(scanSecrets(`token ${hit} end`)).toEqual({ rule });
    expect(scanSecrets(hit)).toEqual({ rule });
    for (const text of miss) expect(scanSecrets(text)).toBeNull();
  });

  it("applies to titles and content", () => {
    expect(validateTitle("npm_" + alnum(36))).toEqual({ rule: "secret.npm_token" });
    expect(validateContent("```\nglpat-" + token(20) + "\n```")).toEqual({ rule: "secret.gitlab_token" });
  });

  it("runs on the percent-decoded link target and the joiner-stripped view", () => {
    expect(validateContent("[x](https://a.example/?k=%78oxb-1234567890-abcdefghij)")).toEqual({ rule: "secret.slack_token" });
    expect(scanSecrets("xoxb-12345‍67890-abcdef")).toEqual({ rule: "secret.slack_token" });
    expect(scanSecrets("sk_li‍ve_" + alnum(16))).toEqual({ rule: "secret.stripe_key" });
  });

  describe("PEM private key body without a header (real DER keys)", () => {
    const wrap = (text: string, width: number): string => (text.match(new RegExp(`.{1,${width}}`, "g")) ?? []).join("\n");
    const der = (key: crypto.KeyObject, type: "pkcs1" | "pkcs8" | "sec1"): string =>
      key.export({ type, format: "der" } as crypto.KeyExportOptions<"der">).toString("base64");
    const rsa1024 = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
    const rsa2048 = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const p256 = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "P-384" });
    const ed = crypto.generateKeyPairSync("ed25519");
    const privateBodies: Array<[string, string]> = [
      ["RSA-1024 PKCS#1", der(rsa1024.privateKey, "pkcs1")],
      ["RSA-1024 PKCS#8", der(rsa1024.privateKey, "pkcs8")],
      ["RSA-2048 PKCS#1", der(rsa2048.privateKey, "pkcs1")],
      ["RSA-2048 PKCS#8", der(rsa2048.privateKey, "pkcs8")],
      ["EC P-256 SEC1", der(p256.privateKey, "sec1")],
      ["EC P-256 PKCS#8", der(p256.privateKey, "pkcs8")],
      ["EC P-384 SEC1", der(p384.privateKey, "sec1")],
      ["EC P-384 PKCS#8", der(p384.privateKey, "pkcs8")],
      ["Ed25519 PKCS#8", der(ed.privateKey, "pkcs8")],
    ];

    it.each(privateBodies)("%s is rejected in every layout", (_name, body) => {
      const layouts: Record<string, string> = {
        unwrapped: body,
        wrapped64: wrap(body, 64),
        wrapped40: wrap(body, 40),
        wrapped100: wrap(body, 100),
        quoted: wrap(body, 64).split("\n").map((l) => `> ${l}`).join("\n"),
        listed: wrap(body, 64).split("\n").map((l, i) => (i === 0 ? `- ${l}` : `  ${l}`)).join("\n"),
        blankSeparated: wrap(body, 64).split("\n").join("\n\n"),
        escaped: wrap(body, 64).split("\n").join("\\n"),
        inlineCode: "`" + body + "`",
        tableCell: `| key |\n| - |\n| ${body} |`,
        indented: wrap(body, 64).split("\n").map((l) => `    ${l}`).join("\r\n"),
        inProse: `Here is the key ${body} please rotate it.`,
      };
      for (const [layout, text] of Object.entries(layouts)) {
        expect({ layout, verdict: scanSecrets(text) }).toEqual({ layout, verdict: { rule: "secret.pem_body" } });
      }
    });

    it("keeps certificates, public keys and CSRs saveable", () => {
      const spki = rsa2048.publicKey.export({ type: "spki", format: "der" }).toString("base64");
      const pkcs1Public = rsa2048.publicKey.export({ type: "pkcs1", format: "der" }).toString("base64");
      const ecPublic = p256.publicKey.export({ type: "spki", format: "der" }).toString("base64");
      // certificate / CSR shaped DER: SEQUENCE { SEQUENCE { ... } ... } with random content
      const body = crypto.randomBytes(560);
      const certificate = Buffer.concat([Buffer.from([0x30, 0x82, 0x02, 0x70, 0x30, 0x82, 0x01, 0xd8, 0xa0, 0x03, 0x02, 0x01, 0x02]), body]).toString("base64");
      const csr = Buffer.concat([Buffer.from([0x30, 0x82, 0x02, 0x1b, 0x30, 0x82, 0x01, 0x03, 0x02, 0x01, 0x00]), body]).toString("base64");
      for (const [label, base64] of [["certificate", certificate], ["csr", csr], ["spki", spki], ["pkcs1 public", pkcs1Public], ["ec public", ecPublic]] as const) {
        const doc = `Install the file:\n\n-----BEGIN ${label.toUpperCase()}-----\n${wrap(base64, 64)}\n-----END ${label.toUpperCase()}-----\n`;
        expect({ label, verdict: validateContent(doc) }).toEqual({ label, verdict: null });
        expect({ label, verdict: scanSecrets(base64) }).toEqual({ label, verdict: null });
      }
    });

    it("accepts near misses", () => {
      const body = der(rsa1024.privateKey, "pkcs8");
      expect(scanSecrets(body.slice(0, 40))).toBeNull(); // too short to be a key
      expect(scanSecrets(wrap("MII" + alnum(300), 64))).toBeNull(); // MII but not a DER private key head
      expect(scanSecrets("The word Mission and MIIEvQIBADANBgkq are not a key")).toBeNull();
    });
  });

  describe("sk- tokens versus prose", () => {
    it.each([
      "ask-whatever-you-want-2024-ok",
      "flask-sqlalchemy-1234-extension",
      "risk-register-2024-q3-summary",
      "see the task-queue-worker-process-pool docs",
    ])("passes kebab slug %s", (text) => {
      expect(scanSecrets(text)).toBeNull();
    });

    it("passes placeholders made of one repeated character", () => {
      expect(scanSecrets("sk-" + "x".repeat(40))).toBeNull();
      expect(scanSecrets("ghp_" + "x".repeat(40))).toBeNull();
      expect(scanSecrets("set OPENAI_API_KEY=sk-" + "0".repeat(32))).toBeNull();
    });

    it("keeps rejecting real shapes, and the spec AWS example", () => {
      expect(scanSecrets("Xsk-" + alnum(24))).toEqual({ rule: "secret.api_token" });
      expect(scanSecrets("sk-proj-" + alnum(24))).toEqual({ rule: "secret.api_token" });
      expect(scanSecrets("AKIAIOSFODNN7EXAMPLE")).toEqual({ rule: "secret.aws_access_key" });
    });
  });

  // each shape at 500 KB (k = 1) and at 1/8 of it, with the full guard's verdict on the large one
  const NEW_SHAPES: Array<[string, (k: number) => string, string]> = [
    ["xoxb- repeated", (k) => "xoxb-".repeat(100_000 * k), "secret.slack_token"],
    ["sk_live_ repeated", (k) => "sk_live_".repeat(62_500 * k), COMPLEXITY_RULE],
    ["AIza repeated", (k) => "AIza".repeat(125_000 * k), "secret.google_api_key"],
    ["glpat- repeated", (k) => "glpat-".repeat(83_000 * k), "secret.gitlab_token"],
    ["npm_ repeated", (k) => "npm_".repeat(125_000 * k), COMPLEXITY_RULE],
    ["MII base64 lines", (k) => ("MII" + "A".repeat(61) + "\n").repeat(7_000 * k), COMPLEXITY_RULE],
    ["base64 lines", (k) => ("A".repeat(64) + "\n").repeat(7_800 * k), COMPLEXITY_RULE],
    ["MII then one base64 run", (k) => "MII" + "A".repeat(499_000 * k), COMPLEXITY_RULE],
    ["M run", (k) => "M".repeat(499_000 * k), COMPLEXITY_RULE],
    ["MIIE lines with quote markers", (k) => ("MIIE" + "A".repeat(60) + " > ").repeat(7_000 * k), COMPLEXITY_RULE],
    ["escaped newlines", (k) => "\\n".repeat(200_000 * k), COMPLEXITY_RULE],
    ["= run", (k) => "=".repeat(500_000 * k), COMPLEXITY_RULE],
    ["79-character base64 lines", (k) => ("A".repeat(79) + "\n").repeat(6_000 * k), COMPLEXITY_RULE],
  ];

  // linear about 8x, quadratic about 64x (AC-03, CPU-time ratio)
  it.each(NEW_SHAPES)("stays linear at 500 KB on the new shapes: %s", (name, make, verdict) => {
    const small = make(1 / 8);
    const large = make(1);
    const scaling = measureScaling(() => scanSecrets(small), () => scanSecrets(large), { samples: 5, maxRatio: 32 });
    recordScaling(`kb.content-guard.rules.scan-secrets.${name}`, scaling, { chars: large.length });
    expect(scaling.ratio).toBeLessThan(32);
    // the full guard's verdict, pinned: a CPU-time deadline at the ceiling gives the same answer on any runner
    const guard = timeMs(() => validateContent(large, CPU_CEILING));
    recordMetric(`kb.content-guard.rules.validate.${name}`, guard.ms, "ms", { context: { chars: large.length } });
    expect(guard.result).toEqual({ rule: verdict });
  });

  // refused by the complexity bound: the refusal itself stays linear (deadline and models give the same rule)
  it.each(NEW_SHAPES.filter(([, , verdict]) => verdict === COMPLEXITY_RULE))(
    "refuses the new shapes in linear time: %s (8x the input, ratio)",
    (name, make) => {
      const small = make(1 / 8);
      const large = make(1);
      const refusal = measureScaling(() => validateContent(small, CPU_CEILING), () => validateContent(large, CPU_CEILING), {
        samples: 5,
        warmup: 1,
        maxRatio: 32,
      });
      recordScaling(`kb.content-guard.rules.validate-scaling.${name}`, refusal, { chars: large.length });
      expect(refusal.ratio).toBeLessThan(32);
    },
  );
});

describe("non-string input fails closed (G)", () => {
  it.each([[undefined], [null], [42], [{}], [["a"]], [Buffer.from("a")], [Symbol("s")]])("rejects %p without throwing", (value) => {
    const input = value as unknown as string;
    expect(() => validateContent(input)).not.toThrow();
    expect(validateContent(input)).toEqual({ rule: "content.invalid_input" });
    expect(validateTitle(input)).toEqual({ rule: "content.invalid_input" });
    expect(scanSecrets(input)).toEqual({ rule: "content.invalid_input" });
  });

  it("keeps the documented AWS no-boundary false positive", () => {
    expect(scanSecrets("ABCAKIA" + "A".repeat(16) + "Z")).toEqual({ rule: "secret.aws_access_key" });
  });
});

describe("consumer contract (H)", () => {
  const link = /^(?:https?:\/\/[^/\\?#]|mailto:.|kb-page:[2-9A-HJ-NP-Za-km-np-z]{10}(?:#.*)?$|kb-attachment:[0-9a-f-]{36}$|#)/i;
  const judged = (target: string): string => decodeURIComponent(target).replace(/[\s\u0000-\u001f\u007f-\u009f]/g, "");
  const hasStructureViolation = (tokens: unknown): boolean => {
    if (Array.isArray(tokens)) return tokens.some(hasStructureViolation);
    if (tokens === null || typeof tokens !== "object") return false;
    const t = tokens as { type?: string; href?: string; tokens?: unknown; items?: unknown; header?: unknown; rows?: unknown };
    if (t.type === "html") return true;
    if (t.type === "image") return !/^kb-attachment:[0-9a-f-]{36}$/i.test(judged(t.href ?? ""));
    if (t.type === "link") {
      let target: string;
      try {
        target = judged(t.href ?? "");
      } catch {
        return true;
      }
      if (!link.test(target) || /["<>`]/.test(target)) return true;
    }
    return [t.tokens, t.items, t.header, t.rows].some((child) => child !== undefined && hasStructureViolation(child));
  };

  it("lexes exactly like plain marked.lex and agrees with an independent reference verdict (seeded corpus)", () => {
    let state = 0x7a3e19c5;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const id = "3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90";
    const fragments = [
      "plain text", "**bold** and _em_", "`code <b>`", "[ok](https://example.com/a)", "[bad](javascript:alert(1))", "[rel](../x)",
      "[page](kb-page:abcdefghjk#sec)", `![img](kb-attachment:${id})`, "![remote](https://evil.example/p.png)", "<b>inline</b>",
      "<div>block</div>", "<!-- c -->", "- item", "> quote", "# Heading", "```\n<script>x</script>\n```", "| a | b |\n| - | - |\n| <i>x</i> | y |",
      "[enc](%6Aavascript:alert(1))", "[mail](mailto:a@b.example)", "[frag](#top)", "<https://example.com>", "[x](//host)", "&lt;script&gt;",
    ];
    const separators = [" ", "\n", "\n\n", "\r\n"];
    for (let n = 0; n < 1500; n += 1) {
      const parts = Math.floor(random() * 5) + 1;
      let md = "";
      for (let p = 0; p < parts; p += 1) md += pick(fragments) + pick(separators);
      const normalized = md.replace(/\r\n|\r/g, "\n");
      const plain = new Lexer({ gfm: true, breaks: false, pedantic: false }).lex(normalized);
      const mine = lexForRules(md);
      expect(JSON.stringify(mine.tokens)).toBe(JSON.stringify(plain));
      const verdict = validateContent(md);
      const structural = verdict !== null && /^content\.(html_|link_target|image_target)/.test(verdict.rule);
      expect(structural).toBe(hasStructureViolation(plain));
    }
  });
});

describe("rule names (I)", () => {
  const id = "3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90";
  // one input per rule: the table must cover the exported union exactly
  const table: Record<KbContentRuleName, () => string | null> = {
    "secret.private_key": () => "-----BEGIN PRIVATE KEY-----",
    "secret.pem_body": () =>
      crypto.generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    "secret.aws_access_key": () => "AKIA" + "A".repeat(16),
    "secret.api_token": () => "ghp_" + alnum(36),
    "secret.stripe_key": () => "sk_live_" + alnum(16),
    "secret.slack_token": () => "xoxb-1234567890",
    "secret.google_api_key": () => "AIza" + alnum(35),
    "secret.npm_token": () => "npm_" + alnum(36),
    "secret.gitlab_token": () => "glpat-" + alnum(20),
    "secret.jwt": () => "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc",
    "secret.credentialed_url": () => "https://user:pw@host.example",
    "content.html_block": () => "<div>x</div>",
    "content.html_inline": () => "a <b>x</b>",
    "content.html_comment": () => "<!-- x -->",
    "content.image_target": () => "![x](https://a.example/p.png)",
    "content.link_target": () => "[x](javascript:alert(1))",
    "content.unused_reference": () => "[a]: https://a.example",
    "content.duplicate_reference": () => "[a]\n\n[a]: https://a.example\n[a]: https://b.example",
    "content.bidi_control": () => "a‮b",
    "content.zero_width": () => "a​b",
    "content.invisible_character": () => "a­b",
    "content.variation_selector": () => "a️",
    "content.joiner_run": () => "a‍‍b",
    "content.tag_character": () => "a" + tags("x"),
    "content.invalid_input": () => null,
    "limit.content_complexity": () => ">".repeat(5000),
    "limit.content_size": () => "a".repeat(2_000_001),
    "limit.content_busy": () => null, // produced by the isolated pool only (see content-guard-isolated.spec.ts)
    "limit.content_unavailable": () => null, // idem
    "title.bidi_control": () => "a‮b",
    "title.zero_width": () => "a​b",
    "title.invisible_character": () => "a­b",
    "title.variation_selector": () => "a️",
    "title.tag_character": () => "a" + tags("x"),
  };

  it("covers every exported rule name and produces exactly that name", () => {
    expect(Object.keys(table).sort()).toEqual([...KB_CONTENT_RULES].sort());
    for (const rule of KB_CONTENT_RULES) {
      const input = table[rule]();
      if (rule === "limit.content_busy" || rule === "limit.content_unavailable") continue;
      const verdict =
        rule === "content.invalid_input"
          ? validateContent(undefined as unknown as string)
          : rule.startsWith("title.")
            ? validateTitle(input as string)
            : validateContent(input as string);
      expect(verdict).toEqual({ rule });
    }
    expect(id).toHaveLength(36);
  });

  it("every violation returned in the other suites is a known name", () => {
    const known = new Set<string>(KB_CONTENT_RULES);
    const samples = [
      validateContent("<b>"),
      validateContent("[x](kb-page:abcdefghjl)"),
      validateContent(">".repeat(5000)),
      validateTitle("‮"),
      scanSecrets("sk-" + alnum(30)),
    ];
    for (const verdict of samples) expect(known.has((verdict as { rule: string }).rule)).toBe(true);
  });
});
