// Live contract v1 (ALY-204 [D-01]): frozen names, fields and enumerations; additions are additive.

export const LIVE_RUN_ROLES = ['bridge', 'session'] as const
export type LiveRunRole = (typeof LIVE_RUN_ROLES)[number]

export const LIVE_ATTENTIONS = ['needs_you', 'error', 'blocked'] as const
export type LiveAttention = (typeof LIVE_ATTENTIONS)[number]

export const LIVE_END_REASONS = [
  'clear',
  'resume',
  'logout',
  'prompt_input_exit',
  'live_off',
  'other',
  'expired',
  'revoked',
  'superseded',
] as const
export type LiveEndReason = (typeof LIVE_END_REASONS)[number]
/** D-01 additions are additive: a value this client does not know yet is kept as a plain string. */
export type LiveEndReasonValue = LiveEndReason | (string & {})

export const LIVE_SUBAGENT_STATES = ['running', 'ended', 'lost'] as const
export type LiveSubagentState = (typeof LIVE_SUBAGENT_STATES)[number]

export const LIVE_SUBAGENT_ROLES = [
  'mothership',
  'armorer',
  'recon',
  'architect',
  'strategist',
  'pilot',
  'copilot',
  'medic',
  'shield',
  'optimizer',
  'watcher',
  'navigator',
  'dispatcher',
] as const
export type LiveSubagentRole = (typeof LIVE_SUBAGENT_ROLES)[number]
export type LiveSubagentRoleValue = LiveSubagentRole | (string & {})

/** Source of a session label (ALY-264 D-04): an explicit name, or the agent's auto-generated title. */
export const LIVE_LABEL_SOURCES = ['explicit', 'ai'] as const
export type LiveLabelSource = (typeof LIVE_LABEL_SOURCES)[number]

export const LIVE_TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'cancelled'] as const
export type LiveTaskStatus = (typeof LIVE_TASK_STATUSES)[number]

/** `task` (ALY-257 D-07): a server history row for a task status move. */
export const LIVE_EVENT_KINDS = ['state', 'sub_start', 'sub_stop', 'gate', 'bind', 'task'] as const
export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number]
export type LiveEventKindValue = LiveEventKind | (string & {})

// Crew-step chips (ALY-257 D-02, D-06): reported by the agent; an invalid value parses as null.
export const LIVE_NEXT_STEPS = ['reviewers', 'pilot_correction', 'mothership', 'watcher', 'done'] as const
export type LiveNextStep = (typeof LIVE_NEXT_STEPS)[number]

export const LIVE_STEP_GATES = ['SHIELD_CLEAR', 'WATCHER_APPROVED'] as const
export type LiveStepGate = (typeof LIVE_STEP_GATES)[number]

export interface LiveChecks {
  ok: number
  run: number
}

export interface LiveFindings {
  critical: number
  high: number
  medium: number
  low: number
  info: number
}

/** Phase of a docs Navigator step (ALY-262 AC-12): staged before the gates, published after. */
export const LIVE_STEP_PHASES = ['stage', 'publish'] as const
export type LiveStepPhase = (typeof LIVE_STEP_PHASES)[number]

/** Fixed verb vocabulary of a trail (ALY-264 D-06); an unknown verb is counted as `Other`. */
export const LIVE_ACTIVITY_VERBS = [
  'Read',
  'Edit',
  'Write',
  'Search',
  'Find',
  'Run',
  'Test',
  'Lint',
  'Typecheck',
  'Build',
  'Check',
  'Start',
  'Submit',
  'Complete',
  'Load',
  'Update',
  'Publish',
  'Stage',
  'Fetch',
  'Other',
] as const
export type LiveActivityVerb = (typeof LIVE_ACTIVITY_VERBS)[number]

/** One phrase of a trail (agent-authored, untrusted, at most 140 code points): render through `agentText` only. */
export interface LiveTrailItem {
  at: string
  text: string
  // ALY-270 D-01 additions: optional, absent from an older API or plugin; a malformed value is dropped.
  /** Hook `tool_use_id`: the command of this phrase runs while `tu` is set and `end` is not. */
  tu?: string
  /** When the command ended (ISO). */
  end?: string
  /** The command's result; null when it was closed without a report. */
  ok?: boolean | null
}

