import { randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { LoggerService } from "../../common/logging/logger.service.js";
import {
  buildHistoryPayload,
  diffRunState,
  stepRun,
  type HistoryDraft,
  type RunMachineState,
} from "./agent-run-state-machine.js";
import { deriveSubagentRole } from "./agent-run-role.js";
import { agentRunLimit } from "./agent-runs-errors.js";
import {
  AGENT_RUN_BINDING,
  type AgentRunBindingKeys,
  type AgentRunBindingPort,
  type AgentRunBindingResolution,
} from "./agent-run-binding.port.js";
import {
  AGENT_RUN_REQUEST_TERMINATOR,
  type AgentRunRequestTerminator,
  type AgentRunTerminationReason,
} from "./agent-run-request-terminator.port.js";
import {
  AGENT_CHECK_KEYS,
  AGENT_CMD_END_TOMBSTONE_MS,
  AGENT_FINDING_KEYS,
  AGENT_GATES,
  AGENT_LIMITS,
  type AgentLabelSource,
  AGENT_STATE_CODES,
  AGENT_SUB_GATE_ROLE,
  AGENT_SUB_NEXT,
  AGENT_SUB_PHASES,
  AGENT_SUB_STOP_CODES,
  activityVerb,
  isAgentActivity,
  takeTextBudget,
  type AgentBindSource,
  type AgentRejectReason,
} from "./agent-run-vocabulary.js";
import { scrubText } from "./agent-run-text-scrub.js";
import { LIVE_CHANGE_SINK, type LiveChange, type LiveChangeSink } from "./live-change-sink.js";
import { AGENT_RUNS_CLOCK, type AgentRunsClock } from "./agent-runs-clock.js";
import { getIngestRejections, type IngestEventDto, type IngestEventsDto } from "./dto/ingest-events.dto.js";
import {
  AgentRunsRepository,
  type ActivityPhrase,
  type ActivityEnd,
  type AgentRunRecord,
  type AgentRunsTx,
  type NewHistoryRow,
  type SubagentChecks,
  type SubagentFindings,
  type SubagentPatch,
  type SubagentRecord,
} from "./infrastructure/agent-runs.repository.js";

/** BR-03: slack above max(last_seq, receive time in ms) before a seq is dropped. */
export const SEQ_WINDOW_MS = 86_400_000;
/** BR-14: an `at` further ahead than this, or older than MAX_EVENT_AGE_MS, drops the event. */
export const MAX_FUTURE_SKEW_MS = 10 * 60_000;
export const MAX_EVENT_AGE_MS = 86_400_000;

/** BR-07 caps. */
export const MAX_OPEN_RUNS_PER_USER = 20;
/** ALY-262.7 D-16: step rows (segments) per run; was 64 agents. */
export const MAX_SUBAGENTS_PER_RUN = 128;
/** ALY-262.7 D-05: rows kept for NEW agent ids; a resumed segment (segment > 0) may only open while the run has fewer than MAX - this. */
export const RESERVED_NEW_AGENT_ROWS = 16;
/** ALY-262.7 D-05: segments per agent id (0..7, the DB CHECK agent_subagents_segment_check). */
export const MAX_SEGMENTS_PER_AGENT = 8;
export const MAX_EVENTS_PER_RUN_PER_HOUR = 2000;
/** Length of the hourly event window; it lives on the run row (event_window_*), not in process memory. */
export const EVENT_RATE_WINDOW_MS = 3_600_000;
/** Distinct bind / sub.task key sets resolved per batch; the rest are unresolved with no lookup. */
export const MAX_BINDING_KEY_SETS_PER_BATCH = 8;
/** AC-23, BR-10, ALY-257 D-09: history rows (non-task) kept per run (was 200); the oldest are trimmed in the same transaction and by the sweeper. */
export const MAX_HISTORY_ROWS_PER_RUN = 1000;
/** ALY-212 BR-03: live changes published per run per batch; over a cap the most recent are kept. */
export const MAX_LIVE_SUBAGENT_CHANGES_PER_BATCH = 64;
export const MAX_LIVE_EVENT_CHANGES_PER_BATCH = 100;
const SHORT_ID_LENGTHS = [4, 6, 8] as const;

/**
 * What applying one event did: counted as accepted, ignored (ended run, BR-04) or dropped by a cap (BR-07).
 * Events over the hourly window are dropped by the caller before applyEvent.
 */
export type EventOutcome = "accepted" | "ignored" | "dropped_subagent_cap" | "dropped_open_run_cap";

/** ALY-257 AC-19: bound of the in-memory per-run text windows (oldest evicted first). */
export const MAX_TEXT_WINDOWS = 5000;

/**
 * ALY-257 C3 / D-23: the single source of "may this user's texts be stored". Bound in AgentRunsModule to
 * UserSettingsService (the Detailed Live setting); it fails closed. Without a provider texts are allowed.
 */
export interface AgentRunTextsPort {
  textsAllowed(userId: string): Promise<boolean>;
}
export const AGENT_RUN_TEXTS = Symbol("AGENT_RUN_TEXTS");

const SUB_STOP_CODES: ReadonlySet<string> = new Set(AGENT_SUB_STOP_CODES);
const SUB_PHASES: ReadonlySet<string> = new Set(AGENT_SUB_PHASES);
const NEXT_STEPS: ReadonlySet<string> = new Set(AGENT_SUB_NEXT);
const GATES: ReadonlySet<string> = new Set(AGENT_GATES);

/** BR-05: skill > mcp > env > branch. */
const BIND_STRENGTH: Record<AgentBindSource, number> = { skill: 4, mcp: 3, env: 2, branch: 1 };

/** The binding the run holds during a batch; `dirty` once this batch replaced it. */
interface BindingState {
  specId: string | null;
  taskId: string | null;
  projectId: string | null;
  teamId: string | null;
  source: string | null;
  dirty: boolean;
  /** ALY-202.10: role and mode held by the run; `metaDirty` once this batch changed them. */
  role: string | null;
  bridgeMode: string | null;
  metaDirty: boolean;
}

interface TrackedSubagent extends SubagentRecord {
  summary: string | null;
  attempt: number | null;
  nextStep: string | null;
  checks: SubagentChecks | null;
  findings: SubagentFindings | null;
  gate: string | null;
  phase: string | null;
  /** ALY-262.9 AC-14: the resolved task id of a STORED step without one, filled at the flush by one conditional update. */
  taskFill: string | null;
  startedAt: Date;
  fresh: boolean;
  dirty: boolean;
  /** ALY-262 AC-06: the scrubbed `desc` of a sub_stop for a STORED step without a description, filled at the flush by one conditional update. */
  descFill: string | null;
  /** ALY-262 AC-03: the activity phrases this batch accepted for the step, in order, appended to the row in one write at the flush. */
  activityPending: ActivityPhrase[];
  /** ALY-268 AC-02: the ends of this batch, each placed after the first `after` pending phrases (flushed in order). */
  activityOps: ActivityOp[];
  /** ALY-268 AC-02: SubagentStop times: open items of the step started at or before each are closed after the writes above. */
  closeAt: string[];
  /** ALY-257: the crew-step fields this batch changed on a stored row (a fresh row inserts all of its values). */
  patch: SubagentPatch;
}

/** ALY-262.7: the key of one step segment in `ctx.subs` (the client id is at most 64 characters of a closed alphabet without `#`). */
function segKey(clientAgentId: string, segment: number): string {
  return `${clientAgentId}#${segment}`;
}

/** ALY-262.7 coordinator contract: every sub_start / sub_tool / sub_stop maps to the NEWEST segment of its agent id. */
function newestSegment(subs: ReadonlyMap<string, TrackedSubagent>, clientAgentId: string): TrackedSubagent | undefined {
  for (let segment = MAX_SEGMENTS_PER_AGENT - 1; segment >= 0; segment--) {
    const found = subs.get(segKey(clientAgentId, segment));
    if (found) return found;
  }
  return undefined;
}

/**
 * ALY-262.7 AC-09, D-05: a `sub_tool` / `sub_stop` flagged `resumed` for an agent whose newest segment is no longer running
 * opens the next segment. Without the flag (or on a running segment, or a sub_start) nothing opens.
 */
function opensSegment(event: IngestEventDto, newest: TrackedSubagent | undefined): boolean {
  return (
    newest !== undefined &&
    newest.state !== "running" &&
    event.sub?.resumed === true &&
    (event.type === "sub_tool" || event.type === "sub_stop")
  );
}

type CrewKey = "taskId" | "outcomeCode" | "description" | "summary" | "attempt" | "nextStep" | "checks" | "findings" | "gate" | "phase";

function setCrew<K extends CrewKey>(s: TrackedSubagent, key: K, value: TrackedSubagent[K]): void {
  s[key] = value;
  Object.assign(s.patch, { [key]: value });
}

function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= AGENT_LIMITS.maxCount;
}

/** All-or-nothing counter object: exactly the given keys, each an integer 0..99. */
function counters<K extends string>(v: unknown, keys: readonly K[]): Record<K, number> | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length !== keys.length) return null;
  for (const k of keys) if (!isCount(o[k])) return null;
  return o as Record<K, number>;
}

