import { describe, expect, it } from 'vitest'

import { AGENT_KINDS, agentKindName, isAgentKind } from '@/lib/agent-kinds'

// ALY-353 BR-01: one list of the tools that can be paired, shared by the settings and the connect dialog.

describe('agent kinds', () => {
  it('names the three tools that can be paired', () => {
    expect(AGENT_KINDS.map((kind) => [kind, agentKindName(kind)])).toEqual([
      ['claude-code', 'Claude Code'],
      ['codex', 'Codex'],
      ['opencode', 'OpenCode'],
    ])
  })

  it('gives an unknown kind its raw text, also for names every object has', () => {
    expect(agentKindName('other-kind')).toBe('other-kind')
    expect(agentKindName('constructor')).toBe('constructor')
    expect(agentKindName('__proto__')).toBe('__proto__')
    expect(agentKindName('')).toBe('')
  })

  it('tells a tool that can be paired from the other harnesses', () => {
    expect(['claude-code', 'codex', 'opencode', 'pi', 'omp', 'openbot', 'toString'].filter(isAgentKind)).toEqual([
      'claude-code',
      'codex',
      'opencode',
    ])
  })
})