/**
 * Activity trail of a step segment or of the run (ALY-264 D-06). Parsed from the SERVER field `activity` (a list
 * `[{at, text}]` with sibling `activityCount`/`activityVerbs`, or `{items, verbs}`), then extended in the cache by the
 * pushed phrases (`live.tool` `phrases`). `items` oldest to newest (at most 50; empty when the server sends only counts),
 * `verbs` in first-occurrence order, `count` = `activityCount`, else the verb sum, else null.
 */
export interface LiveTrail {
  items: LiveTrailItem[]
  verbs: { verb: LiveActivityVerb; n: number }[]
  count: number | null
}

export interface LiveSubagent {
  id: string
  /** Null when the API's charset validation rejected it (ALY-202). */
  type: string | null
  role: LiveSubagentRoleValue | null
  taskKey: string | null
  state: LiveSubagentState
  outcome: string | null
  outcomeCode: string | null
  startedAt: string
  endedAt: string | null
  tool: string | null
  // ALY-257 D-06 additions: optional so an older API (D-10) still parses; malformed values parse as null.
  /** START text (agent-authored, at most 140 code points, untrusted): render as plain text only. */
  desc?: string | null
  /** RESULT text (agent-authored, at most 140 code points, untrusted): render as plain text only. */
  summary?: string | null
  /** Correction round, 0 to 2. */
  attempt?: number | null
  next?: LiveNextStep | null
  checks?: LiveChecks | null
  findings?: LiveFindings | null
  gate?: LiveStepGate | null
  // ALY-264 D-05, D-06 additions (ALY-262): optional, absent from an older API; malformed values parse as null.
  /**
   * The agent id shared by every segment of one agent (ALY-262.7); `id` is then the segment row id, which is also
   * the `subId` of its sub_start/sub_stop events and the `subagentId` of its `live.tool` pushes.
   */
  agentKey?: string | null
  /** Step segment of this agent id (0 first; a resumed agent opens the next one). */
  segment?: number
  phase?: LiveStepPhase | null
  /**
   * Trail parsed from the server `activity` (see LiveTrail), extended by the phrases of the `live.tool` pushes of this
   * row id (ALY-264 D-02, D-12: the trail replaced the client-only `activity` phrase); null when malformed or purged.
   */
  trail?: LiveTrail | null
}

/**
 * One step segment of the events page `steps[]` (ALY-262 AC-15, ALY-264 D-05): every segment of the run, the full
 * trail list only for running and newest-per-agent segments (others carry counts and verbs). `key` is the client
 * key: `id` when the server sends one (always, in the final ALY-262 contract), else `${agentKey ?? subId}#${segment}`,
 * else `${role}@${startedAt}#${segment}`; a key repeated inside one page gets `~1`, `~2`, … so different steps are
 * never folded. Events, snapshot subagents and `live.tool` pushes join a step by `id` only.
 */
export interface LiveStep {
  key: string
  /**
   * The segment row id: the `subId` of this segment's events, the `id` of its snapshot subagent and the `subagentId`
   * of its `live.tool` pushes (ALY-262.7); the only join key.
   */
  id: string | null
  /** Legacy alias of `agentKey` (not in the final ALY-262 contract): groups segments when `agentKey` is absent, never joins. */
  subId: string | null
  /** The agent id shared by every segment of one agent (ALY-262.7). */
  agentKey: string | null
  role: LiveSubagentRoleValue | null
  type: string | null
  taskKey: string | null
  /** 0 when absent or malformed. */
  segment: number
  attempt: number | null
  state: LiveSubagentState
  outcome: string | null
  /** Free code, kept as a string (`ready` and `approved` included, ALY-262 AC-12). */
  outcomeCode: string | null
  phase: LiveStepPhase | null
  startedAt: string
  endedAt: string | null
  desc: string | null
  summary: string | null
  next: LiveNextStep | null
  checks: LiveChecks | null
  findings: LiveFindings | null
  gate: LiveStepGate | null
  trail: LiveTrail | null
}

