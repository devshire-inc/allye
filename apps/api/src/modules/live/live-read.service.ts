import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { ClientModule, ModuleAction } from "@prisma/client";
import { PermissionsService } from "../../access/permissions/permissions.service.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import {
  AGENT_ACTIVITY_VERBS,
  AGENT_ACTIVITY_VERB_CEILING,
  AGENT_SUB_PHASES,
  AGENT_BIND_MODES,
  AGENT_BIND_ROLES,
  AGENT_BIND_SOURCES,
  AGENT_CLIENT_END_REASONS,
  AGENT_CLIENT_KINDS,
  AGENT_GATES,
  AGENT_LABEL_SOURCES,
  AGENT_LIMITS,
  AGENT_PATTERNS,
  AGENT_RUN_STATES,
  AGENT_SERVER_END_REASONS,
  AGENT_STATE_CODES,
  AGENT_SUB_NEXT,
  AGENT_SUB_OUTCOMES,
  AGENT_SUBAGENT_ROLES,
} from "../agent-runs/agent-run-vocabulary.js";
import { scrubText } from "../agent-runs/agent-run-text-scrub.js";
import { AGENT_RUN_RETENTION_MS } from "../agent-runs/agent-runs.sweeper.js";
import { AGENT_RUN_TEXTS, scrubActivityPhrase, scrubShortText, type AgentRunTextsPort } from "../agent-runs/agent-runs.service.js";
import {
  LIVE_EVENTS_LIMIT,
  LiveRepository,
  type LiveEventRow,
  type LiveRunRow,
  type LiveRunSpecRow,
  type LiveSpecRow,
  type LiveSpecTaskRow,
  type LiveSubagentRow,
} from "./infrastructure/live.repository.js";
import { normalizeDeviceName } from "./live-device-name.js";
import { computeAttention, computeStale, selectSubagents, selectWindow, WINDOW_AFTER_END_MS } from "./live-rules.js";

/** Closed vocabularies of the v1 contract (D-01). Names, fields and enumerations are frozen; additions are additive. */
export const LIVE_END_REASONS = [...AGENT_CLIENT_END_REASONS, ...AGENT_SERVER_END_REASONS] as const;
export const LIVE_NOTE_CODES = [...AGENT_STATE_CODES, "frontier_blocked"] as const;
export const LIVE_SUBAGENT_STATES = ["running", "ended", "lost"] as const;
export const LIVE_ATTENTIONS = ["needs_you", "error", "blocked"] as const;
export const LIVE_EVENT_KINDS = ["state", "sub_start", "sub_stop", "gate", "bind", "task"] as const;
export const LIVE_TASK_STATUSES = ["todo", "in_progress", "in_review", "done", "cancelled"] as const;

export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number];

export type LiveBinding =
  | null
  | { hidden: true }
  | {
      epic: { key: string; title: string } | null;
      spec: { key: string; title: string };
      taskKey: string | null;
      source: (typeof AGENT_BIND_SOURCES)[number];
    };

export interface LiveSubagent {
  /** The step SEGMENT row id (`agent_subagents.id`): stable, and the `subagentId` of `live.tool` for this segment. */
  id: string;
  /** ALY-262.7: the agent id the plugin reported (`client_agent_id`), shared by every segment of the agent. */
  agentKey: string;
  /** ALY-262.7: the step segment of the agent, 0 first; the previous segment of the agent is `segment - 1` with the same `agentKey`. */
  segment: number;
  type: string | null;
  role: (typeof AGENT_SUBAGENT_ROLES)[number] | null;
  taskKey: string | null;
  state: (typeof LIVE_SUBAGENT_STATES)[number];
  outcome: (typeof AGENT_SUB_OUTCOMES)[number] | null;
  outcomeCode: string | null;
  startedAt: string;
  endedAt: string | null;
  tool: string | null;
  /** ALY-257 D-06: texts (null unless the owner's interactive session may see them) and chips. */
  desc: string | null;
  summary: string | null;
  attempt: number | null;
  next: (typeof AGENT_SUB_NEXT)[number] | null;
  checks: LiveChecks | null;
  findings: LiveFindings | null;
  gate: (typeof AGENT_GATES)[number] | null;
  /**
   * ALY-262 AC-05, D-02: the step's activity phrases, oldest to newest, at most 50. null unless the owner's interactive
   * session may see texts (Detailed Live on) and the step is readable; `[]` when allowed and none stored.
   */
  activity: LiveActivityItem[] | null;
  /** ALY-262.10 AC-12: the stop phase of a stage or publish step. */
  phase: (typeof AGENT_SUB_PHASES)[number] | null;
  /** ALY-262.10 AC-10: sum of the verb counts; 0 unless texts are allowed (Detailed Live on) and the step is readable. */
  activityCount: number;
  /** ALY-262.10 AC-10: `[{verb, n}]` in first-occurrence order; `[]` under the same gate. */
  activityVerbs: LiveActivityVerb[];
}

export interface LiveActivityItem {
  at: string;
  text: string;
  /** ALY-268 AC-02: the hook tool_use_id of the call, when the plugin sent one. */
  tu?: string;
  /** ALY-268 AC-02: when the call ended (absent while it is open); `ok` is the outcome, null when unknown (a closed-by-Stop item). */
  end?: string;
  ok?: boolean | null;
}

export interface LiveActivityVerb {
  verb: (typeof AGENT_ACTIVITY_VERBS)[number];
  n: number;
}

