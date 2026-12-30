import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'

import {
  LIVE_REQUEST_SSE_EVENT,
  type LiveEventsPage,
  type LiveRequestAuditEntry,
  type LiveRequestDecision,
  type LiveRequestDecisionBody,
  type LiveRequestDecisionResult,
  type LiveRequestPermissionOption,
  type LiveRequestState,
  type LiveRequestWire,
  type LiveRun,
  type LiveTrail,
} from '@/types/live.types'
import type { ShipSceneName } from './ship-controller'
import { shipBoardSession, type ShipBoardAsk, type ShipBoardScript } from './ship-replay'
import { replayRunId } from './tree-replay'

/** Demo option sets in the wire shape: ids, labels and scopes are the closed table of ALY-291 D-02 (demo data, the app authors none). */
const ONCE: LiveRequestPermissionOption = { id: 'allow_once', label: 'Yes', scope: 'once' }
const EDITS: LiveRequestPermissionOption = { id: 'allow_edits_session', label: 'Yes, allow all edits this session', scope: 'mode' }
const SESSION_OPTION: LiveRequestPermissionOption = { id: 'allow_session', label: 'Yes, allow for this session', scope: 'session' }
const FOLDER: LiveRequestPermissionOption = { id: 'allow_folder', label: 'Yes, allow this folder', scope: 'folder' }
const ALWAYS: LiveRequestPermissionOption = { id: 'allow_always', label: 'Yes, always allow', scope: 'persistent' }
const DENY: LiveRequestPermissionOption = { id: 'deny', label: 'No', scope: 'once' }
/** A label at the 100 code point cap, to prove a long wire label wraps and never leaves its box. */
const LONG_LABEL = 'Yes, allow for this session every command of this kind in this folder and in every folder inside it, nested ones too'

const OPTION_SETS = {
  /** The Write set of the terminal: once, all edits this session, no. */
  write: [ONCE, EDITS, DENY],
  /** The Bash set: once, session, folder, always, no. */
  bash: [ONCE, SESSION_OPTION, FOLDER, ALWAYS, DENY],
  /** An MCP tool: once, session, always, no. */
  mcp: [ONCE, SESSION_OPTION, ALWAYS, DENY],
  /** A partial request carries what a hook could reproduce. */
  partial: [ONCE, DENY],
  /** A legacy row at high risk: the API implies Deny alone. */
  denyOnly: [DENY],
  long: [ONCE, { ...SESSION_OPTION, label: LONG_LABEL }, DENY],
} as const satisfies Record<string, LiveRequestPermissionOption[]>

type OptionSetName = keyof typeof OPTION_SETS

/** The server's refusal that asks for a fresh confirmation: 403 REAUTH_REQUIRED, in the envelope `reauthRequired` reads. */
function reauthRefusal(): AxiosError {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig
  return new AxiosError('Forbidden', 'ERR_BAD_REQUEST', config, undefined, {
    status: 403,
    statusText: 'Forbidden',
    data: { error: { message: { code: 'REAUTH_REQUIRED' } } },
    headers: {},
    config,
  })
}

// Dev-only answer scenes (ALY-270 AC-16, AC-17): `?answer=<scene>` puts the session a3ff of the Ship board on one of its asks and
// stubs what the API would serve for it, so the REAL LiveScreen, hooks, panels and slot reach every answer state the way they do in
// production: a list row with its `hash` and `nonce` (ALY-268.14), a decision through
// `liveService.decide`, and the `request` stream event of each later change. Nothing here renders. A state past pending is reached
// only by moving a row this tab saw pending, or the showing rule hides it. The hash and the nonce are throwaway values. Imported only
// by dev/main.tsx and its test; never part of a build.

const SESSION = 'a3ff'
const REQUEST_ID = '00000000-0000-4000-8000-0000000a2701'
/** Throwaway, and the shapes the API serves. */
const DEMO_NONCE = 'ab'.repeat(16)
const DEMO_HASH = 'cd'.repeat(32)

