import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  MAX_TITLE_CHARS,
  inlineCost,
  inlineProfile,
  parseMarkdown,
  scanSecrets,
  setWorkerFileForTests,
  shutdownValidationPool,
  validateContent,
  validateContentIsolated,
  validateTitle,
} from "../../../../../modules/kb/content-guard/index.js";

const GENEROUS = { maxCpuMs: 10_000 };
const BASE62 = "aB3dE5gH7jK9mN1pQ2sT4uV6wX8yZ0cFhLrWvXbNqRtYiOeUoPlKjHgFdSaMnBvCxZ";
const base62 = (n: number): string => BASE62.repeat(Math.ceil(n / BASE62.length)).slice(0, n);

describe("credentialed URLs versus ports (B1)", () => {
  it.each([
    "http://localhost:4873/@scope/pkg",
    "https://api.example.com:8443/users/@me",
    "https://mastodon.social:443/@user",
    "https://host:8080/api?email=a@b.example",
  ])("accepts %s", (url) => {
    expect(scanSecrets(url)).toBeNull();
    expect(validateContent(`see ${url} now`)).toBeNull();
  });

  it.each([
    "postgres://user:password@host/db",
    "https://user:pa:ss@host.example",
    "https://:pw@host.example",
    "https://user:pa/ss@host.example",
    "mongodb+srv://u:p@cluster.example/app",
  ])("keeps rejecting %s", (url) => {
    expect(scanSecrets(url)).toEqual({ rule: "secret.credentialed_url" });
  });
});

describe("sk- inside Title-Case slugs (B2)", () => {
  const slugs = [
    "Task-Management-System-Overview",
    "Risk-Adjusted-Return-Metrics",
    "Disk-Encryption-Key-Management-Guide",
    "Ask-Me-Anything-About-Everything-Today",
    "https://example.com/wiki/Task-Management-System-Overview",
  ];

  it.each(slugs)("accepts %s in content and titles", (slug) => {
    expect(validateContent(slug)).toBeNull();
    expect(validateTitle(slug)).toBeNull();
  });

  it("still rejects real token shapes", () => {
    const tokens = [
      "sk-" + base62(48),
      "sk-proj-" + base62(40),
      "Xsk-" + base62(32),
      "ask-" + base62(30),
      "task-proj-" + base62(36),
      "xsk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz",
      "sk-ant-api03-" + base62(60),
      "disk-" + base62(24),
      "risk-" + base62(26) + "-" + base62(10),
      "SK-sk-" + base62(22),
    ];
    for (const token of tokens) {
      expect({ token: token.slice(0, 8), verdict: scanSecrets(token) }).toEqual({
        token: token.slice(0, 8),
        verdict: { rule: "secret.api_token" },
      });
    }
  });
});

describe("loosened inline caps (A1-A3)", () => {
  it("accepts large sparse paragraphs", () => {
    const prose = "word ".repeat(6700); // 33.5 KB
    const wrapped = Array.from({ length: 600 }, (_v, i) => `line ${i} of a hard wrapped paragraph that keeps going on`).join("\n");
    const links = Array.from({ length: 30 }, (_v, i) => `[link ${i}](https://example.com/${i})`).join(" ") + " " + "text ".repeat(7000);
    for (const input of [prose, wrapped, links]) {
      expect(input.length).toBeGreaterThan(32_768);
      expect(validateContent(input, GENEROUS)).toBeNull();
      expect(parseMarkdown(input, GENEROUS).length).toBeGreaterThan(0);
    }
  });

  it("accepts code-span heavy text under the 8 KB / 256 runs rule", () => {
    const spans = Array.from({ length: 40 }, (_v, i) => `use \`option_${i}\` with care`).join(" and ") + " ".repeat(1) + "x".repeat(4000);
    const terms = Array.from({ length: 100 }, (_v, i) => `**term${i}**: definition with \`code${i}\``).join("\n");
    for (const input of [spans, terms]) expect(validateContent(input, GENEROUS)).toBeNull();
  });

  it("does not count intraword underscores as delimiter runs, and accepts identifier-heavy paragraphs", () => {
    const row = (n: number): string => Array.from({ length: n }, (_v, i) => `user_account_id_${i}`).join(" ");
    const docs = [
      Array.from({ length: 30 }, () => row(100)).join("\n\n"),
      Array.from({ length: 30 }, () => row(150)).join("\n\n"),
      Array.from({ length: 100 }, () => row(100)).join("\n\n"),
      row(300),
    ];
    for (const doc of docs) expect(validateContent(doc, GENEROUS)).toBeNull();
    for (const text of ["a_b_c_d", "snake_case", "__init__ and _a_b", "user_account_id_7"]) {
      expect(inlineProfile(text).delimiterRuns).toBeLessThanOrEqual(3);
    }
    // one very long word full of underscores is quadratic in marked and priced as such
    const word = inlineProfile("a_".repeat(2000));
    expect(word.intrawordSquares).toBeGreaterThan(3_000_000);
    expect(inlineCost(word)).toBeGreaterThan(50_000);
  });
});

describe("titles, options and the worker pool (A4-A8)", () => {
  afterEach(async () => {
    setWorkerFileForTests(null);
    await shutdownValidationPool();
  });

  it("caps titles in the guard itself", () => {
    expect(validateTitle("a".repeat(MAX_TITLE_CHARS))).toBeNull();
    expect(validateTitle("a".repeat(MAX_TITLE_CHARS + 1))).toEqual({ rule: "limit.content_size" });
  });

  it("parseMarkdown normalises null and hostile options", () => {
    expect(() => parseMarkdown("# a\n", null as unknown as undefined)).not.toThrow();
    const hostile = {
      get maxCpuMs(): number {
        throw new Error("boom");
      },
    };
    expect(parseMarkdown("# a\n", hostile).length).toBeGreaterThan(0);
    expect(parseMarkdown("# a\n", 5 as unknown as undefined).length).toBeGreaterThan(0);
  });

  it("answers limit.content_unavailable when the worker file is missing (not a content limit)", async () => {
    setWorkerFileForTests("/nonexistent/path/content-guard.worker.js");
    expect(await validateContentIsolated("# hi\n", { timeoutMs: 5000 })).toEqual({ rule: "limit.content_unavailable" });
    setWorkerFileForTests(null);
    await shutdownValidationPool();
    expect(await validateContentIsolated("# hi\n", { timeoutMs: 10_000 })).toBeNull();
  }, 60_000);

  it("reuses one content-hash-named worker cache dir (per user) instead of one per module instance", async () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const root = path.join(os.tmpdir(), `kb-guard-${uid}`);
    const randomNamed = (): string[] =>
      fs.readdirSync(os.tmpdir()).filter((name) => /^kb-guard-worker-[A-Za-z0-9]{6}$/.test(name));
    const before = randomNamed();
    expect(await validateContentIsolated("# hi\n", { timeoutMs: 10_000 })).toBeNull();
    expect(randomNamed()).toEqual(before);
    const hashed = fs.readdirSync(root).filter((name) => /^worker-[0-9a-f]{16}$/.test(name));
    expect(hashed.length).toBeGreaterThanOrEqual(1);
    expect(fs.statSync(root).mode & 0o022).toBe(0);
  }, 60_000);
});
