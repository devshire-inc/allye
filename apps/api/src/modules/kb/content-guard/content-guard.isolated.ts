/**
 * Isolated content guard: the production entry point for write paths.
 *
 * The synchronous guard (`validateContent`) is bounded by models, caps and a
 * cooperative deadline, but a lexer stall cannot be interrupted from the same
 * thread. `validateContentIsolated` runs the very same function in a
 * `worker_threads` Worker with V8 heap limits and a hard WALL-CLOCK timeout:
 * past the timeout the worker is terminated and the call fails closed with
 * `limit.content_complexity`; heap exhaustion in the worker fails closed the
 * same way. The main thread never runs the lexer here, so its event loop is
 * not blocked by the document.
 *
 * Design: a small lazily created pool (default 2 workers, max 4), one job per
 * worker at a time, a bounded queue (32; beyond it, or after waiting more than
 * `queueWaitMs` (3,000), `limit.content_busy`),
 * workers re-created after a timeout, crash or out-of-memory, `unref()`ed so
 * they are ref'd only while a job is in flight. Messages carry the text and a deadline
 * only; nothing is logged. Pool/timeout options are configuration (see
 * `configureValidationPool`), never request data.
 *
 * COLD WORKERS (ALY-54 D-01): a newly created worker first answers a readiness probe (an
 * empty validate job), which proves its thread is online and its entry has loaded. Only then
 * is the job handed over and its wall-clock timeout started, so a slow boot on a loaded
 * machine is never counted as content time. The boot has its own bound (`bootTimeoutMs`,
 * default 5,000): past it the job resolves `limit.content_unavailable` (503), never a
 * content verdict.
 *
 * BLOCK CONSUMERS (ALY-42): every consumer of the top-level block list of a document
 * (version diff ALY-42.5, merge ALY-42.6, sections ALY-42.9, links ALY-42.11) MUST call
 * `splitBlocksIsolated`, never `parseMarkdown`: the sync parser stays for tests and offline
 * tooling only (a lexer stall cannot be interrupted on the request thread). The split runs in the
 * SAME pool, queue, timeouts and fail-closed rules as the validation and answers OFFSETS ONLY
 * ({type, start, end}, contiguous over [0, md.length]); the caller slices its own string, so no
 * raw text crosses the boundary. Per-user in-flight caps are applied by the caller through
 * `KbContentValidationGate` (content/content-validation-gate.ts).
 *
 * LINK EXTRACTION (ALY-42.11): the third op, `links` (`extractLinksIsolated`), runs the same lexer and
 * answers TARGETS ONLY (`kb-page:` short ids and `@KEY-NN` keys, at most 200 of each, validated
 * against strict patterns on this side); no text and no offsets cross the boundary.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Worker } from "worker_threads";
import { ATTACHMENT_ID_PATTERN, MAX_ATTACHMENT_REFS } from "./attachment-refs.js";
import { LINK_SHORT_ID_PATTERN, LINK_SPEC_KEY_PATTERN, MAX_LINK_TARGETS } from "./link-extract.js";
import type { KbExtractedLinks } from "./link-extract.js";
import { MAX_DOCUMENT_CHARS, COMPLEXITY_RULE, SIZE_RULE } from "./markdown.js";
import { KB_CONTENT_RULES } from "./types.js";
import type { KbContentViolation } from "./types.js";

/** One top-level block as offsets into the original text (CRLF kept: offsets are of the input). */
export interface KbBlockSpan {
  type: string;
  start: number;
  end: number;
}
export interface KbBlockSplit {
  blocks: KbBlockSpan[];
}
/** Block types the parser can produce (marked top-level tokens plus front matter, def and unparsed). */
const KNOWN_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "space", "code", "heading", "hr", "blockquote", "list", "html", "def", "table", "paragraph", "text",
  "front_matter", "unparsed",
]);
/** Reply of the `links` op: targets only. */
export interface KbLinkExtraction {
  links: KbExtractedLinks;
}
/** Reply of the `attachments` op: lower case attachment ids only. */
export interface KbAttachmentRefExtraction {
  attachmentIds: string[];
}
type Outcome = KbContentViolation | KbBlockSplit | KbLinkExtraction | KbAttachmentRefExtraction | null;