export interface LiveChecks {
  ok: number;
  run: number;
}
export interface LiveFindings {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface LiveRun {
  id: string;
  shortId: string | null;
  agentKind: (typeof AGENT_CLIENT_KINDS)[number];
  deviceName: string;
  role: (typeof AGENT_BIND_ROLES)[number];
  mode: (typeof AGENT_BIND_MODES)[number] | null;
  state: (typeof AGENT_RUN_STATES)[number];
  stateSince: string;
  startedAt: string;
  lastEventAt: string;
  endedAt: string | null;
  endReason: (typeof LIVE_END_REASONS)[number] | null;
  stale: boolean;
  tool: string | null;
  noteCode: (typeof LIVE_NOTE_CODES)[number] | null;
  attention: (typeof LIVE_ATTENTIONS)[number] | null;
  binding: LiveBinding;
  gates: (typeof AGENT_GATES)[number][];
  returnedCount: number;
  /** ALY-257 D-12: at most LIVE_SPEC_KEYS_MAX readable keys, last touch first (ALY-262 D-01). */
  specKeys: string[];
  /** ALY-262 AC-08, D-04: the session label, its source and the working directory basename; null when absent or texts are not allowed. */
  label: string | null;
  labelSource: (typeof AGENT_LABEL_SOURCES)[number] | null;
  cwdBase: string | null;
  /** ALY-262 AC-13: state transitions of the run; a counter, not gated. */
  stateFlips: number;
  /** ALY-262 AC-16: the pull request number the run reported on a gates event; metadata, not gated, null when absent. */
  pr: number | null;
  /** ALY-262 AC-11: the run-level trail, oldest to newest, at most 50; null unless the owner's interactive session may see texts. */
  activity: LiveActivityItem[] | null;
  subagents: LiveSubagent[];
}

export interface LiveSpecTask {
  key: string;
  title: string;
  status: (typeof LIVE_TASK_STATUSES)[number];
  blocked: boolean;
  position: number;
  /** Anchor ids only (ALY-257 D-06), at most LIVE_TASK_REFS_MAX. */
  refs: string[];
  dependsOn: { key: string; status: (typeof LIVE_TASK_STATUSES)[number] }[];
}

export interface LiveSpec {
  key: string;
  projectKey: string;
  title: string;
  epic: { key: string; title: string } | null;
  apps: string[];
  prLinked: boolean;
  tasks: LiveSpecTask[];
}

/** ALY-257 D-06: the one event shape, built by `toEvent` for the snapshot, the push and the events page. */
export interface LiveEvent {
  id: string;
  at: string;
  createdAt: string;
  runId: string;
  kind: LiveEventKind;
  state?: (typeof AGENT_RUN_STATES)[number];
  subId?: string;
  role?: (typeof AGENT_SUBAGENT_ROLES)[number];
  subType?: string;
  outcome?: (typeof AGENT_SUB_OUTCOMES)[number];
  outcomeCode?: string;
  taskKey: string | null;
  gate?: string;
  tool?: string;
  /** `task` rows. */
  from?: (typeof LIVE_TASK_STATUSES)[number];
  to?: (typeof LIVE_TASK_STATUSES)[number];
  /** sub_start only; texts need an allowed principal. */
  desc?: string;
  /** sub_stop only; texts need an allowed principal. */
  summary?: string;
  attempt?: number;
  next?: (typeof AGENT_SUB_NEXT)[number];
  checks?: LiveChecks;
  findings?: LiveFindings;
}

export interface LiveSnapshot {
  serverTime: string;
  runs: LiveRun[];
  specs: LiveSpec[];
  events: LiveEvent[];
}

/** Who is asking: only the verified principal, never a request value (BR-01). */
export interface LivePrincipal {
  tenantId: string;
  userId: string;
  /**
   * ALY-257 D-26: true only for an interactive session (web JWT) or the owner's own live channel. Absent or false
   * (PAT, MCP, hook, teammate token) means structured fields only: no texts, ever.
   */
  interactive?: boolean;
}

/** ALY-257 D-08, D-27: events page size, default and bounds. */
export const LIVE_EVENTS_PAGE_DEFAULT = 50;
export const LIVE_EVENTS_PAGE_MAX = 100;
const CURSOR_MAX_LENGTH = 512;
const CURSOR_ID_MAX_LENGTH = 64;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export interface LiveEventsPage {
  events: LiveEvent[];
  nextBefore: string | null;
  /** ALY-262 AC-15: every step segment of the run; the full `activity` only for running segments and the newest segment of each agent. */
  steps: LiveSubagent[];
  /** ALY-262 AC-15: the run-level trail (null when texts are not allowed). */
  run: { stateFlips: number; activity: LiveActivityItem[] | null; binding: LiveBinding; pr: number | null };
}

function runNotFound(): NotFoundException {
  return new NotFoundException({ code: "RUN_NOT_FOUND", message: "Run not found" });
}

function invalidCursor(): BadRequestException {
  return new BadRequestException({ code: "INVALID_CURSOR", message: "The cursor is not valid; use the value returned by the previous page" });
}

/** Opaque cursor (D-08): base64url of {run id, creation order key (received_at, ms), event id}. Values, never a row lookup. */
function encodeCursor(runId: string, row: { received_at: Date; id: string }): string {
  return Buffer.from(JSON.stringify({ r: runId, t: row.received_at.getTime(), i: row.id })).toString("base64url");
}

/** Strict decode: exact keys, same run, bounded integer time, bounded id. Anything else is INVALID_CURSOR. */
function decodeCursor(raw: string, runId: string): { receivedAt: Date; id: string } {
  if (raw.length === 0 || raw.length > CURSOR_MAX_LENGTH || !BASE64URL.test(raw)) throw invalidCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalidCursor();
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 3 || keys[0] !== "i" || keys[1] !== "r" || keys[2] !== "t") throw invalidCursor();
  const { r, t, i } = parsed as { r: unknown; t: unknown; i: unknown };
  if (r !== runId) throw invalidCursor();
  if (typeof t !== "number" || !Number.isSafeInteger(t)) throw invalidCursor();
  const receivedAt = new Date(t);
  if (Number.isNaN(receivedAt.getTime())) throw invalidCursor();
  if (typeof i !== "string" || i.length === 0 || i.length > CURSOR_ID_MAX_LENGTH) throw invalidCursor();
  return { receivedAt, id: i };
}

