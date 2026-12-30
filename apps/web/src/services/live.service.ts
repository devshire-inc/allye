import { isAxiosError } from 'axios'
import { z } from 'zod'
import { isElectron } from '@/lib/desktop'
import api from './api'
import {
  LIVE_ACTIVITY_VERBS,
  LIVE_ATTENTIONS,
  LIVE_END_REASONS,
  LIVE_EVENT_KINDS,
  LIVE_LABEL_SOURCES,
  LIVE_NEXT_STEPS,
  LIVE_RUN_ROLES,
  LIVE_STEP_GATES,
  LIVE_STEP_PHASES,
  LIVE_SUBAGENT_ROLES,
  LIVE_SUBAGENT_STATES,
  LIVE_TASK_STATUSES,
  type LiveActivityVerb,
  type LiveBinding,
  type LiveEventsPage,
  type LiveRequestAuditActor,
  type LiveRequestAuditEntry,
  type LiveRequestAuditEvent,
  type LiveRequestDecisionBody,
  type LiveRequestDecisionResult,
  type LiveRequestEvent,
  type LiveRequestKind,
  type LiveRequestRisk,
  type LiveRequestState,
  type LiveRequestWire,
  type LiveSnapshot,
  type LiveStep,
  type LiveTrail,
  type LiveTrailItem,
  type PushSubscriptionBody,
} from '@/types/live.types'

// Strict on required fields and enums; unknown extra fields are stripped (D-01: additions are additive).
const iso = z.string().datetime({ offset: true })
const keyTitle = z.object({ key: z.string(), title: z.string() })
const taskStatus = z.enum(LIVE_TASK_STATUSES)

/** Maximum length of an agent-authored text (desc, activity, summary), in Unicode code points (ALY-257 D-01). */
export const LIVE_TEXT_MAX = 140
const codePoints = (s: string) => [...s].length
const liveText = z.string().refine((s) => codePoints(s) <= LIVE_TEXT_MAX)

/**
 * ALY-257 D-06 additions (ALY-259 AC-21): optional, so an older API parses (the key stays absent), and
 * lenient, so a malformed value becomes null (or []) instead of failing the snapshot. Unknown keys are stripped.
 */
const lenient = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional().catch(null)
const lenientList = (max: number) =>
  z
    .array(z.unknown())
    .transform((items) => items.filter((item): item is string => typeof item === 'string').slice(0, max))
    .optional()
    .catch([])
const chipCount = z.number().int().min(0).max(99)
// All-or-nothing (D-02): one bad count drops the whole chip.
const checksSchema = z.object({ ok: chipCount, run: chipCount })
const findingsSchema = z.object({ critical: chipCount, high: chipCount, medium: chipCount, low: chipCount, info: chipCount })
const stepFields = {
  desc: lenient(liveText),
  summary: lenient(liveText),
  attempt: lenient(z.number().int().min(0).max(2)),
  next: lenient(z.enum(LIVE_NEXT_STEPS)),
  checks: lenient(checksSchema),
  findings: lenient(findingsSchema),
}

// ---------------------------------------------------------------------------
// Trails (ALY-264 D-06, ALY-262 AC-05/AC-10/AC-11). The SERVER field `activity` (a list `[{at, text}]` with sibling
// `activityCount`/`activityVerbs`, or `{items, verbs}`) is parsed into the CLIENT field `trail` (no `activity` field
// reaches the cache; ALY-264 D-12 removed the client phrase). Texts are kept raw here (cut at 140 code points) and
// cleaned by the Live model with `agentText` when it builds a row (D-44); never rendered as markup.

/** Most phrases kept per trail, newest kept (ALY-262 AC-03). */
export const LIVE_TRAIL_MAX_ITEMS = 50
/** Ceiling of a trail count (ALY-262 AC-10). */
export const LIVE_TRAIL_COUNT_MAX = 1_000_000
/** Most step segments read from one events page (ALY-262 D-16: 128 step rows per run). */
export const LIVE_STEPS_MAX = 128

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isIsoString = (v: unknown): v is string => iso.safeParse(v).success
const VERBS: ReadonlySet<string> = new Set(LIVE_ACTIVITY_VERBS)

