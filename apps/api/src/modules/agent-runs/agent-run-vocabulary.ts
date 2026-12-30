/**
 * Single source of the ingest wire contract v1 (ALY-201 D-01): every enumeration and pattern.
 * The strict DTO and the later service code import from here; nothing is redeclared elsewhere.
 */

export const AGENT_CLIENT_KINDS = ["claude-code", "codex", "opencode", "pi", "omp"] as const;
export type AgentClientKind = (typeof AGENT_CLIENT_KINDS)[number];

export const AGENT_EVENT_TYPES = ["state", "tool", "sub_start", "sub_tool", "sub_stop", "bind", "gates", "label", "cmd_end"] as const;
export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number];

/** ALY-262 D-04: who named the session; `explicit` (env or custom title) beats `ai` (auto-generated title). */
export const AGENT_LABEL_SOURCES = ["explicit", "ai"] as const;
export type AgentLabelSource = (typeof AGENT_LABEL_SOURCES)[number];

export const AGENT_RUN_STATES = ["started", "working", "waiting_input", "idle", "error", "ended"] as const;
export type AgentRunState = (typeof AGENT_RUN_STATES)[number];

export const AGENT_END_CODES = [
  "end_clear",
  "end_resume",
  "end_logout",
  "end_prompt_input_exit",
  "end_live_off",
  "end_other",
  /** ALY-216 D-02: the owning process is gone without SessionEnd; stored as end_reason `expired`. */
  "end_process_gone",
] as const;
export type AgentEndCode = (typeof AGENT_END_CODES)[number];

export const AGENT_STATE_CODES = [
  "turn_ended",
  "asked_question",
  "permission_prompt",
  "advisory",
  "returned",
  "cli_error_rate_limit",
  "cli_error_authentication_failed",
  "cli_error_billing_error",
  "cli_error_invalid_request",
  "cli_error_server_error",
  "cli_error_max_output_tokens",
  "cli_error_unknown",
] as const;

/** ALY-262.9 AC-12: codes valid only as the outcome code of a `sub_stop`; never run states, never notes. */
export const AGENT_SUB_STOP_ONLY_CODES = ["ready", "approved"] as const;
export const AGENT_SUB_STOP_CODES = [...AGENT_STATE_CODES, ...AGENT_SUB_STOP_ONLY_CODES] as const;

/** ALY-262.9 AC-12: the stop phase of a stage or publish step (the DB CHECK names the same two). */
export const AGENT_SUB_PHASES = ["stage", "publish"] as const;
export type AgentSubPhase = (typeof AGENT_SUB_PHASES)[number];

export const AGENT_EVENT_CODES = [...AGENT_STATE_CODES, ...AGENT_END_CODES] as const;
export type AgentEventCode = (typeof AGENT_EVENT_CODES)[number];

/** Client-reported end reasons (the server alone sets expired, revoked, superseded). */
export const AGENT_CLIENT_END_REASONS = ["clear", "resume", "logout", "prompt_input_exit", "live_off", "other"] as const;
export type AgentClientEndReason = (typeof AGENT_CLIENT_END_REASONS)[number];

export const AGENT_SERVER_END_REASONS = ["expired", "revoked", "superseded"] as const;

/**
 * End code -> stored end_reason. `end_process_gone` maps to the server reason `expired` (ALY-216 D-02): the same
 * meaning as a server expiry, so no DB CHECK or read-enum change, and any later event reopens the run.
 */
export const AGENT_END_CODE_TO_REASON: Readonly<Record<AgentEndCode, AgentClientEndReason | "expired">> = {
  end_clear: "clear",
  end_resume: "resume",
  end_logout: "logout",
  end_prompt_input_exit: "prompt_input_exit",
  end_live_off: "live_off",
  end_other: "other",
  end_process_gone: "expired",
};

export const AGENT_SUB_OUTCOMES = ["pass", "fail", "blocked", "unknown"] as const;
export type AgentSubOutcome = (typeof AGENT_SUB_OUTCOMES)[number];

export const AGENT_BIND_SOURCES = ["skill", "mcp", "env", "branch"] as const;
export type AgentBindSource = (typeof AGENT_BIND_SOURCES)[number];

export const AGENT_BIND_ROLES = ["bridge", "session"] as const;
export type AgentBindRole = (typeof AGENT_BIND_ROLES)[number];