/** D-12: keys returned per run. */
export const LIVE_SPEC_KEYS_MAX = 8;
/** ALY-262 AC-05: most phrases served per step. */
export const LIVE_ACTIVITY_MAX = 50;
/** D-06, D-31: tasks per spec in the snapshot, and anchor ids per task. */
export const LIVE_SPEC_TASKS_MAX = 100;
export const LIVE_TASK_REFS_MAX = 12;
const ANCHOR_REF = /^[A-Z]{1,4}-[0-9]{1,3}$/;

const RESOLVED_TASK_STATUSES: ReadonlySet<string> = new Set(["done", "cancelled"]);
/** Same charset rules as ingest (AGENT_PATTERNS and the DB CHECKs): a stored value that fails is returned as null. */
const OUTCOME_CODE = /^[a-z][a-z_]{0,47}$/;

function matching(pattern: RegExp, value: unknown): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function iso(date: Date): string {
  return date.toISOString();
}

function payloadOf(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function toTaskStatus(value: string): LiveSpecTask["status"] {
  return (oneOf(LIVE_TASK_STATUSES, value) ?? "todo") as LiveSpecTask["status"];
}

/**
 * GET /api/live (ALY-202.2, D-01): the caller's own runs joined with the spec and task data they may read.
 *
 * Work is constant in the number of runs and tasks (AC-14): team membership, runs, subagents, history, task refs,
 * specs, readability and spec tasks are each ONE batched read, always issued. Readability is decided at read time
 * (BR-02) with the rule of the ingest binding; a run whose spec is not readable, soft-deleted or gone gets
 * `binding: {hidden:true}`, no spec entry and null task keys, and `attention` is computed as if unbound so
 * `blocked` can never leak. Gates and outcomes never reach attention, stale or the window (BR-14).
 */
@Injectable()
export class LiveReadService {
  constructor(
    private readonly repository: LiveRepository,
    private readonly access: ProjectAccessService,
    private readonly permissions: PermissionsService,
    @Optional() @Inject(AGENT_RUN_TEXTS) private readonly texts?: AgentRunTextsPort,
  ) {}

  /** D-23: the single gate for every returned text. Only an interactive principal asks; a failing lookup fails closed. */
  private async textsFor(principal: LivePrincipal): Promise<boolean> {
    if (principal.interactive !== true) return false;
    if (!this.texts) return true;
    try {
      return await this.texts.textsAllowed(principal.userId);
    } catch {
      return false;
    }
  }

  async read(principal: LivePrincipal, now: Date = new Date()): Promise<LiveSnapshot> {
    const { tenantId, userId } = principal;
    const teamIds = await this.repository.findTeamIds(tenantId, userId);

    const found = await this.repository.findRuns(tenantId, userId, new Date(now.getTime() - WINDOW_AFTER_END_MS));
    const runs = selectWindow(found.map((row) => ({ row, endedAt: row.ended_at })), now).map(({ row }) => row);
    const runIds = runs.map((run) => run.id);

    const [subagentRows, eventRows] = await Promise.all([
      this.repository.findSubagents(tenantId, runIds),
      this.repository.findRecentEvents(tenantId, userId, runIds),
    ]);
    return this.assemble(principal, teamIds, runs, subagentRows, eventRows, now);
  }

  /**
   * One run for the live push (ALY-202.6): the same D-01 run as the snapshot, without `subagents`, or null when the
   * run does not exist or is not the principal's (never trusts the id: the read is scoped by tenant, user and run).
   * The window does not apply; readability and attention are decided now, exactly as in `read`.
   */
  async readRun(principal: LivePrincipal, runId: string, now: Date = new Date()): Promise<Omit<LiveRun, "subagents"> | null> {
    const loaded = await this.loadOwnRun(principal, runId);
    if (!loaded) return null;
    const snapshot = await this.assemble(principal, loaded.teamIds, [loaded.run], loaded.subagents, [], now);
    const { subagents: _omit, ...run } = snapshot.runs[0];
    return run;
  }

  /** One subagent of an own run in D-01 shape (task key null when the binding is hidden), or null. */
  async readSubagent(principal: LivePrincipal, runId: string, subagentId: string, now: Date = new Date()): Promise<LiveSubagent | null> {
    const loaded = await this.loadOwnRun(principal, runId);
    const target = loaded?.subagents.find((row) => row.id === subagentId);
    if (!loaded || !target) return null;
    const snapshot = await this.assemble(principal, loaded.teamIds, [loaded.run], [target], [], now);
    return snapshot.runs[0].subagents[0] ?? null;
  }

  /** One history event of an own run in D-01 shape (task key null when hidden), or null. */
  async readEvent(principal: LivePrincipal, runId: string, eventId: string, now: Date = new Date()): Promise<LiveEvent | null> {
    const loaded = await this.loadOwnRun(principal, runId);
    if (!loaded) return null;
    const row = await this.repository.findEvent(principal.tenantId, principal.userId, runId, eventId);
    if (!row) return null;
    const snapshot = await this.assemble(principal, loaded.teamIds, [loaded.run], loaded.subagents, [row], now);
    return snapshot.events[0] ?? null;
  }

  /**
   * ALY-216 BR-03: whether a `live.tool` push may go out for this run (and subagent). ONE query scoped by tenant,
   * user and run: the run must be open and, when a subagent id is given, that subagent must belong to it. No snapshot
   * assembly. Never trusts the ids: a foreign, ended or missing run, or a subagent of another run, is false.
   */
  async readToolTarget(principal: LivePrincipal, runId: string, subagentId: string | null): Promise<boolean> {
    const row = await this.repository.findOpenToolRun(principal.tenantId, principal.userId, runId, subagentId);
    // Defense in depth: the repository filters by user, the row is checked again.
    return row !== null && row.id === runId;
  }

  /**
   * ALY-257 D-08, AC-10: one page of an own run's history, newest first. Order of checks: interactive principal,
   * then ownership/expiry (unknown, foreign and expired are one 404 RUN_NOT_FOUND), then the cursor, then the page.
   * Keyset on (received_at, id) compared by value, so a deleted cursor row or equal timestamps neither skip nor
   * repeat a row. Events go through the same builder and readability rules as the snapshot (toEvent via assemble);
   * texts only for an interactive owner with Detailed Live on (fail closed).
   */
  async readEventsPage(
    principal: LivePrincipal,
    runId: string,
    query: { before?: string; limit?: number },
    now: Date = new Date(),
  ): Promise<LiveEventsPage> {
    if (principal.interactive !== true) {
      throw new ForbiddenException({ code: "LIVE_PRINCIPAL_FORBIDDEN", message: "This credential cannot read Live." });
    }
    const { tenantId, userId } = principal;
    const limit = query.limit ?? LIVE_EVENTS_PAGE_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > LIVE_EVENTS_PAGE_MAX) {
      throw new BadRequestException({ code: "VALIDATION_FAILED", message: "Validation failed: limit must be an integer from 1 to 100" });
    }
    const [teamIds, run] = await Promise.all([
      this.repository.findTeamIds(tenantId, userId),
      this.repository.findRun(tenantId, userId, runId),
    ]);
    // Defense in depth: the repository filters by user, the row is checked again.
    if (!run || run.id !== runId) throw runNotFound();
    // A run past retention is not served even before the sweeper deletes it (same 404).
    if (run.ended_at !== null && now.getTime() - run.ended_at.getTime() >= AGENT_RUN_RETENTION_MS) throw runNotFound();
    // Only now the cursor (D-08): a bad cursor never tells a foreign run from an unknown one.
    const before = query.before === undefined ? null : decodeCursor(query.before, runId);

    const rows = await this.repository.findEventsPage(tenantId, userId, runId, before, limit + 1);
    const pageRows = rows.filter((row) => row.run_id === runId).slice(0, limit);
    const last = pageRows[pageRows.length - 1];
    const nextBefore = rows.length > limit && last ? encodeCursor(runId, last) : null;

    const subagents = await this.repository.findSubagents(tenantId, [run.id]);
    const snapshot = await this.assemble(principal, teamIds, [run], subagents, pageRows, now, LIVE_EVENTS_PAGE_MAX, true);
    const own = snapshot.runs[0];
    return {
      events: snapshot.events,
      nextBefore,
      steps: snapshot.steps ?? [],
      run: { stateFlips: own?.stateFlips ?? 0, activity: own?.activity ?? null, binding: own?.binding ?? null, pr: own?.pr ?? null },
    };
  }

  private async loadOwnRun(principal: LivePrincipal, runId: string) {
    const { tenantId, userId } = principal;
    const [teamIds, run] = await Promise.all([
      this.repository.findTeamIds(tenantId, userId),
      this.repository.findRun(tenantId, userId, runId),
    ]);
    // Defense in depth: the repository filters by user, the row is checked again.
    if (!run || run.id !== runId) return null;
    const subagents = await this.repository.findSubagents(tenantId, [run.id]);
    return { teamIds, run, subagents };
  }

  /**
   * Fresh readability of one spec for the principal (BR-02), same rule as the snapshot; used at push time by
   * LiveSpecProgressService. Reads membership and permissions now: nothing here is cached.
   */
  async canReadSpec(principal: LivePrincipal, spec: LiveSpecRow): Promise<boolean> {
    const teamIds = await this.repository.findTeamIds(principal.tenantId, principal.userId);
    if (teamIds.length === 0) return false;
    return (await this.readableSpecSet(principal, teamIds, [spec])).has(spec.id);
  }

  private async readableSpecSet(principal: LivePrincipal, teamIds: string[], specRows: LiveSpecRow[]): Promise<Set<string>> {
    const { tenantId, userId } = principal;
    // Always asked (even with no rows): one permission query whatever the data.
    const accessible = await this.access.readableSpecIds({ tenantId, userId, teamIds }, specRows);
    // BR-02: the spec's team must be one the caller belongs to now, or the caller holds projects:manage. Always asked.
    const manage = (await this.permissions.grantedActions(userId, tenantId, ClientModule.projects, [ModuleAction.manage])).has(
      ModuleAction.manage,
    );
    return new Set(
      specRows.filter((spec) => accessible.has(spec.id) && (manage || teamIds.includes(spec.project.team_id))).map((spec) => spec.id),
    );
  }

  private async assemble(
    principal: LivePrincipal,
    teamIds: string[],
    runs: LiveRunRow[],
    subagentRows: LiveSubagentRow[],
    eventRows: LiveEventRow[],
    now: Date,
    eventsCap: number = LIVE_EVENTS_LIMIT,
    withSteps = false,
  ): Promise<LiveSnapshot & { steps?: LiveSubagent[] }> {
    const { tenantId, userId } = principal;
    const runIds = runs.map((run) => run.id);
    const runIdSet = new Set(runIds);
    const subagents = subagentRows.filter((row) => runIdSet.has(row.run_id));
    const events = eventRows.filter((row) => runIdSet.has(row.run_id)).slice(0, eventsCap);

    const showTexts = await this.textsFor(principal);
    const taskIds = unique([
      ...runs.map((run) => run.task_id),
      ...subagents.map((sub) => sub.task_id),
    ]);
    const [taskRefs, runSpecRows] = await Promise.all([
      this.repository.findTaskRefs(tenantId, taskIds),
      this.repository.findRunSpecs(tenantId, runIds),
    ]);
    const taskRefById = new Map(taskRefs.map((task) => [task.id, task]));
    const runSpecsByRun = groupBy(runSpecRows.filter((row) => runIdSet.has(row.run_id)), (row) => row.run_id);

    const specIds = unique([
      ...runs.map((run) => run.spec_id),
      ...taskRefs.map((task) => task.spec_id),
      ...runSpecRows.filter((row) => runIdSet.has(row.run_id)).map((row) => row.spec_id),
    ]);
    const specRows = await this.repository.findSpecs(tenantId, specIds);
    const specById = new Map(specRows.map((spec) => [spec.id, spec]));
    // Always asked (even with no rows): one permission query whatever the data.
    const readable = await this.readableSpecSet(principal, teamIds, specRows);
    const canRead = (specId: string | null): specId is string =>
      specId !== null && teamIds.length > 0 && readable.has(specId) && specById.has(specId);

    // D-12, ALY-262 D-01: per run, the readable specs it worked on, newest touch first (see orderedSpecIds).
    const specIdsOfRun = new Map<string, string[]>(
      runs.map((run) => [run.id, orderedSpecIds(run, runSpecsByRun.get(run.id) ?? [], canRead, specById)]),
    );
    const readableSpecIds = unique(runs.flatMap((run) => specIdsOfRun.get(run.id) ?? []));
    const specTaskRows = await this.repository.findSpecTasks(tenantId, readableSpecIds);
    const specTasks = groupBy(specTaskRows, (task) => task.spec_id);
    const readableTaskKeys = new Set(specTaskRows.map((task) => task.key));

    const taskKeyOf = (taskId: string | null): string | null => {
      if (taskId === null) return null;
      const ref = taskRefById.get(taskId);
      return ref && canRead(ref.spec_id) ? ref.key : null;
    };

    const subsByRun = groupBy(subagents, (sub) => sub.run_id);
    // ALY-262.7: a history row names the agent by its client id; with segments the step is the newest segment that had started
    // by the row's time (a sub_start / sub_stop of round 2 joins segment 1, one of round 1 joins segment 0).
    const segmentsByClientId = groupBy(subagents, (sub) => `${sub.run_id}:${sub.client_agent_id}`);
    for (const list of segmentsByClientId.values()) list.sort((a, b) => a.segment - b.segment);
    const subOfEvent = (row: LiveEventRow): LiveSubagentRow | undefined => {
      const key = payloadOf(row.payload).sub;
      if (typeof key !== "string") return undefined;
      const list = segmentsByClientId.get(`${row.run_id}:${key}`);
      if (!list) return undefined;
      const at = row.occurred_at.getTime();
      let picked = list[0];
      for (const candidate of list) if (candidate.started_at.getTime() <= at) picked = candidate;
      return picked;
    };
    const runById = new Map(runs.map((run) => [run.id, run]));
    /** A step is readable when its run binding is not hidden and its task (if any) sits in a readable spec. */
    const stepReadable = (run: LiveRunRow, sub: LiveSubagentRow | undefined): boolean => {
      const bound = run.spec_id !== null || run.binding_source !== null;
      if (bound && !canRead(run.spec_id)) return false;
      return !sub || sub.task_id === null || taskKeyOf(sub.task_id) !== null;
    };

    const outRuns: LiveRun[] = runs.map((run) => {
      const visible = canRead(run.spec_id);
      const tasks = visible ? (specTasks.get(run.spec_id as string) ?? []) : [];
      const own = subsByRun.get(run.id) ?? [];
      const picked = selectSubagents(
        // lost subagents have no endedAt: sort them by their last event instead of last
        own.map((row) => ({ row, state: row.state, endedAt: row.ended_at ?? (row.state === "running" ? null : row.last_event_at) })),
      );
      const role = oneOf(AGENT_BIND_ROLES, run.role) ?? "session";
      const attention = computeAttention({
        role,
        state: run.state,
        specBound: visible,
        hasBlockedTask: tasks.some((task) => isBlocked(task)),
        hasRunningSubagent: own.some((sub) => sub.state === "running"),
      });
      return {
        id: run.id,
        shortId: run.short_id,
        agentKind: run.agent_kind as LiveRun["agentKind"],
        deviceName: normalizeDeviceName(run.hook_credential?.device_name),
        role,
        mode: oneOf(AGENT_BIND_MODES, run.bridge_mode),
        state: run.state as LiveRun["state"],
        stateSince: iso(run.state_since),
        startedAt: iso(run.started_at),
        lastEventAt: iso(run.last_event_at),
        endedAt: run.ended_at ? iso(run.ended_at) : null,
        endReason: oneOf(LIVE_END_REASONS, run.end_reason),
        stale: computeStale({ state: run.state, lastEventAt: run.last_event_at }, now),
        tool: matching(AGENT_PATTERNS.tool, run.current_tool),
        noteCode: attention.noteCode ?? oneOf(AGENT_STATE_CODES, run.note_code),
        attention: attention.attention,
        binding: bindingOf(run, visible, specById, taskKeyOf(run.task_id)),
        gates: gatesOf(run.gates),
        returnedCount: picked.returnedCount,
        specKeys: (specIdsOfRun.get(run.id) ?? []).map((id) => (specById.get(id) as LiveSpecRow).key),
        // ALY-262 AC-08: session texts of the owner; the same gate as every other Live text (D-23).
        label: showTexts ? labelOf(run.label) : null,
        labelSource: showTexts && run.label ? oneOf(AGENT_LABEL_SOURCES, run.label_source) : null,
        cwdBase: showTexts ? cwdBaseOf(run.cwd_base) : null,
        stateFlips: counter(run.state_flips) ?? 0,
        pr: prOf(run.pr_number),
        activity: showTexts && stepReadable(run, undefined) ? activityOf(run.activity) : null,
        subagents: picked.subagents.map(({ row }) =>
          toSubagent(row, visible ? taskKeyOf(row.task_id) : null, stepReadable(run, row), showTexts),
        ),
      };
    });

    const outSpecs: LiveSpec[] = readableSpecIds
      .map((id) => toSpec(specById.get(id) as LiveSpecRow, specTasks.get(id) ?? []))
      .sort((a, b) => a.key.localeCompare(b.key));

    const outEvents: LiveEvent[] = events
      .map((row) => {
        const run = runById.get(row.run_id) as LiveRunRow;
        const visible = canRead(run.spec_id);
        const sub = subOfEvent(row);
        return toEvent(row, run, visible, sub, taskKeyOf, readableTaskKeys, showTexts && stepReadable(run, sub), stepReadable(run, sub));
      })
      .filter((event): event is LiveEvent => event !== null);

    // ALY-262 AC-15, NFR-01: every segment of the (single) run. Lists are candidates only for running segments and the newest
    // segment of each agent; they are served within one shared byte budget (see fitStepLists), counts and verbs always.
    let steps: LiveSubagent[] | undefined;
    if (withSteps) {
      const newest = new Map<string, number>();
      for (const sub of subagents) {
        const key = `${sub.run_id}:${sub.client_agent_id}`;
        newest.set(key, Math.max(newest.get(key) ?? -1, sub.segment));
      }
      const built = subagents.map((row) => {
        const run = runById.get(row.run_id) as LiveRunRow;
        const readable = stepReadable(run, row);
        const candidate = showTexts && readable && (row.state === "running" || newest.get(`${row.run_id}:${row.client_agent_id}`) === row.segment);
        return { row, candidate, step: toSubagent(row, canRead(run.spec_id) ? taskKeyOf(row.task_id) : null, readable, showTexts, false) };
      });
      fitStepLists(built);
      steps = built.map((b) => b.step);
    }

    return { serverTime: iso(now), runs: outRuns, specs: outSpecs, events: outEvents, ...(steps && { steps }) };
  }
}

