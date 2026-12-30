/**
 * ALY-37.2 — contract tests for the direct Gemini adapters (AC-04, AC-05).
 * The SDK is mocked at the adapter boundary (only allowed in this spec).
 * No network.
 */
const mockGenerateContent = jest.fn();
const mockEmbedContent = jest.fn();
const mockGetGenerativeModel = jest.fn();
const mockCtor = jest.fn();

jest.mock("@google/generative-ai", () => {
  const actual = jest.requireActual("@google/generative-ai");
  return {
    ...actual,
    GoogleGenerativeAI: jest.fn().mockImplementation((key: string) => {
      mockCtor(key);
      return { getGenerativeModel: mockGetGenerativeModel };
    }),
  };
});

import { TaskType } from "@google/generative-ai";
import { GeminiLlmAdapter } from "../../../../modules/llm/infrastructure/gemini-llm.adapter";
import {
  GeminiEmbeddingAdapter,
  GEMINI_QUERY_TASK_TYPE,
  GEMINI_DOCUMENT_TASK_TYPE,
} from "../../../../modules/llm/infrastructure/gemini-embedding.adapter";
import {
  EmbeddingsService,
  MEMORY_QUERY_TASK_TYPE,
} from "../../../../modules/embeddings/embeddings.service";
import { llmResultFromText } from "../../../mocks";
import { recordMetric, timeMsAsync } from "../../../test-metrics";
import { LlmError } from "../../../../modules/llm/ports/llm.port";
import {
  EMBEDDING_LABEL_MAX_LENGTH,
  EmbeddingError,
  isUsableEmbeddingLabel,
} from "../../../../modules/llm/ports/embedding.port";
import { EMBEDDING_MODEL } from "../../../../modules/embeddings/infrastructure/embeddings.repository";
import { GeminiRateLimitError } from "../../../../modules/gemini-rate-limiter/gemini-rate-limiter.service";

const SECRET_KEY = "sk-super-secret-key-123";
const PROMPT_TEXT = "PROMPT-BODY-with-private-memory-text";
const UPSTREAM_BODY = "UPSTREAM-BODY quoting PROMPT-BODY-with-private-memory-text";

const createLimiter = () => ({
  acquire: jest.fn().mockResolvedValue(undefined),
  record: jest.fn(),
  handleRateLimitHit: jest.fn(),
});
const createConfig = (key: string | null = SECRET_KEY) => ({
  get: jest.fn((k: string) => (k === "GOOGLE_AI_API_KEY" ? (key ?? undefined) : undefined)),
});

const opts = (extra: Record<string, unknown> = {}) => ({
  schema: { jsonSchema: { type: "object" }, name: "out" },
  timeoutMs: 5000,
  maxOutputTokens: 256,
  ...extra,
});

