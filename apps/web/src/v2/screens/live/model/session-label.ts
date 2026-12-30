import type { LiveRun, LiveSpec } from '@/types/live.types'
import { clockTime, SHORT_ID_PLACEHOLDER } from './format'
import { agentText, safeText } from './safe-text'
import { safeSpecKey } from './timeline'

// Session label (ALY-264 AC-12, D-04, D-18): composed here only, so there is one place to change. Precedence: an
// explicit name, then the bound spec "KEY · title", then the agent's auto title, then the fallback
// "<agent kind> · <cwd basename> · <start time>" (with Detailed Live off the API serves no label and no cwd basename,
// so the fallback is the agent kind and the start time). Every server string goes through `agentText` or `safeText`
// (invisible, control and bidi characters stripped, one line) and the whole label is capped at 60 code points.
// Render `text` as a text node only: never markup, a link or a `title` (AGENTS D-44).

export type SessionLabelSource = 'name' | 'spec' | 'auto title' | 'fallback'

export interface SessionLabel {
  text: string
  /** Fixed vocabulary, for the "label from <source>" line. */
  source: SessionLabelSource
  /** The normalized short id (placeholder when missing), shown small beside the label. */
  shortId: string
}

/** Most code points of a session label (ALY-262 label contract). */
export const SESSION_LABEL_MAX = 60

/** One line of at most SESSION_LABEL_MAX code points, an ellipsis as the last one when cut. */
function cap(text: string): string {
  const chars = [...text]
  return chars.length > SESSION_LABEL_MAX ? `${chars.slice(0, SESSION_LABEL_MAX - 1).join('')}…` : text
}

function boundSpec(run: LiveRun, specs: readonly Pick<LiveSpec, 'key' | 'title'>[]): string | null {
  const b = run.binding
  if (!b || 'hidden' in b) return null
  const key = safeSpecKey(b.spec?.key)
  if (key === null) return null
  const spec = specs.find((s) => s.key === key)
  const title = agentText(spec ? spec.title : b.spec.title)
  return title === null ? key : `${key} · ${title}`
}

/** The label of a session by the D-04/D-18 precedence; `specs` gives the bound spec's snapshot title. */
export function sessionLabel(run: LiveRun, specs: readonly Pick<LiveSpec, 'key' | 'title'>[] = []): SessionLabel {
  const shortId = safeText(run.shortId, 32, SHORT_ID_PLACEHOLDER)
  const label = agentText(run.label)
  if (label !== null && run.labelSource === 'explicit') return { text: cap(label), source: 'name', shortId }
  const spec = boundSpec(run, specs)
  if (spec !== null) return { text: cap(spec), source: 'spec', shortId }
  if (label !== null && run.labelSource === 'ai') return { text: cap(label), source: 'auto title', shortId }
  const parts = [safeText(run.agentKind), agentText(run.cwdBase), clockTime(run.startedAt)].filter((p): p is string => p !== null)
  return { text: cap(parts.join(' · ')), source: 'fallback', shortId }
}