/** NFR-01: byte budget of the serialized `steps[]` (the limit is 256 KB; 6 KB of margin). */
export const LIVE_STEPS_BUDGET_BYTES = 250 * 1024;

/**
 * ALY-262 AC-15, NFR-01: fills `step.activity` for the candidate segments within what is left of LIVE_STEPS_BUDGET_BYTES after
 * every step is serialized without its list. Running segments come first, then the newest segment of each agent, most recently
 * started first. A list that does not fit whole is cut to its newest suffix (oldest to newest kept); once nothing fits, the
 * remaining candidates keep `activity: null`. activityCount and activityVerbs are never touched.
 */
function fitStepLists(built: Array<{ row: LiveSubagentRow; candidate: boolean; step: LiveSubagent }>): void {
  let left = LIVE_STEPS_BUDGET_BYTES - built.reduce((sum, b) => sum + Buffer.byteLength(JSON.stringify(b.step), "utf8") + 1, 0);
  const order = built
    .filter((b) => b.candidate)
    .sort((a, b) => Number(b.row.state === "running") - Number(a.row.state === "running") || b.row.started_at.getTime() - a.row.started_at.getTime());
  for (const b of order) {
    const list = activityOf(b.row.activity);
    const kept: LiveActivityItem[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const bytes = Buffer.byteLength(JSON.stringify(list[i]), "utf8") + 1;
      if (bytes > left) break;
      left -= bytes;
      kept.unshift(list[i]);
    }
    b.step.activity = kept.length > 0 || list.length === 0 ? kept : null;
  }
}

