/**
 * ALY-37.9 - attestation record format, loader and the boot validation matrix
 * (AC-16, D-41). Temp files only; no secret, no network.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AttestationError,
  canaryVectorHash,
  computeEmbeddingConfigHash,
  hashReport,
  loadEmbeddingAttestation,
  parseAttestation,
  validateEmbeddingAttestation,
  type EmbeddingActiveConfig,
  type EmbeddingAttestation,
} from "../../../../modules/llm/infrastructure/embedding-attestation";
import { loadLlmConfig, LlmConfigError } from "../../../../modules/llm/llm.config";

const active: EmbeddingActiveConfig = {
  model: "google/gemini-embedding-001",
  dimensions: 768,
  providerOnly: ["google-vertex"],
  taskTypeField: "task_type",
};

/** A canary vector with exactly the expected L2 norm. */
const canaryVec = (norm = 0.8): number[] => {
  const raw = Array.from({ length: 768 }, (_, i) => Math.sin(i + 1));
  const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
  return raw.map((x) => (x / n) * norm);
};
const CANARY = canaryVec();
const ACTIVE_HASH = computeEmbeddingConfigHash(active);
const reportWith = (
  status: string,
  modelId = active.model,
  configHash = ACTIVE_HASH,
  nl = "\n",
  extra: { servedModel?: string; normExpected?: string; canaryHash?: string } = {},
) =>
  [
    "---",
    `status: ${status}`,
    "source_sha: abc1234",
    "date: 2026-10-10",
    `model_id: ${modelId}`,
    `config_hash: ${configHash}`,
    `served_model: ${extra.servedModel ?? active.model}`,
    `norm_expected: ${extra.normExpected ?? "0.8"}`,
    `canary_hash: ${extra.canaryHash ?? canaryVectorHash(CANARY)}`,
    "---",
    "",
    "# Embedding parity",
    "",
    "body",
    "",
  ].join(nl);
const MEASURED = reportWith("measured");
const PENDING = reportWith("pending-manual");


function record(over: Partial<EmbeddingAttestation> = {}, report = MEASURED): EmbeddingAttestation {
  return {
    version: 1,
    reportHash: hashReport(report),
    modelId: active.model,
    servedModel: active.model,
    dimensions: 768,
    pinnedProviders: active.providerOnly,
    providerReported: true,
    taskTypeField: active.taskTypeField,
    date: "2026-10-10",
    configHash: computeEmbeddingConfigHash(active),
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
    ...over,
  };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "attest-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(rec: unknown, report: string | null) {
  const recordPath = path.join(dir, "rec.json");
  const reportPath = path.join(dir, "parity.md");
  if (rec !== null) fs.writeFileSync(recordPath, typeof rec === "string" ? rec : JSON.stringify(rec));
  if (report !== null) fs.writeFileSync(reportPath, report);
  return { recordPath, reportPath };
}

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AttestationError);
    return (e as AttestationError).code;
  }
  throw new Error("expected AttestationError");
};

describe("computeEmbeddingConfigHash", () => {
  it("is a stable sha256 and independent of provider order and case", () => {
    const h = computeEmbeddingConfigHash(active);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(
      computeEmbeddingConfigHash({ ...active, providerOnly: ["b-prov", "A-Prov"] }),
    ).toBe(computeEmbeddingConfigHash({ ...active, providerOnly: ["a-prov", "b-prov"] }));
  });

  it.each([
    ["model", { model: "google/other" }],
    ["dimensions", { dimensions: 512 }],
    ["providers", { providerOnly: ["other"] }],
    ["task type field", { taskTypeField: "input_type" }],
  ])("changes when the %s changes", (_n, over) => {
    expect(computeEmbeddingConfigHash({ ...active, ...over })).not.toBe(
      computeEmbeddingConfigHash(active),
    );
  });
});

describe("files whose hash is checked at boot", () => {
  it(".gitattributes keeps their exact bytes, so a checkout never changes a line ending", () => {
    const attributes = fs.readFileSync(path.join(__dirname, "../../../../../.gitattributes"), "utf8");
    expect(attributes).toMatch(/^scripts\/memory-eval\/reports\/parity\.md\s+-text$/m);
    expect(attributes).toMatch(/^scripts\/memory-eval\/attestation\/\*\.json\s+-text$/m);
  });
});