/**
 * What a batch changed on one run, for the change port (D-05); ids only. ALY-212 D-01: every distinct subagent
 * created or changed (first-touch order) and every history row written (history order) gets its own change.
 */
interface ChangedRun {
  kind: "run" | "ended";
  subagentIds: string[];
  eventIds: string[];
  /** ALY-216 D-01: the latest accepted labelled tool event per subagent (or main session), published last. */
  tools?: LatestTool[];
}

/** ALY-216 D-01: one ephemeral tool change; `subagentId` is the server subagent UUID, absent for the main session. */
interface LatestTool {
  /** The server id of the step SEGMENT row receiving the phrases (ALY-262.7), absent for the main session. */
  subagentId?: string;
  /** ALY-262.7: the agent id (client_agent_id) and segment of that row, so a client can find the previous segment of the agent. */
  agentKey?: string;
  segment?: number;
  tool: string;
  at: string;
  /** ALY-216 D-04: that same event's valid activity phrase, else null. In memory only, never persisted or logged. */
  activity: string | null;
  /**
   * ALY-262 cross-slice contract (C-ACT): every activity phrase accepted for this subagent in the batch, in seq order
   * (scrubbed, only while Detailed Live is on; empty otherwise and for the main session). Later slices publish all of
   * them and re-key the entry by (agent id, segment) without changing this list shape.
   */
  phrases: Array<{ at: string; text: string; tu?: string }>;
}

/** ALY-268 AC-02: an end (matched by `tu`), ordered against the phrases of the same batch (it runs after the first `after` of them). */
interface ActivityOp {
  after: number;
  tu: string;
  ok: boolean | null;
  end: string;
}

/** ALY-268 AC-02: distinct run-level close times applied per batch (one statement each). */
const MAX_CLOSE_TIMES = 4;

/** ALY-262 AC-05: at most this many phrases ride on one pushed `tool` change (the stored cap). */
const MAX_PUSHED_PHRASES = 50;

/** ALY-262: a phrase ready to store. */
interface StoredPhrase {
  text: string;
  verb: string;
}

const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\u034F\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
/** A constant template (D-08): a vocabulary verb then at most one plain slot token. */
const SHORT_TEMPLATE_RE = /^([A-Za-z][A-Za-z0-9]*)(?: ([A-Za-z0-9._-]{1,40}))?$/;
/** File extensions a slot may carry; anything else with a dot (hostnames, keys, tokens) is refused. */
const SLOT_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts", "tsx", "js", "jsx", "cjs", "mjs", "json", "md", "sql", "prisma", "yml", "yaml", "css", "html", "sh", "py", "go", "rs", "txt", "toml", "lock",
]);
/** Names that point at credentials, whatever the extension. */
const SLOT_DENYLIST_RE = /^(id_(rsa|dsa|ecdsa|ed25519)|credentials?|secrets?|passwd|shadow|htpasswd|netrc|npmrc|pgpass|env)$/i;
/** Neutral padding so the shared scrub's three-word minimum does not reject a two-word template. */
const SLOT_PADDING = " and more";

function plainSlot(slot: string): boolean {
  if (!/[A-Za-z]/.test(slot) || slot.startsWith(".") || slot.endsWith(".")) return false;
  if (/\d/.test(slot) && slot.length > 16) return false;
  const parts = slot.split(".");
  if (parts.length > 3) return false;
  const stem = parts[0];
  if (SLOT_DENYLIST_RE.test(stem)) return false;
  if (parts.length > 1) {
    const ext = parts[parts.length - 1].toLowerCase();
    if (!SLOT_EXTENSIONS.has(ext) || parts.slice(0, -1).some((p) => SLOT_DENYLIST_RE.test(p))) return false;
  }
  return true;
}

/**
 * ALY-262 BR-03, D-08: the stored form of an activity phrase. Free text goes through the shared text scrub (NFKC,
 * invisible and format characters, secret, digit-shape and path drops, 140 code points). The plugin's constant templates
 * have one or two words and skip the scrub's three-word minimum, so a short phrase is accepted only when it is a
 * vocabulary verb with at most one plain slot (a letter, no leading dot, a known file extension or none, no credential
 * name, not long and mixed with digits) AND the shared scrub keeps the padded phrase unchanged (so its token classifier
 * has seen the slot).
 */
export function scrubActivityPhrase(phrase: string): string | null {
  const scrubbed = scrubText(phrase);
  if (scrubbed !== null) return scrubbed;
  const normalized = phrase.normalize("NFKC").replace(/\s+/g, " ").replace(INVISIBLE_RE, "").trim();
  const match = SHORT_TEMPLATE_RE.exec(normalized);
  if (!match || activityVerb(match[1]) === "Other") return null;
  if (match[2] !== undefined && !plainSlot(match[2])) return null;
  // The classifier reads a file name's dotted parts as a hostname (".ts" is a TLD), so it sees the name without its
  // allowlisted extension and with the inner dots as dashes; every other rule above already ran on the real slot.
  const seen = match[2] === undefined ? normalized : `${match[1]} ${match[2].includes(".") ? match[2].split(".").slice(0, -1).join("-") : match[2]}`;
  return scrubText(`${seen}${SLOT_PADDING}`) === `${seen}${SLOT_PADDING}` ? normalized : null;
}

/**
 * ALY-262 AC-07, D-15: the stored form of a session label or a working directory basename: the shared scrub (NFKC,
 * invisible and format characters, secret and path drops) without its three-word minimum, so "Auth refactor" or
 * "allye-api" survive. A short text is accepted only when the shared scrub keeps it, padded to the minimum, unchanged
 * (so its token classifier has seen every word); then it is cut to `max` code points.
 */
export function scrubShortText(input: unknown, max: number): string | null {
  const full = scrubText(input);
  const text = full ?? (typeof input === "string" ? shortNormalized(input) : null);
  if (text === null || text === "") return null;
  const padded = `${text}${SLOT_PADDING}${SLOT_PADDING}`;
  if (full === null && scrubText(padded) !== padded) return null;
  const cut = [...text].slice(0, max).join("").trimEnd();
  return cut === "" ? null : cut;
}

function shortNormalized(input: string): string {
  return input.slice(0, 512).normalize("NFKC").replace(/\s+/g, " ").replace(INVISIBLE_RE, "").trim();
}

/** ALY-262 D-15: one path component only (no separator), not "." or "..", with a letter or digit. */
function scrubCwdBase(input: unknown): string | null {
  if (typeof input !== "string" || /[\\/]/.test(input)) return null;
  const text = scrubShortText(input, AGENT_LIMITS.maxCwdBaseLength);
  if (text === null || text === "." || text === ".." || !/[\p{L}\p{N}]/u.test(text)) return null;
  return text;
}

/** Map key of the main session in `AgentRunEventContext.tools` (subagents use their server UUID). */
const MAIN_TOOL_KEY = "-";

/** The principal of a hook credential (no team). */
export interface AgentRunPrincipal {
  userId: string;
  tenantId: string;
  hookCredentialId: string;
}

/** The 202 body (D-01). */
export interface IngestResult {
  accepted: number;
  ignored: number;
  dropped: number;
  /** null only when a new session sent nothing applicable, so no run exists. */
  shortId: string | null;
  bound: boolean;
}

/**
 * What a per-event application sees. `run` is the snapshot taken at lock time; `machine` is the evolving state
 * of the run through the batch (persisted once at the end), `subs` the lazily loaded subagents and `history`
 * the rows to write at the end.
 */
export interface AgentRunEventContext {
  tx: AgentRunsTx;
  principal: AgentRunPrincipal;
  run: AgentRunRecord;
  now: Date;
  machine: RunMachineState;
  /** ALY-262.7: one entry per step SEGMENT, keyed by `segKey(clientAgentId, segment)`; use `newestSegment` for "the agent". */
  subs: Map<string, TrackedSubagent> | null;
  history: NewHistoryRow[];
  /** BR-05: the binding of the run as the batch evolves it, persisted with the batch-end update. */
  binding: BindingState;
  /** Resolutions of this batch by distinct key set: the port is asked once per set. */
  resolutions: ReadonlyMap<string, AgentRunBindingResolution>;
  /** ALY-212 D-01: ids of the subagent rows this batch created or changed, distinct, in first-touch order. */
  touchedSubagentIds: Set<string>;
  /** ALY-257 D-12, D-24: ids of the specs the batch resolved through a bind or a sub.task key (readable ones only). */
  touchedSpecIds: Set<string>;
  /** Runs changed by the batch besides its own (a superseded victim); see ingest. */
  changed: Map<string, ChangedRun>;
  /** Set when a reopen was refused by the open-run cap: the rest of the batch is refused without new queries. */
  reopenRefused: boolean;
  /** ALY-262.8 AC-11: the main-session phrases accepted by the batch, in seq order, appended to the run's trail at the flush. */
  runActivityPending: ActivityPhrase[];
  /** ALY-268 AC-02: the ends for the run's own trail, placed among `runActivityPending` like the steps' ones. */
  runActivityOps: ActivityOp[];
  /**
   * ALY-268 AC-02: times (distinct, at most MAX_CLOSE_TIMES) of the Stops, session ends and state flips of the batch: after
   * every write, the open items of the run and its steps that started at or before each are closed with that end time.
   */
  closeAt: string[];
  /** ALY-268 D-01: what the request layer is told after the commit (ids only, in event order). */
  terminations: Array<{ reason: AgentRunTerminationReason; tu?: string; h?: string; seq?: number; at?: string }>;
  /**
   * ALY-216 BR-01: the last accepted labelled tool / sub_tool event per main session or subagent server id, in seq
   * order (a later accepted labelled event replaces it; unlabelled ones never do). The subagent entry keeps its
   * client id so subagents no longer running at the end of the batch are left out.
   */
  tools: Map<string, LatestTool & { segKey?: string }>;
  /** ALY-216 BR-09: invalid activity phrases of accepted tool / sub_tool events (a count only, never the values). */
  activityRejected: number;
  /** ALY-257 D-04, AC-17: whether the owner's texts may be stored (re-read under the settings row lock in the transaction). */
  textsAllowed: boolean;
  /** ALY-257 D-25: dropped crew-step fields by reason (counts only, never values). */
  rejected: Map<AgentRejectReason, number>;
  /** ALY-262 AC-07: the best label this batch accepted (same or better source replaces), written once at the flush. */
  label?: PendingLabel | null;
}

