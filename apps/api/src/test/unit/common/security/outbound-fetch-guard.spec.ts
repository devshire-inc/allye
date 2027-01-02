import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * BR-02 (ALY-96): server code fetches a URL derived from user input or from a
 * third-party response only through src/common/security/safe-fetch.ts. This is
 * a grep-style guard: any outbound-HTTP token in src (tests excluded) outside
 * the helper and the fixed-host allowlist below fails the build.
 */

const SRC = join(__dirname, "../../../..");
const HELPER = "common/security/safe-fetch.ts";

/** Fixed-host callers: the host never comes from user input or a third party. */
const FIXED_HOST_ALLOWLIST: Record<string, string> = {
  "access/challenge/challenge.service.ts": "challenges.cloudflare.com (fixed constant VERIFY_URL)",
  "modules/skills/skills.service.ts":
    "api.github.com (fixed host); download_url goes through safe-fetch",
  "modules/kb/attachments/supabase-kb-object-storage.ts":
    "Supabase signed URL for the configured project, redirect: error",
  "common/client-ip/with-forwarded-ip.ts":
    "global.fetch of the Supabase clients (ALY-226): supabase-js supplies the configured project URL; the wrapper only adds the sb-forwarded-for header",
  "common/mail/mail.service.ts":
    "api.resend.com (fixed constant RESEND_EMAILS_URL, ALY-225); the body is a rendered template, never a user-supplied URL",
  "modules/billing/billing-client.ts":
    "the https origin of the operator setting BILLING_URL (ALY-380 D-143), redirect: error, 10 s timeout, at most 64 KB read; the path is fixed but for the organization id",
  "modules/live/push/push.service.ts":
    "push service endpoints (ALY-268 AC-22): allow-listed hosts only, DNS public-address check at subscribe and at send, connection pinned to the validated address, no redirects, 5 s timeout; web-push library transport",
  "modules/llm/infrastructure/openrouter-llm.adapter.ts":
    "OpenRouter fixed base URL, redirect: error",
  "modules/llm/infrastructure/openrouter-embedding.adapter.ts":
    "OpenRouter fixed base URL, redirect: error",
  "modules/llm/infrastructure/openrouter-qwen-embedding.adapter.ts":
    "OpenRouter fixed base URL, redirect: error",
};

const OUTBOUND_TOKENS: ReadonlyArray<readonly [string, RegExp]> = [
  ["fetch(", /(^|[^\w.$])fetch\s*\(/],
  ["globalThis.fetch", /globalThis\.fetch/],
  ["axios", /\baxios\b/],
  ["@nestjs/axios", /@nestjs\/axios/],
  ["HttpService", /\bHttpService\b/],
  ["node:http(s) import", /(?:from|require\()\s*["'](?:node:)?https?2?["']/],
  ["undici", /\bundici\b/],
  ["node-fetch", /["']node-fetch["']/],
  ["got", /(?:from|require\()\s*["']got["']/],
  ["net.connect", /\bnet\.(?:connect|createConnection)\s*\(/],
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return full === join(SRC, "test") ? [] : sourceFiles(full);
    }
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

function tokensIn(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return OUTBOUND_TOKENS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

describe("outbound fetch guard (ALY-96 BR-02)", () => {
  const files = sourceFiles(SRC).map((full) => ({
    full,
    rel: relative(SRC, full).split(sep).join("/"),
  }));

  it("scans the production source tree", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some((f) => f.rel === HELPER)).toBe(true);
    expect(files.some((f) => f.rel.startsWith("test/"))).toBe(false);
  });

  it("finds no outbound HTTP call outside the helper and the fixed-host allowlist", () => {
    const offenders = files
      .filter((f) => f.rel !== HELPER && !(f.rel in FIXED_HOST_ALLOWLIST))
      .map((f) => ({ file: f.rel, tokens: tokensIn(f.full) }))
      .filter((f) => f.tokens.length > 0);

    expect(offenders).toEqual([]);
  });

  it("keeps every allowlist entry real and still outbound", () => {
    for (const rel of Object.keys(FIXED_HOST_ALLOWLIST)) {
      const file = files.find((f) => f.rel === rel);
      expect(file).toBeDefined();
      expect(tokensIn(file!.full).length).toBeGreaterThan(0);
    }
  });

  it("recognizes each token form (the guard itself works)", () => {
    const samples: Record<string, string> = {
      "fetch(": "await fetch(url)",
      "globalThis.fetch": "const f = globalThis.fetch;",
      axios: 'import axios from "axios";',
      "@nestjs/axios": 'import { X } from "@nestjs/axios";',
      HttpService: "constructor(private http: HttpService) {}",
      "node:http(s) import": 'import https from "node:https";',
      undici: 'import { request } from "undici";',
      "node-fetch": 'import f from "node-fetch";',
      got: 'import got from "got";',
      "net.connect": "net.connect(80, host)",
    };
    for (const [name, pattern] of OUTBOUND_TOKENS) {
      expect(pattern.test(samples[name])).toBe(true);
    }
    expect(OUTBOUND_TOKENS.find(([n]) => n === "fetch(")![1].test("boundedFetch(x)")).toBe(false);
    expect(OUTBOUND_TOKENS.find(([n]) => n === "fetch(")![1].test("batch-fetch 1-hop")).toBe(false);
  });

  it("keeps the API-catalog and GitHub download paths on the helper", () => {
    const catalog = readFileSync(join(SRC, "modules/api-catalog/api-catalog.service.ts"), "utf8");
    const skills = readFileSync(join(SRC, "modules/skills/skills.service.ts"), "utf8");
    expect(catalog).toContain("safe-fetch.js");
    expect(skills).toContain("safe-fetch.js");
  });
});