export const AGENT_BIND_MODES = [
  "launch",
  "mission",
  "blueprint",
  "dispatch",
  "repair",
  "optimize",
  "shield",
  "inspect",
  "survey",
] as const;
export type AgentBindMode = (typeof AGENT_BIND_MODES)[number];

export const AGENT_GATES = ["SHIELD_CLEAR", "WATCHER_APPROVED", "MISSION_COMPLETE", "CI_PENDING"] as const;
export type AgentGate = (typeof AGENT_GATES)[number];

export const AGENT_SUBAGENT_ROLES = [
  "mothership",
  "armorer",
  "recon",
  "architect",
  "strategist",
  "pilot",
  "copilot",
  "medic",
  "shield",
  "optimizer",
  "watcher",
  "navigator",
  "dispatcher",
] as const;
export type AgentSubagentRole = (typeof AGENT_SUBAGENT_ROLES)[number];

export const AGENT_SUB_TYPE_ROLE_PREFIX = "allye:bridge-";

/** ALY-349: new crew agent names (after the prefix) and the stored role each keeps; never stored, not roles themselves. */
export const AGENT_SUB_TYPE_ROLE_ALIASES: ReadonlyMap<string, AgentSubagentRole> = new Map([
  ["pathfinder", "architect"],
  ["engineer", "pilot"],
  ["inspector", "watcher"],
  ["archivist", "navigator"],
  ["scout", "recon"],
]);

/** Anchored patterns of D-01. */
export const AGENT_PATTERNS = {
  version: /^[0-9A-Za-z._+-]{1,32}$/,
  plugin: /^[0-9A-Za-z._+-]{1,32}$/,
  sessionHash: /^[0-9a-f]{64}$/,
  tool: /^(allye:[a-z_]{1,40}|[A-Za-z][A-Za-z0-9_]{0,31})$/,
  subId: /^[A-Za-z0-9_-]{1,64}$/,
  /** ALY-268 D-01: the hook `tool_use_id` of a tool call (`tu`). */
  toolUse: /^[A-Za-z0-9_-]{1,64}$/,
  subType: /^[A-Za-z0-9:_-]{1,64}$/,
  key: /^[A-Z][A-Z0-9]{1,9}-[0-9]+(\.[0-9]+)?$/,
  /** Strict ISO-8601 UTC: calendar validity is checked separately. */
  isoUtc: /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/,
  /**
   * ALY-216 D-04: the activity phrase. At least one non-space character and none of: control characters (\p{Cc}: C0,
   * DEL, C1, so a single line), format characters (\p{Cf}: the bidi controls U+061C, U+200E, U+200F, U+202A-U+202E,
   * U+2066-U+2069, the zero-width U+200B-U+200D, U+2060, U+FEFF, and U+00AD, U+180E, U+2061-U+2064, the tags
   * U+E0000-U+E007F), lone surrogates (\p{Cs}), U+034F and the variation selectors U+FE00-U+FE0F, U+E0100-U+E01EF.
   * One lookahead and one character-class run: linear. The length (code points) is checked apart.
   */
  activity: /^(?=[^]*\S)[^\p{Cc}\p{Cf}\p{Cs}\u034F\uFE00-\uFE0F\u{E0100}-\u{E01EF}]+$/u,
} as const;

export const AGENT_LIMITS = {
  minEvents: 1,
  maxEvents: 50,
  minSeq: 1,
  maxSeq: Number.MAX_SAFE_INTEGER,
  maxKeyLength: 32,
  maxIsoLength: 40,
  maxGates: AGENT_GATES.length,
  /** ALY-216 D-04, ALY-257 D-02 (was 48): activity phrase length in Unicode code points, never UTF-16 units. */
  maxActivityLength: 140,
  /** ALY-257 D-02: `sub_stop.sub.attempt` is an integer 0..2. */
  maxAttempt: 2,
  /** ALY-257 D-02: every `checks` / `findings` counter is an integer 0..99. */
  maxCount: 99,
  /** ALY-262 AC-07, D-15: session label (code points, after normalization) and the working directory basename. */
  maxLabelLength: 60,
  maxCwdBaseLength: 100,
  /** ALY-257 D-03, D-21: each free text is capped at 4 x 512 bytes (UTF-8) before scrubbing. */
  maxTextBytes: 2048,
  /** ALY-262 AC-16: the largest `pr` a gates event may carry (the column CHECK is 1..9999999). */
  maxPr: 9_999_999,
} as const;