/** A phrase text cut at LIVE_TEXT_MAX code points. */
function capText(text: string): string {
  const chars = [...text]
  return chars.length > LIVE_TEXT_MAX ? chars.slice(0, LIVE_TEXT_MAX).join('') : text
}

/** Hook `tool_use_id` of a command (ALY-270 D-01). */
const LIVE_TOOL_USE_ID = /^[A-Za-z0-9_-]{1,64}$/

/** `tu`, `end` and `ok` of a phrase (ALY-270 D-01), lenient. A malformed `end` drops all three: the phrase never reads as running. */
function commandFields({ tu, end, ok }: Record<string, unknown>): Pick<LiveTrailItem, 'tu' | 'end' | 'ok'> {
  if (end !== undefined && end !== null && !isIsoString(end)) return {}
  return {
    ...(typeof tu === 'string' && LIVE_TOOL_USE_ID.test(tu) ? { tu } : {}),
    ...(isIsoString(end) ? { end } : {}),
    ...(typeof ok === 'boolean' ? { ok } : ok === null ? { ok: null } : {}),
  }
}

/** One `{at, text}` phrase (a bare string too when `fallbackAt` is given); an empty or non-string text is dropped. */
function trailItem(value: unknown, fallbackAt?: string): LiveTrailItem | null {
  if (typeof value === 'string') return fallbackAt !== undefined && value !== '' ? { at: fallbackAt, text: capText(value) } : null
  if (!isRecord(value) || typeof value.text !== 'string' || value.text === '') return null
  const at = isIsoString(value.at) ? value.at : fallbackAt
  return at === undefined ? null : { at, text: capText(value.text), ...commandFields(value) }
}

/** Phrases oldest to newest, malformed ones dropped, the newest LIVE_TRAIL_MAX_ITEMS kept. */
function trailItems(list: readonly unknown[], fallbackAt?: string): LiveTrailItem[] {
  const items = list.map((v) => trailItem(v, fallbackAt)).filter((i): i is LiveTrailItem => i !== null)
  return items.slice(-LIVE_TRAIL_MAX_ITEMS)
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= LIVE_TRAIL_COUNT_MAX

/** `[{verb, n}]` in first-occurrence order; a verb outside the D-06 vocabulary counts as Other; null when not a list. */
function trailVerbs(value: unknown): LiveTrail['verbs'] | null {
  if (!Array.isArray(value)) return null
  const verbs: LiveTrail['verbs'] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.verb !== 'string' || !isCount(entry.n) || entry.n === 0) continue
    const verb = (VERBS.has(entry.verb) ? entry.verb : 'Other') as LiveActivityVerb
    const held = verbs.find((v) => v.verb === verb)
    if (held) held.n = Math.min(LIVE_TRAIL_COUNT_MAX, held.n + entry.n)
    else verbs.push({ verb, n: entry.n })
  }
  return verbs
}

/**
 * The trail of a step segment or run from its server fields: `count` = `activityCount`, else the verb sum, else
 * null; null when none of the three is usable (absent, null after a Detailed Live purge, or malformed).
 */
export function liveTrail(activity: unknown, activityCount?: unknown, activityVerbs?: unknown): LiveTrail | null {
  let items: LiveTrailItem[] | null = null
  let verbSource = activityVerbs
  if (Array.isArray(activity)) items = trailItems(activity)
  else if (isRecord(activity)) {
    if (Array.isArray(activity.items)) items = trailItems(activity.items)
    if (activity.verbs !== undefined) verbSource = activity.verbs
  }
  const verbs = trailVerbs(verbSource)
  const count = isCount(activityCount)
    ? activityCount
    : verbs !== null
      ? Math.min(LIVE_TRAIL_COUNT_MAX, verbs.reduce((sum, v) => sum + v.n, 0))
      : null
  if (items === null && verbs === null && count === null) return null
  return { items: items ?? [], verbs: verbs ?? [], count }
}

/** Server trail fields, taken as they come and mapped by `withTrail`. */
const trailFields = { activity: z.unknown(), activityCount: z.unknown(), activityVerbs: z.unknown() }
interface TrailSource {
  activity?: unknown
  activityCount?: unknown
  activityVerbs?: unknown
}

