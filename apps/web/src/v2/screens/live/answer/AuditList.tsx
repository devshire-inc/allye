import { EmptyState, List } from '@v2/ui'

import type { LiveRequest, LiveRequestAuditEntry } from '@/types/live.types'

import { clockTime, formatDuration } from '../model/format'
import { safeText } from '../model/safe-text'
import { scopeMarkText } from './scope-mark'

// The owner's audit of one session (AC-06): one read-only row per request, newest first. Metadata only: the texts of
// a request (question, options, phrase, decision) never reach this file's output. `tool`, `device` and the client
// kind are server text, so they pass through `safeText` and stay plain text nodes: no link and no `title`. Every other
// word comes from the fixed tables below, and a value outside them reads `unknown`.

export interface AuditListProps {
  requests: readonly LiveRequest[]
}

const UNKNOWN = 'unknown'
const NONE = '—'
const TOOL_MAX = 48
const CLIENT_KIND_MAX = 24
const DEVICE_MAX = 32
const OPTION_MAX = 40
const RISK = new Map<string, string>([
  ['normal', 'normal'],
  ['high', 'high'],
])

const KIND = new Map<string, string>([
  ['permission', 'permission'],
  ['question', 'question'],
])
const WHO = new Map<string, string>([
  ['plugin', 'plugin'],
  ['user', 'you'],
  ['system', 'system'],
])
const STATE = new Map<string, string>([
  ['pending', 'pending'],
  ['answered', 'sent'],
  ['delivered', 'delivered'],
  ['undelivered', 'not delivered'],
  ['terminal', 'answered in the terminal'],
  ['expired', 'expired'],
])

/** The wire order is not relied on: an unreadable date sorts last. */
function newestFirst(requests: readonly LiveRequest[]): LiveRequest[] {
  const at = (request: LiveRequest) => {
    const ms = Date.parse(request.createdAt)
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
  }
  return [...requests].sort((a, b) => (at(a) === at(b) ? 0 : at(b) > at(a) ? 1 : -1))
}

/** The entry a row reports: the answer when there is one (it alone names a person and a device), else the newest. */
function reportedEntry(audit: readonly LiveRequestAuditEntry[]): LiveRequestAuditEntry | null {
  return audit.find((entry) => entry.event === 'answered') ?? audit.at(-1) ?? null
}

function formatLatency(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return NONE
  return ms < 1000 ? `${Math.round(ms)} ms` : formatDuration(ms)
}

function AuditRow({ request }: { request: LiveRequest }) {
  const entry = reportedEntry(request.audit)
  const clientKind = safeText(entry?.clientKind, CLIENT_KIND_MAX, '')
  const option = request.kind === 'permission' ? request.decision.option : undefined
  const optionLabel = safeText(option?.label, OPTION_MAX, '')
  const scope = option === undefined ? null : scopeMarkText(option.scope)
  const details = [
    ...(optionLabel ? [optionLabel] : []),
    ...(optionLabel && scope ? [scope] : []),
    ...(request.kind === 'permission' ? [`risk ${RISK.get(request.risk) ?? UNKNOWN}`] : []),
    `who ${WHO.get(entry?.actor ?? '') ?? UNKNOWN}`,
    ...(clientKind ? [`client ${clientKind}`] : []),
    `latency ${formatLatency(entry?.latencyMs)}`,
  ]
  return (
    <div className="flex min-w-ay-0 flex-1 flex-col">
      <span className="flex min-w-ay-0 items-center gap-ay-8 text-ay-sm">
        <span className="shrink-0 font-mono text-ay-xs text-ay-m">{clockTime(request.createdAt)}</span>
        <span className="shrink-0 text-ay-m">{KIND.get(request.kind) ?? UNKNOWN}</span>
        <span className="min-w-ay-0 truncate font-mono text-ay-t">{safeText(request.tool, TOOL_MAX)}</span>
        <span className="ml-auto shrink-0 text-ay-t">{STATE.get(request.state) ?? UNKNOWN}</span>
      </span>
      <span className="truncate font-mono text-ay-xs text-ay-m">{details.join(' · ')}</span>
      <span className="truncate font-mono text-ay-xs text-ay-m">device (informational) {safeText(entry?.device, DEVICE_MAX, NONE)}</span>
    </div>
  )
}

export function AuditList({ requests }: AuditListProps) {
  return (
    <List
      rows={newestFirst(requests)}
      getRowKey={(request) => request.id}
      rowHeight={52}
      renderRow={(request) => <AuditRow request={request} />}
      empty={<EmptyState title="No requests in this session" />}
    />
  )
}