/** ALY-262 AC-07, D-15: a scrubbed session label ready to store. */
interface PendingLabel {
  text: string;
  source: AgentLabelSource;
  cwdBase: string | null;
}

const LABEL_RANK: Readonly<Record<AgentLabelSource, number>> = { ai: 1, explicit: 2 };

export function toMachineState(run: AgentRunRecord): RunMachineState {
  return {
    state: run.state,
    stateSince: run.stateSince,
    endedAt: run.endedAt,
    endReason: run.endReason,
    currentTool: run.currentTool,
    noteCode: run.noteCode,
    gates: [...run.gates],
    // ALY-262 D-18: a per-batch counter; the diff against it is the increment written with the state change.
    stateFlips: 0,
  };
}

function isSubagentEvent(type: IngestEventDto["type"]): boolean {
  return type === "sub_start" || type === "sub_tool" || type === "sub_stop";
}

function bindingKeyOf(keys: AgentRunBindingKeys): string {
  return `${keys.spec ?? ""}|${keys.task ?? ""}`;
}

function toBindingState(run: AgentRunRecord): BindingState {
  return {
    specId: run.specId,
    taskId: run.taskId,
    projectId: run.projectId,
    teamId: run.teamId,
    source: run.bindingSource,
    dirty: false,
    role: run.role,
    bridgeMode: run.bridgeMode,
    metaDirty: false,
  };
}

/** D-03: first 4 hex chars of the hash, extended by 2 (up to 8) while it collides with another open run. */
export function pickShortId(hash: string, openShortIds: ReadonlySet<string>): string {
  for (const length of SHORT_ID_LENGTHS) {
    const candidate = hash.slice(0, length);
    if (!openShortIds.has(candidate)) return candidate;
  }
  return hash.slice(0, SHORT_ID_LENGTHS[SHORT_ID_LENGTHS.length - 1]);
}

@Injectable()
export class AgentRunsService {
  constructor(
    private readonly repository: AgentRunsRepository,
    @Inject(AGENT_RUNS_CLOCK) private readonly clock: AgentRunsClock,
    @Inject(AGENT_RUN_BINDING) private readonly binding: AgentRunBindingPort,
    @Inject(LIVE_CHANGE_SINK) private readonly sink: LiveChangeSink,
    @Optional() @Inject(AGENT_RUN_TEXTS) private readonly texts?: AgentRunTextsPort,
    @Optional() @Inject(AGENT_RUN_REQUEST_TERMINATOR) private readonly terminator?: AgentRunRequestTerminator,
  ) {}

  private async textsFromPort(userId: string): Promise<boolean> {
    try {
      return (await this.texts?.textsAllowed(userId)) ?? true;
    } catch {
      return false;
    }
  }

  /** AC-19: texts accepted per run in the current window, in memory and bounded; the clock is injected. */
  private readonly textWindows = new Map<string, { start: number; count: number }>();

  async ingest(principal: AgentRunPrincipal, dto: IngestEventsDto): Promise<IngestResult> {
    const now = this.clock.now();
    const nowMs = now.getTime();
    const { userId, tenantId } = principal;

    // Binding reads run before the transaction (no pool connection pinned under the run lock). The work
    // depends only on the keys SENT; it is not known yet whether the batch will accept any event, so a batch that
    // ends up applying nothing still pays these (capped) reads.
    const resolutions = await this.resolveBatchKeys(principal, dto.events);
    // ALY-262 A2: an activity phrase is display text under the same gate, so a batch that carries one takes the lock too.
    const hasTexts = dto.events.some(
      (e) =>
        e.sub?.desc !== undefined ||
        e.sub?.summary !== undefined ||
        // ALY-262 a label event is display text, so its batch takes the settings lock too.
        (e.type === "label" && e.label !== undefined) ||
        ((e.type === "tool" || e.type === "sub_tool") && e.activity !== undefined && e.activity !== null) ||
        // ALY-268 AC-02: an end writes into the stored phrases, so it is under the same gate.
        (e.type === "cmd_end" && e.tu !== undefined),
    );
    // D-23: the port is the single source; a throwing lookup fails closed (setting_off), never a 500. When it says
    // yes, the transaction re-reads the setting under a row lock (AC-17) before any text is written.
    const portAllows = hasTexts && this.texts ? await this.textsFromPort(userId) : true;
    const rejected = new Map<AgentRejectReason, number>();
    for (const r of getIngestRejections(dto)) rejected.set(r.reason, (rejected.get(r.reason) ?? 0) + 1);

    // D-05: runs changed by this batch (own run and any superseded victim), published only after the commit.
    const changed = new Map<string, ChangedRun>();
    let terminations: AgentRunEventContext["terminations"] = [];
    const result = await this.repository.withTransaction(tenantId, userId, async (tx) => {
      const existing = await this.repository.lockRun(tx, tenantId, userId, dto.client.kind, dto.session.hash);
      const seqCeiling = Math.max(existing?.lastSeq ?? 0, nowMs) + SEQ_WINDOW_MS;
      const plan = this.classify(dto.events, existing?.lastSeq ?? 0, seqCeiling, nowMs);

      // A new session whose batch has nothing to apply creates no row.
      if (!existing && plan.apply.length === 0) {
        return {
          run: null,
          accepted: 0,
          ignored: plan.ignored,
          dropped: plan.dropped,
          bound: false,
          droppedByEventCap: 0,
          droppedBySubagentCap: 0,
          droppedByOpenRunCap: 0,
          activityRejected: 0,
        };
      }
      const run = existing ?? (await this.createLocked(tx, principal, dto, now, changed));
      // AC-17: FOR SHARE on the user's settings row until commit; a concurrent PATCH (row lock) waits for this batch
      // or runs first, so no text outlives its purge. Taken only by batches that carry texts and the port allows.
      const textsAllowed = hasTexts && portAllows ? await this.repository.lockDetailedLive(tx, tenantId, userId) : portAllows;
      const initial = toMachineState(run);
      const ctx: AgentRunEventContext = {
        tx,
        principal,
        run,
        now,
        machine: initial,
        subs: null,
        history: [],
        binding: toBindingState(run),
        resolutions,
        reopenRefused: false,
        runActivityPending: [],
        runActivityOps: [],
        closeAt: [],
        terminations: [],
        touchedSubagentIds: new Set(),
        touchedSpecIds: new Set(),
        changed,
        tools: new Map(),
        activityRejected: 0,
        textsAllowed,
        rejected,
      };
      terminations = ctx.terminations;

      // BR-07: durable hourly window, read and rewritten under the run's row lock (no extra statement).
      const window = { start: run.eventWindowStartedAt, count: run.eventWindowCount };
      if (nowMs - window.start.getTime() >= EVENT_RATE_WINDOW_MS) {
        window.start = now;
        window.count = 0;
      }

      let accepted = 0;
      let ignored = plan.ignored;
      let dropped = plan.dropped;
      let droppedByEventCap = 0;
      let droppedBySubagentCap = 0;
      let droppedByOpenRunCap = 0;
      for (const sent of plan.apply) {
        // ALY-216 AC-19: the activity phrase is split off here, so the state machine, the subagent and history code
        // and every repository write only ever see the event without it.
        const { activity, ...rest } = sent;
        const event = rest as IngestEventDto;
        if (window.count >= MAX_EVENTS_PER_RUN_PER_HOUR) {
          dropped++;
          droppedByEventCap++;
          continue;
        }
        window.count++;
        const outcome = await this.applyEvent(ctx, event, activity);
        if (outcome === "ignored") {
          ignored++;
          continue;
        }
        if (outcome === "dropped_subagent_cap" || outcome === "dropped_open_run_cap") {
          dropped++;
          if (outcome === "dropped_subagent_cap") droppedBySubagentCap++;
          else droppedByOpenRunCap++;
          continue;
        }
        accepted++;
      }

      if (accepted > 0 || !existing) {
        changed.set(run.id, {
          // Run changed in this batch; `ended` only on the transition into ended (BR-04), a reopen is a plain `run`.
          kind: initial.endedAt === null && ctx.machine.endedAt !== null ? "ended" : "run",
          subagentIds: [...ctx.touchedSubagentIds],
          eventIds: ctx.history.map((row) => row.id),
          tools: this.latestTools(ctx),
        });
      }

      if (plan.apply.length > 0) {
        await this.flush(ctx);
        await this.repository.updateProgress(tx, tenantId, userId, run.id, {
          ...diffRunState(initial, ctx.machine),
          ...(window.start !== run.eventWindowStartedAt && { eventWindowStartedAt: window.start }),
          ...(window.count !== run.eventWindowCount && { eventWindowCount: window.count }),
          lastSeq: plan.apply[plan.apply.length - 1].seq,
          ...(accepted > 0 && { lastEventAt: now, receivedAt: now }),
          // BR-09: a run reopened by a new credential must stop being judged by the dead one.
          ...(accepted > 0 && run.hookCredentialId !== principal.hookCredentialId && { hookCredentialId: principal.hookCredentialId }),
          ...(ctx.binding.metaDirty && ctx.binding.role !== run.role && ctx.binding.role !== null && { role: ctx.binding.role }),
          ...(ctx.binding.metaDirty && ctx.binding.bridgeMode !== run.bridgeMode && ctx.binding.bridgeMode !== null && { bridgeMode: ctx.binding.bridgeMode }),
          ...(ctx.binding.dirty && {
            specId: ctx.binding.specId,
            taskId: ctx.binding.taskId,
            projectId: ctx.binding.projectId,
            teamId: ctx.binding.teamId,
            bindingSource: ctx.binding.source,
          }),
        });
      }

      // AC-06: true iff the run holds a binding after the batch; never which spec, never why a key failed.
      return {
        run,
        accepted,
        ignored,
        dropped,
        bound: ctx.binding.specId !== null,
        droppedByEventCap,
        droppedBySubagentCap,
        droppedByOpenRunCap,
        activityRejected: ctx.activityRejected,
      };
    });

    if (result.droppedByEventCap > 0 || result.droppedBySubagentCap > 0 || result.droppedByOpenRunCap > 0) {
      LoggerService.logWarn("agent_runs.cap_hit", {
        service: "AgentRunsService",
        method: "ingest",
        user: { id: userId, tenantId },
        data: {
          event: "agent_runs.cap_hit",
          runId: result.run?.id ?? null,
          droppedByEventCap: result.droppedByEventCap,
          droppedBySubagentCap: result.droppedBySubagentCap,
          droppedByOpenRunCap: result.droppedByOpenRunCap,
        },
      });
    }

    // ALY-216 BR-09: the content-free counter, once per batch with a reject: the count only, no text and no ids.
    if (result.activityRejected > 0) {
      LoggerService.logWarn("live.activity.rejected", { data: { count: result.activityRejected } });
    }

    // ALY-257 D-25: one counter line per reason, the count only (never a field name, a value or an id).
    for (const [reason, count] of rejected) {
      if (count > 0) LoggerService.logWarn("live.activity.rejected", { data: { reason, count } });
    }

    await this.publishChanges(principal, changed);
    await this.terminate(result.run?.id ?? null, terminations);

    LoggerService.logInfo("agent_runs.ingest", {
      service: "AgentRunsService",
      method: "ingest",
      user: { id: userId, tenantId },
      data: {
        event: "agent_runs.ingest",
        accepted: result.accepted,
        ignored: result.ignored,
        dropped: result.dropped,
        runId: result.run?.id ?? null,
      },
    });
    return {
      accepted: result.accepted,
      ignored: result.ignored,
      dropped: result.dropped,
      shortId: result.run?.shortId ?? null,
      bound: result.bound,
    };
  }

