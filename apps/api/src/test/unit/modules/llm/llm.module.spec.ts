/**
 * ALY-37.4 — typed LLM config and flag selection in LlmModule (AC-17, AC-07, AC-21).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ConfigModule } from "@nestjs/config";
import { LlmModule } from "../../../../modules/llm/llm.module";
import { LLM_PORT } from "../../../../modules/llm/ports/llm.port";
import { EMBEDDING_PORT } from "../../../../modules/llm/ports/embedding.port";
import { VersionedEmbeddingPort } from "../../../../modules/llm/infrastructure/versioned-embedding.port";

/** EMBEDDING_PORT is the version router (ALY-38.7); the v1 chain is its `v1`. */
const v1Of = (port: unknown) => {
  expect(port).toBeInstanceOf(VersionedEmbeddingPort);
  return (port as VersionedEmbeddingPort).v1;
};
import { LimitedLlmPort } from "../../../../modules/llm/infrastructure/limited-llm.port";
import {
  LimitedEmbeddingPort,
  RetryingEmbeddingPort,
} from "../../../../modules/llm/infrastructure/retrying-embedding.port";
import { GeminiEmbeddingAdapter } from "../../../../modules/llm/infrastructure/gemini-embedding.adapter";
import { LLM_CONFIG, loadLlmConfig } from "../../../../modules/llm/llm.config";
import { OpenRouterEmbeddingAdapter } from "../../../../modules/llm/infrastructure/openrouter-embedding.adapter";
import {
  canaryVectorHash,
  computeEmbeddingConfigHash,
  hashReport,
  type EmbeddingAttestation,
} from "../../../../modules/llm/infrastructure/embedding-attestation";
import { GeminiLlmAdapter } from "../../../../modules/llm/infrastructure/gemini-llm.adapter";
import { OpenRouterLlmAdapter } from "../../../../modules/llm/infrastructure/openrouter-llm.adapter";

const KEYS = [
  "LLM_CHAT_PROVIDER",
  "EMBEDDING_PROVIDER",
  "OPENROUTER_API_KEY",
  "OPENROUTER_USER_HASH_SALT",
  "OPENROUTER_MODEL",
  "OPENROUTER_PROVIDER_ONLY",
  "OPENROUTER_MAX_PRICE_PROMPT",
  "OPENROUTER_MAX_PRICE_COMPLETION",
  "OPENROUTER_FALLBACKS_VERIFIED",
  "OPENROUTER_FALLBACK_MODELS",
  "OPENROUTER_REASONING",
  "LLM_LIMITER_MAX_CONCURRENT",
  "LLM_LIMITER_MAX_QUEUE",
  "LLM_LIMITER_RETRY_AFTER_MS",
  "LLM_TENANT_MAX_SHARE",
  "LLM_TENANT_DAILY_SPEND_CAP_USD",
  "EMBEDDING_BOUND_MS",
  "EMBEDDING_BATCH_BOUND_MS",
  "EMBEDDING_V2_PREFLIP_BOUND_MS",
  "LLM_HOLD_BOUND_MS",
  "OPENROUTER_EMBEDDING_MODEL",
  "OPENROUTER_EMBEDDING_PROVIDER_ONLY",
  "OPENROUTER_EMBEDDING_TASK_TYPE_FIELD",
  "EMBEDDING_CANARY_FAILURES",
  "EMBEDDING_CANARY_INTERVAL_MS",
];
const OR_ENV = {
  OPENROUTER_API_KEY: "sk-or-test-key",
  OPENROUTER_USER_HASH_SALT: "test-salt-0123456789abcdef",
  OPENROUTER_MODEL: "google/gemini-2.5-flash",
  OPENROUTER_PROVIDER_ONLY: "google-vertex",
  OPENROUTER_MAX_PRICE_PROMPT: "0.5",
  OPENROUTER_MAX_PRICE_COMPLETION: "3",
};

