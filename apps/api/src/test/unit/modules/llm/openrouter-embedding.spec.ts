/**
 * ALY-37.9 - OpenRouter embedding adapter: request shape, runtime guards,
 * normalized errors, canary state machine. Fake fetch only: the `openai` SDK
 * runs for real against it. No network, no secret.
 */
import { EmbeddingError } from "../../../../modules/llm/ports/embedding.port";
import { RetryingEmbeddingPort } from "../../../../modules/llm/infrastructure/retrying-embedding.port";
import {
  OpenRouterEmbeddingAdapter,
  OpenRouterEmbeddingTransport,
  type EmbeddingGatewayAlerts,
  type OpenRouterEmbeddingConfig,
} from "../../../../modules/llm/infrastructure/openrouter-embedding.adapter";
import {
  canaryVectorHash,
  computeEmbeddingConfigHash,
  type EmbeddingAttestation,
} from "../../../../modules/llm/infrastructure/embedding-attestation";
import { LoggingLlmGatewayAlerts } from "../../../../modules/llm/infrastructure/openrouter-llm.adapter";
import { Logger } from "@nestjs/common";

const KEY = "sk-or-test-SECRET-KEY-123";
const TEXT = "PRIVATE-memory-text-do-not-leak";
const BODY_SECRET = "UPSTREAM-BODY-quoting-PRIVATE-memory-text-do-not-leak";
const MODEL = "google/gemini-embedding-001";
const PROVIDERS = ["google-vertex"];
const FIELD = "task_type";
const EXPECTED_NORM = 0.8;
const TOL = 0.03;

function vec(norm = EXPECTED_NORM, seed = 1, dims = 768): number[] {
  const raw = Array.from({ length: dims }, (_, i) => Math.sin((i + 1) * seed));
  const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
  return raw.map((x) => (x / n) * norm);
}

const cfg = (extra: Partial<OpenRouterEmbeddingConfig> = {}): OpenRouterEmbeddingConfig => ({
  apiKey: KEY,
  baseUrl: "https://openrouter.ai/api/v1",
  model: MODEL,
  providerOnly: PROVIDERS,
  taskTypeField: FIELD,
  canaryFailures: 3,
  canaryIntervalMs: 60_000,
  ...extra,
});

const CANARY_VEC = vec(EXPECTED_NORM, 7);

function attestation(extra: Partial<EmbeddingAttestation> = {}): EmbeddingAttestation {
  const base: EmbeddingAttestation = {
    version: 1,
    reportHash: "a".repeat(64),
    modelId: MODEL,
    servedModel: MODEL,
    dimensions: 768,
    pinnedProviders: PROVIDERS,
    providerReported: true,
    taskTypeField: FIELD,
    date: "2026-10-10",
    configHash: computeEmbeddingConfigHash({
      model: MODEL,
      dimensions: 768,
      providerOnly: PROVIDERS,
      taskTypeField: FIELD,
    }),
    norm: { expected: EXPECTED_NORM, tolerance: TOL },
    canary: {
      text: "canary text",
      vector: CANARY_VEC,
      vectorHash: canaryVectorHash(CANARY_VEC),
      minCosine: 0.99,
    },
    parity: {
      n: 200,
      meanCosine: 0.999,
      top5Agreement: 0.99,
      thresholds: { meanCosine: 0.995, top5Agreement: 0.95 },
    },
  };
  return { ...base, ...extra };
}

type Call = { url: string; headers: Record<string, string>; body: any; redirect?: unknown };