  /** ALY-268 D-01: after the commit, tells the request layer (no-op by default); a failure is logged by class only, never thrown. */
  private async terminate(runId: string | null, list: AgentRunEventContext["terminations"]): Promise<void> {
    if (!this.terminator || runId === null) return;
    for (const t of list) {
      try {
        await (t.seq === undefined
          ? this.terminator.terminate(runId, t.reason, t.tu, t.h)
          : t.at === undefined
            ? this.terminator.terminate(runId, t.reason, t.tu, t.h, t.seq)
            : this.terminator.terminate(runId, t.reason, t.tu, t.h, t.seq, t.at));
      } catch (error) {
        LoggerService.logWarn("agent_runs.terminate_failed", {
          service: "AgentRunsService",
          method: "terminate",
          data: { event: "agent_runs.terminate_failed", runId, reason: t.reason, errorType: error instanceof Error ? error.constructor.name : typeof error },
        });
      }
    }
  }

  /** ALY-216 BR-01, AC-02: the batch's latest tools, minus subagents unknown or not running at the end of it. */
  private latestTools(ctx: AgentRunEventContext): LatestTool[] {
    const out: LatestTool[] = [];
    for (const { segKey: rowKey, ...entry } of ctx.tools.values()) {
      if (rowKey !== undefined && ctx.subs?.get(rowKey)?.state !== "running") continue;
      out.push(entry);
    }
    return out;
  }

  /**
   * D-05, AC-14: after the commit, one after the other, per changed run: its `run` (or `ended`) change, then one
   * `subagent` change per touched subagent, then one `event` change per written history row (ALY-212 BR-01),
   * each list capped to its most recent entries (BR-03). A failing sink is logged (ids and the error class only:
   * never a message, which could echo content) and never fails the request.
   */
  private async publishChanges(principal: AgentRunPrincipal, changed: ReadonlyMap<string, ChangedRun>): Promise<void> {
    const { tenantId, userId } = principal;
    for (const [runId, c] of changed) {
      const changes: LiveChange[] = [
        { kind: c.kind, tenantId, userId, runId },
        ...c.subagentIds
          .slice(-MAX_LIVE_SUBAGENT_CHANGES_PER_BATCH)
          .map((subagentId): LiveChange => ({ kind: "subagent", tenantId, userId, runId, subagentId })),
        ...c.eventIds
          .slice(-MAX_LIVE_EVENT_CHANGES_PER_BATCH)
          .map((eventId): LiveChange => ({ kind: "event", tenantId, userId, runId, eventId })),
        // ALY-216 BR-01: last, and never for a run that ended in this batch.
        ...(c.kind === "ended" ? [] : (c.tools ?? [])).map(
          ({ subagentId, agentKey, segment, tool, at, activity, phrases }): LiveChange => ({
            kind: "tool",
            tenantId,
            userId,
            runId,
            ...(subagentId !== undefined && { subagentId }),
            // ALY-262.7: the agent key and segment of the row receiving the phrases (join keys for the app).
            ...(agentKey !== undefined && { agentKey }),
            ...(segment !== undefined && { segment }),
            tool,
            at,
            ...(activity !== null && { activity }),
            // ALY-262 AC-05: every accepted phrase of the batch, in order, bounded to the stored 50.
            ...(phrases.length > 0 && { phrases: phrases.slice(-MAX_PUSHED_PHRASES) }),
          }),
        ),
      ];
      for (const change of changes) await this.publishOne(change);
    }
  }

  private async publishOne(change: LiveChange): Promise<void> {
    const { tenantId, userId, runId } = change;
    try {
      await this.sink.publish(change);
    } catch (error) {
      LoggerService.logWarn("agent_runs.live_change_failed", {
        service: "AgentRunsService",
        method: "publishChanges",
        user: { id: userId, tenantId },
        data: {
          event: "agent_runs.live_change_failed",
          runId,
          kind: change.kind,
          errorType: error instanceof Error ? error.constructor.name : typeof error,
        },
      });
    }
  }

