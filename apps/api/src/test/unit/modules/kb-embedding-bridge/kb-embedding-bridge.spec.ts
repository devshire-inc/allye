import { readFileSync } from "fs";
import { join } from "path";
import { GLOBAL_MODULE_METADATA, MODULE_METADATA, SELF_DECLARED_DEPS_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import { KbEmbeddingBridgeAdapter } from "../../../../modules/kb-embedding-bridge/kb-embedding-bridge.adapter.js";
import { KbEmbeddingBridgeModule } from "../../../../modules/kb-embedding-bridge/kb-embedding-bridge.module.js";
import { KbEmbedder, KbEmbedError } from "../../../../modules/kb/search/kb-embedder.js";
import { LlmModule } from "../../../../modules/llm/llm.module.js";
import {
  EMBEDDING_PORT,
  EmbeddingError,
  EmbeddingVersionUnavailableError,
  type EmbeddingPort,
} from "../../../../modules/llm/ports/embedding.port.js";
import { TenantEmbeddingCapHttpException } from "../../../../modules/llm/infrastructure/ai-budget.js";
import { LoggerService } from "../../../../common/logging/logger.service.js";

/**
 * ALY-48 BR-02, AC-09, AC-02 (error mapping): the kb-owned KbEmbedder token is
 * bound by a @Global bridge over EMBEDDING_PORT, pinned to the version kb passes.
 */
const SRC = join(__dirname, "..", "..", "..", "..");
const RESULT = { vector: [0.1, 0.2], model: "m-1", dimensions: 768 };

function fakePort(over: Partial<Record<keyof EmbeddingPort, jest.Mock>> = {}) {
  return {
    embedDocument: jest.fn().mockResolvedValue(RESULT),
    embedQuery: jest.fn().mockResolvedValue(RESULT),
    embedDocuments: jest.fn().mockResolvedValue([RESULT]),
    ...over,
  };
}

const OPTS = { version: "v2" as const, tenantId: "tenant-1" };

describe("KbEmbeddingBridgeAdapter (ALY-48 BR-02, AC-09)", () => {
  it("is a KbEmbedder", () => {
    expect(new KbEmbeddingBridgeAdapter(fakePort())).toBeInstanceOf(KbEmbedder);
  });

  it("embedDocument calls the port per item with the pinned version and tenant context", async () => {
    const port = fakePort();
    const signal = new AbortController().signal;
    const out = await new KbEmbeddingBridgeAdapter(port).embedDocument("hello", { ...OPTS, signal });
    expect(out).toEqual(RESULT);
    expect(port.embedDocument).toHaveBeenCalledTimes(1);
    expect(port.embedDocument).toHaveBeenCalledWith("hello", {
      version: "v2",
      signal,
      // without AI budget the page waits for the next day (ALY-377 AC-13)
      context: { tenantId: "tenant-1", background: true },
    });
    expect(port.embedDocuments).not.toHaveBeenCalled();
    expect(port.embedQuery).not.toHaveBeenCalled();
  });

  it("embedQuery calls the port's embedQuery with the pinned version and tenant context", async () => {
    const port = fakePort();
    const out = await new KbEmbeddingBridgeAdapter(port).embedQuery("q", { version: "v1", tenantId: "t" });
    expect(out).toEqual(RESULT);
    expect(port.embedQuery).toHaveBeenCalledWith("q", { version: "v1", signal: undefined, context: { tenantId: "t" } });
    expect(port.embedDocument).not.toHaveBeenCalled();
  });

  it("returns only vector, model and dimensions", async () => {
    const port = fakePort({ embedDocument: jest.fn().mockResolvedValue({ ...RESULT, extra: "x" }) });
    expect(await new KbEmbeddingBridgeAdapter(port).embedDocument("a", OPTS)).toEqual(RESULT);
  });

  const cases: Array<[string, unknown, string, number | undefined]> = [
    ["RateLimited (provider 429)", new EmbeddingError("RateLimited", { httpStatus: 429, retryAfterMs: 1500 }), "rate_limited", 1500],
    ["RateLimited queue_full", new EmbeddingError("RateLimited", { reason: "queue_full", retryAfterMs: 200 }), "rate_limited", 200],
    ["RateLimited tenant_quota", new EmbeddingError("RateLimited", { reason: "tenant_quota" }), "rate_limited", undefined],
    ["EmbeddingVersionUnavailableError", new EmbeddingVersionUnavailableError("v2"), "version_unavailable", undefined],
    ["NotConfigured", new EmbeddingError("NotConfigured", { reason: "missing_api_key" }), "version_unavailable", undefined],
    ["RateLimited tenant_daily_cap (a page)", new EmbeddingError("RateLimited", { reason: "tenant_daily_cap", retryAfterMs: 9000 }), "rate_limited", 9000],
    ["AI_BUDGET_REACHED (a search goes on with text)", new TenantEmbeddingCapHttpException(new Date()), "unavailable", undefined],
    ["Unavailable", new EmbeddingError("Unavailable", { httpStatus: 503 }), "unavailable", undefined],
    ["Timeout", new EmbeddingError("Timeout"), "unavailable", undefined],
    ["Aborted", new EmbeddingError("Aborted"), "unavailable", undefined],
    ["InvalidVector", new EmbeddingError("InvalidVector", { reason: "dimension_mismatch" }), "unavailable", undefined],
    ["a plain Error", new Error("boom"), "unavailable", undefined],
    ["a non-Error throw", "weird", "unavailable", undefined],
  ];

  it.each(cases)("maps %s to %s on both methods", async (_label, thrown, kind, retryAfterMs) => {
    for (const method of ["embedDocument", "embedQuery"] as const) {
      const port = fakePort({ [method]: jest.fn().mockRejectedValue(thrown) });
      const err = await new KbEmbeddingBridgeAdapter(port)[method]("secret text", OPTS).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KbEmbedError);
      expect((err as KbEmbedError).kind).toBe(kind);
      expect((err as KbEmbedError).retryAfterMs).toBe(retryAfterMs);
      expect(String((err as Error).message)).not.toContain("secret text");
    }
  });

  it("never logs the text", async () => {
    const spies = (["logInfo", "logWarn", "logError", "logDebug"] as const).map((m) =>
      jest.spyOn(LoggerService, m).mockImplementation(() => undefined),
    );
    const port = fakePort({ embedDocument: jest.fn().mockRejectedValue(new Error("boom")) });
    await new KbEmbeddingBridgeAdapter(port).embedDocument("TOP-SECRET-TEXT", OPTS).catch(() => undefined);
    for (const s of spies) {
      expect(JSON.stringify(s.mock.calls)).not.toContain("TOP-SECRET-TEXT");
      s.mockRestore();
    }
  });
});

