/**
 * ALY-37.4 — OpenRouter chat adapter (AC-06, AC-07, AC-08, AC-09, AC-21).
 * Fake HTTP only: the `openai` SDK runs for real against an injected fetch.
 * No network, no secret.
 */
import { createHmac } from "node:crypto";
import { LlmError } from "../../../../modules/llm/ports/llm.port";
import {
  conformsToSchema,
  isSupportedSchema,
} from "../../../../modules/llm/infrastructure/json-schema-subset";
import { loadLlmConfig } from "../../../../modules/llm/llm.config";
import {
  OpenRouterLlmAdapter,
  type LlmGatewayAlerts,
} from "../../../../modules/llm/infrastructure/openrouter-llm.adapter";

const KEY = "sk-or-test-SECRET-KEY-123";
const PROMPT = "PROMPT-with-private-memory-text";
const BODY_SECRET = "UPSTREAM-BODY-quoting-PROMPT-with-private-memory-text";
const SALT = "test-salt-0123456789abcdef";
const PRIMARY = "google/gemini-2.5-flash";
const FALLBACK = "google/gemini-2.5-flash-lite";

const baseEnv = (extra: Record<string, string | undefined> = {}) =>
  ({
    LLM_CHAT_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: KEY,
    OPENROUTER_USER_HASH_SALT: SALT,
    OPENROUTER_MODEL: PRIMARY,
    OPENROUTER_PROVIDER_ONLY: "google-vertex,google-ai-studio",
    OPENROUTER_MAX_PRICE_PROMPT: "0.5",
    OPENROUTER_MAX_PRICE_COMPLETION: "3",
    ...extra,
  }) as NodeJS.ProcessEnv;

const withFallback = (extra: Record<string, string | undefined> = {}) =>
  baseEnv({
    OPENROUTER_FALLBACK_MODELS: FALLBACK,
    OPENROUTER_FALLBACKS_VERIFIED: "true",
    ...extra,
  });

type Call = { url: string; headers: Record<string, string>; body: any; redirect?: unknown };

function completion(overrides: Record<string, unknown> = {}, choice: Record<string, unknown> = {}) {
  return {
    id: "gen-1",
    object: "chat.completion",
    created: 1,
    model: PRIMARY,
    provider: "Google Vertex",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: JSON.stringify({ label: "ok" }) },
        ...choice,
      },
    ],
    usage: {
      prompt_tokens: 11,
      completion_tokens: 5,
      total_tokens: 16,
      cost: 0.0004,
      completion_tokens_details: { reasoning_tokens: 2 },
    },
    ...overrides,
  };
}

function makeFetch(
  responder: (call: Call, n: number) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | Promise<never>,
) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: any, init: any) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const call: Call = {
      url: String(url),
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      redirect: init?.redirect,
    };
    calls.push(call);
    const r = await responder(call, calls.length);
    return new Response(r.text ?? JSON.stringify(r.json ?? completion()), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  });
  return { fn: fn as unknown as typeof fetch, calls, mock: fn };
}

const alerts = (): LlmGatewayAlerts & { record: jest.Mock } => ({ record: jest.fn() });

const SCHEMA = {
  jsonSchema: {
    type: "object",
    properties: { label: { type: "string" } },
    required: ["label"],
    additionalProperties: false,
  },
  name: "out",
};
const opts = (extra: Record<string, unknown> = {}) => ({
  schema: SCHEMA,
  timeoutMs: 5000,
  maxOutputTokens: 512,
  context: { tenantId: "tenant-1", userId: "user-1", requestId: "req-1" },
  ...extra,
});

function build(env: NodeJS.ProcessEnv, f: ReturnType<typeof makeFetch>, a = alerts()) {
  const cfg = loadLlmConfig(env);
  return { adapter: new OpenRouterLlmAdapter(cfg.openrouter!, a, { fetch: f.fn }), alerts: a };
}

async function catchError(p: Promise<unknown>): Promise<LlmError> {
  try {
    await p;
  } catch (e) {
    return e as LlmError;
  }
  throw new Error("expected rejection");
}