describe("loadLlmConfig", () => {
  it("defaults both flags to direct and needs no OpenRouter setting", () => {
    const c = loadLlmConfig({} as NodeJS.ProcessEnv);
    expect(c.chatProvider).toBe("direct");
    expect(c.embeddingProvider).toBe("direct");
    expect(c.openrouter).toBeNull();
  });

  it("parses a full OpenRouter chat config with safe defaults", () => {
    const c = loadLlmConfig({ LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV } as NodeJS.ProcessEnv);
    expect(c.chatProvider).toBe("openrouter");
    expect(c.openrouter?.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(c.openrouter?.chat.model).toBe("google/gemini-2.5-flash");
    expect(c.openrouter?.chat.providerOnly).toEqual(["google-vertex"]);
    expect(c.openrouter?.chat.reasoning).toBe("low");
    expect(c.openrouter?.chat.maxPrice).toEqual({ prompt: 0.5, completion: 3 });
    expect(c.openrouter?.chat.models).toEqual([]);
  });

  it.each([
    ["an unknown chat flag", { LLM_CHAT_PROVIDER: "gemini" }],
    ["an unknown embedding flag", { EMBEDDING_PROVIDER: "x" }],
    ["openrouter chat without a key", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_API_KEY: "" }],
    ["openrouter embeddings without the embedding settings", { EMBEDDING_PROVIDER: "openrouter", ...OR_ENV }],
    ["openrouter chat without a salt", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_USER_HASH_SALT: "" }],
    ["a too short salt", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_USER_HASH_SALT: "short" }],
    ["a salt with whitespace", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_USER_HASH_SALT: "has space in the salt value" }],
    ["openrouter chat without a model", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_MODEL: "" }],
    ["openrouter chat without a pinned list", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_PROVIDER_ONLY: "" }],
    ["openrouter chat without max price", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_MAX_PRICE_PROMPT: "" }],
    ["a non-numeric max price", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_MAX_PRICE_COMPLETION: "abc" }],
    ["a non boolean verified flag", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_FALLBACKS_VERIFIED: "yes" }],
    ["a bad reasoning value", { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_REASONING: "high" }],
  ])("fails fast on %s", (_n, env) => {
    expect(() => loadLlmConfig(env as NodeJS.ProcessEnv)).toThrow();
  });

  it("names EMBEDDING_PROVIDER and ALY-37.9 when openrouter embeddings have no committed record", () => {
    expect(() =>
      loadLlmConfig({
        EMBEDDING_PROVIDER: "openrouter",
        ...OR_ENV,
        OPENROUTER_EMBEDDING_MODEL: "google/gemini-embedding-001",
        OPENROUTER_EMBEDDING_PROVIDER_ONLY: "google-vertex",
        OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "task_type",
      } as NodeJS.ProcessEnv),
    ).toThrow(/EMBEDDING_PROVIDER.*ALY-37\.9/);
  });

  it("always uses the OpenRouter constant base URL and ignores removed variables", () => {
    const c = loadLlmConfig({
      LLM_CHAT_PROVIDER: "openrouter",
      ...OR_ENV,
      OPENROUTER_BASE_URL: "https://evil.example.com/api/v1",
      OPENROUTER_ALLOWED_MODELS: "evil/model",
      OPENROUTER_ALLOWED_PROVIDERS: "evil",
    } as NodeJS.ProcessEnv);
    expect(c.openrouter?.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(c.openrouter?.chat.allowedModels).toEqual(["google/gemini-2.5-flash"]);
  });

  it("gates fallback models behind OPENROUTER_FALLBACKS_VERIFIED", () => {
    const base = { LLM_CHAT_PROVIDER: "openrouter", ...OR_ENV, OPENROUTER_FALLBACK_MODELS: "google/gemini-2.5-flash-lite" };
    expect(loadLlmConfig(base as NodeJS.ProcessEnv).openrouter?.chat.models).toEqual([]);
    const v = loadLlmConfig({ ...base, OPENROUTER_FALLBACKS_VERIFIED: "true" } as NodeJS.ProcessEnv);
    expect(v.openrouter?.chat.models).toEqual(["google/gemini-2.5-flash-lite"]);
    expect(v.openrouter?.chat.allowedModels).toEqual([
      "google/gemini-2.5-flash",
      "google/gemini-2.5-flash-lite",
    ]);
  });

  it("never echoes the api key or salt in a validation error", () => {
    try {
      loadLlmConfig({
        LLM_CHAT_PROVIDER: "openrouter",
        ...OR_ENV,
        OPENROUTER_USER_HASH_SALT: "has space salt value 123",
      } as NodeJS.ProcessEnv);
      throw new Error("expected throw");
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("sk-or-test-key");
      expect(String((e as Error).message)).not.toContain("has space salt value 123");
    }
  });
});