/** Replaces the server trail fields by `trail`; with none of them present (an older API) no `trail` key is added. */
function withTrail<T extends TrailSource>(data: T): Omit<T, keyof TrailSource> & { trail?: LiveTrail | null } {
  const { activity, activityCount, activityVerbs, ...rest } = data
  if (activity === undefined && activityCount === undefined && activityVerbs === undefined) return rest
  return { ...rest, trail: liveTrail(activity, activityCount, activityVerbs) }
}

/** ALY-264 D-04: the session label fields, lenient; the client strips and caps them (`sessionLabel`). */
const labelFields = {
  label: lenient(z.string()),
  labelSource: lenient(z.enum(LIVE_LABEL_SOURCES)),
  cwdBase: lenient(z.string()),
}

/** A segment row id or an agent id (ALY-262.7). */
const agentIdSchema = z.string().min(1).max(128)
/** Step segment number (ALY-264 D-05): 0 first. */
const segmentSchema = z.number().int().min(0).max(99)
const phaseSchema = z.enum(LIVE_STEP_PHASES)

const subagentSchema = z.object({
  id: z.string(),
  type: z.string().nullable(),
  // Unknown roles/reasons/kinds are kept as strings (D-01: additions are additive).
  role: z.union([z.enum(LIVE_SUBAGENT_ROLES), z.string()]).nullable(),
  taskKey: z.string().nullable(),
  state: z.enum(LIVE_SUBAGENT_STATES),
  outcome: z.string().nullable(),
  outcomeCode: z.string().nullable(),
  startedAt: iso,
  endedAt: iso.nullable(),
  tool: z.string().nullable(),
  ...stepFields,
  gate: lenient(z.enum(LIVE_STEP_GATES)),
  // ALY-264 D-05, D-06: optional; a malformed segment is dropped, a malformed phase or agentKey is null.
  agentKey: lenient(agentIdSchema),
  segment: segmentSchema.optional().catch(undefined),
  phase: lenient(phaseSchema),
  ...trailFields,
}).transform(withTrail)

const bindingSchema = z.union([
  z.null(),
  z.object({ hidden: z.literal(true) }),
  z.object({
    epic: keyTitle.nullable(),
    spec: keyTitle,
    taskKey: z.string().nullable(),
    source: z.string(),
  }),
])

/** ALY-264 D-06, D-22: run metadata (not gated), lenient. */
const runMetaFields = {
  stateFlips: lenient(z.number().int().min(0)),
  pr: lenient(z.number().int().min(1).max(9_999_999)),
}

const runSchema = z.object({
  id: z.string(),
  shortId: z.string().nullable(),
  agentKind: z.string(),
  deviceName: z.string(),
  role: z.enum(LIVE_RUN_ROLES),
  mode: z.string().nullable(),
  state: z.string(),
  stateSince: iso,
  startedAt: iso,
  lastEventAt: iso,
  endedAt: iso.nullable(),
  endReason: z.union([z.enum(LIVE_END_REASONS), z.string()]).nullable(),
  stale: z.boolean(),
  tool: z.string().nullable(),
  noteCode: z.string().nullable(),
  attention: z.enum(LIVE_ATTENTIONS).nullable(),
  binding: bindingSchema,
  gates: z.array(z.unknown()),
  returnedCount: z.number().int().nonnegative(),
  subagents: z.array(subagentSchema),
  specKeys: lenientList(8),
  ...labelFields,
  ...runMetaFields,
  ...trailFields,
}).transform(withTrail)

const specSchema = z.object({
  key: z.string(),
  title: z.string(),
  epic: keyTitle.nullable(),
  apps: z.array(z.string()),
  prLinked: z.boolean(),
  tasks: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      status: taskStatus,
      blocked: z.boolean(),
      position: z.number(),
      dependsOn: z.array(z.object({ key: z.string(), status: taskStatus })),
      refs: lenientList(12),
    }),
  ),
  projectKey: lenient(z.string()),
})

