// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { queryKeys } from '../query-keys'

// ---------------------------------------------------------------------------
// Structure and uniqueness of query key factory
// ---------------------------------------------------------------------------

describe('queryKeys', () => {
  it('has no legacy docs namespace', () => {
    expect(Object.keys(queryKeys)).not.toContain('docs')
  })

  it('should have all domain namespaces', () => {
    const namespaces = Object.keys(queryKeys)
    expect(namespaces).toEqual(
      expect.arrayContaining([
        'auth',
        'profile',
        'health',
        'teams',
        'accessGroups',
        'todos',
        'memories',
        'modes',
        'skills',
        'pats',
        'comments',
        'activityEvents',
        'apiCatalog',
        'organization',
        'attachments',
      ]),
    )
  })

  it('should produce unique top-level keys across namespaces', () => {
    const topLevelKeys = Object.values(queryKeys).map((ns) => ns.all[0])
    const uniqueKeys = new Set(topLevelKeys)
    expect(uniqueKeys.size).toBe(topLevelKeys.length)
  })
})

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

describe('queryKeys.auth', () => {
  it('should have correct base key', () => {
    expect(queryKeys.auth.all).toEqual(['auth'])
  })

  it('should build profile key', () => {
    expect(queryKeys.auth.profile()).toEqual(['auth', 'profile'])
  })
})

// ---------------------------------------------------------------------------
// teams
// ---------------------------------------------------------------------------

describe('queryKeys.teams', () => {
  it('should build users key', () => {
    expect(queryKeys.teams.users('team-1')).toEqual([
      'teams',
      'users',
      'team-1',
    ])
  })

})

// ---------------------------------------------------------------------------
// comments / activityEvents (non-standard structure)
// ---------------------------------------------------------------------------

describe('queryKeys.comments', () => {
  it('should build byEntity key', () => {
    expect(queryKeys.comments.byEntity('task', 'item-1')).toEqual([
      'comments',
      'task',
      'item-1',
    ])
  })
})

describe('queryKeys.activityEvents', () => {
  it('should build byEntity key with optional filter', () => {
    expect(
      queryKeys.activityEvents.byEntity('task', 'item-1', 'comment'),
    ).toEqual(['activity-events', 'task', 'item-1', 'comment'])
  })

  it('should handle undefined filter', () => {
    expect(
      queryKeys.activityEvents.byEntity('task', 'item-1'),
    ).toEqual(['activity-events', 'task', 'item-1', undefined])
  })
})

// ---------------------------------------------------------------------------
// apiCatalog
// ---------------------------------------------------------------------------

describe('queryKeys.apiCatalog', () => {
  it('should build bySlug key', () => {
    expect(queryKeys.apiCatalog.bySlug('my-api')).toEqual([
      'api-catalog',
      'by-slug',
      'my-api',
    ])
  })

  it('should build openApiSpec key with optional version', () => {
    expect(queryKeys.apiCatalog.openApiSpec('my-api', 'v2')).toEqual([
      'api-catalog',
      'spec',
      'my-api',
      'v2',
    ])
    expect(queryKeys.apiCatalog.openApiSpec('my-api')).toEqual([
      'api-catalog',
      'spec',
      'my-api',
      undefined,
    ])
  })
})

// ---------------------------------------------------------------------------
// Remaining simple namespaces
// ---------------------------------------------------------------------------

describe('queryKeys simple namespaces', () => {
  it('should build todos stats key', () => {
    expect(queryKeys.todos.stats()).toEqual(['todos', 'stats'])
  })

  it('should build organization keys', () => {
    expect(queryKeys.organization.settings()).toEqual([
      'organization',
      'settings',
    ])
    expect(queryKeys.organization.tenant()).toEqual([
      'organization',
      'tenant',
    ])
    expect(queryKeys.organization.usage()).toEqual(['organization', 'usage'])
  })

  it('should build attachments list key', () => {
    expect(queryKeys.attachments.list('task', 'item-1')).toEqual([
      'attachments',
      'list',
      'task',
      'item-1',
    ])
  })
})

describe('queryKeys remaining factories', () => {
  it('invokes profile, health, and cross-domain helpers', () => {
    void queryKeys.profile.detail()
    void queryKeys.health.check()
    void queryKeys.teams.lists()
    void queryKeys.teams.summary()
    void queryKeys.teams.list({})
    void queryKeys.teams.detail('t1')
    void queryKeys.teams.management({})
    void queryKeys.accessGroups.lists()
    void queryKeys.accessGroups.list({})
    void queryKeys.accessGroups.detail('ag1')
    void queryKeys.todos.lists()
    void queryKeys.todos.list({})
    void queryKeys.todos.detail('td1')
    void queryKeys.memories.lists()
    void queryKeys.memories.list({})
    void queryKeys.memories.detail('m1')
    expect(queryKeys.memories.reader('t1', { q: 'a' }).slice(0, 3)).toEqual(['memories', 'reader', 't1'])
    expect(queryKeys.memories.reader('t1')).not.toEqual(queryKeys.memories.reader('t2'))
    expect(queryKeys.memories.readerDetail('t1', 'm1')).toEqual(['memories', 'reader-detail', 't1', 'm1'])
    expect(queryKeys.memories.readerTags('t1')).toEqual(['memories', 'reader-tags', 't1'])
    // ALY-128 AC-02: the lens key is team-keyed, under ['memories'], and distinct per id and depth.
    expect(queryKeys.memories.lens('t1', 'm1', 1)).toEqual(['memories', 'lens', 't1', 'm1', 1])
    expect(queryKeys.memories.lens('t1', 'm1', 1)).not.toEqual(queryKeys.memories.lens('t2', 'm1', 1))
    expect(queryKeys.memories.lens('t1', 'm1', 1)).not.toEqual(queryKeys.memories.lens('t1', 'm1', 2))
    expect(queryKeys.memories.lensAll()).toEqual(['memories', 'lens'])
    void queryKeys.modes.lists()
    void queryKeys.modes.detail('md1')
    void queryKeys.skills.lists()
    void queryKeys.skills.list({})
    void queryKeys.skills.detail('sk1')
    void queryKeys.pats.lists()
    void queryKeys.pats.list()
    void queryKeys.apiCatalog.lists()
    void queryKeys.apiCatalog.list({})
    void queryKeys.apiCatalog.details()
    void queryKeys.apiCatalog.detail('id1')
    void queryKeys.apiCatalog.versions('slug')
    void queryKeys.apiCatalog.environments('slug')
  })
})