describe("OpenRouterLlmAdapter request body (AC-06)", () => {
  it.each([[PRIMARY], [FALLBACK]])(
    "sends the pinning, privacy and strict-schema set for model %s",
    async (model) => {
      const f = makeFetch(() => ({ json: completion({ model, provider: "Google AI Studio" }) }));
      const { adapter } = build(baseEnv({ OPENROUTER_MODEL: model }), f);
      await adapter.generateJson("conflict_resolution", { system: "sys", user: PROMPT }, opts());
      const b = f.calls[0].body;
      expect(f.calls[0].url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(b.model).toBe(model);
      expect(b.provider).toEqual(
        expect.objectContaining({
          only: ["google-vertex", "google-ai-studio"],
          allow_fallbacks: false,
          data_collection: "deny",
          zdr: true,
          require_parameters: true,
          max_price: { prompt: 0.5, completion: 3 },
        }),
      );
      expect(b.response_format).toEqual({
        type: "json_schema",
        json_schema: { name: "out", strict: true, schema: SCHEMA.jsonSchema },
      });
      expect(b.max_tokens).toBe(512);
      expect(b.temperature).toBe(0);
      expect(b.reasoning).toEqual({ effort: "low" });
      expect(b.stream).toBeFalsy();
      expect(b.messages).toEqual([
        { role: "system", content: "sys" },
        { role: "user", content: PROMPT },
      ]);
    },
  );

  it("sends models (primary first) when a pinned list serves every model", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(withFallback(), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    const b = f.calls[0].body;
    expect(b.models).toEqual([PRIMARY, FALLBACK]);
    expect(b.model).toBe(PRIMARY);
    expect(b.provider).toEqual({
      only: ["google-vertex", "google-ai-studio"],
      allow_fallbacks: false,
      data_collection: "deny",
      zdr: true,
      require_parameters: true,
      max_price: { prompt: 0.5, completion: 3 },
    });
    expect(b.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "out", strict: true, schema: SCHEMA.jsonSchema },
    });
  });

  it.each([
    ["verified flag false", { OPENROUTER_FALLBACKS_VERIFIED: "false" }],
    ["verified flag absent", { OPENROUTER_FALLBACKS_VERIFIED: undefined }],
  ])("drops models and sends a single model when %s (D-31)", async (_n, extra) => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(withFallback(extra), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    expect(f.calls[0].body.models).toBeUndefined();
    expect(f.calls[0].body.model).toBe(PRIMARY);
  });

  it("does not accept the fallback model as served when models were dropped", async () => {
    const f = makeFetch(() => ({ json: completion({ model: FALLBACK }) }));
    const { adapter } = build(withFallback({ OPENROUTER_FALLBACKS_VERIFIED: "false" }), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("ServedModelMismatch");
  });

  it("derives the client timeout from timeoutMs and honours the configured reasoning", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv({ OPENROUTER_REASONING: "none" }), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts({ timeoutMs: 7000 }));
    expect(f.calls[0].body.reasoning).toEqual({ effort: "none" });
    expect(f.calls[0].headers["x-stainless-timeout"]).toBe("7");
  });

  it("sends only a hashed value in the user field (AC-08)", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv(), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    const u = f.calls[0].body.user as string;
    expect(u).toMatch(/^[0-9a-f]{32}$/);
    expect(u).not.toContain("tenant-1");
    expect(u).not.toContain("user-1");
    expect(JSON.stringify(f.calls[0].body)).not.toContain(KEY);
  });

  it("keys the user hash with the salt only, never with the api key", async () => {
    const hash = async (env: NodeJS.ProcessEnv) => {
      const f = makeFetch(() => ({}));
      await build(env, f).adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
      return f.calls[0].body.user as string;
    };
    const expected = (key: string) =>
      createHmac("sha256", key).update("tenant-1:user-1").digest("hex").slice(0, 32);
    const base = await hash(baseEnv());
    expect(base).toBe(expected(SALT));
    expect(base).not.toBe(expected(KEY));
    // another salt changes the pseudonym; another api key does not
    const otherSalt = await hash(baseEnv({ OPENROUTER_USER_HASH_SALT: "another-salt-0123456789abcdef" }));
    expect(otherSalt).toBe(expected("another-salt-0123456789abcdef"));
    expect(otherSalt).not.toBe(base);
    expect(await hash(baseEnv({ OPENROUTER_API_KEY: "sk-or-different-key" }))).toBe(base);
  });

  it("construction without a salt fails and never falls back to the api key", () => {
    const cfg = loadLlmConfig(baseEnv());
    const { userHashSalt: _s, ...noSalt } = cfg.openrouter!;
    let err: unknown;
    try {
      new OpenRouterLlmAdapter(noSalt as any, alerts(), { fetch: makeFetch(() => ({})).fn });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).kind).toBe("ConfigError");
  });

  it.each([[0], [-5], [1.5], [Number.NaN], [Infinity]])(
    "rejects max_tokens %p before any request",
    async (maxOutputTokens) => {
      const f = makeFetch(() => ({}));
      const { adapter } = build(baseEnv(), f);
      const e = await catchError(
        adapter.generateJson("conflict_resolution", { user: PROMPT }, opts({ maxOutputTokens })),
      );
      expect(e.kind).toBe("ConfigError");
      expect(f.calls).toHaveLength(0);
    },
  );

  it("coerces an unknown reasoning value to low", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv({ OPENROUTER_REASONING: "none" }), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts({ reasoning: "high" }));
    expect(f.calls[0].body.reasoning).toEqual({ effort: "low" });
  });

  it("omits the user field when no ids are given", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv(), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts({ context: undefined }));
    expect(f.calls[0].body.user).toBeUndefined();
  });
});