/** Long enough that a capture never reaches it by itself: the spec moves the clock past it. */
const ANSWER_WINDOW_MS = 300_000
/** Outlasts the 3 h 50 min of board time between the two asks, for a request still open on the later one. */
const LONG_WINDOW_MS = 21_600_000
const OPENED_BEFORE_MS = 10_000
const MOVED_AFTER_MS = 5_000
const DEMO_LATENCY_MS = 1_840
/** The app's constant `x-device-name` (ALY-268.15), which the audit row of an answer keeps as its device: never a device of the machine. */
const ANSWER_DEVICE = 'web'
/** What `requests.service.ts` of API develop writes on an answer, and ALY-268.15 serves as stored. */
const ANSWER_CLIENT_KIND = 'interactive'
const COMMAND_ID = 'toolu_demo_long_command'
/** The widest time of a running command under the cap: 23h 59m 59s. */
const LONGEST_COMMAND_MS = 86_399_000
/** Past the 24 h cap, where the row reads "no end reported". */
const CAPPED_COMMAND_MS = 86_401_000

/** The second question of `question-multi`: the board has no multiple choice. */
const MULTI_QUESTION = {
  header: 'Checks',
  question: 'Which checks should run again?',
  multiSelect: true,
  options: [{ label: 'Unit tests', description: 'The slice folder only' }, { label: 'Lint' }, { label: 'Type check' }],
}

export interface AnswerSceneSpec {
  /** The Ship scene that seeds the session. */
  ship: ShipSceneName
  /** Board event count: the event of the ask. */
  frame: number
  /** The ask of the board, by index; null serves no request. */
  ask: number | null
  /** How long the request stays open from the frame. */
  windowMs: number
  /** Open command on the running calls, in ms; null adds none. */
  commandMs: number | null
  /** The option set of a permission ask (default `bash`). */
  options?: OptionSetName
  /** The tool of a permission ask (default the board's). */
  tool?: string
  /** `options_partial`: the hook knows the terminal shows more. */
  partial?: true
  /** The first decisions answer REAUTH_REQUIRED: the fresh-confirmation prompt opens (ALY-291.7). */
  reauth?: true
  /** The demo account has no password: the prompt shows the provider guidance and Cancel only (AC-22). */
  socialOnly?: true
  /** The ask is high risk. */
  highRisk?: true
}

export const ANSWER_SCENES = {
  /** The board's question of 262.7. */
  question: { ship: 'needs-you', frame: 312, ask: 0, windowMs: ANSWER_WINDOW_MS, commandMs: null },
  /** The same, still open at the board's second ask: its row is older and dimmed then, and keeps the slot. */
  'question-long': { ship: 'needs-you', frame: 312, ask: 0, windowMs: LONG_WINDOW_MS, commandMs: null },
  /** The same, plus a multiple choice: the targets of the checkboxes. */
  'question-multi': { ship: 'needs-you', frame: 312, ask: 0, windowMs: ANSWER_WINDOW_MS, commandMs: null },
  /** The board's permission before the PR. */
  permission: { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null },
  /** The same ask at high risk: every option the session offers still shows (ALY-291 BR-02). */
  'high-risk': { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, highRisk: true },
  /** The Write set (ALY-291 AC-14). */
  'write-set': { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, options: 'write', tool: 'Write' },
  /** An MCP tool's set. */
  mcp: { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, options: 'mcp', tool: 'mcp__demo__lookup' },
  /** A partial request: the note says the terminal may offer more. */
  partial: { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, options: 'partial', partial: true },
  /** A legacy row at high risk: Deny alone and "answer in the terminal". */
  'deny-only': { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, options: 'denyOnly', highRisk: true },
  /** A long wire label, to prove the wrap. */
  'option-long': { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, options: 'long' },
  /** Every decision answers REAUTH_REQUIRED: the prompt (password step) opens, and Cancel keeps the request pending. */
  reauth: { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, reauth: true },
  /** The same for an account with no password: the guidance and Cancel only. */
  'reauth-social': { ship: 'needs-you', frame: 620, ask: 1, windowMs: ANSWER_WINDOW_MS, commandMs: null, reauth: true, socialOnly: true },
  /** Medic ∥ Shield out, each with the longest command time. */
  command: { ship: 'live', frame: 602, ask: null, windowMs: 0, commandMs: LONGEST_COMMAND_MS },
  /** The same past the cap. */
  'command-capped': { ship: 'live', frame: 602, ask: null, windowMs: 0, commandMs: CAPPED_COMMAND_MS },
} as const satisfies Record<string, AnswerSceneSpec>

