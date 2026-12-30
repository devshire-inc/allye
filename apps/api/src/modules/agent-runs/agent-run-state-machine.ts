import {
  AGENT_END_CODE_TO_REASON,
  AGENT_LIMITS,
  AGENT_STATE_CODES,
  type AgentEndCode,
  type AgentEventCode,
  type AgentGate,
  type AgentRunState,
} from "./agent-run-vocabulary.js";
import type { IngestEventDto } from "./dto/ingest-events.dto.js";

/**
 * Pure state machine of an agent run (ALY-201 BR-04, BR-10, BR-12, D-16). No I/O, no clock: the caller passes
 * `now` (the injected clock). The machine never reads the client's `at` and never mutates its input.
 *
 * History decision (BR-04 and BR-10 over a literal reading of AC-17): a `tool` or `sub_*` event that actually
 * changes the run state (waiting_input -> working on a tool, or a subagent event forcing working) still writes a
 * `state` history row, because history records every state change. AC-17 means: a batch of tool / sub_tool events
 * that change no state writes no history row; the events themselves never get a row.
 */

/** The part of a run the events can change. `started_at` is deliberately absent: a reopen keeps it. */
export interface RunMachineState {
  state: string;
  stateSince: Date;
  endedAt: Date | null;
  endReason: string | null;
  currentTool: string | null;
  noteCode: string | null;
  gates: string[];
  /**
   * ALY-262 AC-13, D-18: real working<->idle changes. In the machine it only ever grows from what the caller passed
   * (the service passes 0 per batch, so `diffRunState` yields the batch's delta, written as an increment).
   */
  stateFlips: number;
  /**
   * ALY-262 AC-16, D-19: the pull request number a gates event carried (1..9999999). Absent unless this batch set it;
   * the service passes none, so `diffRunState` yields the batch's latest valid value, written with the gates set.
   */
  pr?: number;
}

export type MachineEvent = Pick<IngestEventDto, "type" | "state" | "tool" | "code" | "sub" | "bind" | "gates" | "label" | "pr">;

export type HistoryKind = "state" | "sub_start" | "sub_stop" | "bind" | "gates" | "task";
export type HistoryScalar = string | number | boolean;

export interface HistoryDraft {
  kind: HistoryKind;
  payload: Record<string, HistoryScalar>;
}

export interface MachineStep {
  /** `ignored`: the run is ended and this event may not reopen it (BR-04). */
  outcome: "applied" | "ignored";
  run: RunMachineState;
  history: HistoryDraft[];
}

/**
 * The closed set of keys a history payload may carry, per kind. The database CHECK
 * bounds size (<= 2048 bytes), scalar values and 64-character strings; this allowlist bounds the keys.
 * Nothing else (no tool names, paths, text, hashes) is ever written to history.
 */
export const AGENT_RUN_HISTORY_PAYLOAD_KEYS: Readonly<Record<HistoryKind, readonly string[]>> = {
  state: ["state", "from", "code", "reopened"],
  sub_start: ["sub", "type", "role"],
  sub_stop: ["sub", "type", "outcome"],
  gates: ["gates", "count"],
  bind: ["source", "role", "mode"],
  /** ALY-257 BR-01: a task move row is three scalars; never free text (desc, summary) and never chips. */
  task: ["task", "from", "to"],
};

/** NFR-02: a history payload is at most 2048 bytes (the database CHECK is the final bound). */
export const MAX_HISTORY_PAYLOAD_BYTES = 2048;

/**
 * ALY-257 AC-20, D-07: `task` rows kept per run, trimmed on their own (oldest first) so a flood of task moves never
 * evicts state or subagent rows; the run-level trim ignores them.
 */
export const MAX_TASK_ROWS_PER_RUN = 200;

const MAX_PAYLOAD_STRING = 64;

/** Keeps only allowlisted keys with scalar values (strings of at most 64 characters). */
export function buildHistoryPayload(kind: HistoryKind, candidate: Record<string, unknown>): Record<string, HistoryScalar> {
  const payload: Record<string, HistoryScalar> = {};
  for (const key of AGENT_RUN_HISTORY_PAYLOAD_KEYS[kind]) {
    const value = candidate[key];
    if (typeof value === "string" && value.length <= MAX_PAYLOAD_STRING) payload[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) payload[key] = value;
    else if (typeof value === "boolean") payload[key] = value;
  }
  // Defence in depth: the keys and the 64-character bound already keep this far below the cap.
  return Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_HISTORY_PAYLOAD_BYTES ? {} : payload;
}

const STATE_CODES: ReadonlySet<string> = new Set(AGENT_STATE_CODES);
/** BR-04: these end reasons are reopened by any event; every other reason only by `state started`. */
const REOPEN_BY_ANY_EVENT: ReadonlySet<string> = new Set(["expired", "live_off"]);

/** Only allowlisted `state` codes become the note code; end codes and unknown values do not. */
export function toNoteCode(code: AgentEventCode | undefined): string | null {
  return code !== undefined && STATE_CODES.has(code) ? code : null;
}

/**
 * ALY-216 D-02: the history `state` row of a client end records `process_gone` for `end_process_gone`, so operators
 * can tell it from a server expiry (both store end_reason `expired`); every other end records its end reason.
 */