  /** BR-03, BR-14: sorts by seq and splits the batch into ignored, dropped and the events to apply. */
  private classify(
    events: IngestEventDto[],
    startSeq: number,
    seqCeiling: number,
    nowMs: number,
  ): { apply: IngestEventDto[]; ignored: number; dropped: number } {
    const apply: IngestEventDto[] = [];
    let lastSeq = startSeq;
    let ignored = 0;
    let dropped = 0;
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      if (event.seq <= lastSeq) {
        ignored++;
      } else if (event.seq > seqCeiling || !this.atInWindow(event.at, nowMs)) {
        dropped++;
      } else {
        apply.push(event);
        lastSeq = event.seq;
      }
    }
    return { apply, ignored, dropped };
  }

  /**
   * BR-02, D-03: race-safe create; concurrent creators converge on one row through the unique key.
   * The short_id collision check is best effort (no unique index by spec): two simultaneous creators of
   * different sessions may pick the same short id, which only affects display.
   */
  private async createLocked(
    tx: AgentRunsTx,
    principal: AgentRunPrincipal,
    dto: IngestEventsDto,
    now: Date,
    changed: Map<string, ChangedRun>,
  ): Promise<AgentRunRecord> {
    const { tenantId, userId } = principal;
    const agentKind = dto.client.kind;
    const hash = dto.session.hash;

    const open = await this.admitOpenRun(tx, principal, now, undefined, changed);
    if (!open) throw agentRunLimit();

    const id = randomUUID();
    const shortId = pickShortId(hash, new Set(open));
    const inserted = await this.repository.insertRunIfAbsent(tx, tenantId, userId, {
      id,
      hookCredentialId: principal.hookCredentialId,
      agentKind,
      clientSessionHash: hash,
      shortId,
      now,
    });
    if (inserted) {
      // The row we just wrote is invisible to others until commit: no re-read, no extra lock.
      return {
        id,
        hookCredentialId: principal.hookCredentialId,
        shortId,
        state: "started",
        stateSince: now,
        lastSeq: 0,
        lastEventAt: now,
        receivedAt: now,
        currentTool: null,
        noteCode: null,
        projectId: null,
        specId: null,
        taskId: null,
        teamId: null,
        bindingSource: null,
        role: null,
        bridgeMode: null,
        endedAt: null,
        endReason: null,
        gates: [],
        eventWindowStartedAt: now,
        eventWindowCount: 0,
      };
    }
    // A concurrent first batch of the same session won the unique key: converge on its row.
    const created = await this.repository.lockRun(tx, tenantId, userId, agentKind, hash);
    if (!created) throw new Error("agent run missing after insert");
    return created;
  }

  /** BR-14: exactly 24 h old and exactly 10 min ahead are still accepted. */
  private atInWindow(at: string, nowMs: number): boolean {
    const atMs = Date.parse(at);
    if (Number.isNaN(atMs)) return false;
    return atMs <= nowMs + MAX_FUTURE_SKEW_MS && atMs >= nowMs - MAX_EVENT_AGE_MS;
  }

  /**
   * BR-07: makes room for one more open run of the user. Takes the per-user lock (held to commit), counts the
   * open runs and, at the cap, supersedes the oldest eligible one (state history row, trimmed). Returns the
   * short ids of the open runs after that, or null when the cap is reached and nothing can be superseded.
   * Used by run creation (refusal is a 422) and by the reopening of an ended run (refusal drops the event).
   */
  private async admitOpenRun(
    tx: AgentRunsTx,
    principal: AgentRunPrincipal,
    now: Date,
    ownRunId?: string,
    changed?: Map<string, ChangedRun>,
  ): Promise<string[] | null> {
    const { tenantId, userId } = principal;
    await this.repository.lockUserRunCreation(tx, tenantId, userId);
    const open = [
      ...(ownRunId === undefined
        ? await this.repository.findOpenShortIds(tx, tenantId, userId)
        : await this.repository.findOpenShortIds(tx, tenantId, userId, ownRunId)),
    ];
    if (open.length < MAX_OPEN_RUNS_PER_USER) return open;

    const victim =
      ownRunId === undefined
        ? await this.repository.supersedeOldestEligible(tx, tenantId, userId, now)
        : await this.repository.supersedeOldestEligible(tx, tenantId, userId, now, ownRunId);
    if (!victim) {
      LoggerService.logWarn("agent_runs.open_run_limit", {
        service: "AgentRunsService",
        method: "admitOpenRun",
        user: { id: userId, tenantId },
        data: { event: "agent_runs.open_run_limit", openRuns: open.length },
      });
      return null;
    }
    const victimEventId = randomUUID();
    await this.repository.insertHistory(tx, tenantId, userId, victim.id, now, [
      {
        id: victimEventId,
        kind: "state",
        payload: buildHistoryPayload("state", { state: "ended", from: victim.fromState, code: "superseded" }),
        occurredAt: now,
      },
    ]);
    await this.repository.trimHistory(tx, tenantId, userId, victim.id, MAX_HISTORY_ROWS_PER_RUN);
    changed?.set(victim.id, { kind: "ended", subagentIds: [], eventIds: [victimEventId] });
    const at = open.indexOf(victim.shortId);
    if (at >= 0) open.splice(at, 1);
    return open;
  }

  /**
   * Applies one event, in seq order, inside the batch transaction (BR-04, BR-10, BR-11). Run changes accumulate
   * in `ctx.machine`, subagents in `ctx.subs` and history rows in `ctx.history`; `flush` persists them once.
   * Changed runs are collected for the change port and published after the commit (D-05).
   */
  protected async applyEvent(ctx: AgentRunEventContext, event: IngestEventDto, activity?: unknown): Promise<EventOutcome> {
    const before = ctx.machine;
    const step = stepRun(ctx.machine, event, ctx.now);
    if (step.outcome === "ignored") return "ignored";

    // A subagent event that would record a new id or a new segment over a cap (sub_start, or a sub_tool / sub_stop
    // first seen per ALY-216 D-14, or a resumed one, ALY-262.7) is dropped first, so a dropped event has no side effect.
    if (isSubagentEvent(event.type) && event.sub && (await this.subagentCapReached(ctx, event))) {
      return "dropped_subagent_cap";
    }

    // A reopen turns a run that is ended IN THE DATABASE into an open one, so it passes the same 20-open-run cap
    // as a new run. A run open in the DB never takes the admission, whatever the in-memory machine went through
    // within the batch (it would count itself, could pick itself as victim and invert the lock order).
    if (ctx.run.endedAt !== null && ctx.machine.endedAt !== null) {
      if (ctx.reopenRefused || !(await this.admitOpenRun(ctx.tx, ctx.principal, ctx.now, ctx.run.id, ctx.changed))) {
        ctx.reopenRefused = true;
        return "dropped_open_run_cap";
      }
    }

    const subHistory: HistoryDraft[] = [];
    if (isSubagentEvent(event.type)) {
      await this.applySubagent(ctx, event, subHistory);
    }

    if (event.type === "bind" && event.bind) await this.applyBind(ctx, event.bind, subHistory);
    if (event.type === "label" && event.label) this.applyLabel(ctx, event.label);

    // ALY-216 AC-03: a run that ends in the batch publishes no label from before its end, even if reopened later.
    if (ctx.machine.endedAt === null && step.run.endedAt !== null) ctx.tools.clear();
    ctx.machine = step.run;
    const occurredAt = new Date(Date.parse(event.at));
    for (const draft of [...step.history, ...subHistory]) {
      ctx.history.push({ id: randomUUID(), kind: draft.kind, payload: draft.payload, occurredAt });
    }
    const phrase = this.acceptedActivity(ctx, event, activity);
    const stored = phrase !== null ? this.storableActivity(ctx, phrase, event.type === "sub_tool") : null;
    // ALY-268 AC-02: closes and ends are placed AFTER the phrases already queued, before this event's own phrase.
    if (event.type === "cmd_end") await this.applyCmdEnd(ctx, event);
    else if (event.type === "state") this.closeOnState(ctx, event, before);
    else if (event.type === "sub_stop") this.closeOnSubStop(ctx, event);
    this.queueActivity(ctx, event, stored);
    this.recordTool(ctx, event, phrase, stored);
    return "accepted";
  }

  /**
   * ALY-216 BR-09, D-04: the phrase of an accepted `tool` / `sub_tool` event when valid, else null. An invalid one
   * (present, not null and not a valid string) is counted and dropped, never echoed; on any other event type it is ignored.
   */
  private acceptedActivity(ctx: AgentRunEventContext, event: IngestEventDto, activity: unknown): string | null {
    // An explicit null means "no phrase", like an absent one: not counted.
    if (activity === undefined || activity === null || (event.type !== "tool" && event.type !== "sub_tool")) return null;
    if (isAgentActivity(activity)) return activity;
    ctx.activityRejected++;
    return null;
  }

  /**
   * ALY-216 BR-01, AC-03: called only for an accepted event, in seq order. A labelled `tool` replaces the main-session
   * entry; a labelled `sub_tool` replaces the entry of a subagent known to the run (one first seen through it
   * included, D-14). Unlabelled events change nothing. The entry is replaced as a whole (BR-10): a newer labelled
   * event without a valid phrase leaves activity null.
   */
  private recordTool(ctx: AgentRunEventContext, event: IngestEventDto, activity: string | null, stored: StoredPhrase | null): void {
    if (event.tool === undefined) return;
    if (event.type === "tool") {
      ctx.tools.set(MAIN_TOOL_KEY, { tool: event.tool, at: event.at, activity, phrases: [] });
      return;
    }
    if (event.type !== "sub_tool" || !event.sub) return;
    const sub = ctx.subs ? newestSegment(ctx.subs, event.sub.id) : undefined;
    if (!sub) return;
    // ALY-262: the label is replaced as a whole (BR-10) but the accepted phrases of the batch accumulate, in order.
    // ALY-262.7: the entry is the segment row (its id, agent key and segment), so a resumed segment never inherits the older one's.
    const phrases = [...(ctx.tools.get(sub.id)?.phrases ?? []), ...(stored ? [{ at: event.at, text: stored.text, ...(event.tu !== undefined && { tu: event.tu }) }] : [])];
    ctx.tools.set(sub.id, {
      subagentId: sub.id,
      agentKey: sub.clientAgentId,
      segment: sub.segment,
      segKey: segKey(sub.clientAgentId, sub.segment),
      tool: event.tool,
      at: event.at,
      activity,
      phrases,
    });
  }

  /**
   * ALY-262 AC-03, AC-10, BR-03: the phrase of an accepted `sub_tool` as it is stored: normalized and scrubbed, with its
   * verb, or null when Detailed Live is off (counted as `setting_off`, never stored) or the scrub leaves nothing. It does
   * not take the per-run text budget (A1): it is bounded by the batch size, the 50 stored and the run-level rate later.
   */
  private storableActivity(ctx: AgentRunEventContext, phrase: string, countTextReject: boolean): StoredPhrase | null {
    if (!ctx.textsAllowed) {
      this.reject(ctx, "setting_off");
      return null;
    }
    const text = scrubActivityPhrase(phrase);
    if (text === null) {
      // ALY-262.8: a main-session phrase the scrub empties is dropped silently from the trail (it is still pushed as
      // before), so the ALY-216 reject counters of main-session tools stay unchanged.
      if (countTextReject) this.reject(ctx, "text");
      return null;
    }
    return { text, verb: activityVerb(text) };
  }

  /**
   * ALY-268 AC-02: a `cmd_end` ends the activity item with its `tu` on the run's trail, or on the step named by `sub`
   * (a step this run does not know is ignored). Nothing is stored while Detailed Live is off or without a `tu`. The
   * request layer is told in every case (after the commit).
   */
  private async applyCmdEnd(ctx: AgentRunEventContext, event: IngestEventDto): Promise<void> {
    // seq and at let the request layer apply the "after the open" rule to an `h` match (D-01).
    ctx.terminations.push({
      reason: "cmd_end",
      ...(event.tu !== undefined && { tu: event.tu }),
      ...(event.h !== undefined && { h: event.h }),
      seq: event.seq,
      at: event.at,
    });
    if (event.tu === undefined || !ctx.textsAllowed) return;
    const op: ActivityOp = { tu: event.tu, ok: event.ok ?? null, end: event.at, after: 0 };
    if (event.sub) {
      const subs = await this.loadSubagents(ctx);
      const sub = newestSegment(subs, event.sub.id);
      if (!sub) return;
      sub.activityOps.push({ ...op, after: sub.activityPending.length });
      ctx.touchedSubagentIds.add(sub.id);
      return;
    }
    ctx.runActivityOps.push({ ...op, after: ctx.runActivityPending.length });
  }

  /**
   * ALY-268 AC-02: Stop (idle), error, session end and any flip out of working to another NON-waiting state close the open
   * items (a `tu`, no `end`) of the run and its steps with `end` = the event's time and ok null (done at the flush). A flip
   * to waiting_input closes nothing: the call that asked for the permission is still pending and its real `cmd_end` comes.
   * Request termination is separate (D-01): `stop` / `session_end` as before, and `left_waiting_input` (with the seq) when
   * the run was in waiting_input before this event and the event's state is not; nothing for any other flip.
   */
  private closeOnState(ctx: AgentRunEventContext, event: IngestEventDto, before: RunMachineState): void {
    const next = event.state;
    if (next === undefined) return;
    if (next === "ended") ctx.terminations.push({ reason: "session_end" });
    else if (next === "idle") ctx.terminations.push({ reason: "stop" });
    if (before.state === "waiting_input" && next !== "waiting_input") {
      ctx.terminations.push({ reason: "left_waiting_input", seq: event.seq });
    }
    if (next === "working" || next === "started" || next === "waiting_input") return;
    const closes = next === "idle" || next === "ended" || next === "error" || before.state === "working";
    if (closes && ctx.textsAllowed && !ctx.closeAt.includes(event.at) && ctx.closeAt.length < MAX_CLOSE_TIMES) ctx.closeAt.push(event.at);
  }

  /** ALY-268 AC-02: a SubagentStop closes the open items of that step (at the flush); the request layer is told. */
  private closeOnSubStop(ctx: AgentRunEventContext, event: IngestEventDto): void {
    ctx.terminations.push({ reason: "sub_stop" });
    if (!ctx.textsAllowed || !event.sub || !ctx.subs) return;
    const sub = newestSegment(ctx.subs, event.sub.id);
    if (sub && !sub.closeAt.includes(event.at) && sub.closeAt.length < MAX_CLOSE_TIMES) sub.closeAt.push(event.at);
  }

  /**
   * ALY-268 AC-02: writes a step's or the run's pending phrases and ends in the order they happened: each end runs
   * after the phrases queued before it. The batch's ingest time goes along only when a phrase carries a `tu` (a stored
   * tombstone may be waiting for it).
   */
  private async flushActivity(
    ctx: AgentRunEventContext,
    pending: ActivityPhrase[],
    ops: ActivityOp[],
    io: {
      append: (phrases: ActivityPhrase[], receivedAt?: Date) => Promise<void>;
      end: (e: ActivityEnd) => Promise<void>;
    },
  ): Promise<void> {
    let done = 0;
    const appendUpTo = async (upTo: number): Promise<void> => {
      if (upTo <= done) return;
      const chunk = pending.slice(done, upTo);
      done = upTo;
      await (chunk.some((p) => p.tu !== undefined) ? io.append(chunk, ctx.now) : io.append(chunk));
    };
    for (const op of ops) {
      await appendUpTo(op.after);
      await io.end({
        tu: op.tu,
        end: op.end,
        ok: op.ok,
        until: new Date(ctx.now.getTime() + AGENT_CMD_END_TOMBSTONE_MS).toISOString(),
        now: ctx.now.toISOString(),
      });
    }
    await appendUpTo(pending.length);
  }

  /** ALY-262 AC-03: queues the stored phrase on the step; the flush appends the whole queue in one write. */
  private queueActivity(ctx: AgentRunEventContext, event: IngestEventDto, stored: StoredPhrase | null): void {
    if (stored === null) return;
    // ALY-262.8 AC-11: a main-session phrase goes to the run's trail (the one-per-second rule is decided in the write).
    if (event.type === "tool") {
      ctx.runActivityPending.push({ at: event.at, text: stored.text, verb: stored.verb, ...(event.tu !== undefined && { tu: event.tu }) });
      return;
    }
    if (event.type !== "sub_tool" || !event.sub) return;
    const sub = ctx.subs ? newestSegment(ctx.subs, event.sub.id) : undefined;
    if (!sub) return;
    sub.activityPending.push({ at: event.at, text: stored.text, verb: stored.verb, ...(event.tu !== undefined && { tu: event.tu }) });
  }

  /**
   * Distinct key sets of the batch (bind: spec+task; sub_start, sub_tool, sub_stop: task alone), in seq order, capped at
   * MAX_BINDING_KEY_SETS_PER_BATCH; resolved one after the other (one pool connection at a time).
   */
  private async resolveBatchKeys(
    principal: AgentRunPrincipal,
    events: IngestEventDto[],
  ): Promise<Map<string, AgentRunBindingResolution>> {
    const sets = new Map<string, AgentRunBindingKeys>();
    for (const event of [...events].sort((x, y) => x.seq - y.seq)) {
      let keys: AgentRunBindingKeys | null = null;
      if (event.type === "bind" && event.bind && (event.bind.spec || event.bind.task)) {
        keys = { spec: event.bind.spec, task: event.bind.task };
      } else if (isSubagentEvent(event.type) && event.sub?.task) {
        keys = { task: event.sub.task };
      }
      if (keys && sets.size < MAX_BINDING_KEY_SETS_PER_BATCH) sets.set(bindingKeyOf(keys), keys);
    }
    const out = new Map<string, AgentRunBindingResolution>();
    for (const [id, keys] of sets) {
      out.set(id, await this.binding.resolve({ tenantId: principal.tenantId, userId: principal.userId }, keys));
    }
    return out;
  }

  private resolved(ctx: AgentRunEventContext, keys: AgentRunBindingKeys): AgentRunBindingResolution {
    return ctx.resolutions.get(bindingKeyOf(keys)) ?? { bound: false };
  }

  /**
   * BR-05: a resolved binding replaces the held one only from a source of equal or higher strength. An unresolved
   * key stores nothing and writes nothing (no history row either, so a key's existence is never recorded). The
   * history row carries source, role and mode only: spec and task keys are derived by join, never stored.
   */
  private async applyBind(
    ctx: AgentRunEventContext,
    bind: NonNullable<IngestEventDto["bind"]>,
    history: HistoryDraft[],
  ): Promise<void> {
    // Role and mode are not content and never reveal a key: kept even when no key resolves.
    // ALY-278 D-10: a held `bridge` is never replaced by another role. D-11: a held mode is replaced only by a
    // `skill` bind (whatever binding_source is held); a null mode may be set by any source.
    if (bind.role !== undefined && bind.role !== ctx.binding.role && ctx.binding.role !== "bridge") {
      ctx.binding.role = bind.role;
      ctx.binding.metaDirty = true;
    }
    if (
      bind.mode !== undefined &&
      bind.mode !== ctx.binding.bridgeMode &&
      (ctx.binding.bridgeMode === null || bind.source === "skill")
    ) {
      ctx.binding.bridgeMode = bind.mode;
      ctx.binding.metaDirty = true;
    }
    if (!bind.spec && !bind.task) return;
    const resolved = this.resolved(ctx, { spec: bind.spec, task: bind.task });
    if (!resolved.bound || !resolved.specId) return;
    ctx.touchedSpecIds.add(resolved.specId);
    const held = ctx.binding.source as AgentBindSource | null;
    if (ctx.binding.specId !== null && held !== null && BIND_STRENGTH[bind.source] < BIND_STRENGTH[held]) return;
    if (
      ctx.binding.specId === resolved.specId &&
      ctx.binding.taskId === (resolved.taskId ?? null) &&
      ctx.binding.source === bind.source
    ) {
      return;
    }
    ctx.binding = {
      specId: resolved.specId,
      taskId: resolved.taskId ?? null,
      projectId: resolved.projectId ?? null,
      teamId: resolved.teamId ?? null,
      source: bind.source,
      dirty: true,
      role: ctx.binding.role,
      bridgeMode: ctx.binding.bridgeMode,
      metaDirty: ctx.binding.metaDirty,
    };
    history.push({
      kind: "bind",
      payload: buildHistoryPayload("bind", {
        source: bind.source,
        role: bind.role === undefined ? undefined : ctx.binding.role,
        mode: bind.mode === undefined ? undefined : ctx.binding.bridgeMode,
      }),
    });
  }

  /**
   * BR-11, ALY-262.7 D-05, D-16: step rows keyed by (run, client id, segment), at most MAX_SUBAGENTS_PER_RUN (128) per run,
   * the last RESERVED_NEW_AGENT_ROWS (16) kept for NEW agent ids. ALY-216 BR-11, D-14: an id first seen through sub_tool /
   * sub_stop is recorded like a sub_start, so only an id refused by this cap stays unknown. A resumed event that would
   * open a segment is dropped (counted as `segment_cap`) when the agent already holds 8 segments or the run holds 112 rows.
   */
  private async subagentCapReached(ctx: AgentRunEventContext, event: IngestEventDto): Promise<boolean> {
    if (!event.sub) return false;
    const subs = await this.loadSubagents(ctx);
    const newest = newestSegment(subs, event.sub.id);
    if (newest === undefined) return subs.size >= MAX_SUBAGENTS_PER_RUN;
    if (!opensSegment(event, newest)) return false;
    if (newest.segment + 1 >= MAX_SEGMENTS_PER_AGENT || subs.size >= MAX_SUBAGENTS_PER_RUN - RESERVED_NEW_AGENT_ROWS) {
      this.reject(ctx, "segment_cap");
      return true;
    }
    return false;
  }

  private reject(ctx: AgentRunEventContext, reason: AgentRejectReason): void {
    ctx.rejected.set(reason, (ctx.rejected.get(reason) ?? 0) + 1);
  }

  /**
   * ALY-257 BR-01, BR-03, AC-19: the scrubbed text to store, or null when it is dropped (setting off, scrubbing leaves
   * nothing, per-run window cap). A drop is counted by reason; the value is never logged.
   */
  private acceptText(ctx: AgentRunEventContext, raw: unknown, scrub: (input: unknown) => string | null = scrubText): string | null {
    if (raw === undefined) return null;
    if (!ctx.textsAllowed) {
      this.reject(ctx, "setting_off");
      return null;
    }
    const scrubbed = scrub(raw);
    if (scrubbed === null) {
      this.reject(ctx, "text");
      return null;
    }
    const nowMs = ctx.now.getTime();
    let window = this.textWindows.get(ctx.run.id);
    if (!window || nowMs - window.start >= EVENT_RATE_WINDOW_MS) {
      window = { start: nowMs, count: 0 };
      this.textWindows.delete(ctx.run.id);
      this.textWindows.set(ctx.run.id, window);
      if (this.textWindows.size > MAX_TEXT_WINDOWS) {
        const oldest = this.textWindows.keys().next().value;
        if (oldest !== undefined) this.textWindows.delete(oldest);
      }
    }
    if (takeTextBudget(window.count, 1).granted === 0) {
      this.reject(ctx, "rate_cap");
      return null;
    }
    window.count++;
    return scrubbed;
  }

  /**
   * ALY-262 AC-07, D-04, D-15: a `label` event. The text is gated and budgeted like every Live text (dropped and counted
   * when Detailed Live is off), scrubbed and cut to 60 characters; the working directory basename rides with it. Within
   * a batch the same or a better source replaces the pending label; the write is conditional on the stored source too.
   * It writes no history row: labels live on the run.
   */
  private applyLabel(ctx: AgentRunEventContext, raw: NonNullable<IngestEventDto["label"]>): void {
    const text = this.acceptText(ctx, raw.text, (input) => scrubShortText(input, AGENT_LIMITS.maxLabelLength));
    if (text === null) return;
    const pending = ctx.label ?? null;
    if (pending !== null && LABEL_RANK[raw.source] < LABEL_RANK[pending.source]) return;
    ctx.label = { text, source: raw.source, cwdBase: raw.cwd === undefined ? null : scrubCwdBase(raw.cwd) };
  }

  /** ALY-257 D-02, D-11: the chips, attempt, next step, gate and outcome code of a first `sub_stop`, each dropped on its own. */
  private applyStopFields(ctx: AgentRunEventContext, s: TrackedSubagent, event: IngestEventDto): void {
    const sub = event.sub;
    if (!sub) return;
    const summary = this.acceptText(ctx, sub.summary);
    if (summary !== null) setCrew(s, "summary", summary);
    if (sub.attempt !== undefined) {
      if (Number.isInteger(sub.attempt) && sub.attempt >= 0 && sub.attempt <= AGENT_LIMITS.maxAttempt) setCrew(s, "attempt", sub.attempt);
      else this.reject(ctx, "int");
    }
    if (sub.next !== undefined) {
      if (NEXT_STEPS.has(sub.next)) setCrew(s, "nextStep", sub.next);
      else this.reject(ctx, "enum");
    }
    if (sub.checks !== undefined) {
      const checks = counters(sub.checks, AGENT_CHECK_KEYS);
      if (checks) setCrew(s, "checks", checks);
      else this.reject(ctx, "int");
    }
    if (sub.findings !== undefined) {
      const findings = counters(sub.findings, AGENT_FINDING_KEYS);
      if (findings) setCrew(s, "findings", { ...findings });
      else this.reject(ctx, "int");
    }
    if (sub.gate !== undefined) {
      const owner = GATES.has(sub.gate) ? AGENT_SUB_GATE_ROLE[sub.gate as keyof typeof AGENT_SUB_GATE_ROLE] : undefined;
      if (owner !== undefined && owner === s.role) setCrew(s, "gate", sub.gate);
      else this.reject(ctx, "gate");
    }
    if (sub.phase !== undefined) {
      if (SUB_PHASES.has(sub.phase)) setCrew(s, "phase", sub.phase);
      else this.reject(ctx, "enum");
    }
    if (event.code !== undefined) {
      if (SUB_STOP_CODES.has(event.code)) setCrew(s, "outcomeCode", event.code);
      else this.reject(ctx, "enum");
    }
  }

  /**
   * ALY-262 AC-06, D-03: a `sub_stop` desc fills the step description only while the step has none (a description set by
   * sub_start is never overwritten and spends no text budget), with the sub_start scrub; a scrub that leaves nothing is
   * no description. A step inserted in this batch carries it in its insert; a stored one gets one conditional update.
   */
  private applyStopDesc(ctx: AgentRunEventContext, s: TrackedSubagent, raw: unknown): void {
    if (raw === undefined || s.description !== null) return;
    const desc = this.acceptText(ctx, raw);
    if (desc === null) return;
    s.description = desc;
    if (!s.fresh) s.descFill = desc;
  }

  private async applySubagent(ctx: AgentRunEventContext, event: IngestEventDto, history: HistoryDraft[]): Promise<void> {
    const sub = event.sub;
    if (!sub) return;
    const subs = await this.loadSubagents(ctx);
    let existing = newestSegment(subs, sub.id);
    // ALY-262.7 AC-09: a resumed sub_tool / sub_stop for an ended newest segment opens the next one (cap checked in applyEvent).
    const opening = opensSegment(event, existing);
    const nextSegment = opening && existing ? existing.segment + 1 : 0;
    if (opening) existing = undefined;
    const touch = (s: TrackedSubagent): void => {
      s.lastEventAt = ctx.now;
      s.dirty = true;
    };
    // AC-22, ALY-257 D-11: the task id is stored only when the user may read that task; the key is never stored.
    const resolvedTask = sub.task ? this.resolved(ctx, { task: sub.task }) : null;
    const taskId = resolvedTask?.bound && resolvedTask.taskId ? resolvedTask.taskId : null;
    // D-24: a resolved (readable) task key puts its spec in the run's spec set; an unresolvable one leaves no row.
    if (resolvedTask?.bound && taskId !== null && resolvedTask.specId) ctx.touchedSpecIds.add(resolvedTask.specId);

    if (!existing) {
      // ALY-216 BR-11, D-14: a sub_tool / sub_stop first seen for this run records the subagent (the cap was checked
      // in applyEvent) with one sub_start history row; a sub_stop then ends it below, as for a known subagent.
      const role = deriveSubagentRole(sub.type);
      const created: TrackedSubagent = {
        id: randomUUID(),
        clientAgentId: sub.id,
        segment: nextSegment,
        agentType: sub.type,
        role,
        state: "running",
        outcome: null,
        endedAt: null,
        lastTool: null,
        lastEventAt: ctx.now,
        taskId,
        outcomeCode: null,
        description: null,
        summary: null,
        attempt: null,
        nextStep: null,
        checks: null,
        findings: null,
        gate: null,
        phase: null,
        taskFill: null,
        startedAt: event.type === "sub_start" ? ctx.now : new Date(Date.parse(event.at)),
        fresh: true,
        dirty: true,
        activityPending: [],
        activityOps: [],
        closeAt: [],
        descFill: null,
        patch: {},
      };
      if (event.type === "sub_start") created.description = this.acceptText(ctx, sub.desc);
      ctx.touchedSubagentIds.add(created.id);
      subs.set(segKey(sub.id, nextSegment), created);
      history.push({
        kind: "sub_start",
        payload: buildHistoryPayload("sub_start", { sub: sub.id, type: sub.type, role }),
      });
      if (event.type === "sub_start") return;
      existing = created;
    } else if (taskId !== null && existing.taskId === null) {
      // ALY-262.9 AC-14, BR-04: the first accepted key wins on sub_start, sub_tool and sub_stop; a stored step is filled
      // by one conditional update (task is NULL), never overwritten.
      existing.taskId = taskId;
      if (!existing.fresh) existing.taskFill = taskId;
    }

    if (event.type === "sub_start") {
      // A stopped step is never reopened and keeps its result; the first desc of a running one wins.
      if (existing.state === "running" && existing.description === null && !existing.fresh) {
        const desc = this.acceptText(ctx, sub.desc);
        if (desc !== null) setCrew(existing, "description", desc);
      }
      touch(existing);
      ctx.touchedSubagentIds.add(existing.id);
    } else if (event.type === "sub_tool") {
      if (event.tool !== undefined) existing.lastTool = event.tool;
      touch(existing);
      ctx.touchedSubagentIds.add(existing.id);
    } else if (event.type === "sub_stop") {
      touch(existing);
      ctx.touchedSubagentIds.add(existing.id);
      this.applyStopDesc(ctx, existing, sub.desc);
      if (existing.state === "running") {
        existing.state = "ended";
        existing.outcome = sub.outcome ?? "unknown";
        existing.endedAt = ctx.now;
        this.applyStopFields(ctx, existing, event);
        if (!existing.fresh) existing.patch.onlyIfRunning = true;
        history.push({
          kind: "sub_stop",
          payload: buildHistoryPayload("sub_stop", { sub: sub.id, type: existing.agentType, outcome: existing.outcome }),
        });
      }
    }
    return;
  }

  private async loadSubagents(ctx: AgentRunEventContext): Promise<Map<string, TrackedSubagent>> {
    if (!ctx.subs) {
      const { tenantId, userId } = ctx.principal;
      const rows = await this.repository.listSubagents(ctx.tx, tenantId, userId, ctx.run.id);
      ctx.subs = new Map(
        rows.map((r) => [
          segKey(r.clientAgentId, r.segment ?? 0),
          {
            ...r,
            segment: r.segment ?? 0,
            taskId: r.taskId ?? null,
            outcomeCode: r.outcomeCode ?? null,
            description: r.description ?? null,
            summary: null,
            attempt: null,
            nextStep: null,
            checks: null,
            findings: null,
            gate: null,
            phase: null,
            taskFill: null,
            startedAt: ctx.now,
            fresh: false,
            dirty: false,
            activityPending: [],
            activityOps: [],
            closeAt: [],
            descFill: null,
            patch: {},
          },
        ]),
      );
    }
    return ctx.subs;
  }

  /** Writes what the batch accumulated: new subagents (1 insert), changed ones, history and its trim (AC-23). */
  private async flush(ctx: AgentRunEventContext): Promise<void> {
    const { tx, run, now } = ctx;
    const { tenantId, userId } = ctx.principal;
    if (ctx.touchedSpecIds.size > 0) {
      // D-24: the run's spec set; last_seen_at moves at most once per RUN_SPEC_TOUCH_INTERVAL_MS (decided in the write).
      await this.repository.touchRunSpecs(tx, tenantId, userId, run.id, [...ctx.touchedSpecIds], now);
      // ALY-262 AC-02, D-10: a spec that is not the newest touch of the run moves at once (A, B, A leaves A newest).
      await this.repository.bumpSupersededRunSpecs(tx, tenantId, userId, run.id, [...ctx.touchedSpecIds], now);
    }
    if (ctx.subs) {
      const tracked = [...ctx.subs.values()];
      const fresh = tracked.filter((s) => s.fresh);
      if (fresh.length > 0) {
        await this.repository.insertSubagents(
          tx,
          tenantId,
          userId,
          run.id,
          fresh.map((s) => ({
            id: s.id,
            clientAgentId: s.clientAgentId,
            segment: s.segment,
            agentType: s.agentType,
            role: s.role,
            state: s.state,
            startedAt: s.startedAt,
            outcome: s.outcome,
            endedAt: s.endedAt,
            lastTool: s.lastTool,
            lastEventAt: s.lastEventAt,
            taskId: s.taskId,
            outcomeCode: s.outcomeCode,
            description: s.description,
            summary: s.summary,
            attempt: s.attempt,
            nextStep: s.nextStep,
            checks: s.checks,
            findings: s.findings,
            gate: s.gate,
            phase: s.phase,
          })),
        );
      }
      for (const s of tracked.filter((t) => !t.fresh && t.dirty)) {
        await this.repository.updateSubagent(tx, tenantId, userId, run.id, s.id, {
          state: s.state,
          outcome: s.outcome,
          endedAt: s.endedAt,
          lastTool: s.lastTool,
          lastEventAt: s.lastEventAt,
          ...s.patch,
        });
      }
      // ALY-262.9 AC-14: the conditional task fill-in of a stored step that has none.
      for (const s of tracked.filter((t) => !t.fresh && t.taskFill !== null)) {
        await this.repository.fillSubagentTask(tx, tenantId, userId, run.id, s.id, s.taskFill as string);
      }
      // ALY-262 AC-06: the conditional description fill-in of a stored step (never part of the generic patch).
      for (const s of tracked.filter((t) => !t.fresh && t.descFill !== null)) {
        await this.repository.fillSubagentDescription(tx, tenantId, userId, run.id, s.id, s.descFill as string);
      }
      // ALY-262 AC-03, AC-10: one statement per step appends the batch's phrases and updates its verbs (after the insert).
      for (const s of tracked.filter((t) => t.activityPending.length > 0 || t.activityOps.length > 0 || t.closeAt.length > 0)) {
        await this.flushActivity(ctx, s.activityPending, s.activityOps, {
          append: (phrases, receivedAt) =>
            receivedAt === undefined
              ? this.repository.appendSubagentActivity(tx, tenantId, userId, run.id, s.id, phrases)
              : this.repository.appendSubagentActivity(tx, tenantId, userId, run.id, s.id, phrases, receivedAt),
          end: (e) => this.repository.endSubagentActivityItem(tx, tenantId, userId, run.id, s.id, e),
        });
        for (const end of s.closeAt) await this.repository.closeSubagentOpenActivity(tx, tenantId, userId, run.id, s.id, end);
      }
    }
    if (ctx.label) await this.repository.setRunLabel(tx, tenantId, userId, run.id, ctx.label);
    if (ctx.runActivityPending.length > 0 || ctx.runActivityOps.length > 0) {
      await this.flushActivity(ctx, ctx.runActivityPending, ctx.runActivityOps, {
        append: (phrases, receivedAt) =>
          receivedAt === undefined
            ? this.repository.appendRunActivity(tx, tenantId, userId, run.id, phrases)
            : this.repository.appendRunActivity(tx, tenantId, userId, run.id, phrases, receivedAt),
        end: (e) => this.repository.endRunActivityItem(tx, tenantId, userId, run.id, e),
      });
    }
    // ALY-268 AC-02: last of the activity writes, so every item of the batch exists before a Stop / session end / flip closes it.
    for (const end of ctx.closeAt) await this.repository.closeRunOpenActivity(tx, tenantId, userId, run.id, end);
    if (ctx.history.length > 0) {
      await this.repository.insertHistory(tx, tenantId, userId, run.id, now, ctx.history);
      await this.repository.trimHistory(tx, tenantId, userId, run.id, MAX_HISTORY_ROWS_PER_RUN);
    }
  }
}