describe("record format", () => {
  it.each([
    ["wrong version", { version: 2 }],
    ["bad date", { date: "yesterday" }],
    ["bad report hash", { reportHash: "xyz" }],
    ["dimensions not 768", { dimensions: 512 }],
    ["empty providers", { pinnedProviders: [] }],
    ["non positive tolerance", { norm: { expected: 0.8, tolerance: 0 } }],
    ["negative expected norm", { norm: { expected: -1, tolerance: 0.1 } }],
    ["canary vector too short", { canary: { text: "c", vector: [0.1], vectorHash: "d".repeat(64), minCosine: 0.99 } }],
    ["canary minCosine above 1", { canary: { ...record().canary, minCosine: 1.5 } }],
    ["canary minCosine zero", { canary: { ...record().canary, minCosine: 0 } }],
    // The record cannot choose its own guard strength
    ["tolerance above 5 percent of expected", { norm: { expected: 0.8, tolerance: 0.0401 } }],
    ["a huge tolerance", { norm: { expected: 0.8, tolerance: 5 } }],
    ["canary minCosine below 0.9", { canary: { ...record().canary, minCosine: 0.89 } }],
    ["mean cosine below its threshold", { parity: { ...record().parity, meanCosine: 0.99 } }],
    ["top-5 agreement below its threshold", { parity: { ...record().parity, top5Agreement: 0.9 } }],
    [
      "loosened mean cosine threshold",
      { parity: { ...record().parity, meanCosine: 0.97, thresholds: { meanCosine: 0.9, top5Agreement: 0.95 } } },
    ],
    [
      "loosened top-5 threshold",
      { parity: { ...record().parity, top5Agreement: 0.7, thresholds: { meanCosine: 0.995, top5Agreement: 0.5 } } },
    ],
    // A3: the canary vector is verified, not decorative
    ["canary hash that does not match the vector", { canary: { ...record().canary, vectorHash: "d".repeat(64) } }],
    [
      "all-zero canary vector",
      {
        canary: {
          ...record().canary,
          vector: new Array(768).fill(0),
          vectorHash: canaryVectorHash(new Array(768).fill(0)),
        },
      },
    ],
    [
      "canary norm outside the tolerance",
      {
        canary: {
          ...record().canary,
          vector: canaryVec(1),
          vectorHash: canaryVectorHash(canaryVec(1)),
        },
      },
    ],
    // Label budget
    ["a 48-char model id", { modelId: "google/" + "m".repeat(41) }],
    ["a 48-char served model", { servedModel: "google/" + "m".repeat(41) }],
  ])("rejects %s", (_n, over) => {
    expect(codeOf(() => parseAttestation({ ...record(), ...over }))).toBe("invalid_record");
  });

  it("rejects extra unknown keys, so a secret can never ride along", () => {
    expect(codeOf(() => parseAttestation({ ...record(), apiKey: "sk-x" }))).toBe("invalid_record");
  });

  it("rejects non-JSON and non-objects", () => {
    const p = write("{not json", null).recordPath;
    expect(codeOf(() => loadEmbeddingAttestation(p))).toBe("invalid_record");
    expect(codeOf(() => parseAttestation(null))).toBe("invalid_record");
    expect(codeOf(() => parseAttestation([]))).toBe("invalid_record");
  });

  it("a missing file is missing_record", () => {
    expect(codeOf(() => loadEmbeddingAttestation(path.join(dir, "nope.json")))).toBe("missing_record");
  });
});

