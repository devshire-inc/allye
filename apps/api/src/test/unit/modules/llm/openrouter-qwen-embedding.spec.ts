/**
 * ALY-38.7 (AC-12, BR-03, D-04, D-09): the v2 embedding adapter
 * (qwen/qwen3-embedding-8b@768 through OpenRouter). Injected fetch only.
 */
import {
  EMBEDDING_V2_DIMENSIONS,
  EMBEDDING_V2_MODEL,
  EMBEDDING_V2_MODEL_LABEL,
  OpenRouterQwenEmbeddingAdapter,
  QWEN_QUERY_INSTRUCTION,
} from "../../../../modules/llm/infrastructure/openrouter-qwen-embedding.adapter";
import {
  EmbeddingError,
  isUsableEmbeddingLabel,
} from "../../../../modules/llm/ports/embedding.port";

const KEY = "sk-or-test-SECRET-KEY-123";
const TEXT = "PRIVATE-memory-text-do-not-leak";
const PIN = ["nebius"];

function vec(seed = 1, dims = 768): number[] {
  return Array.from({ length: dims }, (_, i) => Math.sin(seed * 31 + i + 1) * 0.05);
}

type Call = { url: string; headers: Record<string, string>; body: any };
type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function makeFetch(responder: (c: Call, n: number) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: any, init: any) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const call: Call = {
      url: String(url),
      headers,
      body: init?.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const r = await responder(call, calls.length);
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const body = (vectors: unknown[], extra: Record<string, unknown> = {}) => ({
  object: "list",
  data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
  model: EMBEDDING_V2_MODEL,
  usage: { prompt_tokens: 3, total_tokens: 3 },
  ...extra,
});

const okFetch = (extra: Record<string, unknown> = {}, vectors?: unknown[]) =>
  makeFetch((c) => {
    const inputs: string[] = Array.isArray(c.body.input) ? c.body.input : [c.body.input];
    return { json: body(vectors ?? inputs.map((_, i) => vec(i + 1)), extra) };
  });

const make = (f: typeof fetch, providerOnly = PIN) =>
  new OpenRouterQwenEmbeddingAdapter({ apiKey: KEY, providerOnly }, { fetch: f });

const errOf = async (p: Promise<unknown>): Promise<EmbeddingError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(EmbeddingError);
    return e as EmbeddingError;
  }
  throw new Error("expected EmbeddingError");
};

describe("constants", () => {
  it("pins the model and dimensions in code and keeps the label storable", () => {
    expect(EMBEDDING_V2_MODEL).toBe("qwen/qwen3-embedding-8b");
    expect(EMBEDDING_V2_DIMENSIONS).toBe(768);
    expect(EMBEDDING_V2_MODEL_LABEL).toBe("openrouter:qwen/qwen3-embedding-8b@768");
    expect(EMBEDDING_V2_MODEL_LABEL.length).toBeLessThanOrEqual(50);
    expect(isUsableEmbeddingLabel(EMBEDDING_V2_MODEL_LABEL)).toBe(true);
  });

  it("keeps the instruction exactly as the benchmark used it", () => {
    expect(QWEN_QUERY_INSTRUCTION).toBe(
      "Instruct: Given a question about a project setting, retrieve the memory that states it\nQuery: ",
    );
  });
});

describe("construction", () => {
  it("needs a key and a non-empty pinned list", () => {
    expect(() => new OpenRouterQwenEmbeddingAdapter({ apiKey: "", providerOnly: PIN })).toThrow(
      EmbeddingError,
    );
    expect(() => new OpenRouterQwenEmbeddingAdapter({ apiKey: KEY, providerOnly: [] })).toThrow(
      EmbeddingError,
    );
  });
});