export type AnswerSceneName = keyof typeof ANSWER_SCENES

export const isAnswerScene = (value: string | null): value is AnswerSceneName => value !== null && Object.prototype.hasOwnProperty.call(ANSWER_SCENES, value)

/** What the board's ask holds beyond the fields the Ship replay reads. */
interface BoardAskText extends ShipBoardAsk {
  header?: string
  text: string
  tool?: string
  options?: [string, string][]
}

function askRow(ask: BoardAskText, name: AnswerSceneName, serverMs: number): LiveRequestWire {
  const openedAt = new Date(serverMs - OPENED_BEFORE_MS).toISOString()
  const spec: AnswerSceneSpec = ANSWER_SCENES[name]
  const shared = {
    id: REQUEST_ID,
    state: 'pending',
    answerable: true,
    expiresAt: new Date(serverMs + ANSWER_SCENES[name].windowMs).toISOString(),
    createdAt: openedAt,
    decision: { summary: null },
    audit: [{ event: 'opened', at: openedAt, actor: 'plugin', clientKind: 'plugin', device: null, latencyMs: null }],
    nonce: DEMO_NONCE,
    hash: DEMO_HASH,
  } as const satisfies Partial<LiveRequestWire>
  if (ask.kind === 'question') {
    const board = {
      header: ask.header,
      question: ask.text,
      multiSelect: false,
      options: (ask.options ?? []).map(([label, description]) => ({ label, description })),
    }
    return { ...shared, audit: [...shared.audit], kind: 'question', tool: 'AskUserQuestion', phrase: null, risk: 'normal', questions: name === 'question-multi' ? [board, MULTI_QUESTION] : [board] }
  }
  return { ...shared, audit: [...shared.audit], kind: 'permission', tool: spec.tool ?? ask.tool ?? 'Bash', phrase: ask.text, questions: null, risk: spec.highRisk === true ? 'high' : 'normal', options: [...OPTION_SETS[spec.options ?? 'bash']], optionsPartial: spec.partial === true }
}

function summaryOf(decision: LiveRequestDecision): string {
  if (!('answers' in decision)) return decision.option ?? decision.behavior ?? 'decided'
  return `answered ${decision.answers.length} question${decision.answers.length === 1 ? '' : 's'}`
}

export type AnswerMove = Exclude<LiveRequestState, 'pending'>

/** The fields of each audit row, as `requests.service.ts` of API develop writes them: only an answer carries a device. */
const AUDIT_FIELDS: Record<AnswerMove, Pick<LiveRequestAuditEntry, 'actor' | 'clientKind' | 'device' | 'latencyMs'>> = {
  answered: { actor: 'user', clientKind: ANSWER_CLIENT_KIND, device: ANSWER_DEVICE, latencyMs: DEMO_LATENCY_MS },
  delivered: { actor: 'plugin', clientKind: 'plugin', device: null, latencyMs: DEMO_LATENCY_MS },
  terminal: { actor: 'plugin', clientKind: 'plugin', device: null, latencyMs: null },
  undelivered: { actor: 'system', clientKind: null, device: null, latencyMs: null },
  expired: { actor: 'system', clientKind: null, device: null, latencyMs: null },
}

