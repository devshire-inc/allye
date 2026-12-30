import { safeText } from './safe-text'

// Gate vocabulary of the Live screen (ALY-209 BR-04). The API sends a run's `gates[]` as upper-case
// tokens and a gate event's `gate` as a comma-joined list of them; both go through the same mapping.

export type GateName = 'shield' | 'watcher' | 'mission' | 'ci'

/** Who a gate is named after on screen (ALY-323 AC-02); the ids and the tokens stay the wire's. */
export const GATE_WORDS: Readonly<Record<GateName, string>> = { shield: 'shield', watcher: 'inspector', mission: 'mission', ci: 'ci' }

const MARKERS: Record<string, GateName> = {
  shield_clear: 'shield',
  watcher_approved: 'watcher',
  mission_complete: 'mission',
  ci_pending: 'ci',
}

/** What each gate reports when its token is present. */
export const GATE_RESULTS: Record<GateName, string> = {
  shield: 'clear',
  watcher: 'approved',
  mission: 'complete',
  ci: 'pending',
}

const TOKEN_MAX = 24

/** The gate a single token (or `{ name | gate }` object) stands for, or null when unrecognized. */
export function gateOf(raw: unknown): GateName | null {
  let name: unknown = raw
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>
    name = typeof o.name === 'string' ? o.name : o.gate
  }
  if (typeof name !== 'string') return null
  const key = name.trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(MARKERS, key) ? MARKERS[key] : null
}

/** The gate names present in a run's self-reported `gates[]`; anything unrecognized is dropped. */
export function runGates(gates: unknown): Set<GateName> {
  const out = new Set<GateName>()
  if (!Array.isArray(gates)) return out
  for (const g of gates) {
    const name = gateOf(g)
    if (name) out.add(name)
  }
  return out
}

/**
 * One phrase per token of a gate event, in order and without repeats: `shield clear`, `inspector approved`;
 * an unknown token is shown as sanitized text. Empty when the event carries no token at all.
 */
export function gateEventPhrases(gate: unknown): string[] {
  if (typeof gate !== 'string') return []
  const out: string[] = []
  for (const token of gate.split(',')) {
    if (token.trim() === '') continue
    const name = gateOf(token)
    const phrase = name ? `${GATE_WORDS[name]} ${GATE_RESULTS[name]}` : safeText(token, TOKEN_MAX)
    if (!out.includes(phrase)) out.push(phrase)
  }
  return out
}

/** `gate shield clear, inspector approved`, or `gate update` only when the event names no gate. */
export function gateEventText(gate: unknown): string {
  const phrases = gateEventPhrases(gate)
  return `gate ${phrases.length > 0 ? phrases.join(', ') : 'update'}`
}