describe("request shape", () => {
  it("sends model, 768 dimensions, float, pinning, zdr, deny, require_parameters and no task type", async () => {
    const f = okFetch();
    const r = await make(f.fn).embedDocument(TEXT);
    expect(r.dimensions).toBe(768);
    expect(r.vector).toHaveLength(768);
    expect(r.model).toBe(EMBEDDING_V2_MODEL_LABEL);
    expect(f.calls).toHaveLength(1);
    const c = f.calls[0];
    expect(c.url).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(c.body).toEqual({
      model: "qwen/qwen3-embedding-8b",
      input: TEXT,
      dimensions: 768,
      encoding_format: "float",
      provider: {
        only: PIN,
        allow_fallbacks: false,
        data_collection: "deny",
        zdr: true,
        require_parameters: true,
      },
    });
    for (const k of ["task_type", "input_type", "models", "user"]) expect(k in c.body).toBe(false);
  });

  it("prefix is derived from the effective intent: prefixed iff search_query", async () => {
    const f = okFetch();
    const a = make(f.fn);
    await a.embedDocument(TEXT); // document by default
    await a.embedQuery(TEXT); // search_query by default
    await a.embedQuery(TEXT, { intent: "search_query" });
    await a.embedDocument(TEXT, { intent: "document" });
    // EmbeddingsService.generateQueryEmbedding embeds a query through embedDocument.
    await a.embedDocument(TEXT, { intent: "search_query" });
    await a.embedDocuments([TEXT, "b"]);
    await a.embedDocuments([TEXT], { intent: "document" });
    expect(f.calls.map((c) => c.body.input)).toEqual([
      TEXT,
      QWEN_QUERY_INSTRUCTION + TEXT,
      QWEN_QUERY_INSTRUCTION + TEXT,
      TEXT,
      QWEN_QUERY_INSTRUCTION + TEXT,
      [TEXT, "b"],
      TEXT,
    ]);
  });

  it("embedQuery with a document intent is a contradiction and is rejected without a request", async () => {
    const f = okFetch();
    const e = await errOf(make(f.fn).embedQuery(TEXT, { intent: "document" }));
    expect(e.kind).toBe("NotConfigured");
    expect(e.opts.reason).toBe("unsupported_intent");
    expect(f.calls).toHaveLength(0);
  });

  it("rejects intents other than document and search_query without a request", async () => {
    const f = okFetch();
    const a = make(f.fn);
    for (const intent of ["semantic_similarity", "classification", "clustering"] as const) {
      const e = await errOf(a.embedDocument(TEXT, { intent }));
      expect(e.kind).toBe("NotConfigured");
      expect(e.opts.reason).toBe("unsupported_intent");
      await errOf(a.embedQuery(TEXT, { intent }));
      await errOf(a.embedDocuments([TEXT], { intent }));
    }
    expect(f.calls).toHaveLength(0);
  });

  it("exactly 25 inputs is one request, 26 is [25, 1]", async () => {
    const f = okFetch();
    const a = make(f.fn);
    await a.embedDocuments(Array.from({ length: 25 }, (_, i) => `t${i}`));
    expect(f.calls.map((c) => c.body.input.length)).toEqual([25]);
    f.calls.length = 0;
    await a.embedDocuments(Array.from({ length: 26 }, (_, i) => `t${i}`));
    // the last chunk is a single text: the body carries it as a string
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0].body.input).toHaveLength(25);
    expect(f.calls[1].body.input).toBe("t25");
  });

  it("an abort between batches stops the remaining batches", async () => {
    const c = new AbortController();
    const f = makeFetch((call) => {
      c.abort();
      return { json: body((call.body.input as string[]).map((_, i) => vec(i + 1))) };
    });
    const texts = Array.from({ length: 60 }, (_, i) => `t${i}`);
    const e = await errOf(make(f.fn).embedDocuments(texts, { signal: c.signal }));
    expect(e.kind).toBe("Aborted");
    expect(f.calls).toHaveLength(1);
  });

  it("chunks batches at 25 and keeps order", async () => {
    const f = makeFetch((c) => {
      const inputs: string[] = c.body.input;
      // seed encodes the text so order is checkable.
      return { json: body(inputs.map((t) => vec(Number(t)))) };
    });
    const texts = Array.from({ length: 60 }, (_, i) => String(i + 1));
    const out = await make(f.fn).embedDocuments(texts);
    expect(f.calls.map((c) => c.body.input.length)).toEqual([25, 25, 10]);
    expect(out).toHaveLength(60);
    expect(out[41].vector).toEqual(vec(42));
    expect(await make(f.fn).embedDocuments([])).toEqual([]);
  });

  it("reorders by response index", async () => {
    const f = makeFetch(() => ({
      json: {
        model: EMBEDDING_V2_MODEL,
        data: [
          { index: 1, embedding: vec(2) },
          { index: 0, embedding: vec(1) },
        ],
      },
    }));
    const out = await make(f.fn).embedDocuments(["a", "b"]);
    expect(out[0].vector).toEqual(vec(1));
    expect(out[1].vector).toEqual(vec(2));
  });

  it("a served provider that matches the pin (any case or spelling) is accepted; an absent field is accepted", async () => {
    for (const provider of ["Nebius", "nebius", undefined]) {
      const f = makeFetch(() => ({
        json: {
          model: EMBEDDING_V2_MODEL,
          ...(provider ? { provider } : {}),
          data: [{ index: 0, embedding: vec(1) }],
        },
      }));
      await expect(make(f.fn).embedDocument(TEXT)).resolves.toMatchObject({ dimensions: 768 });
    }
  });
});