export const DEFAULT_ISOLATED_TIMEOUT_MS = 1500;
export const MAX_ISOLATED_TIMEOUT_MS = 10_000;
const DEFAULT_POOL_SIZE = 2;
const MAX_POOL_SIZE = 4;
const DEFAULT_QUEUE_SIZE = 32;
const DEFAULT_QUEUE_WAIT_MS = 3000;
const DEFAULT_BOOT_TIMEOUT_MS = 5000;
/** Deadline the worker applies to the empty readiness probe of a new worker. */
const PROBE_CPU_MS = 100;
const DEFAULT_OLD_GENERATION_MB = 256;
const DEFAULT_YOUNG_GENERATION_MB = 32;

const COMPLEXITY: KbContentViolation = { rule: COMPLEXITY_RULE };
const BUSY: KbContentViolation = { rule: "limit.content_busy" };
/** The isolation machinery itself failed (worker file missing, spawn failure, crash outside the content): map to 503, never to a content limit. */
const UNAVAILABLE: KbContentViolation = { rule: "limit.content_unavailable" };
const INVALID_INPUT: KbContentViolation = { rule: "content.invalid_input" };

export interface IsolatedOptions {
  /** Hard wall-clock timeout in milliseconds (default 1,500, ceiling 10,000). Configuration only. */
  timeoutMs?: number;
}

export interface ValidationPoolConfig {
  poolSize: number;
  queueSize: number;
  timeoutMs: number;
  /** Longest a job may wait in the queue before it resolves `limit.content_busy`. */
  queueWaitMs: number;
  /**
   * Longest a newly created worker may take to come online (thread start and entry load, proven by its answer
   * to the readiness probe) before its job resolves `limit.content_unavailable` (ALY-54 D-01).
   */
  bootTimeoutMs: number;
  maxOldGenerationSizeMb: number;
  maxYoungGenerationSizeMb: number;
}

const config: ValidationPoolConfig = {
  poolSize: DEFAULT_POOL_SIZE,
  queueSize: DEFAULT_QUEUE_SIZE,
  timeoutMs: DEFAULT_ISOLATED_TIMEOUT_MS,
  queueWaitMs: DEFAULT_QUEUE_WAIT_MS,
  bootTimeoutMs: DEFAULT_BOOT_TIMEOUT_MS,
  maxOldGenerationSizeMb: DEFAULT_OLD_GENERATION_MB,
  maxYoungGenerationSizeMb: DEFAULT_YOUNG_GENERATION_MB,
};

export function resolveIsolatedTimeoutMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.min(value, MAX_ISOLATED_TIMEOUT_MS);
  return DEFAULT_ISOLATED_TIMEOUT_MS;
}

interface Job {
  id: number;
  op: "validate" | "blocks" | "links" | "attachments";
  text: string;
  timeoutMs: number;
  waitTimer: NodeJS.Timeout | null;
  resolve: (value: Outcome) => void;
}

interface Slot {
  worker: Worker | null;
  job: Job | null;
  /** The boot bound while the worker is not online yet, then the wall-clock timeout of the job. */
  timer: NodeJS.Timeout | null;
  /** The worker answered its readiness probe (D-01): jobs are handed to it directly. */
  online: boolean;
  /** Id of the readiness probe in flight, null once the worker is online. */
  probeId: number | null;
}

const slots: Slot[] = [];
const queue: Job[] = [];
let nextId = 1;
let workerFile: string | null = null;
let workerFileOverride: string | null = null;

/**
 * Test hook: point the pool at another worker entry (or null to restore). The override skips the
 * trusted-file checks of `resolveWorkerFile`, so it throws outside `NODE_ENV=test`.
 */
export function setWorkerFileForTests(file: string | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("setWorkerFileForTests is a test hook (NODE_ENV=test only)");
  workerFileOverride = file;
}

/** True when `target` exists, is not a symlink, is owned by this user and is not group/world writable. */
function isTrusted(target: string, directory: boolean): boolean {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return false;
    if (directory ? !stat.isDirectory() : !stat.isFile()) return false;
    const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
    return stat.uid === uid && (stat.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/**
 * Per-user cache root `<tmp>/kb-guard-<uid>` (mode 0700). A pre-existing
 * directory is used only when this user owns it and nobody else can write to
 * it; otherwise a fresh private directory is created (never follow a planted
 * path or symlink).
 */
function privateCacheRoot(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const root = path.join(os.tmpdir(), `kb-guard-${uid}`);
  if (isTrusted(root, true)) return root;
  if (!fs.existsSync(root) && !isSymlink(root)) {
    try {
      fs.mkdirSync(root, { mode: 0o700 });
      if (isTrusted(root, true)) return root;
    } catch {
      // lost a race: fall through to a private random directory
    }
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), "kb-guard-private-"));
}