function unique(values: (string | null)[]): string[] {
  return [...new Set(values.filter((value): value is string => value !== null))];
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
}

function isBlocked(task: LiveSpecTaskRow): boolean {
  return task.depends_on.some((dep) => !RESOLVED_TASK_STATUSES.has(dep.depends_on.status));
}

function gatesOf(raw: unknown): LiveRun["gates"] {
  if (!Array.isArray(raw)) return [];
  return AGENT_GATES.filter((gate) => raw.includes(gate));
}

/** ALY-262 AC-16: the stored pull request number when it is a valid 1..9999999 integer, else null. */
function prOf(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= AGENT_LIMITS.maxPr ? value : null;
}

function bindingOf(
  run: LiveRunRow,
  visible: boolean,
  specById: Map<string, LiveSpecRow>,
  taskKey: string | null,
): LiveBinding {
  // A spec deleted for good clears spec_id (SetNull) but keeps binding_source: still hidden, same body shape.
  const bound = run.spec_id !== null || run.binding_source !== null;
  if (!bound) return null;
  const spec = visible ? specById.get(run.spec_id as string) : undefined;
  const source = oneOf(AGENT_BIND_SOURCES, run.binding_source);
  if (!spec || source === null) return { hidden: true };
  return { epic: spec.epic ? { key: spec.epic.key, title: spec.epic.title } : null, spec: { key: spec.key, title: spec.title }, taskKey, source };
}