describe("KbEmbeddingBridgeModule wiring (ALY-48 BR-02)", () => {
  it("is @Global, imports LlmModule and provides+exports KbEmbedder via the adapter", () => {
    expect(Reflect.getMetadata(GLOBAL_MODULE_METADATA, KbEmbeddingBridgeModule)).toBe(true);
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, KbEmbeddingBridgeModule)).toEqual([LlmModule]);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbEmbeddingBridgeModule)).toContainEqual({
      provide: KbEmbedder,
      useClass: KbEmbeddingBridgeAdapter,
    });
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, KbEmbeddingBridgeModule)).toEqual([KbEmbedder]);
  });

  it("the adapter injects EMBEDDING_PORT as its first constructor parameter", () => {
    expect(Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, KbEmbeddingBridgeAdapter)).toContainEqual({
      index: 0,
      param: EMBEDDING_PORT,
    });
  });

  // LlmModule cannot compile in a unit test (it needs the global ConfigService and its whole gateway
  // graph), so the DI proof uses the bridge's real provider list plus a stub EMBEDDING_PORT.
  it("resolves KbEmbedder through Nest DI to the adapter over a stub EMBEDDING_PORT", async () => {
    const port = fakePort();
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbEmbeddingBridgeModule);
    const moduleRef = await Test.createTestingModule({
      providers: [...providers, { provide: EMBEDDING_PORT, useValue: port }],
    }).compile();
    const embedder = moduleRef.get(KbEmbedder);
    expect(embedder).toBeInstanceOf(KbEmbeddingBridgeAdapter);
    await embedder.embedDocument("x", OPTS);
    expect(port.embedDocument).toHaveBeenCalledTimes(1);
    await moduleRef.close();
  });

  it("is registered in AppModule imports (text assertion)", () => {
    const text = readFileSync(join(SRC, "app.module.ts"), "utf8");
    expect(text).toContain(
      'import { KbEmbeddingBridgeModule } from "./modules/kb-embedding-bridge/kb-embedding-bridge.module.js";',
    );
    const imports = text.slice(text.indexOf("imports: ["), text.indexOf("controllers: ["));
    expect(imports).toMatch(/^\s+KbEmbeddingBridgeModule,\s*$/m);
  });

  it("kb-embedder.ts imports nothing from llm or embeddings", () => {
    const text = readFileSync(join(SRC, "modules/kb/search/kb-embedder.ts"), "utf8");
    expect(text).not.toMatch(/from\s+["'][^"']*(llm|embeddings)\//);
  });
});