describe("validateEmbeddingAttestation (boot matrix)", () => {
  it("accepts a record whose config hash and report hash match a measured report", () => {
    const p = write(record(), MEASURED);
    expect(validateEmbeddingAttestation({ ...p, active }).modelId).toBe(active.model);
  });

  it("no record -> missing_record", () => {
    const p = write(null, MEASURED);
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("missing_record");
  });

  it("missing report -> missing_report", () => {
    const p = write(record(), null);
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("missing_report");
  });

  it("a pending-manual report is refused even with a matching hash", () => {
    const p = write(record({ reportHash: hashReport(PENDING) }), PENDING);
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("report_not_measured");
  });

  it("a report without a front matter is refused", () => {
    const body = "# no header\nstatus: measured\n";
    const p = write(record({ reportHash: hashReport(body) }), body);
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("report_not_measured");
  });

  it("an edited report no longer matches the record", () => {
    const p = write(record(), MEASURED + "\nedited\n");
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("report_hash_mismatch");
  });

  it.each([
    ["model", { model: "google/other" }],
    ["providers", { providerOnly: ["google-ai-studio"] }],
    ["task type field", { taskTypeField: "input_type" }],
  ])("a changed %s -> config_hash_mismatch", (_n, over) => {
    const p = write(record(), MEASURED);
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active: { ...active, ...over } }))).toBe(
      "config_hash_mismatch",
    );
  });

  it("a report whose front matter names another model_id or config_hash is refused", () => {
    for (const report of [
      reportWith("measured", "google/forged"),
      reportWith("measured", active.model, "e".repeat(64)),
    ]) {
      const p = write(record({ reportHash: hashReport(report) }), report);
      expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("report_header_mismatch");
    }
    const bare = "---\nstatus: measured\n---\n\nbody\n";
    const p = write(record({ reportHash: hashReport(bare) }), bare);
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("report_header_mismatch");
  });

  it("served_model, norm_expected and canary_hash are each bound between report and record", () => {
    const variants: Array<[string, string]> = [
      ["served_model", reportWith("measured", active.model, ACTIVE_HASH, "\n", { servedModel: "google/other" })],
      ["norm_expected", reportWith("measured", active.model, ACTIVE_HASH, "\n", { normExpected: "0.81" })],
      ["canary_hash", reportWith("measured", active.model, ACTIVE_HASH, "\n", { canaryHash: "c".repeat(64) })],
    ];
    for (const [, report] of variants) {
      const p = write(record({ reportHash: hashReport(report) }), report);
      expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("report_header_mismatch");
    }
  });

  it("a record edited alone (report untouched) is caught by the header cross-check", () => {
    const edits: Array<Partial<EmbeddingAttestation>> = [
      { servedModel: "google/edited" },
      { norm: { expected: 0.79, tolerance: 0.03 } },
      (() => {
        const v = canaryVec(0.8).map((x, i) => (i % 2 ? -x : x));
        return { canary: { text: "canary", vector: v, vectorHash: canaryVectorHash(v), minCosine: 0.99 } };
      })(),
    ];
    for (const e of edits) {
      const p = write(record(e, MEASURED), MEASURED);
      expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("report_header_mismatch");
    }
  });

  it("accepts a CRLF report consistently (hash is over the raw bytes)", () => {
    const crlf = reportWith("measured", active.model, ACTIVE_HASH, "\r\n");
    const p = write(record({ reportHash: hashReport(crlf) }), crlf);
    expect(validateEmbeddingAttestation({ ...p, active }).modelId).toBe(active.model);
  });

  it("a record whose own fields disagree with its configHash is refused", () => {
    const p = write(record({ modelId: "google/forged" }), MEASURED);
    expect(codeOf(() => validateEmbeddingAttestation({ ...p, active }))).toBe("config_hash_mismatch");
  });
});