const eventSchema = z.object({
  id: z.string(),
  at: iso,
  runId: z.string(),
  kind: z.union([z.enum(LIVE_EVENT_KINDS), z.string()]),
  state: z.string().nullish(),
  subType: z.string().nullish(),
  outcome: z.string().nullish(),
  taskKey: z.string().nullish(),
  gate: z.string().nullish(),
  tool: z.string().nullish(),
  createdAt: lenient(iso),
  subId: lenient(z.string()),
  role: lenient(z.union([z.enum(LIVE_SUBAGENT_ROLES), z.string()])),
  from: lenient(taskStatus),
  to: lenient(taskStatus),
  outcomeCode: lenient(z.string()),
  ...stepFields,
})

// Realtime delta schemas, shared with the hook so a delta is held to the same rules as the snapshot.
export const liveSubagentSchema = subagentSchema
export const liveEventSchema = eventSchema
/** Allow-list of the run fields a `live.run.updated` delta may change; everything else is stripped. */
export const liveRunPatchSchema = z
  .object({
    id: z.string(),
    state: z.string(),
    stateSince: iso,
    lastEventAt: iso,
    endedAt: iso.nullable(),
    endReason: z.union([z.enum(LIVE_END_REASONS), z.string()]).nullable(),
    mode: z.string().nullable(),
    tool: z.string().nullable(),
    noteCode: z.string().nullable(),
    attention: z.enum(LIVE_ATTENTIONS).nullable(),
    binding: bindingSchema,
    gates: z.array(z.unknown()),
    returnedCount: z.number().int().nonnegative(),
    ...labelFields,
    ...runMetaFields,
    ...trailFields,
  })
  .partial()
  .required({ id: true, lastEventAt: true })
  // A push carrying the server `activity` patches `trail` (ALY-264 D-06); without it the cached trail stays.
  .transform(withTrail)
/** Maximum length of a run or subagent id in a `live.tool` push (server UUIDs are 36). */
export const LIVE_TOOL_ID_MAX = 64
/** Same safe tool-name shape as `toolLabel` (screens/live/model/note-labels.ts); at most 64 characters. */
export const LIVE_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
/** Bound of the activity phrase in code points (ALY-257 D-01; was 200 for ALY-215 BR-14): longer is malformed. */
export const LIVE_TOOL_ACTIVITY_MAX = LIVE_TEXT_MAX
const toolIdSchema = z.string().min(1).max(LIVE_TOOL_ID_MAX)
/**
 * `live.tool` push (ALY-215 BR-10, D-18; final ALY-262 contract): `{runId, subagentId, agentKey, segment, tool,
 * activity, phrases, at}`. `subagentId` is the segment row id (the `id` of its step and snapshot subagent, null for the
 * main session); `agentKey` and `segment` ride with it. `phrases` `[{at, text}]` are every accepted phrase of the
 * batch, oldest to newest (a malformed list counts as absent, a malformed item is dropped, texts cut at 140 code
 * points, the newest 50 kept); `activity` is the latest phrase (backward compatible: an older server sends only it,
 * which then becomes the one phrase). Every other field is checked; unknown keys are stripped, so nothing else
 * reaches the cache. A longer `activity` or another type rejects the whole push.
 */
export const liveToolSchema = z
  .object({
    runId: toolIdSchema,
    subagentId: toolIdSchema.nullable(),
    agentKey: lenient(agentIdSchema),
    segment: segmentSchema.optional().catch(undefined),
    tool: z.string().max(64).regex(LIVE_TOOL_NAME),
    activity: z
      .string()
      .refine((s) => codePoints(s) <= LIVE_TOOL_ACTIVITY_MAX)
      .nullable()
      .optional(),
    phrases: z.array(z.unknown()).optional().catch(undefined),
    at: iso,
  })
  .transform(({ activity, phrases: list, ...push }) => {
    const phrases: LiveTrailItem[] =
      list !== undefined ? trailItems(list, push.at) : typeof activity === 'string' && activity !== '' ? [{ at: push.at, text: activity }] : []
    const latest = activity ?? (phrases.length > 0 ? phrases[phrases.length - 1].text : activity)
    return { ...push, activity: latest, phrases }
  })
export const liveSpecProgressSchema = z.object({
  specKey: z.string(),
  taskKey: z.string(),
  from: taskStatus,
  to: taskStatus,
})

const snapshotSchema = z.object({
  serverTime: iso,
  runs: z.array(runSchema),
  specs: z.array(specSchema),
  events: z.array(eventSchema),
})

const liveEnvelopeSchema = z.object({ data: snapshotSchema })

