/**
 * ALY-38.7 (D-04, D-09): v2 configuration, boot without the ALY-37 attestation,
 * the Gemini-via-OpenRouter guard intact, Nest wiring and buildEmbeddingV2Port.
 */
import { ConfigModule } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { Global, Module } from "@nestjs/common";
import { PrismaService } from "../../../../database/prisma.service";
import { LlmModule } from "../../../../modules/llm/llm.module";
import { LLM_CONFIG, loadLlmConfig } from "../../../../modules/llm/llm.config";
import { EMBEDDING_PORT } from "../../../../modules/llm/ports/embedding.port";
import { VersionedEmbeddingPort, buildEmbeddingV2Port } from "../../../../modules/llm/infrastructure/versioned-embedding.port";
import { RetryingEmbeddingPort, LimitedEmbeddingPort } from "../../../../modules/llm/infrastructure/retrying-embedding.port";
import { OpenRouterQwenEmbeddingAdapter } from "../../../../modules/llm/infrastructure/openrouter-qwen-embedding.adapter";
import { GeminiEmbeddingAdapter } from "../../../../modules/llm/infrastructure/gemini-embedding.adapter";
import { RateLimiter } from "../../../../modules/llm/infrastructure/rate-limiter";
import { TenantQuota } from "../../../../modules/llm/infrastructure/tenant-quota";
import { createFakeEmbeddingPort } from "../../../mocks";
import { recordMetric } from "../../../test-metrics";
import {
  EmbeddingError,
  EmbeddingVersionUnavailableError,
} from "../../../../modules/llm/ports/embedding.port";

const V2 = {
  EMBEDDING_V2_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: "sk-or-test-key",
  OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY: "nebius",
} as const;

const vec = (seed: number) => Array.from({ length: 768 }, (_, i) => Math.sin(seed + i + 1) * 0.05);

describe("loadLlmConfig v2", () => {
  it("defaults to none and builds nothing", () => {
    const c = loadLlmConfig({} as NodeJS.ProcessEnv);
    expect(c.embeddingV2).toBeNull();
    expect(buildEmbeddingV2Port(c)).toBeNull();
  });

  it("explicit none stays off", () => {
    expect(loadLlmConfig({ EMBEDDING_V2_PROVIDER: "none" } as NodeJS.ProcessEnv).embeddingV2).toBeNull();
  });

  it("boots without any attestation record (default paths, no record shipped)", () => {
    const c = loadLlmConfig({ ...V2 } as NodeJS.ProcessEnv);
    expect(c.embeddingProvider).toBe("direct");
    expect(c.embeddingGateway).toBeNull();
    expect(c.embeddingV2).toEqual({
      apiKey: "sk-or-test-key",
      baseUrl: "https://openrouter.ai/api/v1",
      providerOnly: ["nebius"],
    });
  });

  it("works alongside chat on OpenRouter", () => {
    const c = loadLlmConfig({
      ...V2,
      LLM_CHAT_PROVIDER: "openrouter",
      OPENROUTER_USER_HASH_SALT: "test-salt-0123456789abcdef",
      OPENROUTER_MODEL: "google/gemini-2.5-flash",
      OPENROUTER_PROVIDER_ONLY: "google-vertex",
      OPENROUTER_MAX_PRICE_PROMPT: "0.5",
      OPENROUTER_MAX_PRICE_COMPLETION: "3",
    } as NodeJS.ProcessEnv);
    expect(c.embeddingV2?.providerOnly).toEqual(["nebius"]);
    expect(c.openrouter?.chat.providerOnly).toEqual(["google-vertex"]);
  });

  it.each([
    ["missing pin", { OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY: "" }, /OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY/],
    ["blank pin", { OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY: "  " }, /OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY/],
    ["invalid pin entry", { OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY: "ok,bad;entry" }, /OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY/],
    ["missing key", { OPENROUTER_API_KEY: "" }, /OPENROUTER_API_KEY/],
    ["key with whitespace", { OPENROUTER_API_KEY: "a b" }, /OPENROUTER_API_KEY/],
    ["unknown provider", { EMBEDDING_V2_PROVIDER: "direct" }, /EMBEDDING_V2_PROVIDER/],
  ])("fails the boot on %s", (_n, over, re) => {
    expect(() => loadLlmConfig({ ...V2, ...over } as NodeJS.ProcessEnv)).toThrow(re);
  });

  it("does not reuse the v1 pin and ignores a model override (model is a constant)", () => {
    const c = loadLlmConfig({
      ...V2,
      OPENROUTER_EMBEDDING_PROVIDER_ONLY: "google-vertex",
      OPENROUTER_EMBEDDING_MODEL: "google/gemini-embedding-001",
      EMBEDDING_V2_MODEL: "evil/model",
    } as NodeJS.ProcessEnv);
    expect(c.embeddingV2?.providerOnly).toEqual(["nebius"]);
    expect(c.embeddingV2).not.toHaveProperty("model");
  });

  it("the Gemini-via-OpenRouter path still needs the attestation, even with v2 configured", () => {
    expect(() =>
      loadLlmConfig({
        ...V2,
        EMBEDDING_PROVIDER: "openrouter",
        OPENROUTER_EMBEDDING_MODEL: "google/gemini-embedding-001",
        OPENROUTER_EMBEDDING_PROVIDER_ONLY: "google-vertex",
        OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "task_type",
      } as NodeJS.ProcessEnv),
    ).toThrow(/EMBEDDING_PROVIDER.*ALY-37\.9/);
  });

  it("an error never carries the key", () => {
    try {
      loadLlmConfig({ ...V2, OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY: "" } as NodeJS.ProcessEnv);
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("sk-or-test-key");
    }
  });
});