export interface LiveBindingVisible {
  epic: { key: string; title: string } | null
  spec: { key: string; title: string }
  taskKey: string | null
  source: string
}

export interface LiveBindingHidden {
  hidden: true
}

export type LiveBinding = LiveBindingVisible | LiveBindingHidden | null

export interface LiveRun {
  id: string
  /** Null for a run with no accepted events (ALY-202). */
  shortId: string | null
  agentKind: string
  /** Only free-text field; render as text. */
  deviceName: string
  role: LiveRunRole
  mode: string | null
  /** Run state code (e.g. working, started); the contract does not enumerate it. */
  state: string
  stateSince: string
  startedAt: string
  lastEventAt: string
  endedAt: string | null
  endReason: LiveEndReasonValue | null
  stale: boolean
  tool: string | null
  noteCode: string | null
  attention: LiveAttention | null
  binding: LiveBinding
  /** Self-reported by the session; element shape is not specified by the contract. */
  gates: unknown[]
  returnedCount: number
  subagents: LiveSubagent[]
  /**
   * ALY-257 D-12, ALY-264 D-01: at most 8 readable spec keys, the one the session works on first; absent from an
   * older API (then the binding stands in), and an empty list means "no spec".
   */
  specKeys?: string[]
  // ALY-264 D-04 additions: optional (absent from an older API or with Detailed Live off); malformed values parse as null.
  /** Session label text (at most 60 code points, untrusted): composed by `sessionLabel`, rendered as plain text only. */
  label?: string | null
  labelSource?: LiveLabelSource | null
  /** Basename of the session's working directory (untrusted): only the label fallback reads it. */
  cwdBase?: string | null
  // ALY-264 D-06, D-22 additions (ALY-262 AC-11, AC-13, AC-16): optional; malformed values parse as null.
  /** Working/idle transitions of the run (metadata, not gated; kept when Detailed Live is switched off). */
  stateFlips?: number | null
  /** Pull request number, an integer 1 to 9999999. */
  pr?: number | null
  /** Run-level trail from the server `activity` (main-session tools), extended by the run-level pushes; see LiveTrail. */
  trail?: LiveTrail | null
}

export interface LiveTaskDependency {
  key: string
  status: LiveTaskStatus
}

export interface LiveSpecTask {
  key: string
  title: string
  status: LiveTaskStatus
  blocked: boolean
  position: number
  dependsOn: LiveTaskDependency[]
  /** ALY-257 D-06: anchor ids, at most 12. */
  refs?: string[]
}

export interface LiveSpec {
  key: string
  title: string
  epic: { key: string; title: string } | null
  apps: string[]
  prLinked: boolean
  tasks: LiveSpecTask[]
  /** ALY-257 D-06: project key for "Open in Projects"; validate before building a path. */
  projectKey?: string | null
}

export interface LiveEvent {
  id: string
  at: string
  runId: string
  kind: LiveEventKindValue
  state?: string
  subType?: string
  outcome?: string
  taskKey?: string | null
  /** Read by kind: the gate name on a `gate` event, the step gate chip (`LiveStepGate`) on `sub_stop`. */
  gate?: string
  tool?: string
  // ALY-257 D-06 additions: optional so an older API (D-10) still parses; malformed values parse as null.
  createdAt?: string | null
  subId?: string | null
  role?: LiveSubagentRoleValue | null
  /** Task rows (`kind: 'task'`, D-07). */
  from?: LiveTaskStatus | null
  to?: LiveTaskStatus | null
  outcomeCode?: string | null
  /** Texts and chips only on `sub_start`/`sub_stop` (untrusted; plain text only). */
  desc?: string | null
  summary?: string | null
  attempt?: number | null
  next?: LiveNextStep | null
  checks?: LiveChecks | null
  findings?: LiveFindings | null
}