function isSymlink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolves the compiled worker entry. Under ts-jest the sources are transpiled
 * once into a content-hash-named temp dir that is reused by every later
 * module instance and process (one dir per source version, never per call).
 */
function resolveWorkerFile(): string {
  if (workerFileOverride) return workerFileOverride;
  if (workerFile) return workerFile;
  const compiled = path.join(__dirname, "content-guard.worker.js");
  if (fs.existsSync(compiled)) {
    workerFile = compiled;
    return compiled;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ts = require("typescript") as typeof import("typescript");
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")).sort();
  const hash = crypto.createHash("sha256");
  const sources = new Map<string, string>();
  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    sources.set(file, source);
    hash.update(file).update("\0").update(source).update("\0");
  }
  const cacheRoot = privateCacheRoot();
  const dir = path.join(cacheRoot, `worker-${hash.digest("hex").slice(0, 16)}`);
  const entry = path.join(dir, "content-guard.worker.js");
  if (!isTrusted(dir, true) || !isTrusted(entry, false)) {
    fs.rmSync(dir, { recursive: true, force: true });
    const staging = `${dir}.${process.pid}.${Date.now()}.tmp`;
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    for (const [file, source] of sources) {
      const output = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      });
      fs.writeFileSync(path.join(staging, file.replace(/\.ts$/, ".js")), output.outputText, { mode: 0o600 });
    }
    // make `marked` resolvable from the cache dir
    const marked = require.resolve("marked");
    const nodeModules = marked.slice(0, marked.indexOf(`${path.sep}node_modules${path.sep}`) + `${path.sep}node_modules`.length);
    fs.symlinkSync(nodeModules, path.join(staging, "node_modules"), "dir");
    try {
      fs.renameSync(staging, dir);
    } catch {
      fs.rmSync(staging, { recursive: true, force: true }); // another process won the race
    }
  }
  workerFile = entry;
  return entry;
}

function createWorker(): Worker {
  // No parent environment in the worker (SHARE_ENV is NOT used); resourceLimits
  // bound the V8 heap only, not off-heap memory: size the container for
  // MAX_POOL_SIZE x maxOldGenerationSizeMb (4 x 256 MB = 1 GB) plus buffers.
  const worker = new Worker(resolveWorkerFile(), {
    env: {},
    stdout: false,
    stderr: false,
    resourceLimits: {
      maxOldGenerationSizeMb: config.maxOldGenerationSizeMb,
      maxYoungGenerationSizeMb: config.maxYoungGenerationSizeMb,
    },
  });
  worker.unref();
  return worker;
}

const KNOWN_RULES: ReadonlySet<string> = new Set(KB_CONTENT_RULES);

/**
 * A validate reply is accepted only as { id, result: null | { rule in KB_CONTENT_RULES } }; a blocks
 * reply as { id, blocks: [{type in KNOWN_BLOCK_TYPES, start, end}] } (integers, contiguous, covering
 * exactly [0, textLength]) or a { id, result: { rule } } violation. Anything else fails closed.
 */
