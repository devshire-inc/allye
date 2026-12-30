import { createHash } from "node:crypto";
import * as fs from "node:fs";

/**
 * Embedding parity attestation (ALY-37.9, AC-16, D-41, BR-07).
 *
 * A committed JSON record of a parity run that passed every gate is the condition under which EMBEDDING_PROVIDER=openrouter boots.
 * It carries no secret: model ids, provider slugs, numbers and a canary vector.
 *
 * WHAT THIS GATE IS: an ACCIDENT GUARD. It proves that the active
 * OPENROUTER_EMBEDDING_* config equals the config named in a committed JSON,
 * and that JSON names the sha256 of a committed parity.md whose front matter
 * says measured with the same model_id and config_hash. It stops a flip by
 * mistake, after a config change, after a failed run or after the report was
 * edited. The two committed files are
 * reviewed like code.
 *
 * Pure of Nest and of llm.config.ts so both can import it; failures are a
 * closed `AttestationError.code` and never carry a value.
 */

/** Repo-relative defaults (resolved against the working directory at boot). */
export const EMBEDDING_ATTESTATION_RECORD_PATH =
  "scripts/memory-eval/attestation/embedding-openrouter.json";
export const EMBEDDING_PARITY_REPORT_PATH = "scripts/memory-eval/reports/parity.md";

/** Width of every stored vector column. */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * Longest model id (requested or served). The stored label is `or:<model>`
 * and embedding_model is VarChar(50): 3 + 47.
 */
export const MAX_MODEL_ID_LENGTH = 47;
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,46}$/;

/** D-41 INITIAL thresholds: a record can never carry looser ones. */
export const EMBEDDING_PARITY_THRESHOLDS = Object.freeze({
  meanCosine: 0.995,
  top5Agreement: 0.95,
});
/** The runtime norm tolerance may be at most this fraction of the expected norm. */
export const NORM_TOLERANCE_MAX_RATIO = 0.05;
/** A record may not choose a canary threshold below this. */
export const MIN_CANARY_COSINE = 0.9;

/** Task-type field names: allow-list shape minus the reserved body names. */
const TASK_FIELD_RE = /^[a-z][a-z0-9_]{0,40}$/;
export function isAllowedTaskTypeField(name: string): boolean {
  return TASK_FIELD_RE.test(name) && !RESERVED_BODY_FIELDS.includes(name);
}

/** The vector the hash is over: canonical JSON of the number array. */
export function canaryVectorHash(vector: readonly number[]): string {
  return createHash("sha256").update(JSON.stringify(vector)).digest("hex");
}

/** Front matter status, same line endings everywhere (script and boot gate). */
export const PARITY_STATUS_RE = /^---\r?\nstatus: (measured|pending-manual|failed)\r?\n/;

/**
 * Task-type values the attested mechanism sends. Only these two were proven
 * by the parity run; any other intent is refused by the adapter.
 */
export const EMBEDDING_TASK_TYPES = {
  document: "RETRIEVAL_DOCUMENT",
  search_query: "RETRIEVAL_QUERY",
} as const;

/** Body keys the task-type field must never shadow. */
export const RESERVED_BODY_FIELDS: readonly string[] = [
  "model",
  "models",
  "input",
  "dimensions",
  "encoding_format",
  "provider",
  "user",
  "stream",
  "messages",
];

export type AttestationErrorCode =
  | "missing_record"
  | "invalid_record"
  | "missing_report"
  | "report_not_measured"
  | "report_hash_mismatch"
  | "report_header_mismatch"
  | "config_hash_mismatch";

export class AttestationError extends Error {
  constructor(readonly code: AttestationErrorCode) {
    super(`EmbeddingAttestationError:${code}`);
    this.name = "AttestationError";
  }
}