describe("response guards: a violation is InvalidVector and returns nothing", () => {
  const cases: Array<[string, Record<string, unknown>, unknown[] | undefined, string]> = [
    ["wrong vector length", {}, [vec(1, 767)], "dimension_mismatch"],
    ["NaN component", {}, [[...vec(1).slice(1), "x"]], "non_finite"],
    ["null component", {}, [[...vec(1).slice(1), null]], "non_finite"],
    ["Infinity via string-number mismatch", {}, [[...vec(1).slice(1), Number.POSITIVE_INFINITY]], "non_finite"],
    ["zero vector", {}, [new Array(768).fill(0)], "norm_out_of_tolerance"],
    ["count mismatch", {}, [vec(1), vec(2)], "invalid_response"],
    ["served model mismatch", { model: "google/gemini-embedding-001" }, undefined, "served_model_mismatch"],
    ["embedding not an array", {}, ["abc"], "dimension_mismatch"],
    ["null served model", { model: null }, undefined, "served_model_mismatch"],
    ["numeric served model", { model: 7 }, undefined, "served_model_mismatch"],
    ["served provider outside the pin", { provider: "SomeoneElse" }, undefined, "provider_mismatch"],
    ["non-string served provider", { provider: { name: "nebius" } }, undefined, "provider_mismatch"],
  ];
  it.each(cases)("%s", async (_n, extra, vectors, reason) => {
    const f = makeFetch(() => ({
      json: {
        model: EMBEDDING_V2_MODEL,
        data: (vectors ?? [vec(1)]).map((embedding, index) => ({ index, embedding })),
        ...extra,
      },
    }));
    const e = await errOf(make(f.fn).embedDocument(TEXT));
    expect(e.kind).toBe("InvalidVector");
    expect(e.opts.reason).toBe(reason);
    expect(e.message).not.toContain(TEXT);
  });

  it("accepts the capitalised echo PROD returns and stores the fixed label", async () => {
    const f = okFetch({ model: "Qwen/Qwen3-Embedding-8B", provider: "Nebius" });
    const r = await make(f.fn).embedDocument(TEXT);
    expect(r.model).toBe(EMBEDDING_V2_MODEL_LABEL);
    expect(r.vector).toHaveLength(768);
    expect(f.calls[0].body.model).toBe(EMBEDDING_V2_MODEL);
  });

  it("compares the served model trimmed and case-insensitively, nothing looser", async () => {
    const ok = okFetch({ model: "  QWEN/qwen3-embedding-8b " });
    await expect(make(ok.fn).embedDocument(TEXT)).resolves.toMatchObject({ model: EMBEDDING_V2_MODEL_LABEL });
    for (const model of [
      "Qwen/Qwen3-Embedding-4B",
      "qwen/qwen3-embedding-8b-preview",
      "qwen/qwen3-embedding-8b:free",
      "other/Qwen3-Embedding-8B",
    ]) {
      const bad = okFetch({ model });
      const e = await errOf(make(bad.fn).embedDocument(TEXT));
      expect(e.kind).toBe("InvalidVector");
      expect(e.opts.reason).toBe("served_model_mismatch");
    }
  });

  it("a response with no model field is refused", async () => {
    const f = makeFetch(() => ({ json: { data: [{ index: 0, embedding: vec(1) }] } }));
    const e = await errOf(make(f.fn).embedDocument(TEXT));
    expect(e.kind).toBe("InvalidVector");
    expect(e.opts.reason).toBe("served_model_mismatch");
  });

  it("duplicate and out-of-range indexes", async () => {
    for (const idx of [[0, 0], [0, 2], [-1, 0]]) {
      const f = makeFetch(() => ({
        json: {
          model: EMBEDDING_V2_MODEL,
          data: idx.map((index) => ({ index, embedding: vec(1) })),
        },
      }));
      const e = await errOf(make(f.fn).embedDocuments(["a", "b"]));
      expect(e.opts.reason).toBe("invalid_response");
    }
  });

  it("a batch with one bad item returns nothing", async () => {
    const f = makeFetch(() => ({
      json: {
        model: EMBEDDING_V2_MODEL,
        data: [
          { index: 0, embedding: vec(1) },
          { index: 1, embedding: vec(2, 10) },
        ],
      },
    }));
    await errOf(make(f.fn).embedDocuments(["a", "b"]));
  });
});