describe("buildEmbeddingV2Port", () => {
  it("is Retrying(Limited(qwen adapter)) and serves v2 through the injected fetch", async () => {
    const calls: any[] = [];
    const f = (async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      calls.push(b);
      return new Response(
        JSON.stringify({
          model: "qwen/qwen3-embedding-8b",
          data: [{ index: 0, embedding: vec(1) }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const port = buildEmbeddingV2Port(loadLlmConfig({ ...V2 } as NodeJS.ProcessEnv), { fetch: f });
    expect(port).toBeInstanceOf(RetryingEmbeddingPort);
    const limited = (port as RetryingEmbeddingPort).inner as LimitedEmbeddingPort;
    expect(limited).toBeInstanceOf(LimitedEmbeddingPort);
    expect(limited.inner).toBeInstanceOf(OpenRouterQwenEmbeddingAdapter);
    const r = await port!.embedQuery("hello");
    expect(r.model).toBe("openrouter:qwen/qwen3-embedding-8b@768");
    expect(calls[0].input.startsWith("Instruct: ")).toBe(true);
  });

  it("uses opts.timeoutMs else EMBEDDING_BOUND_MS as the single bound (fake clock: settles at the bound, not 1 ms before)", async () => {
    jest.useFakeTimers();
    try {
      const never = (async () => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
      const cfg = loadLlmConfig({ ...V2, EMBEDDING_BOUND_MS: "40" } as NodeJS.ProcessEnv);
      const port = buildEmbeddingV2Port(cfg, { fetch: never })!;
      /** Advances the fake clock to `boundMs`: the call is still pending 1 ms before and settled at it. */
      const settledAt = async (name: string, call: Promise<unknown>, boundMs: number): Promise<unknown> => {
        const started = Date.now();
        let settled = false;
        const outcome = call.then(
          () => {
            settled = true;
            return undefined;
          },
          (e: unknown) => {
            settled = true;
            return e;
          },
        );
        await jest.advanceTimersByTimeAsync(boundMs - 1);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        recordMetric(name, Date.now() - started, "ms", { context: { clock: "fake", boundMs } });
        return outcome;
      };
      expect(await settledAt("llm.embedding-v2.bound.configured", port.embedDocument("t"), 40)).toMatchObject({ kind: "Timeout" });
      expect(await settledAt("llm.embedding-v2.bound.caller", port.embedDocument("t", { timeoutMs: 25 }), 25)).toBeInstanceOf(EmbeddingError);
    } finally {
      jest.useRealTimers();
    }
  });
});

const okFetch = (delayMs = 0, onCall?: () => void) =>
  (async (_u: unknown, init: any) => {
    onCall?.();
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const b = JSON.parse(init.body);
    const n = Array.isArray(b.input) ? b.input.length : 1;
    return new Response(
      JSON.stringify({
        model: "qwen/qwen3-embedding-8b",
        data: Array.from({ length: n }, (_, i) => ({ index: i, embedding: vec(i + 1) })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;

describe("v2 limiter isolation", () => {
  const cfg = () =>
    loadLlmConfig({
      ...V2,
      LLM_LIMITER_MAX_CONCURRENT: "1",
      LLM_LIMITER_MAX_QUEUE: "0",
      LLM_TENANT_MAX_SHARE: "1",
    } as NodeJS.ProcessEnv);

  it("v2 uses its own limiter key; saturating v2 does not limit v1 and vice versa", async () => {
    const limiter = new RateLimiter({ maxConcurrent: 1, maxQueue: 0, retryAfterMs: 1 });
    const quota = new TenantQuota({ maxPerTenant: 5 });
    const v2 = buildEmbeddingV2Port(cfg(), { limiter, quota, fetch: okFetch(80) })!;
    const v1 = new LimitedEmbeddingPort(createFakeEmbeddingPort(), {
      limiter,
      quota,
      retryAfterMs: 1,
    });
    // saturate v2
    const slow = v2.embedDocument("a");
    await new Promise((r) => setTimeout(r, 10));
    expect(limiter.inFlight("embedding-v2")).toBe(1);
    expect(limiter.inFlight("embedding")).toBe(0);
    await expect(v1.embedDocument("x")).resolves.toBeDefined();
    await slow;
    // saturate v1 (the default key): v2 is unaffected
    const hold = await limiter.acquire("embedding");
    await expect(v2.embedDocument("b")).resolves.toBeDefined();
    hold.release();
  });

  it("one call takes one slot on its own key and releases it", async () => {
    const limiter = new RateLimiter({ maxConcurrent: 4, maxQueue: 0, retryAfterMs: 1 });
    const quota = new TenantQuota({ maxPerTenant: 5 });
    const seen: Record<string, number>[] = [];
    const v2 = buildEmbeddingV2Port(cfg(), {
      limiter,
      quota,
      fetch: okFetch(0, () =>
        seen.push({ v1: limiter.inFlight("embedding"), v2: limiter.inFlight("embedding-v2") }),
      ),
    })!;
    await v2.embedDocument("a", { context: { tenantId: "t1" } as never });
    expect(seen).toEqual([{ v1: 0, v2: 1 }]);
    expect(limiter.inFlight("embedding-v2")).toBe(0);
    expect(quota.holding("embedding-v2", "t1")).toBe(0);
  });

  it("the v2 tenant quota is counted per key", async () => {
    const limiter = new RateLimiter({ maxConcurrent: 4, maxQueue: 0, retryAfterMs: 1 });
    const quota = new TenantQuota({ maxPerTenant: 1 });
    const hold = quota.enter("embedding", "t1", 1); // v1 holds its only quota slot
    const v2 = buildEmbeddingV2Port(cfg(), { limiter, quota, fetch: okFetch() })!;
    await expect(
      v2.embedDocument("a", { context: { tenantId: "t1" } as never }),
    ).resolves.toBeDefined();
    hold.release();
  });
});

describe("v2 retry policy and single bound (medic)", () => {
  const status = (code: number, counter: { n: number }) =>
    (async () => {
      counter.n += 1;
      return new Response("{}", { status: code, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
  const failThenOk = (code: number, counter: { n: number }, okAfter: number) => {
    const ok = okFetch();
    return (async (u: unknown, init: unknown) => {
      counter.n += 1;
      if (counter.n <= okAfter) {
        return new Response("{}", { status: code, headers: { "content-type": "application/json" } });
      }
      return (ok as any)(u, init);
    }) as unknown as typeof fetch;
  };
  const fast = { random: () => 0, sleep: async () => undefined };
  const build = (f: typeof fetch, retry: object = fast, env: object = {}) =>
    buildEmbeddingV2Port(loadLlmConfig({ ...V2, ...env } as NodeJS.ProcessEnv), {
      fetch: f,
      retry,
    })!;

  it.each([400, 401, 403, 404, 422])("a deterministic %i is not retried", async (code) => {
    const c = { n: 0 };
    await expect(build(status(code, c)).embedDocument("t")).rejects.toMatchObject({
      kind: "Unavailable",
      httpStatus: code,
    });
    expect(c.n).toBe(1);
  });

  it.each([429, 500, 503, 408])("a %i is retried and the next attempt can succeed", async (code) => {
    const c = { n: 0 };
    await expect(build(failThenOk(code, c, 1)).embedDocument("t")).resolves.toMatchObject({
      dimensions: 768,
    });
    expect(c.n).toBe(2);
  });

  it("exhaustion is three attempts for a retryable status", async () => {
    const c = { n: 0 };
    await expect(build(status(503, c)).embedDocument("t")).rejects.toMatchObject({
      kind: "Unavailable",
    });
    expect(c.n).toBe(3);
  });

  it("retries and sleeps stay inside ONE bound on a virtual clock", async () => {
    let t = 0;
    const sleeps: Array<{ ms: number; at: number }> = [];
    const c = { n: 0 };
    const slowFail = (async () => {
      c.n += 1;
      t += 3000;
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const port = build(
      slowFail,
      {
        now: () => t,
        random: () => 0.99,
        sleep: async (ms: number) => {
          sleeps.push({ ms, at: t });
          t += ms;
        },
      },
      { EMBEDDING_BOUND_MS: "8000" },
    );
    await expect(port.embedDocument("t")).rejects.toMatchObject({ kind: "Unavailable" });
    expect(c.n).toBeGreaterThanOrEqual(2);
    for (const s of sleeps) expect(s.at + s.ms).toBeLessThan(8000);
    // no attempt starts at or after the deadline
    expect(t).toBeLessThan(8000 + 3000);
  });

  it("never sleeps past the deadline: a late failure is not retried", async () => {
    let t = 0;
    const sleeps: number[] = [];
    const c = { n: 0 };
    const lateFail = (async () => {
      c.n += 1;
      t += 7900;
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const port = build(
      lateFail,
      { now: () => t, random: () => 0.99, sleep: async (ms: number) => void sleeps.push(ms) },
      { EMBEDDING_BOUND_MS: "8000" },
    );
    await expect(port.embedDocument("t")).rejects.toMatchObject({ kind: "Unavailable" });
    expect(c.n).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("a caller timeoutMs replaces the configured bound for the whole chain", async () => {
    let t = 0;
    const c = { n: 0 };
    const f = (async () => {
      c.n += 1;
      t += 400;
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const port = build(f, { now: () => t, random: () => 0, sleep: async (ms: number) => void (t += ms) }, {
      EMBEDDING_BOUND_MS: "60000",
    });
    await expect(port.embedDocument("t", { timeoutMs: 500 })).rejects.toBeInstanceOf(EmbeddingError);
    expect(c.n).toBe(2);
  });
});

@Global()
@Module({ providers: [{ provide: PrismaService, useValue: {} }], exports: [PrismaService] })
class FakeDatabaseModule {}

describe("LlmModule v2 wiring", () => {
  const KEYS = [
    "EMBEDDING_PROVIDER",
    "EMBEDDING_V2_PROVIDER",
    "OPENROUTER_API_KEY",
    "OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY",
    "LLM_CHAT_PROVIDER",
  ];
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
  const boot = () =>
    Test.createTestingModule({
      imports: [ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }), FakeDatabaseModule, LlmModule],
    }).compile();

  it("boots with v2 and no attestation: EMBEDDING_PORT is versioned, v1 stays Gemini", async () => {
    Object.assign(process.env, V2);
    const m = await boot();
    const port = m.get(EMBEDDING_PORT);
    expect(port).toBeInstanceOf(VersionedEmbeddingPort);
    expect(m.get(LLM_CONFIG).embeddingV2).not.toBeNull();
    const v = port as VersionedEmbeddingPort;
    expect(v.v2).not.toBeNull();
    const v1 = (v.v1 as RetryingEmbeddingPort).inner as LimitedEmbeddingPort;
    expect(v1.inner).toBeInstanceOf(GeminiEmbeddingAdapter);
    const v2 = (v.v2 as RetryingEmbeddingPort).inner as LimitedEmbeddingPort;
    expect(v2.inner).toBeInstanceOf(OpenRouterQwenEmbeddingAdapter);
  });

  it("without v2 the port still exists and v2 is unavailable", async () => {
    const m = await boot();
    const port = m.get(EMBEDDING_PORT) as VersionedEmbeddingPort;
    expect(port).toBeInstanceOf(VersionedEmbeddingPort);
    await expect(port.embedDocument("t", { version: "v2" })).rejects.toBeInstanceOf(
      EmbeddingVersionUnavailableError,
    );
  });

  it("fails the boot when v2 is openrouter without the pin", async () => {
    Object.assign(process.env, V2);
    delete process.env.OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY;
    await expect(boot()).rejects.toThrow(/OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY/);
  });

  it("EMBEDDING_PROVIDER=openrouter without the record still fails the boot", async () => {
    Object.assign(process.env, V2, {
      EMBEDDING_PROVIDER: "openrouter",
      OPENROUTER_EMBEDDING_MODEL: "google/gemini-embedding-001",
      OPENROUTER_EMBEDDING_PROVIDER_ONLY: "google-vertex",
      OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "task_type",
    });
    await expect(boot()).rejects.toThrow(/ALY-37\.9/);
  });
});
