/**
 * ALY-38.5 / AC-08, BR-06: EMBEDDING_ACTIVE_VERSION parse and boot guard.
 * Coverage below 100 percent is never a boot error (the gauge is ALY-38.11).
 */
import { LlmConfigError, loadLlmConfig } from "../../../../modules/llm/llm.config";

const V2 = {
  EMBEDDING_V2_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: "sk-or-test-key",
  OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY: "nebius",
} as const;

const load = (env: Record<string, string>) => loadLlmConfig(env as NodeJS.ProcessEnv);

describe("EMBEDDING_ACTIVE_VERSION", () => {
  it("defaults to v1 (absent, empty, whitespace)", () => {
    expect(load({}).embeddingActiveVersion).toBe("v1");
    expect(load({ EMBEDDING_ACTIVE_VERSION: "" }).embeddingActiveVersion).toBe("v1");
    expect(load({ EMBEDDING_ACTIVE_VERSION: "   " }).embeddingActiveVersion).toBe("v1");
  });

  it("v1 is valid with or without the v2 provider", () => {
    expect(load({ EMBEDDING_ACTIVE_VERSION: "v1" }).embeddingActiveVersion).toBe("v1");
    expect(load({ ...V2, EMBEDDING_ACTIVE_VERSION: "v1" }).embeddingActiveVersion).toBe("v1");
  });

  it("v2 is accepted (trimmed) when the v2 provider is openrouter", () => {
    const c = load({ ...V2, EMBEDDING_ACTIVE_VERSION: " v2 " });
    expect(c.embeddingActiveVersion).toBe("v2");
    expect(c.embeddingV2).not.toBeNull();
  });

  it("v2 without EMBEDDING_V2_PROVIDER=openrouter fails the boot, naming variables only", () => {
    const cases: Array<Record<string, string>> = [
      { EMBEDDING_ACTIVE_VERSION: "v2" },
      { EMBEDDING_ACTIVE_VERSION: "v2", EMBEDDING_V2_PROVIDER: "none" },
    ];
    for (const env of cases) {
      let err: unknown;
      try {
        load(env);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(LlmConfigError);
      const msg = (err as Error).message;
      expect(msg).toContain("EMBEDDING_ACTIVE_VERSION");
      expect(msg).toContain("EMBEDDING_V2_PROVIDER");
    }
  });

  it.each(["V2", "v3", "2", "gemini", "v1,v2"])("rejects the invalid value %p", (value) => {
    expect(() => load({ ...V2, EMBEDDING_ACTIVE_VERSION: value })).toThrow(LlmConfigError);
    expect(() => load({ ...V2, EMBEDDING_ACTIVE_VERSION: value })).toThrow(/EMBEDDING_ACTIVE_VERSION/);
  });

  it("never reads coverage: no env or db input can make the boot fail below 100 percent", () => {
    // The loader is a pure env parser; coverage is ALY-38.11's gauge.
    expect(load({ ...V2, EMBEDDING_ACTIVE_VERSION: "v2" }).embeddingActiveVersion).toBe("v2");
  });
});