/**
 * One step segment of `steps[]` (ALY-262 AC-15): `state` and `startedAt` are required (else the step is dropped),
 * every other field is lenient; `segment` defaults to 0; the join `key` is computed here (ALY-264 D-05).
 */
const stepSchema = z
  .object({
    id: lenient(agentIdSchema),
    subId: lenient(agentIdSchema),
    agentKey: lenient(agentIdSchema),
    role: lenient(z.union([z.enum(LIVE_SUBAGENT_ROLES), z.string()])),
    type: lenient(z.string()),
    taskKey: lenient(z.string()),
    segment: segmentSchema.catch(0),
    state: z.enum(LIVE_SUBAGENT_STATES),
    outcome: lenient(z.string()),
    outcomeCode: lenient(z.string()),
    phase: lenient(phaseSchema),
    startedAt: iso,
    endedAt: lenient(iso),
    ...stepFields,
    gate: lenient(z.enum(LIVE_STEP_GATES)),
    ...trailFields,
  })
  // Same strictNullChecks note as getSnapshot: z.infer makes every field optional, the parse guarantees the shape.
  .transform((s) => {
    const id = s.id ?? null
    const subId = s.subId ?? null
    const agentKey = s.agentKey ?? null
    // The agent id: `agentKey` (ALY-262.7), else a legacy `subId`; only a key-less step's fallback key and grouping use it.
    const agent = agentKey ?? subId
    const role = s.role ?? null
    return {
      key: id ?? (agent !== null ? `${agent}#${s.segment}` : `${role ?? 'crew'}@${s.startedAt}#${s.segment}`),
      id,
      subId,
      agentKey,
      role,
      type: s.type ?? null,
      taskKey: s.taskKey ?? null,
      segment: s.segment,
      attempt: s.attempt ?? null,
      state: s.state,
      outcome: s.outcome ?? null,
      outcomeCode: s.outcomeCode ?? null,
      phase: s.phase ?? null,
      startedAt: s.startedAt,
      endedAt: s.endedAt ?? null,
      desc: s.desc ?? null,
      summary: s.summary ?? null,
      next: s.next ?? null,
      checks: s.checks ?? null,
      findings: s.findings ?? null,
      gate: s.gate ?? null,
      trail: liveTrail(s.activity, s.activityCount, s.activityVerbs),
    } as LiveStep
  })

/**
 * `steps[]` is lenient per item (one malformed step is dropped); a value that is not a list counts as absent. A key
 * repeated inside the page (two key-less steps of one role, start and segment) gets `~1`, `~2`, … in page order, so
 * different steps are never folded into one (the same step read on another page gets the same key).
 */
const stepsSchema = z
  .array(z.unknown())
  .transform((items) => {
    const seen = new Map<string, number>()
    return items.slice(0, LIVE_STEPS_MAX).flatMap((item) => {
      const parsed = stepSchema.safeParse(item)
      if (!parsed.success) return []
      const step = parsed.data
      const n = seen.get(step.key) ?? 0
      seen.set(step.key, n + 1)
      return [n === 0 ? step : { ...step, key: `${step.key}~${n}` }]
    })
  })
  .optional()
  .catch(undefined)

const eventsPageSchema = z
  .object({ events: z.array(eventSchema), nextBefore: z.string().min(1).nullable(), steps: stepsSchema, run: z.unknown() })
  .transform(({ run, steps, ...page }) => {
    const out = { ...page } as LiveEventsPage
    if (steps !== undefined) out.steps = steps
    // The run-level trail rides on the page as `run.activity` (ALY-262 AC-15); absent from an older API.
    if (isRecord(run) && (run.activity !== undefined || run.activityCount !== undefined || run.activityVerbs !== undefined)) {
      out.runTrail = liveTrail(run.activity, run.activityCount, run.activityVerbs)
    }
    // `run.binding`: the strong binding, same schema as the snapshot's (null when malformed); absent from an older API.
    if (isRecord(run) && run.binding !== undefined) {
      const binding = bindingSchema.safeParse(run.binding)
      out.runBinding = binding.success ? (binding.data as LiveBinding) : null
    }
    return out
  })