function acceptReply(message: unknown, job: Job): { id: number; result: Outcome } | undefined {
  if (message === null || typeof message !== "object") return undefined;
  const candidate = message as { id?: unknown; result?: unknown; blocks?: unknown };
  if (typeof candidate.id !== "number") return undefined;
  if (job.op === "blocks" && "blocks" in candidate) {
    const blocks = candidate.blocks;
    if (!Array.isArray(blocks) || blocks.length > job.text.length + 1) return undefined;
    const spans: KbBlockSpan[] = [];
    let expected = 0;
    for (const item of blocks) {
      if (item === null || typeof item !== "object") return undefined;
      const { type, start, end } = item as { type?: unknown; start?: unknown; end?: unknown };
      if (typeof type !== "string" || !KNOWN_BLOCK_TYPES.has(type)) return undefined;
      if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
      if (start !== expected || (end as number) < (start as number) || (end as number) > job.text.length) return undefined;
      spans.push({ type, start: start as number, end: end as number });
      expected = end as number;
    }
    if (expected !== job.text.length) return undefined;
    return { id: candidate.id, result: { blocks: spans } };
  }
  if (job.op === "attachments" && "attachmentIds" in candidate) {
    const ids = (candidate as { attachmentIds?: unknown }).attachmentIds;
    if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENT_REFS) return undefined;
    const out: string[] = [];
    for (const id of ids) {
      if (typeof id !== "string" || !ATTACHMENT_ID_PATTERN.test(id)) return undefined;
      out.push(id);
    }
    return { id: candidate.id, result: { attachmentIds: out } };
  }
  if (job.op === "links" && "links" in candidate) {
    const links = (candidate as { links?: unknown }).links;
    if (links === null || typeof links !== "object") return undefined;
    const { pageShortIds, specKeys } = links as { pageShortIds?: unknown; specKeys?: unknown };
    if (!Array.isArray(pageShortIds) || !Array.isArray(specKeys)) return undefined;
    if (pageShortIds.length > MAX_LINK_TARGETS || specKeys.length > MAX_LINK_TARGETS) return undefined;
    const pages: string[] = [];
    for (const id of pageShortIds) {
      if (typeof id !== "string" || !LINK_SHORT_ID_PATTERN.test(id)) return undefined;
      pages.push(id);
    }
    const keys: string[] = [];
    for (const key of specKeys) {
      if (typeof key !== "string" || !LINK_SPEC_KEY_PATTERN.test(key)) return undefined;
      keys.push(key);
    }
    return { id: candidate.id, result: { links: { pageShortIds: pages, specKeys: keys } } };
  }
  if (!("result" in candidate)) return undefined;
  if (candidate.result === null) return job.op !== "validate" ? undefined : { id: candidate.id, result: null };
  if (typeof candidate.result !== "object") return undefined;
  const rule = (candidate.result as { rule?: unknown }).rule;
  if (typeof rule !== "string" || !KNOWN_RULES.has(rule)) return undefined;
  return { id: candidate.id, result: { rule } as KbContentViolation };
}

function release(slot: Slot, terminate: boolean): void {
  if (slot.timer) clearTimeout(slot.timer);
  slot.timer = null;
  slot.job = null;
  if (!terminate && slot.worker) slot.worker.unref(); // idle workers never keep the process alive
  if (terminate && slot.worker) {
    const worker = slot.worker;
    slot.worker = null;
    worker.removeAllListeners();
    worker.on("error", () => undefined);
    void worker.terminate();
  }
}

function settle(slot: Slot, value: Outcome, terminate: boolean): void {
  const job = slot.job;
  if (!job) return;
  release(slot, terminate);
  job.resolve(value);
  pump();
}

/** The answer to the readiness probe of a new worker: any message carrying the probe's id. */
function isProbeReply(message: unknown, probeId: number | null): boolean {
  return probeId !== null && message !== null && typeof message === "object" && (message as { id?: unknown }).id === probeId;
}

/** Hands the job to an online worker and starts its wall-clock timeout. */
function dispatch(slot: Slot, job: Job): void {
  if (slot.timer) clearTimeout(slot.timer);
  slot.timer = setTimeout(() => settle(slot, COMPLEXITY, true), job.timeoutMs);
  const inner = Math.max(100, Math.floor(job.timeoutMs * 0.8));
  (slot.worker as Worker).postMessage({ id: job.id, op: job.op, text: job.text, maxCpuMs: inner });
}

function start(slot: Slot, job: Job): void {
  if (job.waitTimer) clearTimeout(job.waitTimer);
  job.waitTimer = null;
  slot.job = job;
  try {
    if (!slot.worker) {
      const worker = createWorker();
      slot.worker = worker;
      slot.online = false;
      slot.probeId = null;
      worker.on("message", (message: unknown) => {
        const job = slot.job;
        if (!job) return;
        if (!slot.online) {
          // Before the probe answer the worker never saw the job's text: anything else is the machinery's failure.
          if (!isProbeReply(message, slot.probeId)) {
            settle(slot, UNAVAILABLE, true);
            return;
          }
          slot.online = true;
          slot.probeId = null;
          try {
            dispatch(slot, job);
          } catch {
            settle(slot, UNAVAILABLE, true);
          }
          return;
        }
        const reply = acceptReply(message, job);
        if (reply !== undefined && job.id === reply.id) settle(slot, reply.result, false);
        else if (reply === undefined) settle(slot, COMPLEXITY, true); // malformed reply: fail closed
      });
      // an error (including heap exhaustion) or an exit ends the job fail closed
      worker.on("error", (error: Error & { code?: string }) => {
        // heap exhaustion while a job runs is the document's doing; any other failure, and any failure before the
        // worker is online (it has not seen the text yet, D-01), is the isolation machinery's
        const outOfMemory = error?.code === "ERR_WORKER_OUT_OF_MEMORY";
        settle(slot, outOfMemory && slot.online ? COMPLEXITY : UNAVAILABLE, true);
      });
      worker.on("exit", () => {
        if (slot.worker === worker) slot.worker = null;
        if (slot.job) settle(slot, UNAVAILABLE, true); // exited without a reply
      });
    }
    // a pending validation keeps the process alive: worker and timer stay ref'd while a job runs
    slot.worker.ref();
    if (slot.online) {
      dispatch(slot, job);
      return;
    }
    // A cold worker (D-01): its boot is bounded on its own and answered 503, never a content verdict; the job is
    // handed over, and its wall clock started, once the worker has answered the readiness probe.
    slot.timer = setTimeout(() => settle(slot, UNAVAILABLE, true), config.bootTimeoutMs);
    slot.probeId = nextId++;
    slot.worker.postMessage({ id: slot.probeId, op: "validate", text: "", maxCpuMs: PROBE_CPU_MS });
  } catch {
    settle(slot, UNAVAILABLE, true); // the worker could not be created or addressed
  }
}