/** ALY-257 D-02: the next step a crew report names. */
export const AGENT_SUB_NEXT = ["reviewers", "pilot_correction", "mothership", "watcher", "done"] as const;
export type AgentSubNext = (typeof AGENT_SUB_NEXT)[number];

/** ALY-257 D-02: the structured chips; each is the whole-object, all-or-nothing unit of BR-03. */
export const AGENT_CHECK_KEYS = ["ok", "run"] as const;
export const AGENT_FINDING_KEYS = ["critical", "high", "medium", "low", "info"] as const;

/** ALY-257 D-02: a gate on `sub_stop` is accepted only from its own crew role. */
export const AGENT_SUB_GATE_ROLE = { SHIELD_CLEAR: "shield", WATCHER_APPROVED: "watcher" } as const;

/** ALY-257 D-25: labels of the `live.activity.rejected` counter (`setting_off` is used by the service; ALY-262.7: `segment_cap` = a resumed segment dropped by the per-agent or per-run cap). */
export const AGENT_REJECT_REASONS = ["text", "int", "enum", "gate", "setting_off", "rate_cap", "segment_cap"] as const;
export type AgentRejectReason = (typeof AGENT_REJECT_REASONS)[number];

/**
 * ALY-257 AC-19: texts a single run may have accepted per accounting window. The window itself (and the running count)
 * belongs to the caller, so this stays pure: no clock, no state. Documented constant, not a spec number.
 */
export const AGENT_TEXT_RATE_CAP_PER_RUN = 120;

/** AC-19: how many of `requested` new texts fit after `used` were already taken; the rest are dropped (and counted). */
export function takeTextBudget(
  used: number,
  requested: number,
  cap: number = AGENT_TEXT_RATE_CAP_PER_RUN,
): { granted: number; dropped: number } {
  const left = Math.max(0, cap - Math.max(0, used));
  const want = Math.max(0, requested);
  const granted = Math.min(left, want);
  return { granted, dropped: want - granted };
}

/**
 * ALY-216 D-04, D-13: true when `value` is a valid activity phrase. Checked by the ingest service and again by
 * LiveSink; an invalid phrase is dropped (treated as null), never a 400, never echoed.
 */
export function isAgentActivity(value: unknown): value is string {
  if (typeof value !== "string") return false;
  // Cheap UTF-16 bound first: 48 code points are at most 96 UTF-16 units.
  if (value.length > AGENT_LIMITS.maxActivityLength * 2) return false;
  return [...value].length <= AGENT_LIMITS.maxActivityLength && AGENT_PATTERNS.activity.test(value);
}

/** ALY-262 D-06: the fixed verb vocabulary of the activity trail; a phrase whose first word is not in it counts as Other. */
export const AGENT_ACTIVITY_VERBS = [
  "Read", "Edit", "Write", "Search", "Find", "Run", "Test", "Lint", "Typecheck", "Build",
  "Check", "Start", "Submit", "Complete", "Load", "Update", "Publish", "Stage", "Fetch", "Other",
] as const;
export type AgentActivityVerb = (typeof AGENT_ACTIVITY_VERBS)[number];

/** ALY-268 AC-02: how long an end that arrived before its activity item is remembered (inside the activity jsonb). */
export const AGENT_CMD_END_TOMBSTONE_MS = 120_000;
/** ALY-268 AC-02: tombstones kept per activity (bounded; the oldest go first). */
export const AGENT_CMD_END_TOMBSTONE_MAX = 50;

/** ALY-262 D-06, D-11: phrases kept per step segment (newest) and the ceiling of one verb count. */
export const AGENT_ACTIVITY_MAX_ITEMS = 50;
export const AGENT_ACTIVITY_VERB_CEILING = 1_000_000;

const ACTIVITY_VERB_SET: ReadonlySet<string> = new Set(AGENT_ACTIVITY_VERBS);

/** ALY-262 AC-10: the verb of a scrubbed stored phrase: its first word when it is in the vocabulary (exact case), else Other. */
export function activityVerb(phrase: string): AgentActivityVerb {
  const first = phrase.trimStart().split(" ", 1)[0] ?? "";
  return ACTIVITY_VERB_SET.has(first) ? (first as AgentActivityVerb) : "Other";
}