/** One parsing seam for the events page: the `{data}` envelope (as GET /api/live) or a bare body. */
const eventsPageBodySchema = z.union([z.object({ data: eventsPageSchema }).transform((body) => body.data), eventsPageSchema])
/** Opaque keyset cursor (base64url, ALY-257 D-08). */
const LIVE_CURSOR = /^[A-Za-z0-9_-]{1,1024}={0,2}$/
const runEventsRequestSchema = z.object({
  runId: z.string().uuid(),
  before: z.string().regex(LIVE_CURSOR).nullish(),
  limit: z.number().int().min(1).max(100).optional(),
})

// ---------------------------------------------------------------------------
// Live requests (ALY-268 contract, ALY-270 D-02, D-06). Every field and event is optional for the app: a row or event
// that does not parse is dropped, never thrown, and the session then shows today's needs-you behaviour (AC-13).
// `nonce` and `hash` stop at the service return and `parseLiveRequestEvent`: `useLiveRequests` strips them.

// The value lists of the request unions live here, out of the initial chunk (see `types/live.types.ts`).
const LIVE_REQUEST_KINDS = ['permission', 'question'] as const
const LIVE_REQUEST_RISKS = ['normal', 'high'] as const
export const LIVE_REQUEST_STATES = ['pending', 'answered', 'delivered', 'undelivered', 'terminal', 'expired'] as const
const LIVE_REQUEST_AUDIT_EVENTS = ['opened', 'answered', 'delivered', 'undelivered', 'terminal', 'expired'] as const
const LIVE_REQUEST_AUDIT_ACTORS = ['plugin', 'user', 'system'] as const

/** `A` when it lists exactly the union `U`; a missing or an unknown value fails the build. */
type Whole<U extends string, A extends readonly U[]> = [U] extends [A[number]] ? A : never

const requestKindSchema = z.enum(LIVE_REQUEST_KINDS satisfies Whole<LiveRequestKind, typeof LIVE_REQUEST_KINDS>)
const requestRiskSchema = z.enum(LIVE_REQUEST_RISKS satisfies Whole<LiveRequestRisk, typeof LIVE_REQUEST_RISKS>)
const requestStateSchema = z.enum(LIVE_REQUEST_STATES satisfies Whole<LiveRequestState, typeof LIVE_REQUEST_STATES>)
const requestAuditEventSchema = z.enum(LIVE_REQUEST_AUDIT_EVENTS satisfies Whole<LiveRequestAuditEvent, typeof LIVE_REQUEST_AUDIT_EVENTS>)
const requestAuditActorSchema = z.enum(LIVE_REQUEST_AUDIT_ACTORS satisfies Whole<LiveRequestAuditActor, typeof LIVE_REQUEST_AUDIT_ACTORS>)

const requestIdSchema = z.string().uuid()
const requestSecretFields = {
  nonce: z.string().min(1).max(512).optional().catch(undefined),
  hash: z.string().regex(/^[0-9a-fA-F]{64}$/).optional().catch(undefined),
}
const requestQuestionsSchema = z
  .array(
    z.object({
      header: z.string().nullish(),
      question: z.string(),
      multiSelect: z.boolean().optional(),
      options: z.array(z.object({ label: z.string(), description: z.string().nullish() })).min(1),
    }),
  )
  .min(1)

/** One audit entry: an unknown event or actor drops it; unknown keys, a nonce included, are stripped. */
const requestAuditSchema = z.object({
  event: requestAuditEventSchema,
  at: iso,
  actor: requestAuditActorSchema,
  device: z.string().nullable().catch(null),
  latencyMs: z.number().nullable().catch(null),
  clientKind: lenient(z.string()),
})

const requestAuditListSchema = z
  .array(z.unknown())
  .catch([])
  .transform((items) =>
    items.flatMap((item) => {
      const parsed = requestAuditSchema.safeParse(item)
      return parsed.success ? [parsed.data as LiveRequestAuditEntry] : []
    }),
  )

/** One permission option; an entry missing a string id, label or scope is dropped. */
const requestOptionSchema = z.object({ id: z.string().min(1), label: z.string(), scope: z.string() })
const requestOptionsSchema = z
  .array(z.unknown())
  .nullable()
  .optional()
  .transform((items) => (items == null ? items : items.flatMap((item) => {
    const parsed = requestOptionSchema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })))
  .catch(undefined)