function pump(): void {
  while (queue.length > 0) {
    let slot = slots.find((candidate) => candidate.job === null);
    if (!slot && slots.length < Math.min(config.poolSize, MAX_POOL_SIZE)) {
      slot = { worker: null, job: null, timer: null, online: false, probeId: null };
      slots.push(slot);
    }
    if (!slot) return;
    start(slot, queue.shift() as Job);
  }
}

function enqueue(op: Job["op"], md: string, options: IsolatedOptions): Promise<Outcome> {
  let requested: unknown;
  try {
    requested = options !== null && typeof options === "object" ? options.timeoutMs : undefined;
  } catch {
    requested = undefined;
  }
  const timeoutMs = requested === undefined ? config.timeoutMs : resolveIsolatedTimeoutMs(requested);
  return new Promise((resolve) => {
    if (queue.length >= config.queueSize) {
      resolve(BUSY);
      return;
    }
    const job: Job = { id: nextId++, op, text: md, timeoutMs, waitTimer: null, resolve };
    queue.push(job);
    pump();
    if (queue.includes(job)) {
      // still waiting: bound the wait so a stuck pool cannot stall callers
      job.waitTimer = setTimeout(() => {
        const at = queue.indexOf(job);
        if (at >= 0) {
          queue.splice(at, 1);
          resolve(BUSY);
        }
      }, config.queueWaitMs);
    }
  });
}

/**
 * Validates content in an isolated worker (the production write path). Never
 * throws and never runs the lexer on the calling thread.
 */
export async function validateContentIsolated(md: string, options: IsolatedOptions = {}): Promise<KbContentViolation | null> {
  if (typeof md !== "string") return INVALID_INPUT;
  if (md.length > MAX_DOCUMENT_CHARS) return { rule: SIZE_RULE };
  return (await enqueue("validate", md, options)) as KbContentViolation | null;
}

/**
 * Splits a document into its top-level blocks in an isolated worker (offsets only, see the header).
 * Never throws and never runs the lexer on the calling thread. A violation (`{ rule }`) is
 * `limit.content_complexity`, `limit.content_size`, `limit.content_busy`, `limit.content_unavailable`
 * or `content.invalid_input`; map it with `fromContentViolation`.
 */
export async function splitBlocksIsolated(md: string, options: IsolatedOptions = {}): Promise<KbBlockSplit | KbContentViolation> {
  if (typeof md !== "string") return INVALID_INPUT;
  if (md.length > MAX_DOCUMENT_CHARS) return { rule: SIZE_RULE };
  if (md.length === 0) return { blocks: [] };
  const outcome = await enqueue("blocks", md, options);
  return (outcome as KbBlockSplit | KbContentViolation | null) ?? COMPLEXITY;
}

/**
 * Extracts the page-link targets (`kb-page:<short_id>`) and `@KEY-NN` spec mentions of a document in
 * an isolated worker (ALY-42.11, AC-28). Same pool, queue, timeouts and fail-closed rules as the other
 * ops; the reply is TARGETS ONLY, validated against strict patterns and a count cap. Never throws and
 * never runs the lexer on the calling thread. Map a violation with `fromContentViolation`.
 */
export async function extractLinksIsolated(md: string, options: IsolatedOptions = {}): Promise<KbLinkExtraction | KbContentViolation> {
  if (typeof md !== "string") return INVALID_INPUT;
  if (md.length > MAX_DOCUMENT_CHARS) return { rule: SIZE_RULE };
  if (md.length === 0) return { links: { pageShortIds: [], specKeys: [] } };
  const outcome = await enqueue("links", md, options);
  return (outcome as KbLinkExtraction | KbContentViolation | null) ?? COMPLEXITY;
}