/**
 * ALY-262 D-01, BR-01: the ONE ordering of a run's `specKeys` (run read, fleet snapshot and live.run.updated all
 * come through assemble()). The READER's readable specs only, newest last touch (agent_run_specs.last_seen_at)
 * first; a tie goes to the bound spec, then the key ascending; status is ignored (D-14). The bound spec without a
 * row counts as the oldest touch. At most LIVE_SPEC_KEYS_MAX. Element 0 is a display hint, never an authorization input.
 */
function orderedSpecIds(
  run: LiveRunRow,
  rows: LiveRunSpecRow[],
  canRead: (specId: string | null) => specId is string,
  specById: Map<string, LiveSpecRow>,
): string[] {
  const keyOf = (id: string): string => (specById.get(id) as LiveSpecRow).key;
  const touched = new Map<string, number>();
  for (const row of rows) {
    if (canRead(row.spec_id)) touched.set(row.spec_id, Math.max(touched.get(row.spec_id) ?? 0, row.last_seen_at.getTime()));
  }
  if (canRead(run.spec_id) && !touched.has(run.spec_id)) touched.set(run.spec_id, 0);
  return [...touched.keys()]
    .sort(
      (a, b) =>
        (touched.get(b) as number) - (touched.get(a) as number) ||
        Number(b === run.spec_id) - Number(a === run.spec_id) ||
        keyOf(a).localeCompare(keyOf(b)),
    )
    .slice(0, LIVE_SPEC_KEYS_MAX);
}

