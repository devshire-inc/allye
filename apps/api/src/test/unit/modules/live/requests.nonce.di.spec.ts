import "reflect-metadata";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import { ConfigModule } from "@nestjs/config";
import { LiveRequestNonce } from "../../../../modules/live/requests/nonce.js";

/**
 * ALY-268.9 correction: LiveRequestNonce must receive the REAL ConfigService through Nest (a `Pick<ConfigService,"get">` constructor
 * type emits `Object` and injects nothing, which made every request not answerable in production).
 */
const KEY = "throwaway-test-key-0123456789-abcdefghij"; // 41 chars, not a secret
const SUBJECT = { id: "r", user_id: "u", hash: "a".repeat(64), expires_at: new Date("2026-10-30T12:00:00.000Z") };

async function nonceWith(values: Record<string, string>): Promise<LiveRequestNonce> {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, ignoreEnvVars: true, load: [() => values] })],
    providers: [LiveRequestNonce],
  }).compile();
  return moduleRef.get(LiveRequestNonce);
}

describe("LiveRequestNonce dependency injection", () => {
  it("reads LIVE_REQUEST_NONCE_KEY from the real ConfigService: usable, issues and verifies", async () => {
    const nonce = await nonceWith({ LIVE_REQUEST_NONCE_KEY: KEY });
    expect(nonce.usable()).toBe(true);
    const issued = nonce.issue(SUBJECT);
    expect(issued).toMatch(/^[0-9a-f]{64}$/);
    expect(nonce.verify(SUBJECT, issued)).toBe(true);
    expect(nonce.verify(SUBJECT, "0".repeat(64))).toBe(false);
    expect(nonce.verify({ ...SUBJECT, user_id: "other" }, issued)).toBe(false);
  });

  it.each([
    ["no key", {}],
    ["a short key", { LIVE_REQUEST_NONCE_KEY: "short" }],
    ["a 31 character key", { LIVE_REQUEST_NONCE_KEY: "k".repeat(31) }],
  ])("%s: not usable, issues nothing, verifies nothing", async (_name, values) => {
    const nonce = await nonceWith(values);
    expect(nonce.usable()).toBe(false);
    expect(nonce.issue(SUBJECT)).toBeNull();
    expect(nonce.verify(SUBJECT, "0".repeat(64))).toBe(false);
  });
});

describe("architecture: an @Optional() constructor parameter typed with Pick<> needs @Inject", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return path.endsWith(".ts") ? [path] : [];
    });
  }
  it("src/modules/live and src/modules/agent-runs have none (they would inject nothing)", () => {
    const offenders: string[] = [];
    for (const dir of ["src/modules/live", "src/modules/agent-runs"]) {
      for (const file of sources(dir)) {
        const text = readFileSync(file, "utf8");
        for (const m of text.matchAll(/@Optional\(\)\s+(?!@Inject)(?:private\s+|public\s+|protected\s+)?(?:readonly\s+)?\w+\??:\s*Pick</g)) offenders.push(`${file}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