/** LLM_PORT is the Limited decorator over the adapter chosen at boot. */
const innerOf = (port: unknown) => {
  expect(port).toBeInstanceOf(LimitedLlmPort);
  return (port as LimitedLlmPort).inner;
};

describe("limits config (ALY-37.5)", () => {
  it("has safe defaults", () => {
    expect(loadLlmConfig({} as NodeJS.ProcessEnv).limits).toEqual({
      maxConcurrent: 32,
      maxQueue: 64,
      retryAfterMs: 1000,
      tenantMaxShare: 0.5,
      dailySpendCapUsd: 0,
      embeddingTenantDailyTokenCap: 2_000_000,
      embeddingTenantCapMode: "log",
      embeddingBoundMs: 8000,
      embeddingBatchBoundMs: 120000,
      embeddingV2PreflipBoundMs: 3000,
      holdBoundMs: 120000,
    });
  });

  describe('EMBEDDING_V2_PREFLIP_BOUND_MS (ALY-38.12)', () => {
    const load = (e: Record<string, string>) => loadLlmConfig(e as NodeJS.ProcessEnv).limits;

    it('parses an explicit value up to EMBEDDING_BOUND_MS', () => {
      expect(load({ EMBEDDING_V2_PREFLIP_BOUND_MS: '1500' }).embeddingV2PreflipBoundMs).toBe(1500);
      expect(
        load({ EMBEDDING_BOUND_MS: '5000', EMBEDDING_V2_PREFLIP_BOUND_MS: '5000' }).embeddingV2PreflipBoundMs,
      ).toBe(5000);
    });

    it('the default is clamped to a smaller EMBEDDING_BOUND_MS instead of failing boot', () => {
      expect(load({ EMBEDDING_BOUND_MS: '2000' }).embeddingV2PreflipBoundMs).toBe(2000);
    });

    it('rejects a value above EMBEDDING_BOUND_MS, naming only variables', () => {
      expect(() =>
        load({ EMBEDDING_BOUND_MS: '4000', EMBEDDING_V2_PREFLIP_BOUND_MS: '4001' }),
      ).toThrow(/EMBEDDING_V2_PREFLIP_BOUND_MS.*EMBEDDING_BOUND_MS/);
    });

    it.each(['0', '-1', 'abc', '1e3', '0x10', '60001', '1.5'])('rejects %s', (v) => {
      expect(() => load({ EMBEDDING_V2_PREFLIP_BOUND_MS: v })).toThrow(/EMBEDDING_V2_PREFLIP_BOUND_MS/);
    });
  });

  describe("embeddings tenant cap (ALY-223.5)", () => {
    const load = (e: Record<string, string>) => loadLlmConfig(e as NodeJS.ProcessEnv).limits;

    it("parses the cap and the mode", () => {
      expect(
        load({ EMBEDDINGS_TENANT_DAILY_TOKEN_CAP: "500", EMBEDDINGS_TENANT_CAP_MODE: "enforce" }),
      ).toMatchObject({ embeddingTenantDailyTokenCap: 500, embeddingTenantCapMode: "enforce" });
      expect(load({ EMBEDDINGS_TENANT_DAILY_TOKEN_CAP: "0" }).embeddingTenantDailyTokenCap).toBe(0);
    });

    it.each([
      ["EMBEDDINGS_TENANT_CAP_MODE", "block"],
      ["EMBEDDINGS_TENANT_CAP_MODE", "ENFORCE"],
      ["EMBEDDINGS_TENANT_DAILY_TOKEN_CAP", "-1"],
      ["EMBEDDINGS_TENANT_DAILY_TOKEN_CAP", "1.5"],
      ["EMBEDDINGS_TENANT_DAILY_TOKEN_CAP", "abc"],
    ])("rejects %s=%s naming only the variable", (name, v) => {
      expect(() => load({ [name]: v })).toThrow(new RegExp(name));
    });
  });

  it("parses overrides", () => {
    const c = loadLlmConfig({
      LLM_LIMITER_MAX_CONCURRENT: "4",
      LLM_LIMITER_MAX_QUEUE: "0",
      LLM_TENANT_MAX_SHARE: "1",
      LLM_TENANT_DAILY_SPEND_CAP_USD: "2.5",
      EMBEDDING_BOUND_MS: "5000",
      EMBEDDING_BATCH_BOUND_MS: "30000",
      LLM_HOLD_BOUND_MS: "45000",
    } as NodeJS.ProcessEnv);
    expect(c.limits).toMatchObject({
      maxConcurrent: 4,
      maxQueue: 0,
      tenantMaxShare: 1,
      dailySpendCapUsd: 2.5,
      embeddingBoundMs: 5000,
      embeddingBatchBoundMs: 30000,
      holdBoundMs: 45000,
    });
  });

  it.each([
    ["LLM_LIMITER_MAX_CONCURRENT", "0"],
    ["LLM_LIMITER_MAX_QUEUE", "-1"],
    ["LLM_TENANT_MAX_SHARE", "1.5"],
    ["LLM_TENANT_MAX_SHARE", "0"],
    ["LLM_TENANT_DAILY_SPEND_CAP_USD", "-1"],
    ["EMBEDDING_BOUND_MS", "abc"],
    ["LLM_LIMITER_MAX_CONCURRENT", "0x20"],
    ["LLM_LIMITER_MAX_CONCURRENT", "1e3"],
    ["LLM_LIMITER_MAX_CONCURRENT", "1001"],
    ["LLM_LIMITER_MAX_QUEUE", "10001"],
    ["LLM_LIMITER_RETRY_AFTER_MS", "60001"],
    ["LLM_TENANT_DAILY_SPEND_CAP_USD", "1e308"],
    ["LLM_TENANT_DAILY_SPEND_CAP_USD", "1000001"],
    ["LLM_TENANT_DAILY_SPEND_CAP_USD", "NaN"],
    ["LLM_TENANT_MAX_SHARE", "0x1"],
    ["EMBEDDING_BOUND_MS", "60001"],
    ["EMBEDDING_BOUND_MS", "1e3"],
    ["EMBEDDING_BATCH_BOUND_MS", "600001"],
    ["EMBEDDING_BATCH_BOUND_MS", "-5"],
    ["EMBEDDING_BATCH_BOUND_MS", "0x10"],
    ["LLM_HOLD_BOUND_MS", "0"],
    ["LLM_HOLD_BOUND_MS", "600001"],
    ["LLM_HOLD_BOUND_MS", "1e3"],
    ["LLM_HOLD_BOUND_MS", "-1"],
  ])("fails fast on %s=%s", (k, v) => {
    expect(() => loadLlmConfig({ [k]: v } as NodeJS.ProcessEnv)).toThrow(new RegExp(k));
  });
});