/**
 * Extracts the `kb-attachment:<uuid>` targets of links and images of a document in an isolated worker
 * (ALY-42.13, orphan sweep): same pool, timeouts and fail-closed rules, reply validated against the uuid
 * pattern and a count cap. Never throws; a violation means "could not decide": the caller keeps the
 * attachment.
 */
export async function extractAttachmentIdsIsolated(
  md: string,
  options: IsolatedOptions = {},
): Promise<KbAttachmentRefExtraction | KbContentViolation> {
  if (typeof md !== "string") return INVALID_INPUT;
  if (md.length > MAX_DOCUMENT_CHARS) return { rule: SIZE_RULE };
  if (md.length === 0) return { attachmentIds: [] };
  const outcome = await enqueue("attachments", md, options);
  return (outcome as KbAttachmentRefExtraction | KbContentViolation | null) ?? COMPLEXITY;
}

function boundedInteger(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

/**
 * Configuration hook (service bootstrap and tests). Each value must be a
 * finite integer inside its range (poolSize 1-4, queueSize 1-1000, timeoutMs,
 * queueWaitMs and bootTimeoutMs 100-10,000) or the DEFAULT is used; nothing can
 * unbound the queue or the timeouts. Never pass request data.
 */
export function configureValidationPool(overrides: Partial<ValidationPoolConfig>): void {
  if (overrides.poolSize !== undefined) config.poolSize = boundedInteger(overrides.poolSize, 1, MAX_POOL_SIZE, DEFAULT_POOL_SIZE);
  if (overrides.queueSize !== undefined) config.queueSize = boundedInteger(overrides.queueSize, 1, 1000, DEFAULT_QUEUE_SIZE);
  if (overrides.timeoutMs !== undefined) config.timeoutMs = boundedInteger(overrides.timeoutMs, 100, MAX_ISOLATED_TIMEOUT_MS, DEFAULT_ISOLATED_TIMEOUT_MS);
  if (overrides.queueWaitMs !== undefined) config.queueWaitMs = boundedInteger(overrides.queueWaitMs, 100, 10_000, DEFAULT_QUEUE_WAIT_MS);
  if (overrides.bootTimeoutMs !== undefined) {
    config.bootTimeoutMs = boundedInteger(overrides.bootTimeoutMs, 100, 10_000, DEFAULT_BOOT_TIMEOUT_MS);
  }
  if (overrides.maxOldGenerationSizeMb !== undefined) {
    config.maxOldGenerationSizeMb = boundedInteger(overrides.maxOldGenerationSizeMb, 8, 1024, DEFAULT_OLD_GENERATION_MB);
  }
  if (overrides.maxYoungGenerationSizeMb !== undefined) {
    config.maxYoungGenerationSizeMb = boundedInteger(overrides.maxYoungGenerationSizeMb, 1, 256, DEFAULT_YOUNG_GENERATION_MB);
  }
}

/** Current pool configuration (a copy), for tests and operations. */
export function getValidationPoolConfig(): ValidationPoolConfig {
  return { ...config };
}

/** Terminates every worker and restores the default configuration (shutdown and tests). */
export async function shutdownValidationPool(): Promise<void> {
  for (const waiting of queue.splice(0, queue.length)) {
    if (waiting.waitTimer) clearTimeout(waiting.waitTimer);
    waiting.resolve(COMPLEXITY);
  }
  const pending = slots.splice(0, slots.length);
  for (const slot of pending) {
    const job = slot.job;
    const worker = slot.worker;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.job = null;
    slot.worker = null;
    if (job) job.resolve(COMPLEXITY);
    if (worker) {
      worker.removeAllListeners();
      worker.on("error", () => undefined);
      await worker.terminate();
    }
  }
  config.poolSize = DEFAULT_POOL_SIZE;
  config.queueSize = DEFAULT_QUEUE_SIZE;
  config.timeoutMs = DEFAULT_ISOLATED_TIMEOUT_MS;
  config.queueWaitMs = DEFAULT_QUEUE_WAIT_MS;
  config.bootTimeoutMs = DEFAULT_BOOT_TIMEOUT_MS;
  config.maxOldGenerationSizeMb = DEFAULT_OLD_GENERATION_MB;
  config.maxYoungGenerationSizeMb = DEFAULT_YOUNG_GENERATION_MB;
}