const geminiResponse = (over: {
  text?: string;
  finishReason?: string | undefined;
  usage?: unknown;
} = {}) => ({
  response: {
    candidates: [{ finishReason: "finishReason" in over ? over.finishReason : "STOP" }],
    text: () => ("text" in over ? over.text : '{"ok":true}'),
    usageMetadata:
      "usage" in over
        ? over.usage
        : { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
  },
});

const fetchError = (status: number) =>
  Object.assign(new Error(`${UPSTREAM_BODY} [${status}]`), {
    name: "GoogleGenerativeAIFetchError",
    status,
  });

describe("GeminiLlmAdapter", () => {
  let limiter: ReturnType<typeof createLimiter>;
  let adapter: GeminiLlmAdapter;
  const savedEnv = process.env.GOOGLE_AI_API_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GOOGLE_AI_API_KEY;
    mockGetGenerativeModel.mockReturnValue({
      generateContent: mockGenerateContent,
      embedContent: mockEmbedContent,
    });
    limiter = createLimiter();
    adapter = new GeminiLlmAdapter(createConfig() as any, limiter as any);
  });

  afterEach(() => {
    jest.useRealTimers();
    if (savedEnv === undefined) delete process.env.GOOGLE_AI_API_KEY;
    else process.env.GOOGLE_AI_API_KEY = savedEnv;
  });

  it("returns parsed JSON, model identity and null cost on success", async () => {
    mockGenerateContent.mockResolvedValue(geminiResponse());
    const r = await adapter.generateJson(
      "sector_classification",
      { system: "SYS", user: "USR" },
      opts(),
    );
    expect(r.data).toEqual({ ok: true });
    expect(r.requestedModel).toBe("gemini-2.5-flash");
    expect(r.servedModel).toBe("gemini-2.5-flash");
    expect(r.servedProvider).toBe("google");
    expect(r.costUsd).toBeNull();
    expect(r.finishReason).toBe("stop");
    expect(typeof r.durationMs).toBe("number");
    expect(mockGetGenerativeModel).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-2.5-flash",
        systemInstruction: "SYS",
        generationConfig: expect.objectContaining({
          responseMimeType: "application/json",
          maxOutputTokens: 256,
        }),
      }),
    );
    expect(limiter.acquire).toHaveBeenCalledWith("flash");
    expect(limiter.record).toHaveBeenCalledWith("flash");
  });

  it("builds the client lazily from the configured key", async () => {
    expect(mockCtor).not.toHaveBeenCalled();
    mockGenerateContent.mockResolvedValue(geminiResponse());
    await adapter.generateJson("sector_classification", { user: "u" }, opts());
    expect(mockCtor).toHaveBeenCalledWith(SECRET_KEY);
  });

  it("falls back to process.env for the key", async () => {
    process.env.GOOGLE_AI_API_KEY = "env-key";
    adapter = new GeminiLlmAdapter(createConfig(null) as any, limiter as any);
    mockGenerateContent.mockResolvedValue(geminiResponse());
    await adapter.generateJson("sector_classification", { user: "u" }, opts());
    expect(mockCtor).toHaveBeenCalledWith("env-key");
  });

  describe("JSON extraction parity with the spec helper (src/test/mocks.ts llmResultFromText)", () => {
    const inputs: Array<[string, string]> = [
      ["direct JSON object", '{"a":1}'],
      ["direct JSON array", "[1,2]"],
      ["fenced ```json", '```json\n{"sector":"patterns","confidence":0.9}\n```'],
      ["prose-wrapped object", 'Sure! {"a":1,"b":[2]} hope it helps'],
      ["prose-wrapped array", 'Here: [{"x":1}] done'],
      ["array then object", '[1] {"a":1}'],
      ["object then array", '{"a":1} [1]'],
    ];

    it.each(inputs)("%s: helper and the real adapter return identical data", async (_n, text) => {
      mockGenerateContent.mockResolvedValue(geminiResponse({ text }));
      const fromAdapter = await adapter.generateJson("sector_classification", { user: "u" }, opts());
      expect(llmResultFromText(text).data).toEqual(fromAdapter.data);
    });

    it("the adapter itself extracts a fenced ```json object", async () => {
      mockGenerateContent.mockResolvedValue(
        geminiResponse({ text: '```json\n{"sector":"patterns","confidence":0.9}\n```' }),
      );
      const r = await adapter.generateJson("sector_classification", { user: "u" }, opts());
      expect(r.data).toEqual({ sector: "patterns", confidence: 0.9 });
    });

    it.each([
      ["empty", ""],
      ["no JSON at all", "not a JSON response"],
      ["broken object", "{ broken"],
    ])("%s: both reject with InvalidOutput", async (_n, text) => {
      mockGenerateContent.mockResolvedValue(geminiResponse({ text }));
      const adapterErr = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .then(() => null, (e: LlmError) => e);
      let helperErr: unknown = null;
      try {
        llmResultFromText(text);
      } catch (e) {
        helperErr = e;
      }
      expect(adapterErr?.kind).toBe("InvalidOutput");
      expect((helperErr as LlmError).kind).toBe("InvalidOutput");
      expect((helperErr as LlmError).opts.reason).toBe(adapterErr?.opts.reason);
    });
  });

  describe("usage mapping", () => {
    it("maps usageMetadata", async () => {
      mockGenerateContent.mockResolvedValue(geminiResponse());
      const r = await adapter.generateJson("sector_classification", { user: "u" }, opts());
      expect(r.usage).toEqual(
        expect.objectContaining({ inputTokens: 10, outputTokens: 4, totalTokens: 14 }),
      );
    });
    it("yields nulls when usageMetadata is absent", async () => {
      mockGenerateContent.mockResolvedValue(geminiResponse({ usage: undefined }));
      const r = await adapter.generateJson("sector_classification", { user: "u" }, opts());
      expect(r.usage.inputTokens).toBeNull();
      expect(r.usage.outputTokens).toBeNull();
    });
  });

  describe("finishReason mapping", () => {
    it.each([
      ["STOP", "stop"],
      [undefined, "stop"],
      ["OTHER", "other"],
      ["LANGUAGE", "other"],
    ])("%s -> %s with valid JSON returns data", async (raw, mapped) => {
      mockGenerateContent.mockResolvedValue(geminiResponse({ finishReason: raw }));
      const r = await adapter.generateJson("sector_classification", { user: "u" }, opts());
      expect(r.finishReason).toBe(mapped);
    });

    it.each([
      "MAX_TOKENS",
      "SAFETY",
      "BLOCKLIST",
      "PROHIBITED_CONTENT",
      "SPII",
      "RECITATION",
    ])("%s becomes InvalidOutput", async (raw) => {
      mockGenerateContent.mockResolvedValue(geminiResponse({ finishReason: raw }));
      await expect(
        adapter.generateJson("sector_classification", { user: "u" }, opts()),
      ).rejects.toMatchObject({ name: "LlmError", kind: "InvalidOutput" });
    });
  });

  describe("invalid output", () => {
    it.each([["empty", ""], ["non-JSON", "I cannot help with that"], ["broken", "{oops"]])(
      "%s text becomes InvalidOutput without echoing the text",
      async (_n, text) => {
        mockGenerateContent.mockResolvedValue(geminiResponse({ text }));
        const err = await adapter
          .generateJson("sector_classification", { user: "u" }, opts())
          .catch((e) => e);
        expect(err).toBeInstanceOf(LlmError);
        expect(err.kind).toBe("InvalidOutput");
        if (text) expect(err.message).not.toContain(text);
      },
    );
  });

  describe("error normalization", () => {
    it("maps SDK 429 to RateLimited and records the cooldown", async () => {
      mockGenerateContent.mockRejectedValue(fetchError(429));
      const err = await adapter
        .generateJson("sector_classification", { user: PROMPT_TEXT }, opts())
        .catch((e) => e);
      expect(err).toBeInstanceOf(LlmError);
      expect(err.kind).toBe("RateLimited");
      expect(err.httpStatus).toBe(429);
      expect(limiter.handleRateLimitHit).toHaveBeenCalledWith("flash");
    });

    it("maps GeminiRateLimitError to RateLimited with retryAfterMs", async () => {
      limiter.acquire.mockRejectedValue(new GeminiRateLimitError("flash", 1234));
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .catch((e) => e);
      expect(err.kind).toBe("RateLimited");
      expect(err.retryAfterMs).toBe(1234);
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    it("maps other failures to UpstreamError with status only", async () => {
      mockGenerateContent.mockRejectedValue(fetchError(503));
      const err = await adapter
        .generateJson("sector_classification", { user: PROMPT_TEXT }, opts())
        .catch((e) => e);
      expect(err.kind).toBe("UpstreamError");
      expect(err.httpStatus).toBe(503);
    });

    it("never leaks secret, prompt or upstream body in thrown messages", async () => {
      const failures = [
        () => mockGenerateContent.mockRejectedValue(fetchError(500)),
        () => mockGenerateContent.mockRejectedValue(fetchError(429)),
        () => mockGenerateContent.mockRejectedValue(new Error(UPSTREAM_BODY + SECRET_KEY)),
        () => mockGenerateContent.mockResolvedValue(geminiResponse({ text: UPSTREAM_BODY })),
      ];
      for (const arrange of failures) {
        mockGenerateContent.mockReset();
        arrange();
        const err = await adapter
          .generateJson("sector_classification", { user: PROMPT_TEXT }, opts())
          .catch((e) => e);
        expect(err).toBeInstanceOf(LlmError);
        const dump = `${err.message} ${JSON.stringify(err)} ${err.stack ?? ""}`;
        expect(dump).not.toContain(SECRET_KEY);
        expect(dump).not.toContain("PROMPT-BODY");
        expect(dump).not.toContain("UPSTREAM-BODY");
      }
    });
  });

  describe("configuration", () => {
    it("throws ConfigError at call time (not construction) when the key is missing", async () => {
      expect(
        () => new GeminiLlmAdapter(createConfig(null) as any, limiter as any),
      ).not.toThrow();
      adapter = new GeminiLlmAdapter(createConfig(null) as any, limiter as any);
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .catch((e) => e);
      expect(err).toBeInstanceOf(LlmError);
      expect(err.kind).toBe("ConfigError");
      expect(mockCtor).not.toHaveBeenCalled();
      expect(limiter.acquire).not.toHaveBeenCalled();
    });
  });

  describe("correction round 1", () => {
    it("acquire resolving after an abort issues no SDK call and records nothing", async () => {
      let release!: () => void;
      limiter.acquire.mockImplementation(
        () => new Promise<void>((res) => { release = res; }),
      );
      const ac = new AbortController();
      const p = adapter
        .generateJson("sector_classification", { user: "u" }, opts({ signal: ac.signal }))
        .catch((e) => e);
      await Promise.resolve();
      await Promise.resolve();
      ac.abort();
      const err = await p;
      expect(err.kind).toBe("Aborted");
      release();
      await Promise.resolve();
      await Promise.resolve();
      expect(mockGenerateContent).not.toHaveBeenCalled();
      expect(limiter.record).not.toHaveBeenCalled();
    });

    it("a 500 whose message mentions quota is UpstreamError and trips no cooldown", async () => {
      mockGenerateContent.mockRejectedValue(
        Object.assign(new Error("quota 429 rate limit resource_exhausted"), { status: 500 }),
      );
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .catch((e) => e);
      expect(err.kind).toBe("UpstreamError");
      expect(limiter.handleRateLimitHit).not.toHaveBeenCalled();
    });

    it("status 429 trips the cooldown exactly once", async () => {
      mockGenerateContent.mockRejectedValueOnce(fetchError(429));
      await adapter.generateJson("sector_classification", { user: "u" }, opts()).catch(() => undefined);
      expect(limiter.handleRateLimitHit).toHaveBeenCalledTimes(1);
    });

    it.each([
      "[GoogleGenerativeAI Error]: Error fetching from https://x/y: connect ETIMEDOUT 2a00:1450:4001:429::200e:443",
      "[GoogleGenerativeAI Error]: Error fetching from https://x/y: quota resource_exhausted rate limit",
      "429 Too Many Requests",
    ])("a status-less SDK-named transport error is UpstreamError, no cooldown: %s", async (message) => {
      mockGenerateContent.mockRejectedValueOnce(
        Object.assign(new Error(message), { name: "GoogleGenerativeAIError" }),
      );
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .catch((e) => e);
      expect(err.kind).toBe("UpstreamError");
      expect(limiter.handleRateLimitHit).not.toHaveBeenCalled();
    });

    it("a plain network error whose message carries 429 is UpstreamError, no cooldown", async () => {
      mockGenerateContent.mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.429:443"));
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .catch((e) => e);
      expect(err.kind).toBe("UpstreamError");
      expect(limiter.handleRateLimitHit).not.toHaveBeenCalled();
    });

    it("a local GeminiRateLimitError does not re-arm the cooldown", async () => {
      limiter.acquire.mockRejectedValue(new GeminiRateLimitError("flash", 10));
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .catch((e) => e);
      expect(err.kind).toBe("RateLimited");
      expect(limiter.handleRateLimitHit).not.toHaveBeenCalled();
    });

    it("extra runtime keys never reach the error", () => {
      const e = new LlmError("UpstreamError", {
        httpStatus: 500,
        prompt: PROMPT_TEXT,
      } as any);
      expect(Object.keys(e.opts).sort()).toEqual(["httpStatus", "reason", "retryAfterMs"].sort().filter((k) => k in e.opts));
      expect(JSON.stringify(e)).not.toContain("PROMPT-BODY");
      expect((e.opts as any).prompt).toBeUndefined();
      const ee = new EmbeddingError("Unavailable", { prompt: PROMPT_TEXT } as any);
      expect(JSON.stringify(ee)).not.toContain("PROMPT-BODY");
      expect((ee.opts as any).prompt).toBeUndefined();
    });

    it.each([
      ["{ x 100000", "{".repeat(100000)],
      ["}{ x 50000", "}{".repeat(50000)],
      ["[ x 100000", "[".repeat(100000)],
      ["{ x 64000 (at the cap)", "{".repeat(64000)],
      ["[ x 64000 (at the cap)", "[".repeat(64000)],
    ])("hostile input %s gives not_json after a bounded number of linear parses", async (name, text) => {
      mockGenerateContent.mockResolvedValue(geminiResponse({ text }));
      const parse = jest.spyOn(JSON, "parse");
      try {
        const { result: err, ms } = await timeMsAsync(() =>
          adapter.generateJson("sector_classification", { user: "u" }, opts()).catch((e) => e),
        );
        recordMetric(`llm.gemini.parse-json.hostile.${name}`, ms, "ms", { context: { chars: text.length } });
        expect(err.kind).toBe("InvalidOutput");
        expect(err.opts.reason).toBe("not_json");
        // linear: one JSON.parse of the text, then at most one per span (first opener to last closer),
        // never one per opener; each parse reads at most the text
        const parsed = parse.mock.calls.map(([source]) => String(source).length);
        expect(parsed.length).toBeGreaterThanOrEqual(1);
        expect(parsed.length).toBeLessThanOrEqual(3);
        expect(Math.max(...parsed)).toBeLessThanOrEqual(text.length);
      } finally {
        parse.mockRestore();
      }
    });

    it("the fallback is refused above 64k chars even for valid JSON in prose", async () => {
      const text = "x".repeat(70_000) + '{"a":1}';
      mockGenerateContent.mockResolvedValue(geminiResponse({ text }));
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts())
        .catch((e) => e);
      expect(err.opts.reason).toBe("not_json");
    });

    it("a hostile reason never reaches the message", () => {
      const hostile = "PROMPT-BODY\nsecret <script>";
      const e = new LlmError("UpstreamError", { reason: hostile } as any);
      expect(e.message).not.toContain("PROMPT-BODY");
      expect(e.message).not.toContain("secret");
      expect(e.opts?.reason).toBeUndefined();
      const ee = new EmbeddingError("Unavailable", { reason: hostile } as any);
      expect(ee.message).not.toContain("PROMPT-BODY");
      expect(ee.opts?.reason).toBeUndefined();
      expect(new LlmError("InvalidOutput", { reason: "prompt_blocked" }).message).toContain(
        "reason=prompt_blocked",
      );
    });

    it("a prompt blocked by promptFeedback is InvalidOutput prompt_blocked", async () => {
      mockGenerateContent.mockResolvedValue({
        response: {
          candidates: undefined,
          promptFeedback: { blockReason: "SAFETY" },
          text: () => {
            throw new Error("blocked " + UPSTREAM_BODY);
          },
        },
      });
      const err = await adapter
        .generateJson("sector_classification", { user: PROMPT_TEXT }, opts())
        .catch((e) => e);
      expect(err.kind).toBe("InvalidOutput");
      expect(err.opts.reason).toBe("prompt_blocked");
      expect(err.message).not.toContain("UPSTREAM-BODY");
    });

    it.each([
      ['Here you go: [{"a":1},{"b":2}] hope it helps', [{ a: 1 }, { b: 2 }]],
      ['Result: [{"a":1}]', [{ a: 1 }]],
      ['Result: {"a":[1,2]} done', { a: [1, 2] }],
    ])("extracts JSON wrapped in prose: %s", async (text, expected) => {
      mockGenerateContent.mockResolvedValue(geminiResponse({ text }));
      const r = await adapter.generateJson("relation_classification", { user: "u" }, opts());
      expect(r.data).toEqual(expected);
    });

    it("schema is not sent, reasoning is ignored, maxOutputTokens is sent", async () => {
      mockGenerateContent.mockResolvedValue(geminiResponse());
      await adapter.generateJson("sector_classification", { user: "u" }, opts({ reasoning: "low", maxOutputTokens: 77 }));
      await adapter.generateJson("sector_classification", { user: "u" }, opts({ reasoning: "none", maxOutputTokens: 77 }));
      const [a, b] = mockGetGenerativeModel.mock.calls.map((c) => c[0]);
      expect(a).toEqual(b);
      expect(a.generationConfig).toEqual({ responseMimeType: "application/json", maxOutputTokens: 77 });
      expect(JSON.stringify([a, mockGenerateContent.mock.calls[0]])).not.toContain("responseSchema");
      expect(JSON.stringify(mockGenerateContent.mock.calls[0][0])).not.toContain('"name":"out"');
    });
  });

  describe("abort and timeout", () => {
    it("hands the SDK an AbortSignal in the request options (not aborted on success)", async () => {
      let received: AbortSignal | undefined;
      mockGenerateContent.mockImplementation(
        (_req: unknown, ro: { signal?: AbortSignal }) => {
          received = ro?.signal;
          return Promise.resolve(geminiResponse());
        },
      );
      const ac = new AbortController();
      await adapter.generateJson(
        "sector_classification",
        { user: "u" },
        opts({ signal: ac.signal }),
      );
      expect(received).toBeInstanceOf(AbortSignal);
      expect(received!.aborted).toBe(false);
    });

    it("rejects Aborted before any provider call when already aborted", async () => {
      const ac = new AbortController();
      ac.abort();
      const err = await adapter
        .generateJson("sector_classification", { user: "u" }, opts({ signal: ac.signal }))
        .catch((e) => e);
      expect(err.kind).toBe("Aborted");
      expect(mockGenerateContent).not.toHaveBeenCalled();
      expect(limiter.acquire).not.toHaveBeenCalled();
    });

    it("SDK that ignores the signal: abort frees the slot and the late result is discarded", async () => {
      jest.useFakeTimers();
      let resolveLate!: (v: unknown) => void;
      mockGenerateContent.mockImplementation(
        () => new Promise((res) => { resolveLate = res; }),
      );
      const ac = new AbortController();
      const p = adapter
        .generateJson("sector_classification", { user: "u" }, opts({ signal: ac.signal }))
        .catch((e) => e);
      await Promise.resolve();
      await Promise.resolve();
      ac.abort();
      const err = await p;
      expect(err.kind).toBe("Aborted");
      expect(limiter.record).toHaveBeenCalledTimes(1);
      expect(limiter.record).toHaveBeenCalledWith("flash");
      // late provider answer: nothing resolves, nothing is recorded again
      resolveLate(geminiResponse());
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(limiter.record).toHaveBeenCalledTimes(1);
    });

    it("SDK that ignores the signal: timeoutMs raises Timeout and frees the slot", async () => {
      jest.useFakeTimers();
      mockGenerateContent.mockImplementation(() => new Promise(() => undefined));
      const p = adapter
        .generateJson("sector_classification", { user: "u" }, opts({ timeoutMs: 1000 }))
        .catch((e) => e);
      await jest.advanceTimersByTimeAsync(1001);
      const err = await p;
      expect(err).toBeInstanceOf(LlmError);
      expect(err.kind).toBe("Timeout");
      expect(limiter.record).toHaveBeenCalledWith("flash");
      expect(jest.getTimerCount()).toBe(0);
    });

    it("aborting the internal signal when the caller aborts (SDK honours it)", async () => {
      jest.useFakeTimers();
      let received: AbortSignal | undefined;
      mockGenerateContent.mockImplementation(
        (_r: unknown, ro: { signal: AbortSignal }) =>
          new Promise((_res, rej) => {
            received = ro.signal;
            ro.signal.addEventListener("abort", () =>
              rej(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          }),
      );
      const ac = new AbortController();
      const p = adapter
        .generateJson("sector_classification", { user: "u" }, opts({ signal: ac.signal }))
        .catch((e) => e);
      await Promise.resolve();
      await Promise.resolve();
      ac.abort();
      const err = await p;
      expect(err.kind).toBe("Aborted");
      expect(received!.aborted).toBe(true);
    });
  });
});

describe("GeminiEmbeddingAdapter", () => {
  let limiter: ReturnType<typeof createLimiter>;
  let adapter: GeminiEmbeddingAdapter;
  const raw3072 = Array.from({ length: 3072 }, (_, i) => (i % 7) * 0.5 + 0.25);

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GOOGLE_AI_API_KEY;
    mockGetGenerativeModel.mockReturnValue({
      generateContent: mockGenerateContent,
      embedContent: mockEmbedContent,
    });
    limiter = createLimiter();
    adapter = new GeminiEmbeddingAdapter(createConfig() as any, limiter as any);
    mockEmbedContent.mockResolvedValue({ embedding: { values: raw3072 } });
  });

  afterEach(() => jest.useRealTimers());

  it("the adapter model equals the repository EMBEDDING_MODEL (drift guard, AC-20)", async () => {
    const r = await adapter.embedDocument("hello", { version: "v1" });
    expect(r.model).toBe(EMBEDDING_MODEL);
  });

  it("the embedding label limit is 50: 50 chars usable, 51 not", () => {
    expect(EMBEDDING_LABEL_MAX_LENGTH).toBe(50);
    expect(isUsableEmbeddingLabel("a".repeat(50))).toBe(true);
    expect(isUsableEmbeddingLabel("a".repeat(51))).toBe(false);
  });

  it("embedDocument pins RETRIEVAL_DOCUMENT and slices to 768 without renormalising", async () => {
    const r = await adapter.embedDocument("hello", { version: "v1" });
    expect(mockGetGenerativeModel).toHaveBeenCalledWith({ model: "gemini-embedding-001" });
    expect(mockEmbedContent.mock.calls[0][0]).toEqual(
      expect.objectContaining({ taskType: TaskType.RETRIEVAL_DOCUMENT }),
    );
    expect(r.model).toBe("gemini-embedding-001");
    expect(r.dimensions).toBe(768);
    expect(r.vector).toHaveLength(768);
    expect(r.vector).toEqual(raw3072.slice(0, 768));
    const norm = Math.sqrt(r.vector.reduce((s, v) => s + v * v, 0));
    expect(Math.abs(norm - 1)).toBeGreaterThan(0.1);
    expect(limiter.acquire).toHaveBeenCalledWith("embedding");
    expect(limiter.record).toHaveBeenCalledWith("embedding");
  });

  it("embedQuery keeps RETRIEVAL_DOCUMENT (D-04: query task type is a vector-space change)", async () => {
    await adapter.embedQuery("hello");
    expect(mockEmbedContent.mock.calls[0][0]).toEqual(
      expect.objectContaining({ taskType: TaskType.RETRIEVAL_DOCUMENT }),
    );
    expect(mockEmbedContent.mock.calls[0][0].taskType).not.toBe(TaskType.RETRIEVAL_QUERY);
  });

  it("throws NotConfigured at call time when the key is missing", async () => {
    adapter = new GeminiEmbeddingAdapter(createConfig(null) as any, limiter as any);
    const err = await adapter.embedDocument("x").catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err.kind).toBe("NotConfigured");
    expect(mockCtor).not.toHaveBeenCalled();
  });

  it("maps GeminiRateLimitError and SDK 429 to RateLimited", async () => {
    limiter.acquire.mockRejectedValueOnce(new GeminiRateLimitError("embedding", 500));
    const e1 = await adapter.embedDocument("x").catch((e) => e);
    expect(e1.kind).toBe("RateLimited");
    expect(e1.retryAfterMs).toBe(500);

    mockEmbedContent.mockRejectedValue(fetchError(429));
    const e2 = await adapter.embedQuery("x").catch((e) => e);
    expect(e2.kind).toBe("RateLimited");
    expect(limiter.handleRateLimitHit).toHaveBeenCalledWith("embedding");
  });

  it("maps other failures to Unavailable without leaking text, body or key", async () => {
    mockEmbedContent.mockRejectedValue(fetchError(500));
    const err = await adapter.embedDocument(PROMPT_TEXT).catch((e) => e);
    expect(err.kind).toBe("Unavailable");
    expect(err.httpStatus).toBe(500);
    const dump = `${err.message} ${JSON.stringify(err)}`;
    expect(dump).not.toContain("PROMPT-BODY");
    expect(dump).not.toContain("UPSTREAM-BODY");
    expect(dump).not.toContain(SECRET_KEY);
  });

  it.each([[[]], [Array.from({ length: 10 }, () => 0.1)], [[NaN, ...raw3072.slice(1)]]])(
    "rejects an invalid vector as InvalidVector",
    async (values) => {
      mockEmbedContent.mockResolvedValue({ embedding: { values } });
      const err = await adapter.embedDocument("x").catch((e) => e);
      expect(err.kind).toBe("InvalidVector");
    },
  );

  it("timeout race: Timeout, slot recorded, late vector discarded", async () => {
    jest.useFakeTimers();
    let resolveLate!: (v: unknown) => void;
    mockEmbedContent.mockImplementation(() => new Promise((res) => { resolveLate = res; }));
    const p = adapter.embedDocument("x", { timeoutMs: 500 }).catch((e) => e);
    await jest.advanceTimersByTimeAsync(501);
    const err = await p;
    expect(err.kind).toBe("Timeout");
    expect(limiter.record).toHaveBeenCalledTimes(1);
    resolveLate({ embedding: { values: raw3072 } });
    await jest.advanceTimersByTimeAsync(1000);
    expect(limiter.record).toHaveBeenCalledTimes(1);
  });

  it("abort race: Aborted, slot recorded", async () => {
    jest.useFakeTimers();
    let resolveLate!: (v: unknown) => void;
    mockEmbedContent.mockImplementation(() => new Promise((res) => { resolveLate = res; }));
    const ac = new AbortController();
    const p = adapter.embedQuery("x", { signal: ac.signal }).catch((e) => e);
    await Promise.resolve();
    await Promise.resolve();
    ac.abort();
    const err = await p;
    expect(err.kind).toBe("Aborted");
    expect(limiter.record).toHaveBeenCalledTimes(1);
    expect(limiter.record).toHaveBeenCalledWith("embedding");
    resolveLate({ embedding: { values: raw3072 } });
    await jest.advanceTimersByTimeAsync(1000);
    expect(limiter.record).toHaveBeenCalledTimes(1);
  });

  it("acquire resolving after an abort issues no SDK call and records nothing", async () => {
    let release!: () => void;
    limiter.acquire.mockImplementation(() => new Promise<void>((res) => { release = res; }));
    const ac = new AbortController();
    const p = adapter.embedDocument("x", { signal: ac.signal }).catch((e) => e);
    await Promise.resolve();
    await Promise.resolve();
    ac.abort();
    const err = await p;
    expect(err.kind).toBe("Aborted");
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockEmbedContent).not.toHaveBeenCalled();
    expect(limiter.record).not.toHaveBeenCalled();
  });

  it("a 500 mentioning quota is Unavailable and trips no cooldown", async () => {
    mockEmbedContent.mockRejectedValue(
      Object.assign(new Error("quota 429 rate limit"), { status: 500 }),
    );
    const err = await adapter.embedDocument("x").catch((e) => e);
    expect(err.kind).toBe("Unavailable");
    expect(limiter.handleRateLimitHit).not.toHaveBeenCalled();
  });

  it.each([
    "connect ECONNREFUSED 10.0.0.429:443",
    "[GoogleGenerativeAI Error]: Error fetching from https://x/y: connect ETIMEDOUT 2a00:1450:4001:429::200e:443",
    "[GoogleGenerativeAI Error]: Error fetching from https://x/y: quota resource_exhausted rate limit",
    "429 Too Many Requests",
  ])("status-less transport error is Unavailable, no cooldown: %s", async (message) => {
    mockEmbedContent.mockRejectedValueOnce(
      Object.assign(new Error(message), { name: "GoogleGenerativeAIError" }),
    );
    const err = await adapter.embedDocument("x").catch((e) => e);
    expect(err.kind).toBe("Unavailable");
    expect(limiter.handleRateLimitHit).not.toHaveBeenCalled();
  });

  it("a local GeminiRateLimitError does not re-arm the cooldown; a real 429 arms it once", async () => {
    limiter.acquire.mockRejectedValueOnce(new GeminiRateLimitError("embedding", 10));
    const e1 = await adapter.embedDocument("x").catch((e) => e);
    expect(e1.kind).toBe("RateLimited");
    expect(limiter.handleRateLimitHit).not.toHaveBeenCalled();
    mockEmbedContent.mockRejectedValueOnce(fetchError(429));
    await adapter.embedDocument("x").catch(() => undefined);
    expect(limiter.handleRateLimitHit).toHaveBeenCalledTimes(1);
  });

  it("version is accepted and a no-op; document and query constants match the service", async () => {
    await adapter.embedDocument("x", { version: "v1" });
    await adapter.embedDocument("x", { version: "v2" });
    expect(mockEmbedContent.mock.calls[0]).toEqual(
      [mockEmbedContent.mock.calls[0][0], expect.anything()],
    );
    expect(mockEmbedContent.mock.calls[0][0]).toEqual(mockEmbedContent.mock.calls[1][0]);
    // D-04: flipping either side must fail here.
    expect(String(GEMINI_QUERY_TASK_TYPE)).toBe(String(MEMORY_QUERY_TASK_TYPE));
    expect(GEMINI_DOCUMENT_TASK_TYPE).toBe(TaskType.RETRIEVAL_DOCUMENT);
  });

  it("intent maps to the provider task type; the defaults stay document (D-04)", async () => {
    await adapter.embedQuery("x", { intent: "search_query" });
    await adapter.embedDocument("x", { intent: "clustering" });
    await adapter.embedQuery("x");
    expect(mockEmbedContent.mock.calls[0][0].taskType).toBe(TaskType.RETRIEVAL_QUERY);
    expect(mockEmbedContent.mock.calls[1][0].taskType).toBe(TaskType.CLUSTERING);
    expect(mockEmbedContent.mock.calls[2][0].taskType).toBe(TaskType.RETRIEVAL_DOCUMENT);
  });

  describe("embedDocuments", () => {
    const batchResponse = (n: number) => ({
      embeddings: Array.from({ length: n }, () => ({ values: raw3072 })),
    });
    let mockBatch: jest.Mock;

    beforeEach(() => {
      mockBatch = jest.fn().mockImplementation(async (req: { requests: unknown[] }) =>
        batchResponse(req.requests.length),
      );
      mockGetGenerativeModel.mockReturnValue({
        generateContent: mockGenerateContent,
        embedContent: mockEmbedContent,
        batchEmbedContents: mockBatch,
      });
    });

    it("returns one 768-d vector per text, in one request up to 50", async () => {
      const r = await adapter.embedDocuments(["a", "b", "c"], { intent: "search_query" });
      expect(r).toHaveLength(3);
      expect(r[0].vector).toEqual(raw3072.slice(0, 768));
      expect(mockBatch).toHaveBeenCalledTimes(1);
      expect(mockBatch.mock.calls[0][0].requests).toHaveLength(3);
      expect(mockBatch.mock.calls[0][0].requests[0].taskType).toBe(TaskType.RETRIEVAL_QUERY);
      expect(limiter.acquire).toHaveBeenCalledTimes(1);
      expect(limiter.record).toHaveBeenCalledTimes(1);
    });

    it("splits above 50 texts into requests of at most 50", async () => {
      const r = await adapter.embedDocuments(Array.from({ length: 120 }, (_, i) => `t${i}`));
      expect(r).toHaveLength(120);
      expect(mockBatch.mock.calls.map((c) => c[0].requests.length)).toEqual([50, 50, 20]);
      expect(mockBatch.mock.calls[0][0].requests[0].taskType).toBe(TaskType.RETRIEVAL_DOCUMENT);
      expect(limiter.acquire).toHaveBeenCalledTimes(3);
    });

    it("returns [] without a provider call for an empty list", async () => {
      expect(await adapter.embedDocuments([])).toEqual([]);
      expect(mockBatch).not.toHaveBeenCalled();
    });

    it("a short or malformed response is InvalidVector", async () => {
      mockBatch.mockResolvedValueOnce(batchResponse(1));
      await expect(adapter.embedDocuments(["a", "b"])).rejects.toMatchObject({ kind: "InvalidVector" });
    });

    it("maps a 429 to RateLimited and arms the cooldown once", async () => {
      mockBatch.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 429 }));
      await expect(adapter.embedDocuments(["a"])).rejects.toMatchObject({ kind: "RateLimited" });
      expect(limiter.handleRateLimitHit).toHaveBeenCalledTimes(1);
    });
  });

  describe("EmbeddingsService over the REAL adapter (B1: status the api-catalog retry loop reads)", () => {
    let service: EmbeddingsService;
    let batch: jest.Mock;

    beforeEach(() => {
      batch = jest.fn();
      mockGetGenerativeModel.mockReturnValue({
        embedContent: mockEmbedContent,
        batchEmbedContents: batch,
      });
      service = new EmbeddingsService({} as any, adapter);
      jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
    });

    it("provider 429 (single): GeminiRateLimitError with .status 429", async () => {
      mockEmbedContent.mockRejectedValue(fetchError(429));
      const e = await service.generateEmbedding("x").then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(GeminiRateLimitError);
      expect((e as { status?: number }).status).toBe(429);
    });

    it("provider 429 (batch): GeminiRateLimitError with .status 429", async () => {
      batch.mockRejectedValue(fetchError(429));
      const e = await service.batchGenerateEmbeddings(["a", "b"]).then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(GeminiRateLimitError);
      expect((e as { status?: number }).status).toBe(429);
    });

    it("local limiter rejection (batch): GeminiRateLimitError with retryAfterMs and no status", async () => {
      limiter.acquire.mockRejectedValue(new GeminiRateLimitError("embedding", 7000));
      const e = await service.batchGenerateEmbeddings(["a"]).then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(GeminiRateLimitError);
      expect((e as GeminiRateLimitError).retryAfterMs).toBe(7000);
      expect((e as { status?: number }).status).toBeUndefined();
    });

    it("provider 503 (single and batch): .status 503 on the propagated error", async () => {
      mockEmbedContent.mockRejectedValue(fetchError(503));
      batch.mockRejectedValue(fetchError(503));
      const single = await service.generateEmbedding("x").then(() => null, (err: unknown) => err);
      const many = await service.batchGenerateEmbeddings(["a"]).then(() => null, (err: unknown) => err);
      expect((single as { status?: number }).status).toBe(503);
      expect((many as { status?: number }).status).toBe(503);
    });
  });

  it("passes the signal in the SDK request options", async () => {
    await adapter.embedDocument("x", { timeoutMs: 1000 });
    expect(mockEmbedContent.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