describe("LlmModule flag selection (AC-17)", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const boot = async () => {
    const m = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }), LlmModule],
    }).compile();
    return m;
  };

  it("resolves LLM_PORT to the Gemini adapter by default", async () => {
    const m = await boot();
    expect(innerOf(m.get(LLM_PORT))).toBeInstanceOf(GeminiLlmAdapter);
  });

  it("resolves LLM_PORT to the Gemini adapter when set to direct", async () => {
    process.env.LLM_CHAT_PROVIDER = "direct";
    const m = await boot();
    expect(innerOf(m.get(LLM_PORT))).toBeInstanceOf(GeminiLlmAdapter);
  });

  it("resolves LLM_PORT to the OpenRouter adapter when LLM_CHAT_PROVIDER=openrouter", async () => {
    process.env.LLM_CHAT_PROVIDER = "openrouter";
    Object.assign(process.env, OR_ENV);
    const m = await boot();
    expect(innerOf(m.get(LLM_PORT))).toBeInstanceOf(OpenRouterLlmAdapter);
  });

  it("fails boot when openrouter is selected without a key", async () => {
    process.env.LLM_CHAT_PROVIDER = "openrouter";
    await expect(boot()).rejects.toThrow();
  });

  it("reads the flag once at boot: a later env change needs a restart", async () => {
    const m = await boot();
    process.env.LLM_CHAT_PROVIDER = "openrouter";
    Object.assign(process.env, OR_ENV);
    expect(innerOf(m.get(LLM_PORT))).toBeInstanceOf(GeminiLlmAdapter);
    const restarted = await boot();
    expect(innerOf(restarted.get(LLM_PORT))).toBeInstanceOf(OpenRouterLlmAdapter);
  });

  it("warns once at boot, naming only the variable, when openrouter runs without a spend cap", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      process.env.LLM_CHAT_PROVIDER = "openrouter";
      Object.assign(process.env, OR_ENV);
      await boot();
      const msgs = warn.mock.calls.map((c) => String(c[0]));
      const hit = msgs.filter((m) => m.includes("LLM_TENANT_DAILY_SPEND_CAP_USD"));
      expect(hit).toHaveLength(1);
      expect(hit[0]).not.toContain("sk-or-test-key");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn about the cap on the direct provider or when a cap is set", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      await boot();
      process.env.LLM_CHAT_PROVIDER = "openrouter";
      Object.assign(process.env, OR_ENV);
      process.env.LLM_TENANT_DAILY_SPEND_CAP_USD = "5";
      await boot();
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes("LLM_TENANT_DAILY_SPEND_CAP_USD")),
      ).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("decorates EMBEDDING_PORT as Retrying(Limited(Gemini adapter))", async () => {
    const m = await boot();
    const port = v1Of(m.get(EMBEDDING_PORT));
    expect(port).toBeInstanceOf(RetryingEmbeddingPort);
    const limited = (port as RetryingEmbeddingPort).inner;
    expect(limited).toBeInstanceOf(LimitedEmbeddingPort);
    expect((limited as LimitedEmbeddingPort).inner).toBeInstanceOf(GeminiEmbeddingAdapter);
  });
});

