// Roles and gates of the ship (ALY-267 D-23). Pure tables: server strings are only ever matched exactly, so `__proto__` and friends are not roles.

/** The 14 role ids in golden order. */
export const SHIP_ROLE_IDS = [
  'mothership',
  'armorer',
  'recon',
  'strategist',
  'architect',
  'dispatcher',
  'pilot',
  'copilot',
  'medic',
  'shield',
  'optimizer',
  'watcher',
  'navigator',
  'session',
] as const
export type ShipRoleId = (typeof SHIP_ROLE_IDS)[number]

/** Anything that is not a role is a plain session's helper. */
const PLAIN_SESSION_ROLE: ShipRoleId = 'session'

function roleId(value: unknown): ShipRoleId | null {
  if (typeof value !== 'string') return null
  const key = value.toLowerCase()
  return SHIP_ROLE_IDS.find((id) => id === key) ?? null
}

/** A step's role: its lowercased `role`, else its lowercased `type`, else the plain session's. */
export function shipRoleOf(role: unknown, type: unknown): ShipRoleId {
  return roleId(role) ?? roleId(type) ?? PLAIN_SESSION_ROLE
}

export type ShipGate = 'shield' | 'watcher'

const GATE_TOKENS: ReadonlyMap<unknown, ShipGate> = new Map([
  ['SHIELD_CLEAR', 'shield'],
  ['WATCHER_APPROVED', 'watcher'],
])

/** The gate of a token, by exact equality. */
export function shipGateOf(token: unknown): ShipGate | null {
  return GATE_TOKENS.get(token) ?? null
}

/** A step's gate: it counts only for the role that may report it (ALY-257 D-02, the tree's rule). */
export function stepGateOf(token: unknown, role: ShipRoleId): ShipGate | null {
  const gate = shipGateOf(token)
  return gate === role ? gate : null
}

/** The element shapes of `run.gates` the tree reads (`gateOf`): a token, or an object naming one. */
function gateToken(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object') return raw
  const named = raw as { name?: unknown; gate?: unknown }
  return typeof named.name === 'string' ? named.name : named.gate
}

/** The gates in a run's self-reported `gates[]`, by exact equality; anything else is dropped. */
export function runShipGates(gates: unknown): Record<ShipGate, boolean> {
  const out = { shield: false, watcher: false }
  if (!Array.isArray(gates)) return out
  for (const raw of gates) {
    const gate = shipGateOf(gateToken(raw))
    if (gate !== null) out[gate] = true
  }
  return out
}