// ---------------------------------------------------------------------------
// tasks.nextMine (ALY-156): today's key without a team, the team as a trailing segment when scoped
// ---------------------------------------------------------------------------

describe('queryKeys.tasks.nextMine', () => {
  it('is exactly today\'s key without a team, never with a trailing undefined', () => {
    expect(queryKeys.tasks.nextMine()).toStrictEqual(['tasks', 'next', 'me'])
    expect(queryKeys.tasks.nextMine(undefined)).toStrictEqual(['tasks', 'next', 'me'])
  })

  it('appends the team as the last segment, under the tasks prefix', () => {
    expect(queryKeys.tasks.nextMine('team-a')).toStrictEqual(['tasks', 'next', 'me', 'team-a'])
    expect(queryKeys.tasks.nextMine('team-a')).not.toEqual(queryKeys.tasks.nextMine('team-b'))
    expect(queryKeys.tasks.nextMine('team-a').slice(0, 1)).toStrictEqual([...queryKeys.tasks.all])
  })
})

// ---------------------------------------------------------------------------
// kb.spaces (ALY-156 AC-05): today's key without a team, the team as a trailing segment when scoped
// ---------------------------------------------------------------------------

describe('queryKeys.kb.spaces', () => {
  it("is exactly today's key without a team, never with a trailing undefined", () => {
    expect(queryKeys.kb.spaces()).toStrictEqual(['kb', 'spaces'])
    expect(queryKeys.kb.spaces(undefined)).toStrictEqual(['kb', 'spaces'])
  })

  it('appends the team as the last segment, so the unscoped key prefixes every scoped one', () => {
    expect(queryKeys.kb.spaces('team-a')).toStrictEqual(['kb', 'spaces', 'team-a'])
    expect(queryKeys.kb.spaces('team-a')).not.toEqual(queryKeys.kb.spaces('team-b'))
    expect(queryKeys.kb.spaces('team-a').slice(0, 2)).toStrictEqual([...queryKeys.kb.spaces()])
  })
})

// ---------------------------------------------------------------------------
// memories.stats, memories.recent, memoriesV2.graph (ALY-156 AC-09): today's keys without a team, the team as a
// trailing segment when scoped
// ---------------------------------------------------------------------------

describe('queryKeys memories stats, recent and graph v2', () => {
  it("are exactly today's keys without a team, never with a trailing undefined", () => {
    expect(queryKeys.memories.stats()).toStrictEqual(['memories', 'stats'])
    expect(queryKeys.memories.stats(undefined)).toStrictEqual(['memories', 'stats'])
    expect(queryKeys.memories.recent(8)).toStrictEqual(['memories', 'recent', 8])
    expect(queryKeys.memories.recent(8, undefined)).toStrictEqual(['memories', 'recent', 8])
    expect(queryKeys.memoriesV2.graph()).toStrictEqual(['memories-v2', 'graph'])
    expect(queryKeys.memoriesV2.graph(undefined)).toStrictEqual(['memories-v2', 'graph'])
  })

  it('append the team as the last segment, so the unscoped key prefixes every scoped one', () => {
    expect(queryKeys.memories.stats('team-a')).toStrictEqual(['memories', 'stats', 'team-a'])
    expect(queryKeys.memories.recent(8, 'team-a')).toStrictEqual(['memories', 'recent', 8, 'team-a'])
    expect(queryKeys.memoriesV2.graph('team-a')).toStrictEqual(['memories-v2', 'graph', 'team-a'])
    expect(queryKeys.memories.stats('team-a')).not.toEqual(queryKeys.memories.stats('team-b'))
    expect(queryKeys.memories.recent(8, 'team-a')).not.toEqual(queryKeys.memories.recent(8, 'team-b'))
    expect(queryKeys.memoriesV2.graph('team-a')).not.toEqual(queryKeys.memoriesV2.graph('team-b'))
    expect(queryKeys.memories.stats('team-a').slice(0, 2)).toStrictEqual([...queryKeys.memories.stats()])
    expect(queryKeys.memories.recent(8, 'team-a').slice(0, 3)).toStrictEqual([...queryKeys.memories.recent(8)])
    expect(queryKeys.memoriesV2.graph('team-a').slice(0, 2)).toStrictEqual([...queryKeys.memoriesV2.graph()])
  })
})

describe('queryKeys.kb.activity (ALY-160)', () => {
  it('is unscoped without a team and carries the team as a trailing segment when scoped', () => {
    expect(queryKeys.kb.activity('ALY')).toStrictEqual(['kb', 'activity', 'ALY'])
    expect(queryKeys.kb.activity('ALY', 'team-a')).toStrictEqual(['kb', 'activity', 'ALY', 'team-a'])
    expect(queryKeys.kb.activity('ALY', 'team-a')).not.toEqual(queryKeys.kb.activity('ALY', 'team-b'))
    expect(queryKeys.kb.activity('ALY', 'team-a').slice(0, 1)).toStrictEqual([...queryKeys.kb.all])
  })
})