/** The active embedding configuration the record must have been made for. */
export interface EmbeddingActiveConfig {
  model: string;
  dimensions: number;
  /** Already slug-normalized provider names. */
  providerOnly: string[];
  taskTypeField: string;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

const slug = (s: string): string =>
  s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Bumped when the request shape (not just the values) changes. */
const REQUEST_SHAPE = "openrouter-embeddings-v1";

/** Hash of everything that changes which vectors come back. No secret. */
export function computeEmbeddingConfigHash(c: EmbeddingActiveConfig): string {
  return sha256(
    JSON.stringify({
      shape: REQUEST_SHAPE,
      model: c.model,
      dimensions: c.dimensions,
      providers: [...new Set(c.providerOnly.map(slug))].sort(),
      taskTypeField: c.taskTypeField,
      taskTypes: [EMBEDDING_TASK_TYPES.document, EMBEDDING_TASK_TYPES.search_query],
    }),
  );
}

/** The whole report file is hashed: front matter (status) included. */
export function hashReport(text: string): string {
  return sha256(text);
}

export interface EmbeddingAttestation {
  version: 1;
  /** sha256 of the committed parity.md (whole file). */
  reportHash: string;
  /** Requested model id. */
  modelId: string;
  /** `model` the endpoint answered with during the run; compared on every response. */
  servedModel: string;
  dimensions: number;
  pinnedProviders: string[];
  /** Whether the endpoint returned a `provider` field during the run. */
  providerReported: boolean;
  taskTypeField: string;
  /** YYYY-MM-DD of the parity run. */
  date: string;
  configHash: string;
  /** Stored vectors are NOT renormalised: the expected norm comes from the run. */
  norm: { expected: number; tolerance: number };
  canary: { text: string; vector: number[]; vectorHash: string; minCosine: number };
  parity: {
    n: number;
    meanCosine: number;
    top5Agreement: number;
    /** Initial thresholds of D-41, recorded as such. */
    thresholds: { meanCosine: number; top5Agreement: number };
  };
}

const KEYS: readonly string[] = [
  "version",
  "reportHash",
  "modelId",
  "servedModel",
  "dimensions",
  "pinnedProviders",
  "providerReported",
  "taskTypeField",
  "date",
  "configHash",
  "norm",
  "canary",
  "parity",
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const HEX64 = /^[0-9a-f]{64}$/;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown, max = 200): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(o).every((k) => allowed.includes(k));
}

/** Strict structural validation: unknown keys are refused. */
export function parseAttestation(raw: unknown): EmbeddingAttestation {
  const bad = () => new AttestationError("invalid_record");
  if (!isRecord(raw) || !onlyKeys(raw, KEYS)) throw bad();
  if (raw.version !== 1) throw bad();
  if (typeof raw.reportHash !== "string" || !HEX64.test(raw.reportHash)) throw bad();
  if (typeof raw.configHash !== "string" || !HEX64.test(raw.configHash)) throw bad();
  if (!str(raw.modelId) || !str(raw.servedModel) || !str(raw.taskTypeField, 41)) throw bad();
  // Label budget: `or:<model>` must fit VarChar(50).
  if (!MODEL_ID_RE.test(raw.modelId as string) || !MODEL_ID_RE.test(raw.servedModel as string)) {
    throw bad();
  }
  if (!isAllowedTaskTypeField(raw.taskTypeField as string)) throw bad();
  if (raw.dimensions !== EMBEDDING_DIMENSIONS) throw bad();
  if (
    !Array.isArray(raw.pinnedProviders) ||
    raw.pinnedProviders.length === 0 ||
    raw.pinnedProviders.length > 20 ||
    !raw.pinnedProviders.every((p) => str(p, 61))
  ) {
    throw bad();
  }
  if (typeof raw.providerReported !== "boolean") throw bad();
  if (typeof raw.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date)) throw bad();

  const norm = raw.norm;
  if (
    !isRecord(norm) ||
    !onlyKeys(norm, ["expected", "tolerance"]) ||
    !finite(norm.expected) ||
    norm.expected <= 0 ||
    !finite(norm.tolerance) ||
    norm.tolerance <= 0 ||
    // The record cannot widen its own norm guard.
    norm.tolerance > NORM_TOLERANCE_MAX_RATIO * norm.expected
  ) {
    throw bad();
  }

  const canary = raw.canary;
  if (
    !isRecord(canary) ||
    !onlyKeys(canary, ["text", "vector", "vectorHash", "minCosine"]) ||
    !str(canary.text, 2000) ||
    !Array.isArray(canary.vector) ||
    canary.vector.length !== EMBEDDING_DIMENSIONS ||
    !canary.vector.every(finite) ||
    typeof canary.vectorHash !== "string" ||
    !HEX64.test(canary.vectorHash) ||
    !finite(canary.minCosine) ||
    canary.minCosine < MIN_CANARY_COSINE ||
    canary.minCosine > 1
  ) {
    throw bad();
  }
  // A3: the canary is verified, not decorative. (The norm check also
  // rejects a zero vector: the tolerance is at most 5 percent of the expected norm.)
  const cv = canary.vector as number[];
  const cnorm = Math.sqrt(cv.reduce((a, x) => a + x * x, 0));
  if (
    canary.vectorHash !== canaryVectorHash(cv) ||
    Math.abs(cnorm - norm.expected) > norm.tolerance
  ) {
    throw bad();
  }

  const parity = raw.parity;
  if (!isRecord(parity) || !onlyKeys(parity, ["n", "meanCosine", "top5Agreement", "thresholds"])) {
    throw bad();
  }
  const th = parity.thresholds;
  if (
    !finite(parity.n) ||
    !Number.isInteger(parity.n) ||
    parity.n <= 0 ||
    !finite(parity.meanCosine) ||
    !finite(parity.top5Agreement) ||
    !isRecord(th) ||
    !onlyKeys(th, ["meanCosine", "top5Agreement"]) ||
    !finite(th.meanCosine) ||
    !finite(th.top5Agreement) ||
    // Thresholds are the initial D-41 values; the run must have met them.
    th.meanCosine !== EMBEDDING_PARITY_THRESHOLDS.meanCosine ||
    th.top5Agreement !== EMBEDDING_PARITY_THRESHOLDS.top5Agreement ||
    parity.meanCosine < th.meanCosine ||
    parity.top5Agreement < th.top5Agreement
  ) {
    throw bad();
  }

  return raw as unknown as EmbeddingAttestation;
}

