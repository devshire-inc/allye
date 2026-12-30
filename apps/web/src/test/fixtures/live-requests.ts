import type { LiveRequestEvent, LiveRequestPermissionOption, LiveRequestSecret, LiveRequestWire } from '@/types/live.types'
import { LIVE_RUN_UUID } from './live'

// Throwaway values: nothing here is a real nonce, hash or id.
export const LIVE_REQUEST_UUID = 'b7c1e2d3-4f5a-4b6c-8d7e-9f0a1b2c3d4e'
export const LIVE_REQUEST_UUID_2 = 'c8d2f3e4-5a6b-4c7d-9e8f-0a1b2c3d4e5f'
const OPENED_AT = '2026-10-30T12:00:00.000Z'
const EXPIRES_AT = '2026-10-30T12:01:40.000Z'

export { LIVE_RUN_UUID }

export function makeLiveRequestSecret(over: Partial<LiveRequestSecret> = {}): LiveRequestSecret {
  return { nonce: 'ab'.repeat(16), hash: 'cd'.repeat(32), ...over }
}

/** A pending, normal-risk permission as the list serves it. */
export function makePermissionRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return {
    id: LIVE_REQUEST_UUID,
    kind: 'permission',
    tool: 'Edit',
    phrase: 'Edit src/app.ts',
    questions: null,
    risk: 'normal',
    state: 'pending',
    answerable: true,
    expiresAt: EXPIRES_AT,
    createdAt: OPENED_AT,
    decision: { summary: null },
    audit: [{ event: 'opened', at: OPENED_AT, actor: 'plugin', device: null, latencyMs: null }],
    ...makeLiveRequestSecret(),
    ...over,
  }
}

/** A pending, high-risk permission: deny only. */
export function makeHighRiskRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makePermissionRequest({ tool: 'Bash', phrase: 'Run the test suite', risk: 'high', ...over })
}

/** A pending question with a single-choice and a multiple-choice question. */
export function makeQuestionRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makePermissionRequest({
    kind: 'question',
    tool: 'AskUserQuestion',
    phrase: null,
    questions: [
      {
        header: 'Scope',
        question: 'Which scope do you want?',
        multiSelect: false,
        options: [{ label: 'This slice', description: 'Only the current slice' }, { label: 'The whole spec' }],
      },
      { question: 'Which checks should run?', multiSelect: true, options: [{ label: 'Unit' }, { label: 'Lint' }] },
    ],
    ...over,
  })
}

/** The `request` event announcing a pending, answerable permission. */
export function makeLiveRequestEvent(over: Partial<LiveRequestEvent> = {}): LiveRequestEvent {
  return {
    id: LIVE_REQUEST_UUID,
    runId: LIVE_RUN_UUID,
    state: 'pending',
    expiresAt: EXPIRES_AT,
    answerable: true,
    kind: 'permission',
    tool: 'Edit',
    risk: 'normal',
    phrase: 'Edit src/app.ts',
    ...makeLiveRequestSecret(),
    ...over,
  }
}

/** A later change of a request: no texts, no nonce, no hash, `answerable` forced to false (the API contract). */
export function makeLiveRequestChange(state: LiveRequestEvent['state'], over: Partial<LiveRequestEvent> = {}): LiveRequestEvent {
  return { id: LIVE_REQUEST_UUID, runId: LIVE_RUN_UUID, state, expiresAt: EXPIRES_AT, answerable: false, ...over }
}

const option = (id: string, label: string, scope: string): LiveRequestPermissionOption => ({ id, label, scope })

/** Option sets as the list serves them (ALY-291 D-03). Labels are test data only. */
export const WRITE_OPTIONS = [option('allow_once', 'Yes', 'once'), option('allow_session', 'Yes, during this session', 'session'), option('deny', 'No', 'once')]
export const BASH_OPTIONS = [option('allow_once', 'Yes', 'once'), option('allow_always', 'Yes, and do not ask again for this command', 'always'), option('deny', 'No', 'once')]
export const MCP_OPTIONS = [option('allow_once', 'Yes', 'once'), option('allow_server', 'Yes, for this server', 'server'), option('deny', 'No', 'once')]
/** The options of OpenCode, with the ids and scopes of the wire (ALY-358). */
export const OPENCODE_OPTIONS = [option('allow_once', 'Yes', 'once'), option('allow_always', 'Yes, always allow', 'persistent'), option('deny', 'No', 'once')]
export const DENY_ONLY_OPTIONS = [option('deny', 'No', 'once')]

export function makeWriteOptionsRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makePermissionRequest({ options: WRITE_OPTIONS, optionsPartial: false, ...over })
}
export function makeBashOptionsRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makePermissionRequest({ tool: 'Bash', phrase: 'Run the test suite', options: BASH_OPTIONS, optionsPartial: false, ...over })
}
export function makeMcpOptionsRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makePermissionRequest({ tool: 'mcp__server__tool', phrase: 'Call a server tool', options: MCP_OPTIONS, optionsPartial: false, ...over })
}
export function makeOpenCodeOptionsRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makePermissionRequest({ options: OPENCODE_OPTIONS, optionsPartial: false, ...over })
}
export function makePartialOptionsRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makePermissionRequest({ options: [WRITE_OPTIONS[0], WRITE_OPTIONS[2]], optionsPartial: true, ...over })
}
/** Legacy deny-only: a high-risk row whose only listed option is the denial. */
export function makeDenyOnlyOptionsRequest(over: Partial<LiveRequestWire> = {}): LiveRequestWire {
  return makeHighRiskRequest({ options: DENY_ONLY_OPTIONS, optionsPartial: false, ...over })
}