describe("loadLlmConfig with EMBEDDING_PROVIDER=openrouter", () => {
  const env = (extra: Record<string, string> = {}) =>
    ({
      EMBEDDING_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "sk-or-test-key",
      OPENROUTER_EMBEDDING_MODEL: active.model,
      OPENROUTER_EMBEDDING_PROVIDER_ONLY: "google-vertex",
      OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "task_type",
      ...extra,
    }) as NodeJS.ProcessEnv;

  const load = (e: NodeJS.ProcessEnv, p: { recordPath: string; reportPath: string }) =>
    loadLlmConfig(e, { attestation: p });

  it("ships without a record: boot fails naming variable and path, no values", () => {
    const p = write(null, MEASURED);
    let msg = "";
    try {
      load(env(), p);
    } catch (e) {
      expect(e).toBeInstanceOf(LlmConfigError);
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/EMBEDDING_PROVIDER/);
    expect(msg).toMatch(/ALY-37\.9/);
    expect(msg).not.toContain("sk-or-test-key");
    expect(msg).not.toContain("google/gemini-embedding-001");
  });

  it("the real repository ships no record (default path)", () => {
    expect(() => loadLlmConfig(env())).toThrow(/EMBEDDING_PROVIDER/);
  });

  it("accepts a matching record and exposes the typed embedding gateway config", () => {
    const p = write(record(), MEASURED);
    const c = load(env({ EMBEDDING_CANARY_FAILURES: "5", EMBEDDING_CANARY_INTERVAL_MS: "30000" }), p);
    expect(c.embeddingProvider).toBe("openrouter");
    expect(c.chatProvider).toBe("direct");
    expect(c.embeddingGateway).toMatchObject({
      model: active.model,
      providerOnly: ["google-vertex"],
      taskTypeField: "task_type",
      canaryFailures: 5,
      canaryIntervalMs: 30000,
      baseUrl: "https://openrouter.ai/api/v1",
    });
    expect(c.embeddingGateway?.attestation.configHash).toBe(computeEmbeddingConfigHash(active));
  });

  it("any mismatch fails and names only variables", () => {
    const p = write(record(), MEASURED);
    for (const [k, v, name] of [
      ["OPENROUTER_EMBEDDING_MODEL", "google/other-model", "OPENROUTER_EMBEDDING_MODEL"],
      ["OPENROUTER_EMBEDDING_PROVIDER_ONLY", "someone-else", "OPENROUTER_EMBEDDING_PROVIDER_ONLY"],
      ["OPENROUTER_EMBEDDING_TASK_TYPE_FIELD", "input_type", "OPENROUTER_EMBEDDING_TASK_TYPE_FIELD"],
    ] as const) {
      let msg = "";
      try {
        load(env({ [k]: v }), p);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain(name);
      expect(msg).not.toContain(v);
    }
  });

  it("a 48-char embedding model id is refused at config load (label budget)", () => {
    const long = "google/" + "m".repeat(41);
    const p = write(record(), MEASURED);
    expect(() => load(env({ OPENROUTER_EMBEDDING_MODEL: long }), p)).toThrow(/at most 47 characters/);
    const ok47 = "google/" + "m".repeat(40);
    expect(() => load(env({ OPENROUTER_EMBEDDING_MODEL: ok47 }), p)).toThrow(/ALY-37\.9|OPENROUTER_EMBEDDING/);
  });

  it.each([
    "model",
    "models",
    "input",
    "dimensions",
    "encoding_format",
    "provider",
    "user",
    "stream",
    "messages",
  ])("rejects the reserved body field %s as the task-type field", (name) => {
    const p = write(record(), MEASURED);
    expect(() => load(env({ OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: name }), p)).toThrow(
      /OPENROUTER_EMBEDDING_TASK_TYPE_FIELD is not a valid field name/,
    );
  });

  it.each(["Task_Type", "task-type", "1task", "task type", "task.type", "x".repeat(42)])(
    "rejects the task-type field %j (allow-list)",
    (name) => {
      const p = write(record(), MEASURED);
      expect(() => load(env({ OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: name }), p)).toThrow(
        /OPENROUTER_EMBEDDING_TASK_TYPE_FIELD is not a valid field name/,
      );
    },
  );

  it("a pending-manual report fails boot", () => {
    const p = write(record({ reportHash: hashReport(PENDING) }), PENDING);
    expect(() => load(env(), p)).toThrow(/parity|measured/);
  });

  it.each([
    ["no api key", { OPENROUTER_API_KEY: "" }],
    ["no model", { OPENROUTER_EMBEDDING_MODEL: "" }],
    ["no pinned providers", { OPENROUTER_EMBEDDING_PROVIDER_ONLY: "" }],
    ["no task type field", { OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "" }],
    ["reserved task type field", { OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "provider" }],
    ["bad field name", { OPENROUTER_EMBEDDING_TASK_TYPE_FIELD: "a b" }],
    ["canary failures 0", { EMBEDDING_CANARY_FAILURES: "0" }],
    ["canary failures above bound", { EMBEDDING_CANARY_FAILURES: "101" }],
    ["canary interval below bound", { EMBEDDING_CANARY_INTERVAL_MS: "999" }],
    ["canary interval hex", { EMBEDDING_CANARY_INTERVAL_MS: "0x10" }],
  ])("fails fast with %s", (_n, extra) => {
    const p = write(record(), MEASURED);
    expect(() => load(env(extra), p)).toThrow(LlmConfigError);
  });

  it("direct never reads the record, even when one is present or malformed", () => {
    const p = write("{garbage", "x");
    const c = loadLlmConfig({ EMBEDDING_PROVIDER: "direct" } as NodeJS.ProcessEnv, { attestation: p });
    expect(c.embeddingProvider).toBe("direct");
    expect(c.embeddingGateway).toBeNull();
    // A path that does not exist must not matter either: it is never opened.
    const none = { recordPath: path.join(dir, "nope.json"), reportPath: path.join(dir, "nope.md") };
    expect(loadLlmConfig({} as NodeJS.ProcessEnv, { attestation: none }).embeddingGateway).toBeNull();
  });

  it("embedding gateway variables are ignored when EMBEDDING_PROVIDER is direct", () => {
    const c = loadLlmConfig({
      OPENROUTER_EMBEDDING_MODEL: "!!!",
      EMBEDDING_CANARY_FAILURES: "abc",
    } as NodeJS.ProcessEnv);
    expect(c.embeddingGateway).toBeNull();
  });
});