describe("OpenRouterLlmAdapter SDK configuration (AC-07)", () => {
  const OPENAI_ENV = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_WEBHOOK_SECRET"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of OPENAI_ENV) saved[k] = process.env[k];
    process.env.OPENAI_API_KEY = "sk-openai-must-not-be-used";
    process.env.OPENAI_BASE_URL = "https://evil.example.com/v1";
    process.env.OPENAI_ORG_ID = "org-leak";
    process.env.OPENAI_PROJECT_ID = "proj-leak";
  });
  afterEach(() => {
    for (const k of OPENAI_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("ignores OPENAI_* env and sends no OpenAI-specific header", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv(), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    const c = f.calls[0];
    expect(c.url.startsWith("https://openrouter.ai/api/v1/")).toBe(true);
    expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(Object.keys(c.headers).filter((h) => h.startsWith("openai-"))).toEqual([]);
    expect(JSON.stringify(c.headers)).not.toContain("openai-must-not");
  });

  it("sends constant default headers: no referer/title, no OpenAI-Organization/Project", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv({ OPENROUTER_HTTP_REFERER: "https://x", OPENROUTER_APP_TITLE: "x" }), f);
    await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    expect(f.calls[0].headers["http-referer"]).toBeUndefined();
    expect(f.calls[0].headers["x-title"]).toBeUndefined();
    expect(f.calls[0].headers["openai-organization"]).toBeUndefined();
    expect(f.calls[0].headers["openai-project"]).toBeUndefined();
  });

  it("asks the HTTP client to refuse redirects and surfaces a 307 as a normalized error", async () => {
    const f = makeFetch(() => ({
      status: 307,
      text: "",
      headers: { location: "https://evil.example.com/steal" },
    }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].redirect).toBe("error");
    expect(e.kind).toBe("UpstreamError");
    expect(JSON.stringify([e.message, e.stack, e.opts])).not.toContain("evil.example.com");
  });

  it.each([
    ["another host", "https://api.openai.com/v1"],
    ["http", "http://openrouter.ai/api/v1"],
    ["userinfo", "https://user:pw@openrouter.ai/api/v1"],
    ["a port", "https://openrouter.ai:8443/api/v1"],
    ["a query", "https://openrouter.ai/api/v1?x=1"],
    ["a hash", "https://openrouter.ai/api/v1#x"],
    ["a trailing dot", "https://openrouter.ai./api/v1"],
    ["a lookalike host", "https://openrouter.ai.evil.com/api/v1"],
    ["a different path", "https://openrouter.ai/other"],
    ["garbage", "not a url"],
  ])("construction fails for a base URL with %s", (_n, baseUrl) => {
    const cfg = loadLlmConfig(baseEnv());
    const bad = { ...cfg.openrouter!, baseUrl };
    let err: unknown;
    try {
      new OpenRouterLlmAdapter(bad, alerts(), { fetch: makeFetch(() => ({})).fn });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).kind).toBe("ConfigError");
    expect((err as LlmError).message).not.toContain(KEY);
  });

  it("does not retry (maxRetries 0): one 500 is one request", async () => {
    const f = makeFetch(() => ({ status: 500, json: { error: { message: BODY_SECRET } } }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("UpstreamError");
    expect(e.httpStatus).toBe(500);
    expect(f.calls).toHaveLength(1);
  });
});