describe("LlmModule embedding composition (ALY-37.9, AC-16, AC-17)", () => {
  const MODEL = "google/gemini-embedding-001";
  const CONFIG_HASH = computeEmbeddingConfigHash({
    model: MODEL,
    dimensions: 768,
    providerOnly: ["google-vertex"],
    taskTypeField: "task_type",
  });
  const CANARY = (() => {
    const raw = Array.from({ length: 768 }, (_, i) => Math.sin(i + 1));
    const n = Math.sqrt(raw.reduce((a, x) => a + x * x, 0));
    return raw.map((x) => (x / n) * 0.8);
  })();
  const REPORT =
    `---\nstatus: measured\nmodel_id: ${MODEL}\nconfig_hash: ${CONFIG_HASH}\n` +
    `served_model: ${MODEL}\nnorm_expected: 0.8\ncanary_hash: ${canaryVectorHash(CANARY)}\n---\n\n# parity\n`;
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "llm-module-"));
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const env = (extra: Record<string, string> = {}) =>
    ({
      EMBEDDING_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "sk-or-test-key",
      OPENROUTER_EMBEDDING_MODEL: MODEL,
      OPENROUTER_EMBEDDING_PROVIDER_ONLY: "google-vertex",
      OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "task_type",
      ...extra,
    }) as NodeJS.ProcessEnv;

  function writeRecord(): { recordPath: string; reportPath: string } {
    const recordPath = path.join(dir, "rec.json");
    const reportPath = path.join(dir, "parity.md");
    fs.writeFileSync(reportPath, REPORT);
    const rec: EmbeddingAttestation = {
      version: 1,
      reportHash: hashReport(REPORT),
      modelId: MODEL,
      servedModel: MODEL,
      dimensions: 768,
      pinnedProviders: ["google-vertex"],
      providerReported: true,
      taskTypeField: "task_type",
      date: "2026-10-10",
      configHash: computeEmbeddingConfigHash({
        model: MODEL,
        dimensions: 768,
        providerOnly: ["google-vertex"],
        taskTypeField: "task_type",
      }),
      norm: { expected: 0.8, tolerance: 0.03 },
      canary: {
        text: "canary",
        vector: CANARY,
        vectorHash: canaryVectorHash(CANARY),
        minCosine: 0.99,
      },
      parity: {
        n: 200,
        meanCosine: 0.999,
        top5Agreement: 0.99,
        thresholds: { meanCosine: 0.995, top5Agreement: 0.95 },
      },
    };
    fs.writeFileSync(recordPath, JSON.stringify(rec));
    return { recordPath, reportPath };
  }

  const bootWith = async (config: ReturnType<typeof loadLlmConfig>) => {
    const m = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }), LlmModule],
    })
      .overrideProvider(LLM_CONFIG)
      .useValue(config)
      .compile();
    return m;
  };

  it("direct keeps Retrying(Limited(Gemini)) and builds no OpenRouter adapter", async () => {
    const m = await bootWith(loadLlmConfig({} as NodeJS.ProcessEnv));
    const limited = (v1Of(m.get(EMBEDDING_PORT)) as RetryingEmbeddingPort).inner as LimitedEmbeddingPort;
    expect(limited.inner).toBeInstanceOf(GeminiEmbeddingAdapter);
  });

  it("openrouter with a valid record wires Retrying(Limited(OpenRouter adapter)) and no Gemini behind it", async () => {
    const config = loadLlmConfig(env(), { attestation: writeRecord() });
    const m = await bootWith(config);
    const port = v1Of(m.get(EMBEDDING_PORT)) as RetryingEmbeddingPort;
    expect(port).toBeInstanceOf(RetryingEmbeddingPort);
    const limited = port.inner as LimitedEmbeddingPort;
    expect(limited).toBeInstanceOf(LimitedEmbeddingPort);
    expect(limited.inner).toBeInstanceOf(OpenRouterEmbeddingAdapter);
    expect(limited.inner).not.toBeInstanceOf(GeminiEmbeddingAdapter);
    // Chat stays on its own flag.
    expect(innerOf(m.get(LLM_PORT))).toBeInstanceOf(GeminiLlmAdapter);
  });

  it("runs the canary lifecycle through Nest and stops it on close", async () => {
    jest.useFakeTimers();
    // No network: the init probe goes through this stub (it must fail, harmlessly).
    const realFetch = globalThis.fetch;
    const stub = jest.fn(async () => {
      throw new Error("offline");
    });
    globalThis.fetch = stub as unknown as typeof fetch;
    try {
      // Baseline: timers other modules (rate limiter) own on the direct path.
      const direct = await bootWith(loadLlmConfig({} as NodeJS.ProcessEnv));
      await direct.init();
      const base = jest.getTimerCount();
      await direct.close();
      expect(jest.getTimerCount()).toBe(0);

      const config = loadLlmConfig(env(), { attestation: writeRecord() });
      const m = await bootWith(config);
      const before = jest.getTimerCount();
      await m.init();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10);
      expect(stub).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(base + 1); // the canary interval only
      await m.close();
      expect(jest.getTimerCount()).toBe(0);
      expect(before).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      jest.useRealTimers();
    }
  });

  it("without a record the config load fails, so no module is ever built", () => {
    expect(() => loadLlmConfig(env(), { attestation: { recordPath: path.join(dir, "x.json"), reportPath: path.join(dir, "x.md") } })).toThrow(
      /EMBEDDING_PROVIDER/,
    );
  });
});