function counter(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= AGENT_LIMITS.maxCount ? value : null;
}

/** All-or-nothing chip objects (BR-03): one invalid or missing counter nulls the whole object. */
function checksOf(row: LiveSubagentRow): LiveChecks | null {
  const ok = counter(row.checks_ok);
  const run = counter(row.checks_run);
  return ok === null || run === null ? null : { ok, run };
}

function findingsOf(row: LiveSubagentRow): LiveFindings | null {
  const [critical, high, medium, low, info] = [row.find_critical, row.find_high, row.find_medium, row.find_low, row.find_info].map(counter);
  return critical === null || high === null || medium === null || low === null || info === null
    ? null
    : { critical, high, medium, low, info };
}

/** Texts are re-scrubbed on every read (idempotent) and never longer than the stored 140 code points. */
function textOf(value: string | null, allowed: boolean): string | null {
  return allowed && value !== null ? scrubText(value) : null;
}

/** ALY-262.7: the stored segment (0..7, DB CHECK); anything else reads as 0. */
function segmentOf(row: LiveSubagentRow): number {
  return Number.isInteger(row.segment) && row.segment >= 0 && row.segment <= 7 ? row.segment : 0;
}

function attemptOf(row: LiveSubagentRow): number | null {
  const attempt = counter(row.attempt);
  return attempt !== null && attempt <= AGENT_LIMITS.maxAttempt ? attempt : null;
}

/**
 * `readable`: the step's run binding and task are readable to the caller; when not, texts and chips are null too
 * (AC-16). `texts`: the principal is interactive and the owner's Detailed Live is on.
 */
function toSubagent(row: LiveSubagentRow, taskKey: string | null, readable: boolean, texts: boolean, fullActivity = true): LiveSubagent {
  const verbs = texts && readable ? verbsOf(row.activity) : [];
  return {
    id: row.id,
    agentKey: matching(AGENT_PATTERNS.subId, row.client_agent_id) ?? row.client_agent_id,
    segment: segmentOf(row),
    type: matching(AGENT_PATTERNS.subType, row.agent_type),
    role: oneOf(AGENT_SUBAGENT_ROLES, row.role),
    taskKey,
    state: (oneOf(LIVE_SUBAGENT_STATES, row.state) ?? "ended") as LiveSubagent["state"],
    outcome: oneOf(AGENT_SUB_OUTCOMES, row.outcome),
    outcomeCode: matching(OUTCOME_CODE, row.outcome_code),
    startedAt: iso(row.started_at),
    endedAt: row.ended_at ? iso(row.ended_at) : null,
    tool: matching(AGENT_PATTERNS.tool, row.last_tool),
    desc: textOf(row.description, texts && readable),
    summary: textOf(row.summary, texts && readable),
    attempt: readable ? attemptOf(row) : null,
    next: readable ? oneOf(AGENT_SUB_NEXT, row.next_step) : null,
    checks: readable ? checksOf(row) : null,
    findings: readable ? findingsOf(row) : null,
    gate: readable ? oneOf(AGENT_GATES, row.gate) : null,
    activity: texts && readable && fullActivity ? activityOf(row.activity) : null,
    phase: readable ? oneOf(AGENT_SUB_PHASES, row.phase) : null,
    activityCount: verbs.reduce((sum, v) => sum + v.n, 0),
    activityVerbs: verbs,
  };
}

/** ALY-262 AC-10: stored `activity.verbs` re-validated on read: vocabulary verb, count 1..ceiling, first-occurrence order, one entry per verb. */
function verbsOf(raw: unknown): LiveActivityVerb[] {
  const verbs = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { verbs?: unknown }).verbs : undefined;
  if (!Array.isArray(verbs)) return [];
  const out: LiveActivityVerb[] = [];
  for (const item of verbs) {
    if (typeof item !== "object" || item === null) continue;
    const { verb, n } = item as { verb?: unknown; n?: unknown };
    const known = oneOf(AGENT_ACTIVITY_VERBS, verb);
    if (known === null || typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > AGENT_ACTIVITY_VERB_CEILING) continue;
    if (out.some((v) => v.verb === known)) continue;
    out.push({ verb: known, n });
  }
  return out;
}