describe("OpenRouterLlmAdapter responses (AC-08)", () => {
  it("captures usage, cost and the served model/provider", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv(), f);
    const r = await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    expect(r.data).toEqual({ label: "ok" });
    expect(r.usage).toEqual({ inputTokens: 11, outputTokens: 5, totalTokens: 16, reasoningTokens: 2 });
    expect(r.costUsd).toBe(0.0004);
    expect(r.requestedModel).toBe(PRIMARY);
    expect(r.servedModel).toBe(PRIMARY);
    expect(r.servedProvider).toBe("Google Vertex");
    expect(r.finishReason).toBe("stop");
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("costUsd is null when usage.cost is absent", async () => {
    const f = makeFetch(() => ({
      json: completion({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    }));
    const { adapter } = build(baseEnv(), f);
    const r = await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    expect(r.costUsd).toBeNull();
  });

  it("accepts a fallback model served by a pinned provider (D-36)", async () => {
    const f = makeFetch(() => ({ json: completion({ model: FALLBACK, provider: "Google AI Studio" }) }));
    const { adapter } = build(withFallback(), f);
    const r = await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    expect(r.servedModel).toBe(FALLBACK);
    expect(r.requestedModel).toBe(PRIMARY);
  });

  it.each([
    ["model outside the allowlist", { model: "evil/other-model" }],
    ["provider outside the pinned list", { provider: "Sketchy Host" }],
    ["missing provider", { provider: undefined }],
    ["missing model", { model: undefined }],
  ])("discards the output, counts and alerts for %s (D-33)", async (_n, over) => {
    const f = makeFetch(() => ({ json: completion(over) }));
    const { adapter, alerts: a } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("ServedModelMismatch");
    expect(a.record).toHaveBeenCalledWith("served_model_mismatch", expect.any(Object));
    expect(JSON.stringify(a.record.mock.calls)).not.toContain('"label"');
  });

  it("schema violation is InvalidOutput", async () => {
    const f = makeFetch(() => ({
      json: completion({}, { message: { role: "assistant", content: JSON.stringify({ label: 5 }) } }),
    }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("InvalidOutput");
    expect(e.opts.reason).toBe("schema_violation");
  });

  it("extra property under additionalProperties false is InvalidOutput", async () => {
    const f = makeFetch(() => ({
      json: completion({}, { message: { role: "assistant", content: '{"label":"a","x":1}' } }),
    }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("InvalidOutput");
  });

  it.each([
    ["length", { finish_reason: "length" }, "finish_length"],
    ["content_filter", { finish_reason: "content_filter" }, "finish_content_filter"],
    ["refusal field", { message: { role: "assistant", content: null, refusal: "no" } }, "finish_refusal"],
    ["empty content", { message: { role: "assistant", content: "" } }, "empty"],
    ["not json", { message: { role: "assistant", content: "hello there" } }, "not_json"],
  ])("%s is InvalidOutput", async (_n, choice, reason) => {
    const f = makeFetch(() => ({ json: completion({}, choice) }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("InvalidOutput");
    expect(e.opts.reason).toBe(reason);
  });
});

describe("OpenRouterLlmAdapter errors (AC-09, AC-21)", () => {
  it("429 is RateLimited with retry-after", async () => {
    const f = makeFetch(() => ({ status: 429, json: { error: { message: BODY_SECRET } }, headers: { "retry-after": "3" } }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("RateLimited");
    expect(e.httpStatus).toBe(429);
    expect(e.retryAfterMs).toBe(3000);
    expect(f.calls).toHaveLength(1);
  });

  it("402 is QuotaExceeded and raises the alert counter", async () => {
    const f = makeFetch(() => ({ status: 402, json: { error: { message: BODY_SECRET } } }));
    const { adapter, alerts: a } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("QuotaExceeded");
    expect(a.record).toHaveBeenCalledWith("quota_exceeded", expect.any(Object));
  });

  it("404 no endpoints is NoEndpoints and is never retried without zdr", async () => {
    const f = makeFetch(() => ({
      status: 404,
      json: { error: { message: "No endpoints found matching your data policy" } },
    }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("NoEndpoints");
    expect(f.calls).toHaveLength(1);
    for (const c of f.calls) expect(c.body.provider.zdr).toBe(true);
  });

  it("other 404 is UpstreamError", async () => {
    const f = makeFetch(() => ({ status: 404, json: { error: { message: "nope" } } }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("UpstreamError");
    expect(e.httpStatus).toBe(404);
  });

  it.each([
    [429, "RateLimited"],
    [402, "QuotaExceeded"],
    [502, "UpstreamError"],
  ])("HTTP 200 with an error body code %i maps to %s", async (code, kind) => {
    const f = makeFetch(() => ({ json: { error: { code, message: BODY_SECRET } } }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe(kind);
  });

  it("HTTP 200 with an error body 404 no endpoints is NoEndpoints", async () => {
    const f = makeFetch(() => ({ json: { error: { code: 404, message: "No endpoints found for model" } } }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("NoEndpoints");
  });

  it("finish_reason error in a 200 is UpstreamError", async () => {
    const f = makeFetch(() => ({ json: completion({}, { finish_reason: "error" }) }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("UpstreamError");
  });

  it("a hung upstream is Timeout", async () => {
    const f = makeFetch(() => new Promise<never>(() => undefined));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts({ timeoutMs: 40 })));
    expect(e.kind).toBe("Timeout");
  });

  it("an abort mid-flight is Aborted, settles once, and the late failure never surfaces", async () => {
    let release: (() => void) | undefined;
    const f = makeFetch(
      () =>
        new Promise<never>((_r, rej) => {
          release = () => rej(new Error("late"));
        }) as never,
    );
    const { adapter } = build(baseEnv(), f);
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const ac = new AbortController();
    const settled: string[] = [];
    const p = adapter
      .generateJson("conflict_resolution", { user: PROMPT }, opts({ signal: ac.signal }))
      .then(
        () => settled.push("resolved"),
        (e: LlmError) => settled.push(`rejected:${e.kind}`),
      );
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await p;
    release?.();
    await new Promise((r) => setTimeout(r, 30));
    process.off("unhandledRejection", onUnhandled);
    expect(settled).toEqual(["rejected:Aborted"]);
    expect(unhandled).toEqual([]);
  });

  it("an already aborted signal never issues a request", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv(), f);
    const ac = new AbortController();
    ac.abort();
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts({ signal: ac.signal })));
    expect(e.kind).toBe("Aborted");
    expect(f.calls).toHaveLength(0);
  });
});

describe("OpenRouterLlmAdapter Retry-After, cost and response size", () => {
  it("parses an HTTP-date Retry-After", async () => {
    const at = new Date(Date.now() + 10_000).toUTCString();
    const f = makeFetch(() => ({ status: 429, json: { error: {} }, headers: { "retry-after": at } }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.retryAfterMs).toBeGreaterThan(7_000);
    expect(e.retryAfterMs).toBeLessThanOrEqual(10_000);
  });

  it("caps Retry-After at one hour", async () => {
    const f = makeFetch(() => ({ status: 429, json: { error: {} }, headers: { "retry-after": "999999" } }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.retryAfterMs).toBe(3_600_000);
  });

  it.each([[-0.5], ["3"], [null]])("treats cost %p as unknown (null)", async (cost) => {
    const f = makeFetch(() => ({
      json: completion({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost } }),
    }));
    const { adapter } = build(baseEnv(), f);
    const r = await adapter.generateJson("conflict_resolution", { user: PROMPT }, opts());
    expect(r.costUsd).toBeNull();
  });

  it("refuses a Content-Length above 1 MiB", async () => {
    const f = makeFetch(() => ({
      text: JSON.stringify(completion()),
      headers: { "content-length": String(2 * 1024 * 1024) },
    }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("UpstreamError");
    expect(e.opts.reason).toBe("response_too_large");
  });

  it("refuses a body above 1 MiB that declares no length", async () => {
    const f = makeFetch(() => ({ text: "x".repeat(1024 * 1024 + 10) }));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(adapter.generateJson("conflict_resolution", { user: PROMPT }, opts()));
    expect(e.kind).toBe("UpstreamError");
    expect(e.opts.reason).toBe("response_too_large");
  });
});

describe("OpenRouterLlmAdapter schema hardening", () => {
  const content = (c: string) => ({
    json: completion({}, { message: { role: "assistant", content: c } }),
  });

  it.each([
    ["__proto__ key", '{"label":"a","__proto__":{"x":1}}'],
    ["constructor key", '{"label":"a","constructor":1}'],
    ["nested forbidden key in a free-form object", '{"label":"a","extra":{"prototype":1}}'],
  ])("rejects an output with a %s", async (_n, c) => {
    const f = makeFetch(() => content(c));
    // free-form: additionalProperties not false, so only the key scan can catch it
    const schema = { jsonSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] }, name: "out" };
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(
      adapter.generateJson("conflict_resolution", { user: PROMPT }, opts({ schema })),
    );
    expect(e.kind).toBe("InvalidOutput");
    expect(e.opts.reason).toBe("schema_violation");
  });

  it("an inherited name does not satisfy required", () => {
    expect(conformsToSchema({}, { type: "object", required: ["toString"], properties: {} })).toBe(false);
    expect(conformsToSchema({}, { type: "object", required: ["constructor"] })).toBe(false);
  });

  it("an inherited name does not count as a declared property", () => {
    const schema = { type: "object", properties: {}, additionalProperties: false };
    expect(conformsToSchema(JSON.parse('{"toString":1}'), schema)).toBe(false);
  });

  it("fails closed on a non-record sub-schema and on unsupported keywords", () => {
    expect(conformsToSchema({ a: 1 }, { type: "object", properties: { a: 5 } })).toBe(false);
    expect(conformsToSchema("x", { type: "string", pattern: "^a" })).toBe(false);
    expect(conformsToSchema(1, { oneOf: [{ type: "number" }] })).toBe(false);
    expect(isSupportedSchema({ type: "string", pattern: "^a" })).toBe(false);
  });

  it("fails closed on a schema deeper than the limit", () => {
    let schema: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 40; i++) schema = { type: "array", items: schema };
    let value: unknown = "x";
    for (let i = 0; i < 40; i++) value = [value];
    expect(isSupportedSchema(schema)).toBe(false);
    expect(conformsToSchema(value, schema)).toBe(false);
  });

  it("supports the documented subset", () => {
    const schema = {
      type: "object",
      description: "ok",
      properties: {
        a: { type: "integer", minimum: 1, maximum: 5 },
        b: { enum: ["x", "y"] },
        c: { type: "array", items: { type: "string" } },
        d: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      required: ["a", "b"],
      additionalProperties: false,
    };
    expect(isSupportedSchema(schema)).toBe(true);
    expect(conformsToSchema({ a: 2, b: "x", c: ["q"], d: null }, schema)).toBe(true);
    expect(conformsToSchema({ a: 9, b: "x" }, schema)).toBe(false);
    expect(conformsToSchema({ a: 2, b: "z" }, schema)).toBe(false);
    expect(conformsToSchema({ a: 2, b: "x", c: [1] }, schema)).toBe(false);
  });

  it("an unsupported schema is a ConfigError before any request", async () => {
    const f = makeFetch(() => ({}));
    const { adapter } = build(baseEnv(), f);
    const e = await catchError(
      adapter.generateJson(
        "conflict_resolution",
        { user: PROMPT },
        opts({ schema: { jsonSchema: { type: "string", pattern: "^a" }, name: "out" } }),
      ),
    );
    expect(e.kind).toBe("ConfigError");
    expect(f.calls).toHaveLength(0);
  });
});

describe("OpenRouterLlmAdapter redaction (AC-07)", () => {
  it("leaks no prompt, response body or Authorization value in errors or logs", async () => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(() => undefined),
    );
    const stdout = jest.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    const statuses = [400, 401, 402, 404, 429, 500, 503];
    const seen: string[] = [];
    for (const status of statuses) {
      const f = makeFetch(() => ({
        status,
        json: { error: { message: `${BODY_SECRET} ${KEY} ${PROMPT}` } },
        headers: { "x-echo-auth": `Bearer ${KEY}` },
      }));
      const { adapter } = build(baseEnv(), f);
      const e = await catchError(
        adapter.generateJson("conflict_resolution", { system: PROMPT, user: PROMPT }, opts()),
      );
      seen.push(
        e.message,
        String(e.stack),
        JSON.stringify(e),
        JSON.stringify(Object.getOwnPropertyNames(e).map((k) => (e as any)[k])),
        String((e as any).cause ?? ""),
      );
    }
    const logged = [
      ...spies.flatMap((s) => s.mock.calls),
      ...stdout.mock.calls,
      ...stderr.mock.calls,
    ].map((c) => JSON.stringify(c));
    spies.forEach((s) => s.mockRestore());
    stdout.mockRestore();
    stderr.mockRestore();
    for (const text of [...seen, ...logged]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("UPSTREAM-BODY");
      expect(text).not.toContain("private-memory-text");
      expect(text).not.toContain("Bearer");
    }
  });
});