/** One page of `GET /api/live/runs/:id/events` (ALY-257 D-08), newest first. */
export interface LiveEventsPage {
  events: LiveEvent[]
  /** Opaque cursor for the next older page; null at the oldest. */
  nextBefore: string | null
  /**
   * ALY-262 AC-15: every step segment of the run (one malformed item is dropped). Absent from an older API: the
   * timeline then joins sub_start/sub_stop events as before (ALY-264 D-09, D-17).
   */
  steps?: LiveStep[]
  /** The run-level trail served with the page (`run.activity`); absent from an older API. */
  runTrail?: LiveTrail | null
  /**
   * The run's strong binding served with the page (`run.binding`, ALY-262; same schema as the snapshot's, null when
   * absent on the server or malformed); absent from an older API. Parsed only: no consumer reads it yet.
   */
  runBinding?: LiveBinding
}

export type LiveLogRow = LiveEvent

export interface LiveSnapshot {
  serverTime: string
  runs: LiveRun[]
  specs: LiveSpec[]
  events: LiveLogRow[]
}

// Realtime (named SSE events on GET /api/events/stream)
export const LIVE_SSE_EVENTS = {
  runUpdated: 'live.run.updated',
  runEnded: 'live.run.ended',
  subagentUpdated: 'live.subagent.updated',
  event: 'live.event',
  specProgress: 'live.spec.progress',
  resync: 'live.resync',
  /** Provisional (ALY-215 BR-10, D-18; shipped by ALY-216): dormant until the API sends it. */
  tool: 'live.tool',
} as const
export type LiveSseEventName = (typeof LIVE_SSE_EVENTS)[keyof typeof LIVE_SSE_EVENTS]
/**
 * Live requests stream event (ALY-268). Kept out of LIVE_SSE_EVENTS on purpose: it carries the nonce, so the realtime
 * delta queue never sees it; only `useLiveRequests` and the notifier subscribe.
 */
export const LIVE_REQUEST_SSE_EVENT = 'request'
export const LIVE_SSE_EVENT_NAMES: readonly (LiveSseEventName | typeof LIVE_REQUEST_SSE_EVENT)[] = [
  ...Object.values(LIVE_SSE_EVENTS),
  LIVE_REQUEST_SSE_EVENT,
]

export type LiveRunUpdatedPayload = Omit<LiveRun, 'subagents'>
export interface LiveRunEndedPayload {
  id: string
  endReason: LiveEndReasonValue
  endedAt: string
}
export interface LiveSubagentUpdatedPayload {
  runId: string
  subagent: LiveSubagent
}
export interface LiveEventPayload {
  event: LiveEvent
}
export interface LiveSpecProgressPayload {
  specKey: string
  taskKey: string
  from: LiveTaskStatus
  to: LiveTaskStatus
}
export type LiveResyncPayload = Record<string, never>
/**
 * `live.tool` contract (ALY-215, final ALY-262 shape): the tool of the latest push per source replaces the previous one;
 * its `phrases` are appended to the trail of that source (ALY-264 D-02).
 */
export interface LiveToolPayload {
  runId: string
  /** The segment row id (the `id` of its step and snapshot subagent); null for the main session. */
  subagentId: string | null
  /** The agent id of that segment (ALY-262.7); absent for the main session and from an older server, null when malformed. */
  agentKey?: string | null
  /** Step segment of that agent (0 first); absent for the main session, from an older server or when malformed. */
  segment?: number
  tool: string
  /** The latest phrase (backward compatible; an older server sends only it, which then becomes `phrases`). */
  activity?: string | null
  /**
   * Every accepted phrase of the batch, oldest to newest (server `phrases` `[{at, text}]`; from an older server, the
   * one `activity` phrase at the push time). Each text is cut at 140 code points and the list keeps the newest 50;
   * texts are untrusted and rendered through `agentText` only.
   */
  phrases?: LiveTrailItem[]
  at: string
}

export interface LiveSsePayloads {
  'live.run.updated': LiveRunUpdatedPayload
  'live.run.ended': LiveRunEndedPayload
  'live.subagent.updated': LiveSubagentUpdatedPayload
  'live.event': LiveEventPayload
  'live.spec.progress': LiveSpecProgressPayload
  'live.resync': LiveResyncPayload
  'live.tool': LiveToolPayload
}