export interface AnswerScene {
  /** `getRunRequests`: the row of the scene's run, as the list serves it. */
  requests(runId: string): LiveRequestWire[]
  /** `decide`: 200 on the served hash and nonce, moving the row to `answered`. */
  decide(id: string, body: LiveRequestDecisionBody): Promise<LiveRequestDecisionResult>
  /** The server moves the request on: the list changes and the `request` event goes out. */
  move(state: AnswerMove): void
  /** Decisions accepted. */
  decisions(): number
}

export interface AnswerSceneOptions {
  /** The frame's server time: every time of the row counts from it. */
  serverTime: string
  emit(name: string, payload: unknown): void
}

export function createAnswerScene(script: ShipBoardScript, name: AnswerSceneName, { serverTime, emit }: AnswerSceneOptions): AnswerScene {
  const sceneSpec: AnswerSceneSpec = ANSWER_SCENES[name]
  const { ask } = sceneSpec
  const runId = replayRunId(SESSION)
  const serverMs = Date.parse(serverTime)
  let row: LiveRequestWire | null = ask === null ? null : askRow(shipBoardSession(script, SESSION).asks[ask] as BoardAskText, name, serverMs)
  let accepted = 0

  const move = (state: AnswerMove, summary: string | null = null) => {
    if (row === null) return
    const entry: LiveRequestAuditEntry = { event: state, at: new Date(serverMs + MOVED_AFTER_MS).toISOString(), ...AUDIT_FIELDS[state] }
    const { nonce: _nonce, hash: _hash, ...kept } = row
    const { options: _options, optionsPartial: _partial, ...settled } = kept
    row = { ...settled, state, answerable: false, phrase: null, questions: null, decision: { summary: summary ?? row.decision.summary }, audit: [...row.audit, entry] }
    emit(LIVE_REQUEST_SSE_EVENT, { id: row.id, runId, state, answerable: false, expiresAt: row.expiresAt })
  }

  return {
    requests: (id) => (id === runId && row !== null ? [row] : []),
    decide: async (id, { hash, nonce, decision }) => {
      if (sceneSpec.reauth === true) throw reauthRefusal()
      if (row === null || id !== row.id || hash !== row.hash || nonce !== row.nonce) throw new Error('hash or nonce mismatch')
      accepted += 1
      move('answered', summaryOf(decision))
      return { id, state: 'answered' }
    },
    move,
    decisions: () => accepted,
  }
}

/** An open command, and only that phrase: a newer phrase of the same call would close it. */
function openCommand(trail: LiveTrail | null | undefined, at: string): LiveTrail {
  return { items: [{ at, text: 'Run the test suite', tu: COMMAND_ID }], verbs: trail?.verbs ?? [], count: trail?.count ?? 1 }
}

/** The running calls of a frame, started `elapsedMs` ago and waiting on one command as old: both times of a tree row at their widest. */
export function withLongCommand(page: LiveEventsPage, run: LiveRun, serverTime: string, elapsedMs: number): { page: LiveEventsPage; run: LiveRun } {
  const at = new Date(Date.parse(serverTime) - elapsedMs).toISOString()
  const stretch = <T extends { state: string; startedAt: string; trail?: LiveTrail | null }>(call: T): T =>
    call.state === 'running' ? { ...call, startedAt: at, trail: openCommand(call.trail, at) } : call
  const steps = page.steps?.map(stretch)
  const running = new Set(steps?.filter((step) => step.state === 'running').map((step) => step.id))
  // The row's start is its `sub_start`, before the step's.
  const events = page.events.map((event) => (event.kind === 'sub_start' && running.has(event.subId) ? { ...event, at } : event))
  return { page: { ...page, events, steps }, run: { ...run, subagents: run.subagents.map(stretch) } }
}
