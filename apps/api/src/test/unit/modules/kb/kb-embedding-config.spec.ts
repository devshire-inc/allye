import { ConfigService } from "@nestjs/config";
import type * as ConfigModuleNs from "../../../../modules/kb/search/kb-embedding-config.js";
import type * as LoggerModuleNs from "../../../../common/logging/logger.service.js";

/**
 * Fresh module registry per test so the once-per-process log flag starts unset; the logger spy is
 * taken on the same isolated LoggerService the config module imports.
 */
function load(): { KbEmbeddingConfig: typeof ConfigModuleNs.KbEmbeddingConfig; error: jest.SpyInstance } {
  let out!: { KbEmbeddingConfig: typeof ConfigModuleNs.KbEmbeddingConfig; error: jest.SpyInstance };
  jest.isolateModules(() => {
    const { LoggerService } = require("../../../../common/logging/logger.service.js") as typeof LoggerModuleNs;
    const error = jest.spyOn(LoggerService, "logError").mockImplementation(() => undefined);
    const { KbEmbeddingConfig } = require("../../../../modules/kb/search/kb-embedding-config.js") as typeof ConfigModuleNs;
    out = { KbEmbeddingConfig, error };
  });
  return out;
}

/** ALY-48 AC-09, AC-04 (version pin, global flag): read from configuration, no default. */
function config(values: Record<string, unknown>): ConfigService {
  return { get: jest.fn((name: string) => values[name]) } as unknown as ConfigService;
}

describe("KbEmbeddingConfig (ALY-48 AC-09)", () => {
  let KbEmbeddingConfig: typeof ConfigModuleNs.KbEmbeddingConfig;
  let error: jest.SpyInstance;

  beforeEach(() => {
    ({ KbEmbeddingConfig, error } = load());
  });

  it.each([
    ["v1", "v1"],
    ["v2", "v2"],
    [" v2 ", "v2"],
  ])("KB_EMBEDDING_VERSION=%p gives %p and logs nothing", (raw, expected) => {
    const c = new KbEmbeddingConfig(config({ KB_EMBEDDING_VERSION: raw }));
    expect(c.version()).toBe(expected);
    expect(error).not.toHaveBeenCalled();
  });

  it.each([[undefined], [""], ["  "], ["v3"], ["V1"], ["true"]])(
    "KB_EMBEDDING_VERSION=%p gives null (no default)",
    (raw) => {
      const c = new KbEmbeddingConfig(config({ KB_EMBEDDING_VERSION: raw }));
      expect(c.version()).toBeNull();
      expect(c.embeddingsActive()).toBe(false);
    },
  );

  it("logs the configuration error once per process, by name only, never the value", () => {
    const a = new KbEmbeddingConfig(config({ KB_EMBEDDING_VERSION: "bogus-value" }));
    a.version();
    a.version();
    new KbEmbeddingConfig(config({})).version();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).toContain("KB_EMBEDDING_VERSION");
    expect(JSON.stringify(error.mock.calls)).not.toContain("bogus-value");
  });

  it.each([
    [undefined, true],
    ["", true],
    ["true", true],
    ["1", true],
    ["yes", true],
    ["false", false],
    ["FALSE", false],
    [" False ", false],
    ["0", false],
    [" 0 ", false],
  ])("KB_EMBEDDINGS_ENABLED=%p gives globallyEnabled()=%p", (raw, expected) => {
    const c = new KbEmbeddingConfig(config({ KB_EMBEDDING_VERSION: "v1", KB_EMBEDDINGS_ENABLED: raw }));
    expect(c.globallyEnabled()).toBe(expected);
    expect(c.embeddingsActive()).toBe(expected);
  });

  it("embeddingsActive() needs both a version and the global flag", () => {
    expect(new KbEmbeddingConfig(config({ KB_EMBEDDING_VERSION: "v2" })).embeddingsActive()).toBe(true);
    expect(new KbEmbeddingConfig(config({ KB_EMBEDDINGS_ENABLED: "true" })).embeddingsActive()).toBe(false);
  });

  it("reads exactly the two names through ConfigService", () => {
    const cfg = config({ KB_EMBEDDING_VERSION: "v1" });
    const c = new KbEmbeddingConfig(cfg);
    c.version();
    c.globallyEnabled();
    const names = (cfg.get as jest.Mock).mock.calls.map((call) => call[0]).sort();
    expect([...new Set(names)]).toEqual(["KB_EMBEDDINGS_ENABLED", "KB_EMBEDDING_VERSION"]);
  });
});