export type LiveConnectionState = 'connected' | 'reconnecting' | 'offline'

// Live requests (ALY-268 contract, ALY-270 D-02): every field and event is optional for the app (D-06).
// Plain unions, no value: `lib/sse-service` imports this file, so a value here sits in the initial chunk. The lists
// that parse them live in `services/live.service.ts`, tied to these unions.
export type LiveRequestKind = 'permission' | 'question'
export type LiveRequestRisk = 'normal' | 'high'
export type LiveRequestState = 'pending' | 'answered' | 'delivered' | 'undelivered' | 'terminal' | 'expired'
export type LiveRequestAuditEvent = 'opened' | 'answered' | 'delivered' | 'undelivered' | 'terminal' | 'expired'
export type LiveRequestAuditActor = 'plugin' | 'user' | 'system'

export interface LiveRequestOption {
  label: string
  description?: string | null
}

/** One choice of a permission request as the list serves it (ALY-291 D-03). `scope` is a plain string; the app keeps no vocabulary of it. */
export interface LiveRequestPermissionOption {
  id: string
  label: string
  scope: string
}

export interface LiveRequestQuestion {
  header?: string | null
  question: string
  multiSelect?: boolean
  options: LiveRequestOption[]
}

export interface LiveRequestAuditEntry {
  event: LiveRequestAuditEvent
  at: string
  actor: LiveRequestAuditActor
  /** Informational, never trusted. */
  device: string | null
  latencyMs: number | null
  /** Absent until the API serves it. */
  clientKind?: string | null
}

/** One request as the app keeps it: never a nonce or a hash, see LiveRequestWire. Texts are untrusted plain text. */
export interface LiveRequest {
  id: string
  kind: LiveRequestKind
  tool: string
  /** Non-null only while pending and Detailed Live is on. */
  phrase: string | null
  /** Non-null only while pending and Detailed Live is on. */
  questions: LiveRequestQuestion[] | null
  risk: LiveRequestRisk
  state: LiveRequestState
  answerable: boolean
  expiresAt: string
  createdAt: string
  /** Non-null only while pending; dropped when the request leaves pending. Absent on an older API. */
  options?: LiveRequestPermissionOption[] | null
  /** True when the plugin could not list every option. */
  optionsPartial?: boolean
  /** Text free: `allow`, `deny`, `answered 2 questions` or null. `option` is the one chosen, when the API serves it. */
  decision: { summary: string | null; option?: LiveRequestPermissionOption }
  /** At most 20 entries, oldest first. */
  audit: LiveRequestAuditEntry[]
}

/** What decides a request. Memory only: never logged, persisted, in a URL or in query data. */
export interface LiveRequestSecret {
  nonce: string
  hash: string
}

/** A request as read from the API. Exists only in the service return; `useLiveRequests` strips it before the cache. */
export type LiveRequestWire = LiveRequest & Partial<LiveRequestSecret>

/**
 * The `request` stream event as parsed: the fields of a later change only, or the whole offer of a pending,
 * answerable request. Exists only in `parseLiveRequestEvent` and the subscribers' handlers.
 */
export type LiveRequestEvent = Pick<LiveRequest, 'id' | 'state' | 'answerable'> &
  Partial<Pick<LiveRequest, 'kind' | 'tool' | 'risk' | 'expiresAt'>> &
  Partial<LiveRequestSecret> & {
    runId: string
    phrase?: string | null
    questions?: LiveRequestQuestion[] | null
  }

export type LiveRequestDecision =
  | { behavior?: 'allow' | 'deny'; option?: string; message?: string }
  | { answers: { q: number; picks: number[]; other?: string }[] }

export interface LiveRequestDecisionBody extends LiveRequestSecret {
  decision: LiveRequestDecision
}

export interface LiveRequestDecisionResult {
  id: string
  state: LiveRequestState
}

/** Web push subscription as the API takes it (ALY-275 D-01): `POST` and `DELETE /api/live/push/subscriptions`. */
export interface PushSubscriptionBody {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/** `GET /api/live/push/vapid-key` (ALY-275 D-01). */
export interface LivePushVapidKey {
  key: string
}