const requestDecisionSchema = z
  .object({
    summary: z.string().nullable().catch(null),
    option: requestOptionSchema.optional().catch(undefined),
  })
  .catch({ summary: null })

const requestSchema = z.object({
  id: requestIdSchema,
  kind: requestKindSchema,
  tool: z.string(),
  phrase: z.string().nullish().transform((v) => v ?? null),
  questions: requestQuestionsSchema.nullish().transform((v) => v ?? null),
  risk: requestRiskSchema,
  state: requestStateSchema,
  answerable: z.boolean(),
  expiresAt: iso,
  createdAt: iso,
  options: requestOptionsSchema,
  optionsPartial: z.boolean().optional().catch(undefined),
  decision: requestDecisionSchema,
  audit: requestAuditListSchema,
  ...requestSecretFields,
})

const requestsListSchema = z.object({ requests: z.array(z.unknown()) }).transform(({ requests }) =>
  requests.flatMap((item) => {
    const parsed = requestSchema.safeParse(item)
    return parsed.success ? [parsed.data as LiveRequestWire] : []
  }),
)
const requestsBodySchema = z.union([z.object({ data: requestsListSchema }).transform((body) => body.data), requestsListSchema])

const decisionResultSchema = z.object({ id: z.string(), state: requestStateSchema })
const decisionBodySchema = z.union([z.object({ data: decisionResultSchema }).transform((body) => body.data), decisionResultSchema])

const requestEventSchema = z.object({
  id: requestIdSchema,
  runId: requestIdSchema,
  state: requestStateSchema,
  answerable: z.boolean().catch(false),
  expiresAt: iso.optional().catch(undefined),
  kind: requestKindSchema.optional().catch(undefined),
  tool: z.string().optional().catch(undefined),
  risk: requestRiskSchema.optional().catch(undefined),
  phrase: lenient(z.string()),
  questions: lenient(requestQuestionsSchema),
  ...requestSecretFields,
})

/** The `request` stream event (ALY-268), or null when it is malformed: it never throws. */
export function parseLiveRequestEvent(payload: unknown): LiveRequestEvent | null {
  const parsed = requestEventSchema.safeParse(payload)
  // Same strictNullChecks note as getSnapshot.
  return parsed.success ? (parsed.data as LiveRequestEvent) : null
}

const vapidKeyResult = z.object({ key: z.string().min(1) })
const vapidKeyBodySchema = z.union([z.object({ data: vapidKeyResult }).transform((body) => body.data), vapidKeyResult])

/** Drops the request body from an HTTP or network error (see `LiveService.decide`) and rethrows the same error. */
function scrubAndRethrow(error: unknown): never {
  if (isAxiosError(error) && error.config) error.config.data = undefined
  throw error
}

export class LiveApiError extends Error {
  constructor(message = 'The live response is not valid. Try again.') {
    super(message)
    this.name = 'LiveApiError'
  }
}

class LiveService {
  /** GET /api/live: the caller's own runs; no team scope. */
  async getSnapshot(): Promise<LiveSnapshot> {
    const response = await api.get<unknown>('/api/live')
    const parsed = liveEnvelopeSchema.safeParse(response.data)
    if (!parsed.success) throw new LiveApiError()
    // tsconfig is not strictNullChecks, so z.infer makes every field optional; the parse above guarantees the shape.
    return parsed.data.data as LiveSnapshot
  }

  /**
   * GET /api/live/runs/:id/events (ALY-257 D-08): one newest-first page of a run's history. A non-UUID id or
   * an invalid cursor/limit is refused before any request; HTTP errors (404 RUN_NOT_FOUND, 429) propagate.
   */
  async getRunEvents(runId: string, params: { before?: string | null; limit?: number } = {}): Promise<LiveEventsPage> {
    const request = runEventsRequestSchema.safeParse({ runId, ...params })
    if (!request.success) throw new LiveApiError('The live session request is not valid.')
    const { before, limit } = request.data
    const query: { before?: string; limit?: number } = {}
    if (before != null) query.before = before
    if (limit !== undefined) query.limit = limit
    const response = await api.get<unknown>(`/api/live/runs/${request.data.runId}/events`, { params: query })
    const parsed = eventsPageBodySchema.safeParse(response.data)
    if (!parsed.success) throw new LiveApiError()
    // Same strictNullChecks note as getSnapshot.
    return parsed.data as LiveEventsPage
  }