function toEndHistoryCode(code: AgentEventCode | undefined, reason: string): string {
  return code === "end_process_gone" ? "process_gone" : reason;
}

function toEndReason(code: AgentEventCode | undefined): string {
  return code !== undefined && code in AGENT_END_CODE_TO_REASON ? AGENT_END_CODE_TO_REASON[code as AgentEndCode] : "other";
}

export function stepRun(before: RunMachineState, event: MachineEvent, now: Date): MachineStep {
  const run: RunMachineState = { ...before, gates: [...before.gates] };
  const history: HistoryDraft[] = [];
  let reopened = false;

  if (before.endedAt !== null) {
    const startsSession = event.type === "state" && event.state === "started";
    const isEnd = event.type === "state" && event.state === "ended";
    const reopensByAny = before.endReason !== null && REOPEN_BY_ANY_EVENT.has(before.endReason);
    if (isEnd || !(reopensByAny || startsSession)) return { outcome: "ignored", run: before, history };
    run.endedAt = null;
    run.endReason = null;
    reopened = true;
  }

  const moveTo = (next: string, noteCode: string | null): void => {
    if (next === run.state && !reopened) return;
    // ALY-262 D-18: only a real working<->idle change counts (not an end, a waiting_input move or a reopen).
    if ((run.state === "working" && next === "idle") || (run.state === "idle" && next === "working")) run.stateFlips++;
    const draft: Record<string, unknown> = { state: next, from: run.state };
    if (noteCode !== null) draft.code = noteCode;
    if (reopened) draft.reopened = true;
    history.push({ kind: "state", payload: buildHistoryPayload("state", draft) });
    run.state = next;
    run.stateSince = now;
    run.noteCode = noteCode;
  };

  switch (event.type) {
    case "state": {
      const next: AgentRunState | undefined = event.state;
      if (next === "ended") {
        const reason = toEndReason(event.code);
        history.push({
          kind: "state",
          payload: buildHistoryPayload("state", { state: "ended", from: run.state, code: toEndHistoryCode(event.code, reason) }),
        });
        run.state = "ended";
        run.stateSince = now;
        run.endedAt = now;
        run.endReason = reason;
        run.noteCode = null;
      } else if (next !== undefined) {
        moveTo(next, toNoteCode(event.code));
      }
      break;
    }
    case "tool":
      if (event.tool !== undefined) run.currentTool = event.tool;
      if (run.state === "waiting_input" || reopened) moveTo("working", null);
      break;
    case "sub_start":
    case "sub_tool":
    case "sub_stop":
      if (run.state !== "waiting_input") moveTo("working", null);
      break;
    case "gates": {
      // BR-12: replaces the set, never merges. Gates never move state (AC-21). The one exception is a reopen: an
      // ended run reopened by a gates (or bind) event needs a live state, and `idle` is the one that claims no
      // activity (tool and subagent events reopen to `working`, a state event to its own state).
      run.gates = [...new Set<AgentGate>(event.gates ?? [])];
      // ALY-262 D-19: pr is metadata of the run, never in history; an invalid value is ignored (the pipe already drops it).
      if (typeof event.pr === "number" && Number.isInteger(event.pr) && event.pr >= 1 && event.pr <= AGENT_LIMITS.maxPr) run.pr = event.pr;
      if (reopened) moveTo("idle", null);
      history.push({
        kind: "gates",
        payload: buildHistoryPayload("gates", { gates: run.gates.join(","), count: run.gates.length }),
      });
      break;
    }
    case "label":
      // ALY-262 D-15: a label lives on the run (columns), never in history, and claims no activity: it changes no
      // state; only a reopen needs a live state (`idle`, as for a bind).
      if (reopened) moveTo("idle", null);
      break;
    case "cmd_end":
      // ALY-268: the end of a command claims no activity and moves no state; only a reopen needs a live state (`idle`).
      if (reopened) moveTo("idle", null);
      break;
    case "bind":
      // The binding slice persists the bind and writes its history row; here a reopen only needs a live state
      // (`idle`, as for gates: a bind claims no activity).
      if (reopened) moveTo("idle", null);
      break;
  }

  return { outcome: "applied", run, history };
}

/** The fields of `after` that differ from `before`, for a minimal UPDATE. */
export function diffRunState(before: RunMachineState, after: RunMachineState): Partial<RunMachineState> {
  const diff: Partial<RunMachineState> = {};
  if (after.state !== before.state) diff.state = after.state;
  if (after.stateSince.getTime() !== before.stateSince.getTime()) diff.stateSince = after.stateSince;
  if ((after.endedAt?.getTime() ?? null) !== (before.endedAt?.getTime() ?? null)) diff.endedAt = after.endedAt;
  if (after.endReason !== before.endReason) diff.endReason = after.endReason;
  if (after.currentTool !== before.currentTool) diff.currentTool = after.currentTool;
  if (after.noteCode !== before.noteCode) diff.noteCode = after.noteCode;
  if (after.gates.length !== before.gates.length || after.gates.some((g, i) => g !== before.gates[i])) {
    diff.gates = after.gates;
  }
  if (after.pr !== undefined && after.pr !== before.pr) diff.pr = after.pr;
  if (after.stateFlips !== before.stateFlips) diff.stateFlips = after.stateFlips - before.stateFlips;
  return diff;
}