export function loadEmbeddingAttestation(file: string): EmbeddingAttestation {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new AttestationError(
      (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing_record" : "invalid_record",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AttestationError("invalid_record");
  }
  return parseAttestation(parsed);
}

/**
 * Boot gate: the record exists, the committed report is the one it hashes and
 * says `status: measured`, and the record was made for the ACTIVE config.
 */
export function validateEmbeddingAttestation(args: {
  recordPath: string;
  reportPath: string;
  active: EmbeddingActiveConfig;
}): EmbeddingAttestation {
  const rec = loadEmbeddingAttestation(args.recordPath);

  let report: string;
  try {
    report = fs.readFileSync(args.reportPath, "utf8");
  } catch {
    throw new AttestationError("missing_report");
  }
  const m = PARITY_STATUS_RE.exec(report);
  if (!m || m[1] !== "measured") throw new AttestationError("report_not_measured");
  if (hashReport(report) !== rec.reportHash) throw new AttestationError("report_hash_mismatch");

  // The record must be internally consistent AND match the active config.
  const own = computeEmbeddingConfigHash({
    model: rec.modelId,
    dimensions: rec.dimensions,
    providerOnly: rec.pinnedProviders,
    taskTypeField: rec.taskTypeField,
  });
  if (own !== rec.configHash || computeEmbeddingConfigHash(args.active) !== rec.configHash) {
    throw new AttestationError("config_hash_mismatch");
  }
  // Hand-edit bar: the front matter must name this record's model and config.
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(report)?.[1] ?? "";
  const line = (k: string): string | undefined =>
    new RegExp(`^${k}: (.*?)\\r?$`, "m").exec(header)?.[1];
  if (
    line("model_id") !== rec.modelId ||
    line("config_hash") !== rec.configHash ||
    // The numbers the guards actually use are bound to the report too.
    line("served_model") !== rec.servedModel ||
    line("norm_expected") !== String(rec.norm.expected) ||
    line("canary_hash") !== rec.canary.vectorHash
  ) {
    throw new AttestationError("report_header_mismatch");
  }
  return rec;
}