describe("errors and redaction", () => {
  it("429 is RateLimited with retry-after, 5xx is Unavailable; no secret or text leaks", async () => {
    const f429 = makeFetch(() => ({
      status: 429,
      headers: { "retry-after": "2" },
      json: { error: { message: `quoting ${TEXT} ${KEY}` } },
    }));
    const e = await errOf(make(f429.fn).embedDocument(TEXT));
    expect(e.kind).toBe("RateLimited");
    expect(e.retryAfterMs).toBe(2000);
    const f500 = makeFetch(() => ({ status: 502, text: `boom ${TEXT} ${KEY}` }));
    const e2 = await errOf(make(f500.fn).embedDocument(TEXT));
    expect(e2.kind).toBe("Unavailable");
    expect(e2.httpStatus).toBe(502);
    for (const x of [e, e2]) {
      expect(JSON.stringify(x)).not.toContain(KEY);
      expect(x.message + (x.stack ?? "")).not.toContain(TEXT);
      expect(x.message + (x.stack ?? "")).not.toContain(KEY);
    }
  });

  it("an HTTP 200 carrying an error body is a provider failure", async () => {
    const f = makeFetch(() => ({ json: { error: { code: 503, message: "x" } } }));
    const e = await errOf(make(f.fn).embedDocument(TEXT));
    expect(e.kind).toBe("Unavailable");
  });

  it("an aborted signal never hits the network; a later abort is Aborted", async () => {
    const f = okFetch();
    const c = new AbortController();
    c.abort();
    expect((await errOf(make(f.fn).embedDocument(TEXT, { signal: c.signal }))).kind).toBe("Aborted");
    expect(f.calls).toHaveLength(0);

    const c2 = new AbortController();
    const slow = makeFetch(() => new Promise<Reply>(() => undefined));
    const p = make(slow.fn).embedDocument(TEXT, { signal: c2.signal });
    setTimeout(() => c2.abort(), 10);
    expect((await errOf(p)).kind).toBe("Aborted");
  });

  it("honours timeoutMs", async () => {
    const slow = makeFetch(() => new Promise<Reply>(() => undefined));
    const e = await errOf(make(slow.fn).embedDocument(TEXT, { timeoutMs: 30 }));
    expect(e.kind).toBe("Timeout");
  });

  it("a batch shares one timeoutMs budget", async () => {
    let n = 0;
    const f = makeFetch(async (c) => {
      n += 1;
      if (n === 2) await new Promise((r) => setTimeout(r, 200));
      return { json: body((c.body.input as string[]).map((_, i) => vec(i + 1))) };
    });
    const texts = Array.from({ length: 60 }, (_, i) => `t${i}`);
    const e = await errOf(make(f.fn).embedDocuments(texts, { timeoutMs: 60 }));
    expect(e.kind).toBe("Timeout");
  });
});
