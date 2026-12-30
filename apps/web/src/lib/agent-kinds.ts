// The coding tools that can be paired to Allye, and their names (ALY-353 BR-01). Settings -> Devices and the connect
// dialog read this one list. A kind outside it keeps its raw text.
export const AGENT_KIND_NAMES = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
} as const

export type AgentKind = keyof typeof AGENT_KIND_NAMES

export const AGENT_KINDS = Object.keys(AGENT_KIND_NAMES) as readonly AgentKind[]

/** Own keys only: the kind comes from the server, so `constructor` or `toString` must not read as a tool. */
export function isAgentKind(kind: string): kind is AgentKind {
  return Object.hasOwn(AGENT_KIND_NAMES, kind)
}

export function agentKindName(kind: string): string {
  return isAgentKind(kind) ? AGENT_KIND_NAMES[kind] : kind
}