function embeddingsBody(
  vectors: unknown[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    object: "list",
    data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
    model: MODEL,
    provider: "Google Vertex",
    usage: { prompt_tokens: 3, total_tokens: 3 },
    ...extra,
  };
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function makeFetch(responder: (call: Call, n: number) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: any, init: any) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const call: Call = {
      url: String(url),
      headers,
      body: init?.body ? JSON.parse(init.body) : undefined,
      redirect: init?.redirect,
    };
    calls.push(call);
    const r = await responder(call, calls.length);
    const text = r.text ?? JSON.stringify(r.json ?? {});
    return new Response(text, {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

/** Always answers one vector per input, embedding the given norm. */
const okFetch = (over: { norm?: number; extra?: Record<string, unknown>; vectors?: unknown[] } = {}) =>
  makeFetch((c) => {
    const inputs: string[] = Array.isArray(c.body.input) ? c.body.input : [c.body.input];
    return {
      json: embeddingsBody(
        over.vectors ?? inputs.map((_, i) => vec(over.norm ?? EXPECTED_NORM, i + 1)),
        over.extra,
      ),
    };
  });

const recorder = () => {
  const events: Array<{ event: string; attrs?: Record<string, unknown> }> = [];
  const alerts: EmbeddingGatewayAlerts = {
    record: (event, attrs) => void events.push({ event, attrs: attrs as Record<string, unknown> }),
  };
  return { alerts, events };
};

const make = (
  f: typeof fetch,
  att: EmbeddingAttestation = attestation(),
  c: OpenRouterEmbeddingConfig = cfg(),
  deps: { now?: () => number } = {},
) => {
  const r = recorder();
  const adapter = new OpenRouterEmbeddingAdapter(c, att, r.alerts, { fetch: f, ...deps });
  return { adapter, ...r };
};

const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(EmbeddingError);
    return { kind: (e as EmbeddingError).kind, reason: (e as EmbeddingError).opts.reason, e: e as EmbeddingError };
  }
  throw new Error("expected EmbeddingError");
};

describe("request shape (AC-16, NFR-04, D-04)", () => {
  it("sends model, 768 dimensions, input, pinning, zdr and data_collection deny, never `models`", async () => {
    const f = okFetch();
    const { adapter } = make(f.fn);
    const r = await adapter.embedDocument(TEXT);
    expect(r.dimensions).toBe(768);
    expect(r.vector).toHaveLength(768);
    // The stored label is the port label, distinguishable from direct rows.
    expect(r.model).toBe(`or:${MODEL}`);
    expect(r.model.length).toBeLessThanOrEqual(50);
    expect(f.calls).toHaveLength(1);
    const b = f.calls[0].body;
    expect(f.calls[0].url).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(b.model).toBe(MODEL);
    expect(b.dimensions).toBe(768);
    expect(b.input).toBe(TEXT);
    expect(b.encoding_format).toBe("float");
    expect(b.provider).toEqual({
      only: PROVIDERS,
      allow_fallbacks: false,
      data_collection: "deny",
      zdr: true,
      require_parameters: true,
    });
    expect("models" in b).toBe(false);
    expect("user" in b).toBe(false);
  });

  it("embedDocument and embedQuery both carry the DOCUMENT task type (D-04); search_query is explicit", async () => {
    const f = okFetch();
    const { adapter } = make(f.fn);
    await adapter.embedDocument(TEXT);
    await adapter.embedQuery(TEXT);
    await adapter.embedQuery(TEXT, { intent: "search_query" });
    await adapter.embedDocument(TEXT, { intent: "document" });
    expect(f.calls.map((c) => c.body[FIELD])).toEqual([
      "RETRIEVAL_DOCUMENT",
      "RETRIEVAL_DOCUMENT",
      "RETRIEVAL_QUERY",
      "RETRIEVAL_DOCUMENT",
    ]);
  });

  it("uses the configured task-type field name", async () => {
    const f = okFetch();
    const a = attestation({
      taskTypeField: "input_type",
      configHash: computeEmbeddingConfigHash({
        model: MODEL,
        dimensions: 768,
        providerOnly: PROVIDERS,
        taskTypeField: "input_type",
      }),
    });
    const { adapter } = make(f.fn, a, cfg({ taskTypeField: "input_type" }));
    await adapter.embedDocument(TEXT);
    expect(f.calls[0].body.input_type).toBe("RETRIEVAL_DOCUMENT");
    expect("task_type" in f.calls[0].body).toBe(false);
  });

  it("refuses intents the parity run did not prove (no silent fallback to a task type)", async () => {
    const f = okFetch();
    const { adapter } = make(f.fn);
    const r = await reasonOf(adapter.embedDocument(TEXT, { intent: "clustering" }));
    expect(r.kind).toBe("NotConfigured");
    expect(r.reason).toBe("unsupported_intent");
    expect(f.calls).toHaveLength(0);
  });

  it("chunks embedDocuments at 25 (response stays under the 1 MiB cap) and keeps order", async () => {
    const f = makeFetch((c) => {
      const inputs: string[] = c.body.input;
      return { json: embeddingsBody(inputs.map((t) => vec(EXPECTED_NORM, Number(t) + 1))) };
    });
    const { adapter } = make(f.fn);
    const texts = Array.from({ length: 120 }, (_, i) => String(i));
    const out = await adapter.embedDocuments(texts);
    expect(f.calls.map((c) => c.body.input.length)).toEqual([25, 25, 25, 25, 20]);
    expect(out).toHaveLength(120);
    expect(out[119].vector[0]).toBeCloseTo(vec(EXPECTED_NORM, 120)[0], 9);
    expect(await adapter.embedDocuments([])).toEqual([]);
  });

  it("restores caller order when the provider returns data out of order", async () => {
    const f = makeFetch((c) => {
      const inputs: string[] = c.body.input;
      const data = inputs
        .map((t, index) => ({ index, embedding: vec(EXPECTED_NORM, Number(t) + 1) }))
        .reverse();
      return { json: { object: "list", data, model: MODEL, provider: "Google Vertex" } };
    });
    const { adapter } = make(f.fn);
    const out = await adapter.embedDocuments(["0", "1", "2"]);
    expect(out[0].vector[0]).toBeCloseTo(vec(EXPECTED_NORM, 1)[0], 9);
    expect(out[2].vector[0]).toBeCloseTo(vec(EXPECTED_NORM, 3)[0], 9);
  });

  it("does not follow redirects, sends no OpenAI org headers and ignores OPENAI_* env", async () => {
    const prev = process.env.OPENAI_ORG_ID;
    process.env.OPENAI_ORG_ID = "org-poison";
    try {
      const f = okFetch();
      const { adapter } = make(f.fn);
      await adapter.embedDocument(TEXT);
      expect(f.calls[0].redirect).toBe("error");
      expect(f.calls[0].headers["openai-organization"]).toBeUndefined();
      expect(f.calls[0].headers["openai-project"]).toBeUndefined();
      expect(f.calls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    } finally {
      if (prev === undefined) delete process.env.OPENAI_ORG_ID;
      else process.env.OPENAI_ORG_ID = prev;
    }
  });

  it("rejects a base URL that is not the OpenRouter constant", () => {
    const f = okFetch();
    expect(
      () => make(f.fn, attestation(), cfg({ baseUrl: "https://evil.example.com/api/v1" })),
    ).toThrow(EmbeddingError);
  });

  it("refuses to construct against an attestation made for another config", () => {
    const f = okFetch();
    expect(() => make(f.fn, attestation({ configHash: "c".repeat(64) }))).toThrow(EmbeddingError);
  });

  it("transport refuses to run without a task-type field (cannot pass a task type)", async () => {
    const f = okFetch();
    const t = new OpenRouterEmbeddingTransport(
      { ...cfg(), taskTypeField: null },
      { fetch: f.fn },
    );
    const r = await reasonOf(t.request([TEXT], "document"));
    expect(r.kind).toBe("NotConfigured");
    expect(r.reason).toBe("task_type_unsupported");
    expect(f.calls).toHaveLength(0);
  });
});

describe("runtime guards (AC-16): a violation is InvalidVector and returns nothing", () => {
  const cases: Array<[string, () => ReturnType<typeof okFetch>, string]> = [
    ["length 767", () => okFetch({ vectors: [vec(EXPECTED_NORM, 1, 767)] }), "dimension_mismatch"],
    ["length 769", () => okFetch({ vectors: [vec(EXPECTED_NORM, 1, 769)] }), "dimension_mismatch"],
    [
      "NaN value",
      () => {
        const v = vec();
        v[10] = NaN;
        // JSON turns NaN into null, which is not a finite number either.
        return okFetch({ vectors: [v] });
      },
      "non_finite",
    ],
    [
      "non-number value",
      () => {
        const v: unknown[] = vec();
        v[3] = "0.1";
        return okFetch({ vectors: [v] });
      },
      "non_finite",
    ],
    ["norm above tolerance", () => okFetch({ norm: EXPECTED_NORM + TOL + 0.01 }), "norm_out_of_tolerance"],
    ["norm below tolerance", () => okFetch({ norm: EXPECTED_NORM - TOL - 0.01 }), "norm_out_of_tolerance"],
    ["norm unit when 0.8 expected", () => okFetch({ norm: 1 }), "norm_out_of_tolerance"],
    ["zero vector", () => okFetch({ norm: 0 }), "norm_out_of_tolerance"],
    ["wrong served model", () => okFetch({ extra: { model: "openai/text-embedding-3-small" } }), "served_model_mismatch"],
    ["missing served model", () => okFetch({ extra: { model: undefined } }), "served_model_mismatch"],
    ["provider outside the pinned list", () => okFetch({ extra: { provider: "SomeoneElse" } }), "provider_mismatch"],
    ["missing provider when the attestation saw one", () => okFetch({ extra: { provider: undefined } }), "provider_mismatch"],
    ["not a vector at all", () => okFetch({ vectors: ["nope"] }), "dimension_mismatch"],
  ];

  it.each(cases)("%s", async (_n, build, reason) => {
    const f = build();
    const { adapter, events } = make(f.fn);
    const r = await reasonOf(adapter.embedDocument(TEXT));
    expect(r.kind).toBe("InvalidVector");
    expect(r.reason).toBe(reason);
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(TEXT);
  });

  it("accepts a norm exactly at the tolerance edge and a provider written in another form", async () => {
    const f = okFetch({ norm: EXPECTED_NORM + TOL - 1e-9, extra: { provider: "google_vertex" } });
    const { adapter } = make(f.fn);
    await expect(adapter.embedDocument(TEXT)).resolves.toMatchObject({ dimensions: 768 });
  });

  it("tolerates a missing provider when the attestation proved the field is absent", async () => {
    const f = okFetch({ extra: { provider: undefined } });
    const { adapter } = make(f.fn, attestation({ providerReported: false }));
    await expect(adapter.embedDocument(TEXT)).resolves.toBeDefined();
  });

  it("still rejects a foreign provider when the field is not attested but present", async () => {
    const f = okFetch({ extra: { provider: "Other" } });
    const { adapter } = make(f.fn, attestation({ providerReported: false }));
    expect((await reasonOf(adapter.embedDocument(TEXT))).reason).toBe("provider_mismatch");
  });

  it("fails a whole batch when one vector violates a guard (nothing partial)", async () => {
    const f = makeFetch((c) => {
      const inputs: string[] = c.body.input;
      return {
        json: embeddingsBody(inputs.map((_, i) => (i === 1 ? vec(EXPECTED_NORM, 1, 700) : vec(EXPECTED_NORM, i + 1)))),
      };
    });
    const { adapter } = make(f.fn);
    const r = await reasonOf(adapter.embedDocuments(["a", "b", "c"]));
    expect(r.kind).toBe("InvalidVector");
  });

  it("fails when the response has fewer or duplicate indices than inputs", async () => {
    const short = okFetch({ vectors: [vec()] });
    expect((await reasonOf(make(short.fn).adapter.embedDocuments(["a", "b"]))).kind).toBe("InvalidVector");
    const dup = makeFetch(() => ({
      json: {
        object: "list",
        model: MODEL,
        provider: "Google Vertex",
        data: [
          { index: 0, embedding: vec() },
          { index: 0, embedding: vec() },
        ],
      },
    }));
    expect((await reasonOf(make(dup.fn).adapter.embedDocuments(["a", "b"]))).kind).toBe("InvalidVector");
  });
});

describe("error normalization and redaction", () => {
  const allText = (e: unknown) =>
    [String(e), (e as Error).message, JSON.stringify(e), (e as Error).stack ?? ""].join("\n");

  it.each([
    [429, "RateLimited"],
    [500, "Unavailable"],
    [503, "Unavailable"],
    [401, "Unavailable"],
    [402, "Unavailable"],
    [404, "Unavailable"],
  ])("status %s becomes %s with no body, key or input text", async (status, kind) => {
    const f = makeFetch(() => ({
      status,
      json: { error: { code: status, message: BODY_SECRET } },
      headers: status === 429 ? { "retry-after": "2" } : undefined,
    }));
    const { adapter } = make(f.fn);
    const r = await reasonOf(adapter.embedDocument(TEXT));
    expect(r.kind).toBe(kind);
    expect(r.e.httpStatus).toBe(status);
    const dump = allText(r.e);
    expect(dump).not.toContain(KEY);
    expect(dump).not.toContain(TEXT);
    expect(dump).not.toContain("UPSTREAM-BODY");
    if (status === 429) expect(r.e.retryAfterMs).toBe(2000);
  });

  it("maps a 200 response carrying an error body to a provider failure, not a vector", async () => {
    const f = makeFetch(() => ({ json: { error: { code: 502, message: BODY_SECRET } } }));
    const { adapter } = make(f.fn);
    const r = await reasonOf(adapter.embedDocument(TEXT));
    expect(["Unavailable", "InvalidVector"]).toContain(r.kind);
    expect(allText(r.e)).not.toContain("UPSTREAM-BODY");
  });

  it("maps a network failure to Unavailable without the transport text", async () => {
    const f = makeFetch(() => Promise.reject(new Error(`ECONNRESET ${KEY} ${TEXT}`)));
    const { adapter } = make(f.fn);
    const r = await reasonOf(adapter.embedDocument(TEXT));
    expect(r.kind).toBe("Unavailable");
    expect(allText(r.e)).not.toContain(KEY);
    expect(allText(r.e)).not.toContain(TEXT);
  });

  it("rejects a redirect as a failure and never reads the target", async () => {
    const f = makeFetch(() => Promise.reject(new TypeError("redirect mode is set to error")));
    const { adapter } = make(f.fn);
    expect((await reasonOf(adapter.embedDocument(TEXT))).kind).toBe("Unavailable");
  });

  it("caps the response size", async () => {
    const f = makeFetch(() => ({ text: "x".repeat(1024 * 1024 + 10) }));
    const { adapter } = make(f.fn);
    const r = await reasonOf(adapter.embedDocument(TEXT));
    expect(r.kind).toBe("Unavailable");
    expect(r.reason).toBe("response_too_large");
  });

  it("aborts on the caller signal and on timeout", async () => {
    const hang = () =>
      makeFetch(
        (_c) =>
          new Promise<Reply>(() => {
            /* never settles */
          }),
      );
    const ac = new AbortController();
    const a = make(hang().fn).adapter;
    const p = reasonOf(a.embedDocument(TEXT, { signal: ac.signal }));
    ac.abort();
    expect((await p).kind).toBe("Aborted");
    expect((await reasonOf(make(hang().fn).adapter.embedDocument(TEXT, { timeoutMs: 20 }))).kind).toBe(
      "Timeout",
    );
    const pre = new AbortController();
    pre.abort();
    expect((await reasonOf(make(hang().fn).adapter.embedDocument(TEXT, { signal: pre.signal }))).kind).toBe(
      "Aborted",
    );
  });
});

describe("stored label", () => {
  it("is or:<servedModel>, at most 50 chars, and the guard compares the RAW served model", async () => {
    const longModel = "google/" + "m".repeat(40); // 47 chars
    expect(longModel).toHaveLength(47);
    const att = attestation({
      modelId: longModel,
      servedModel: longModel,
      configHash: computeEmbeddingConfigHash({
        model: longModel,
        dimensions: 768,
        providerOnly: PROVIDERS,
        taskTypeField: FIELD,
      }),
    });
    const f = okFetch({ extra: { model: longModel } });
    const { adapter } = make(f.fn, att, cfg({ model: longModel }));
    const r = await adapter.embedDocument(TEXT);
    expect(r.model).toBe(`or:${longModel}`);
    expect(r.model).toHaveLength(50);
    // The label is NOT what is compared: answering with the label itself is a mismatch.
    const bad = okFetch({ extra: { model: `or:${longModel}` } });
    const b = make(bad.fn, att, cfg({ model: longModel }));
    expect((await reasonOf(b.adapter.embedDocument(TEXT))).reason).toBe("served_model_mismatch");
  });
});

describe("stored label is capped even for an unparsed attestation", () => {
  it("never exceeds 50 chars", async () => {
    const huge = "google/" + "m".repeat(60);
    const att = attestation({
      modelId: huge,
      servedModel: huge,
      configHash: computeEmbeddingConfigHash({
        model: huge,
        dimensions: 768,
        providerOnly: PROVIDERS,
        taskTypeField: FIELD,
      }),
    });
    const f = okFetch({ extra: { model: huge } });
    const { adapter } = make(f.fn, att, cfg({ model: huge }));
    const r = await adapter.embedDocument(TEXT);
    expect(r.model).toHaveLength(50);
    expect(r.model.startsWith("or:google/")).toBe(true);
  });
});

describe("no cross-model fallback (D-04)", () => {
  it("a failing OpenRouter call fails; there is no second provider call", async () => {
    const f = makeFetch(() => ({ status: 503, json: { error: { message: "down" } } }));
    const { adapter } = make(f.fn);
    await expect(adapter.embedDocument(TEXT)).rejects.toBeInstanceOf(EmbeddingError);
    expect(f.calls).toHaveLength(1);
    expect(f.calls.every((c) => c.url === "https://openrouter.ai/api/v1/embeddings")).toBe(true);
  });
});

describe("canary state machine (AC-16)", () => {
  const canaryOk = (att = attestation()) =>
    makeFetch(() => ({ json: embeddingsBody([att.canary.vector]) }));

  it("probes the attested text with the document task type and passes at the reference", async () => {
    const att = attestation();
    const f = canaryOk(att);
    const { adapter, events } = make(f.fn, att);
    expect(await adapter.probe()).toBe(true);
    expect(f.calls[0].body.input).toBe(att.canary.text);
    expect(f.calls[0].body[FIELD]).toBe("RETRIEVAL_DOCUMENT");
    expect(adapter.isFailClosed()).toBe(false);
    expect(events).toEqual([]);
  });

  it("fails closed after N consecutive failures, alerts once, and recovers on a pass", async () => {
    const att = attestation();
    let mode: "bad" | "good" = "bad";
    const f = makeFetch(() => ({
      json: embeddingsBody([mode === "good" ? att.canary.vector : vec(EXPECTED_NORM, 99)]),
    }));
    const { adapter, events } = make(f.fn, att);

    expect(await adapter.probe()).toBe(false);
    expect(await adapter.probe()).toBe(false);
    expect(adapter.isFailClosed()).toBe(false);
    await expect(adapter.embedDocument(TEXT)).resolves.toBeDefined();
    expect(events.filter((e) => e.event === "embedding_canary_failed")).toHaveLength(0);

    expect(await adapter.probe()).toBe(false);
    expect(adapter.isFailClosed()).toBe(true);
    expect(events.filter((e) => e.event === "embedding_canary_failed")).toHaveLength(1);

    // Fail-closed: documents AND queries are refused, and nothing is sent.
    const before = f.calls.length;
    for (const p of [
      adapter.embedDocument(TEXT),
      adapter.embedQuery(TEXT),
      adapter.embedDocuments([TEXT]),
    ]) {
      const r = await reasonOf(p);
      expect(r.kind).toBe("Unavailable");
      expect(r.reason).toBe("canary_failed");
    }
    expect(f.calls.length).toBe(before);

    // A further failing probe does not re-alert; a passing probe resets.
    await adapter.probe();
    expect(events.filter((e) => e.event === "embedding_canary_failed")).toHaveLength(1);
    mode = "good";
    expect(await adapter.probe()).toBe(true);
    expect(adapter.isFailClosed()).toBe(false);
    await expect(adapter.embedDocument(TEXT)).resolves.toBeDefined();
  });

  it("the retry decorator does not retry the fail-closed state", async () => {
    const att = attestation();
    const f = makeFetch(() => ({ json: embeddingsBody([vec(EXPECTED_NORM, 99)]) }));
    const { adapter } = make(f.fn, att, cfg({ canaryFailures: 1 }));
    await adapter.probe();
    const sleep = jest.fn(async () => undefined);
    const port = new RetryingEmbeddingPort(adapter, { boundMs: 8000, sleep });
    const r = await reasonOf(port.embedDocument(TEXT));
    expect(r.reason).toBe("canary_failed");
    expect(sleep).not.toHaveBeenCalled();
    expect(f.calls).toHaveLength(1);
  });

  it("re-alerts at most once per 10 minutes while failed closed and counts the rest (A8)", async () => {
    const att = attestation();
    const f = makeFetch(() => ({ json: embeddingsBody([vec(EXPECTED_NORM, 99)]) }));
    let clock = 1_000_000;
    const { adapter, events } = make(f.fn, att, cfg({ canaryFailures: 1 }), { now: () => clock });
    const alerts = () => events.filter((e) => e.event === "embedding_canary_failed").length;
    await adapter.probe();
    expect(alerts()).toBe(1);
    for (let i = 0; i < 5; i++) {
      clock += 60_000;
      await adapter.probe();
    }
    expect(alerts()).toBe(1);
    expect(adapter.suppressedCanaryAlerts()).toBe(5);
    clock += 10 * 60_000;
    await adapter.probe();
    expect(alerts()).toBe(2);
    expect(adapter.suppressedCanaryAlerts()).toBe(0);
  });

  it("a recovery followed by a new failure alerts again immediately", async () => {
    const att = attestation();
    let good = false;
    const f = makeFetch(() => ({
      json: embeddingsBody([good ? att.canary.vector : vec(EXPECTED_NORM, 99)]),
    }));
    let clock = 5_000;
    const { adapter, events } = make(f.fn, att, cfg({ canaryFailures: 1 }), { now: () => clock });
    await adapter.probe();
    good = true;
    await adapter.probe();
    good = false;
    clock += 1000;
    await adapter.probe();
    expect(events.filter((e) => e.event === "embedding_canary_failed")).toHaveLength(2);
  });

  it("a pass in between resets the consecutive count", async () => {
    const att = attestation();
    const seq = ["bad", "bad", "good", "bad", "bad"];
    const f = makeFetch((_c, n) => ({
      json: embeddingsBody([seq[n - 1] === "good" ? att.canary.vector : vec(EXPECTED_NORM, 99)]),
    }));
    const { adapter } = make(f.fn, att);
    for (let i = 0; i < seq.length; i++) await adapter.probe();
    expect(adapter.isFailClosed()).toBe(false);
  });

  it("counts provider errors and guard violations as failures too", async () => {
    const f = makeFetch(() => ({ status: 503, json: { error: { message: "x" } } }));
    const { adapter, events } = make(f.fn, attestation(), cfg({ canaryFailures: 2 }));
    await adapter.probe();
    await adapter.probe();
    expect(adapter.isFailClosed()).toBe(true);
    expect(events.map((e) => e.event)).toContain("embedding_canary_failed");
  });

  it("the alert carries only sanitized identifiers", async () => {
    const f = makeFetch(() => ({ json: embeddingsBody([vec(EXPECTED_NORM, 99)]) }));
    const { adapter, events } = make(f.fn, attestation(), cfg({ canaryFailures: 1 }));
    await adapter.probe();
    const dump = JSON.stringify(events);
    expect(dump).not.toContain(KEY);
    expect(dump).not.toContain("canary text");
  });

  describe("scheduling", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("probes at init and on the interval, and leaves no timer after destroy", async () => {
      const att = attestation();
      const f = canaryOk(att);
      const { adapter } = make(f.fn, att, cfg({ canaryIntervalMs: 1000 }));
      adapter.onModuleInit();
      await jest.advanceTimersByTimeAsync(0);
      expect(f.calls).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(3000);
      expect(f.calls).toHaveLength(4);
      adapter.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(5000);
      expect(f.calls).toHaveLength(4);
    });

    it("never overlaps probes and never throws out of the timer", async () => {
      const att = attestation();
      const release: Array<() => void> = [];
      const f = makeFetch(
        () =>
          new Promise<Reply>((resolve) => {
            release.push(() => resolve({ json: embeddingsBody([att.canary.vector]) }));
          }),
      );
      const { adapter } = make(f.fn, att, cfg({ canaryIntervalMs: 1000 }));
      adapter.onModuleInit();
      await jest.advanceTimersByTimeAsync(5000);
      expect(f.calls).toHaveLength(1);
      release.forEach((r) => r());
      adapter.onModuleDestroy();
    });

    it("init is idempotent: one timer only", async () => {
      const f = canaryOk();
      const { adapter } = make(f.fn, attestation(), cfg({ canaryIntervalMs: 1000 }));
      adapter.onModuleInit();
      adapter.onModuleInit();
      expect(jest.getTimerCount()).toBe(1);
      adapter.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});

describe("alert attributes cannot forge log tokens (INFO-1)", () => {
  it("a served model containing a space is dropped from the alert attributes", async () => {
    const evil = "google/gemini count:999 provider:x";
    const f = okFetch({ extra: { model: evil } });
    const { adapter, events } = make(f.fn);
    await reasonOf(adapter.embedDocument(TEXT));
    const attrs = events[0].attrs as { model?: string };
    expect(attrs.model).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain("count:999");
  });

  it("the provider attribute is the normalized slug, never the raw remote string", async () => {
    const f = okFetch({ extra: { provider: "Evil Corp x=1" } });
    const { adapter, events } = make(f.fn);
    await reasonOf(adapter.embedDocument(TEXT));
    expect((events[0].attrs as { provider?: string }).provider).toBe("evil-corp-x-1");
  });
});

describe("default alert sink prints the closed reason only", () => {
  it("includes reason=<closed value> and no content", () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      new LoggingLlmGatewayAlerts().record("embedding_canary_failed", {
        model: MODEL,
        reason: "canary_failed",
      });
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain("event=embedding_canary_failed");
      expect(line).toContain("reason=canary_failed");
      expect(line).toContain(`model=${MODEL}`);
    } finally {
      warn.mockRestore();
    }
  });

  it("drops a reason that is not a closed identifier", () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      new LoggingLlmGatewayAlerts().record("embedding_guard_violation", {
        reason: "x y\nsecret" as never,
      });
      expect(String(warn.mock.calls[0][0])).not.toContain("secret");
    } finally {
      warn.mockRestore();
    }
  });
});
