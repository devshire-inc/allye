import type { LiveSubagentRole } from '@/types/live.types'

// The crew's names and jobs (ALY-323 BR-01, BR-02): the one table the flight log and the ship read. The ids are the wire's and the
// art's and never change; the plugin prints the same names. The crew has seven members: an id only an older plugin sends shows as
// the nearest one (ALY-325 BR-03) and keeps its own job. Fixed vocabulary, no server text.

export interface CrewMember {
  name: string
  /** What the member does, short enough for a roster row with a task key. */
  job: string
}

export const CREW: Readonly<Record<LiveSubagentRole, CrewMember>> = {
  mothership: { name: 'Commander', job: 'leads the mission' },
  armorer: { name: 'Scout', job: 'checks tools' },
  recon: { name: 'Scout', job: 'explores code' },
  architect: { name: 'Pathfinder', job: 'plans the work' },
  strategist: { name: 'Pathfinder', job: 'splits work' },
  pilot: { name: 'Engineer', job: 'builds code' },
  copilot: { name: 'Inspector', job: 'rechecks' },
  medic: { name: 'Inspector', job: 'checks tests' },
  shield: { name: 'Shield', job: 'checks security' },
  optimizer: { name: 'Inspector', job: 'simplifies' },
  watcher: { name: 'Inspector', job: 'reviews' },
  navigator: { name: 'Archivist', job: 'writes docs' },
  dispatcher: { name: 'Pathfinder', job: 'drafts specs' },
}

const hasOwn = (key: string): key is LiveSubagentRole => Object.prototype.hasOwnProperty.call(CREW, key)

/** True for a role this client knows (own-property lookup, so `__proto__` and friends are not roles). */
export function isKnownRole(role: unknown): role is LiveSubagentRole {
  return typeof role === 'string' && hasOwn(role)
}

/** The job of a known role, else null: a session and an unknown helper claim none. */
export const crewJob = (role: unknown): string | null => (isKnownRole(role) ? CREW[role].job : null)

/** The names of the older plugins, which still start the texts of their steps ("Pilot: ..."), by the name shown. */
const OLD_NAMES: ReadonlyMap<string, readonly string[]> = new Map([
  [CREW.mothership.name, ['Bridge']],
  [CREW.recon.name, ['Recon', 'Armorer']],
  [CREW.architect.name, ['Architect', 'Strategist', 'Dispatcher']],
  [CREW.pilot.name, ['Pilot']],
  [CREW.watcher.name, ['Watcher', 'Medic', 'Copilot', 'Optimizer']],
  [CREW.navigator.name, ['Navigator']],
])
export const oldNamesOf = (name: string): readonly string[] => OLD_NAMES.get(name) ?? []

/** The names a dispatch description can start with. Not the Commander: it is the session itself, and the ship draws no second one. */
const DISPATCH_NAMES: ReadonlyMap<string, LiveSubagentRole> = new Map(
  (['architect', 'pilot', 'watcher', 'shield', 'navigator', 'recon'] as const).map((role) => [CREW[role].name, role]),
)

/**
 * The role of a step or a subagent. A known role always wins. Without one, a Bridge session's member arrived as a helper of the
 * harness (AC-05, AC-07): its dispatch description starts with the name shown, so the first word counts when it is exactly one of
 * the names, and the built-in `Explore` does the Scout's job. Only in a Bridge session (D-02): elsewhere a role on a task would make
 * a plain session a mission. The text only picks from the list, so it can name nobody else, and no gate comes with it.
 */
export function crewRole<T>(role: T, helper: { type?: unknown; desc?: unknown }, runRole: string | null | undefined): T | LiveSubagentRole {
  if (runRole !== 'bridge' || isKnownRole(role)) return role
  const named = typeof helper.desc === 'string' ? DISPATCH_NAMES.get(helper.desc.split(' ', 1)[0]) : undefined
  return named ?? (typeof helper.type === 'string' && helper.type.toLowerCase() === 'explore' ? 'recon' : role)
}