/** ALY-262 AC-05: stored `{items, verbs}` served as the items only: re-scrubbed, valid time, oldest to newest, newest 50. */
function activityOf(raw: unknown): LiveActivityItem[] {
  const items = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return [];
  const out: LiveActivityItem[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const { at, text, tu, end, ok } = item as { at?: unknown; text?: unknown; tu?: unknown; end?: unknown; ok?: unknown };
    if (typeof at !== "string" || !AGENT_PATTERNS.isoUtc.test(at) || typeof text !== "string") continue;
    const clean = scrubActivityPhrase(text);
    if (clean === null) continue;
    // ALY-268 AC-02: tu / end / ok are metadata, each re-validated on read; an invalid one is left out, never the item.
    const validTu = typeof tu === "string" && AGENT_PATTERNS.toolUse.test(tu) ? tu : undefined;
    const validEnd = typeof end === "string" && AGENT_PATTERNS.isoUtc.test(end) ? end : undefined;
    out.push({
      at,
      text: clean,
      ...(validTu !== undefined && { tu: validTu }),
      ...(validEnd !== undefined && { end: validEnd, ...((typeof ok === "boolean" || ok === null) && { ok }) }),
    });
  }
  return out.slice(-LIVE_ACTIVITY_MAX);
}

function labelOf(value: string | null): string | null {
  return value === null ? null : scrubShortText(value, AGENT_LIMITS.maxLabelLength);
}

function cwdBaseOf(value: string | null): string | null {
  return value === null || /[\\/]/.test(value) ? null : scrubShortText(value, AGENT_LIMITS.maxCwdBaseLength);
}

function toSpec(spec: LiveSpecRow, tasks: LiveSpecTaskRow[]): LiveSpec {
  return {
    key: spec.key,
    projectKey: spec.project.key,
    title: spec.title,
    epic: spec.epic ? { key: spec.epic.key, title: spec.epic.title } : null,
    apps: spec.apps.map((link) => link.app.name).sort(),
    prLinked: tasks.some((task) => task.pr_url !== null && task.pr_url !== ""),
    // D-31: the list is bounded; blocked/prLinked above are computed on the full set.
    tasks: tasks.slice(0, LIVE_SPEC_TASKS_MAX).map((task) => ({
      key: task.key,
      title: task.title,
      status: toTaskStatus(task.status),
      blocked: isBlocked(task),
      position: task.position,
      refs: (Array.isArray(task.refs) ? task.refs : []).filter((ref) => ANCHOR_REF.test(ref)).slice(0, LIVE_TASK_REFS_MAX),
      dependsOn: task.depends_on.map((dep) => ({ key: dep.depends_on.key, status: toTaskStatus(dep.depends_on.status) })),
    })),
  };
}

/**
 * One history row as a D-06 event: the single builder behind the snapshot, `live.event` and the events page, so an id
 * and a shape never differ between SSE and a page. The database kind `gates` is the contract kind `gate`; a bind
 * carries only the run's task key; hidden runs get a null task key. Texts (`desc`, `summary`) only when `texts`;
 * chips only when the step is `readable`. A task row of a task the caller cannot read, or an unknown kind, is dropped.
 */
export function toEvent(
  row: LiveEventRow,
  run: LiveRunRow,
  visible: boolean,
  sub: LiveSubagentRow | undefined,
  taskKeyOf: (taskId: string | null) => string | null,
  readableTaskKeys: ReadonlySet<string>,
  texts: boolean,
  readable: boolean,
): LiveEvent | null {
  const payload = payloadOf(row.payload);
  const base = { id: row.id, at: iso(row.occurred_at), createdAt: iso(row.received_at ?? row.occurred_at), runId: row.run_id };
  // every event carries `taskKey` (null when the binding is hidden or the run has no task)
  const runTaskKey = visible ? taskKeyOf(run.task_id) : null;
  switch (row.kind) {
    case "state": {
      const state = oneOf(AGENT_RUN_STATES, payload.state);
      return { ...base, kind: "state", ...(state && { state }), taskKey: runTaskKey };
    }
    case "sub_start":
    case "sub_stop": {
      const type = matching(AGENT_PATTERNS.subType, payload.type);
      const outcome = row.kind === "sub_stop" ? oneOf(AGENT_SUB_OUTCOMES, payload.outcome) : null;
      const role = oneOf(AGENT_SUBAGENT_ROLES, sub?.role ?? payload.role);
      const stop = row.kind === "sub_stop" && sub !== undefined && readable ? sub : undefined;
      const outcomeCode = stop ? matching(OUTCOME_CODE, stop.outcome_code) : null;
      const text = sub && texts ? textOf(row.kind === "sub_start" ? sub.description : sub.summary, true) : null;
      const attempt = stop ? attemptOf(stop) : null;
      const next = stop ? oneOf(AGENT_SUB_NEXT, stop.next_step) : null;
      const checks = stop ? checksOf(stop) : null;
      const findings = stop ? findingsOf(stop) : null;
      return {
        ...base,
        kind: row.kind,
        ...(sub && { subId: sub.id }),
        ...(role && { role }),
        ...(type && { subType: type }),
        ...(outcome && { outcome }),
        ...(outcomeCode && { outcomeCode }),
        taskKey: visible ? taskKeyOf(sub?.task_id ?? null) : null,
        ...(text !== null && (row.kind === "sub_start" ? { desc: text } : { summary: text })),
        ...(attempt !== null && { attempt }),
        ...(next && { next }),
        ...(checks && { checks }),
        ...(findings && { findings }),
      };
    }
    case "gates": {
      const tokens = typeof payload.gates === "string" ? payload.gates.split(",").filter((t) => oneOf(AGENT_GATES, t)) : [];
      return { ...base, kind: "gate", ...(tokens.length > 0 && { gate: tokens.join(",") }), taskKey: runTaskKey };
    }
    case "bind":
      return { ...base, kind: "bind", taskKey: runTaskKey };
    case "task": {
      const key = matching(AGENT_PATTERNS.key, payload.task);
      if (key === null || !readableTaskKeys.has(key)) return null;
      const from = oneOf(LIVE_TASK_STATUSES, payload.from);
      const to = oneOf(LIVE_TASK_STATUSES, payload.to);
      return { ...base, kind: "task", taskKey: key, ...(from && { from }), ...(to && { to }) };
    }
    default:
      return null;
  }
}