  /**
   * GET /api/live/runs/:id/requests (ALY-268): the newest requests of a run the caller owns. A row that does not parse
   * is dropped; HTTP errors propagate (404 for an older API, another user's run or an unknown one, identical).
   */
  async getRunRequests(runId: string): Promise<LiveRequestWire[]> {
    if (!requestIdSchema.safeParse(runId).success) throw new LiveApiError('The live session request is not valid.')
    const response = await api.get<unknown>(`/api/live/runs/${runId}/requests`)
    const parsed = requestsBodySchema.safeParse(response.data)
    if (!parsed.success) throw new LiveApiError()
    // Same strictNullChecks note as getSnapshot.
    return parsed.data as LiveRequestWire[]
  }

  /**
   * POST /api/live/requests/:id/decision (ALY-268): sends exactly `{hash, nonce, decision}`. An error rethrows as the
   * same object, so `toUserError` reads the coded object in `error.message`, with the request body scrubbed first:
   * `AxiosError.toJSON` includes `config.data`, which is the hash, the nonce and any free text. `error.response.config`
   * is the same object. Interceptor replays finish before this catch.
   * `x-device-name` is what the audit shows as the device (ALY-270.16). It is a constant per client because the API
   * counts it in the decision fingerprint, so another value would turn a same-body retry into a 409, and it says only
   * the client kind: never a user agent, a hostname or user text.
   */
  async decide(requestId: string, { hash, nonce, decision }: LiveRequestDecisionBody): Promise<LiveRequestDecisionResult> {
    if (!requestIdSchema.safeParse(requestId).success) throw new LiveApiError('The live request is not valid.')
    const headers = { 'x-device-name': isElectron() ? 'desktop' : 'web' }
    const response = await api
      .post<unknown>(`/api/live/requests/${requestId}/decision`, { hash, nonce, decision }, { headers })
      .catch((error: unknown) => {
        if (isAxiosError(error) && error.config) error.config.data = undefined
        throw error
      })
    const parsed = decisionBodySchema.safeParse(response.data)
    if (!parsed.success) throw new LiveApiError()
    // Same strictNullChecks note as getSnapshot.
    return parsed.data as LiveRequestDecisionResult
  }

  /** GET /api/live/push/vapid-key (ALY-275 D-01): the public application server key, base64url. HTTP errors propagate. */
  async getPushVapidKey(): Promise<string> {
    const response = await api.get<unknown>('/api/live/push/vapid-key')
    const parsed = vapidKeyBodySchema.safeParse(response.data)
    if (!parsed.success) throw new LiveApiError()
    return parsed.data.key
  }

  /**
   * POST /api/live/push/subscriptions (ALY-275 D-01): idempotent upsert and heartbeat, 204. Sends exactly
   * `{endpoint, keys: {p256dh, auth}}`. An error rethrows as the same object, so the API code (`invalid_subscription`) stays
   * readable from `error.response.data` (`readApiErrorCode`), with the body scrubbed first: the endpoint and keys must
   * never reach a log (same reason as `decide`).
   */
  async subscribePush({ endpoint, keys }: PushSubscriptionBody): Promise<void> {
    await api.post('/api/live/push/subscriptions', { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }).catch(scrubAndRethrow)
  }

  /**
   * DELETE /api/live/push/subscriptions (ALY-275 D-01, D-09): idempotent, 204, same body. Auth recovery stays on, so an
   * in-session Disable on an expired token refreshes it; only the logout cleanup passes `skipAuthRecovery`, so a 401 there
   * never refreshes tokens or redirects. Errors rethrow scrubbed, like `subscribePush`.
   */
  async unsubscribePush({ endpoint, keys }: PushSubscriptionBody, options?: { skipAuthRecovery?: boolean }): Promise<void> {
    const data = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }
    await api.delete('/api/live/push/subscriptions', options?.skipAuthRecovery ? { data, skipAuthRecovery: true } : { data }).catch(scrubAndRethrow)
  }
}

export const liveService = new LiveService()
