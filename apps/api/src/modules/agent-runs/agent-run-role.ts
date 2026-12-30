import { AGENT_SUB_TYPE_ROLE_ALIASES, AGENT_SUB_TYPE_ROLE_PREFIX, AGENT_SUBAGENT_ROLES, type AgentSubagentRole } from "./agent-run-vocabulary.js";

const ROLES: ReadonlySet<string> = new Set(AGENT_SUBAGENT_ROLES);

/** BR-13: closed mapping from a subagent type to a crew role (null when not one of the 13). ALY-349: an alias counts only after the prefix. */
export function deriveSubagentRole(type: string): AgentSubagentRole | null {
  const prefixed = type.startsWith(AGENT_SUB_TYPE_ROLE_PREFIX);
  const rest = prefixed ? type.slice(AGENT_SUB_TYPE_ROLE_PREFIX.length) : type;
  if (ROLES.has(rest)) return rest as AgentSubagentRole;
  return prefixed ? (AGENT_SUB_TYPE_ROLE_ALIASES.get(rest) ?? null) : null;
}
