// Query keys factory for TanStack Query
// Use these to maintain consistent cache keys across the app

export const queryKeys = {
  // Auth
  auth: {
    all: ['auth'] as const,
    profile: () => [...queryKeys.auth.all, 'profile'] as const,
    passkeys: () => [...queryKeys.auth.all, 'passkeys'] as const,
  },

  // Gated access (ALY-248)
  access: {
    all: ['access'] as const,
    inviteCodes: () => [...queryKeys.access.all, 'invite-codes'] as const,
  },

  // Profile
  profile: {
    all: ['profile'] as const,
    detail: () => [...queryKeys.profile.all, 'detail'] as const,
  },

  // Health
  health: {
    all: ['health'] as const,
    check: () => [...queryKeys.health.all, 'check'] as const,
  },

  // Teams
  teams: {
    all: ['teams'] as const,
    lists: () => [...queryKeys.teams.all, 'list'] as const,
    summary: () => [...queryKeys.teams.all, 'summary'] as const,
    list: (filters?: Record<string, unknown>) => [...queryKeys.teams.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.teams.all, 'detail', id] as const,
    users: (teamId?: string) => [...queryKeys.teams.all, 'users', teamId] as const,
    management: (filters?: Record<string, unknown>) => [...queryKeys.teams.all, 'management', filters] as const,
  },

  // Access Groups
  accessGroups: {
    all: ['access-groups'] as const,
    lists: () => [...queryKeys.accessGroups.all, 'list'] as const,
    list: (filters?: Record<string, unknown>) => [...queryKeys.accessGroups.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.accessGroups.all, 'detail', id] as const,
  },


  // TODOs
  todos: {
    all: ['todos'] as const,
    lists: () => [...queryKeys.todos.all, 'list'] as const,
    list: (filters?: Record<string, unknown>) => [...queryKeys.todos.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.todos.all, 'detail', id] as const,
    stats: () => [...queryKeys.todos.all, 'stats'] as const,
    // v2 (per user; data under these keys is never a bare array)
    userAll: (userId: string) => [...queryKeys.todos.all, userId] as const,
    view: (userId: string, bucket: string, filters?: Record<string, unknown>) => [...queryKeys.todos.all, userId, 'view', bucket, filters] as const,
    counts: (userId: string, today: string) => [...queryKeys.todos.all, userId, 'counts', today] as const,
    status: (userId: string, status: string, filters?: Record<string, unknown>) => [...queryKeys.todos.all, userId, 'status', status, filters] as const,
  },

  // Memories
  memories: {
    all: ['memories'] as const,
    lists: () => [...queryKeys.memories.all, 'list'] as const,
    list: (filters?: Record<string, unknown>) => [...queryKeys.memories.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.memories.all, 'detail', id] as const,
    graph: (id: string, filters?: Record<string, unknown>) => [...queryKeys.memories.all, 'graph', id, filters] as const,
    relations: (id: string, filters?: Record<string, unknown>) => [...queryKeys.memories.all, 'relations', id, filters] as const,
    /** The team is a trailing segment only when scoped (ALY-156), so `stats()` prefixes every team's stats. */
    stats: (teamId?: string) =>
      typeof teamId === 'string'
        ? ([...queryKeys.memories.all, 'stats', teamId] as const)
        : ([...queryKeys.memories.all, 'stats'] as const),
    /** The team is a trailing segment only when scoped (ALY-156), after the limit: `['memories','recent']` stays a prefix. */
    recent: (limit: number, teamId?: string) =>
      typeof teamId === 'string'
        ? ([...queryKeys.memories.all, 'recent', limit, teamId] as const)
        : ([...queryKeys.memories.all, 'recent', limit] as const),
    // Reader keys carry the team id so a late response after a team switch cannot repopulate them.
    readerAll: () => [...queryKeys.memories.all, 'reader'] as const,
    reader: (teamId: string, params?: Record<string, unknown>) =>
      [...queryKeys.memories.all, 'reader', teamId, params] as const,
    readerDetail: (teamId: string, id: string) =>
      [...queryKeys.memories.all, 'reader-detail', teamId, id] as const,
    readerDetailAll: () => [...queryKeys.memories.all, 'reader-detail'] as const,
    readerTags: (teamId: string) => [...queryKeys.memories.all, 'reader-tags', teamId] as const,
    readerTagsAll: () => [...queryKeys.memories.all, 'reader-tags'] as const,
    // Reader lens (ALY-128): the bounded neighbourhood of one memory, keyed by team, id and depth.
    lensAll: () => [...queryKeys.memories.all, 'lens'] as const,
    lens: (teamId: string, id: string, depth: number) =>
      [...queryKeys.memories.all, 'lens', teamId, id, depth] as const,
  },

  memoriesV2: {
    all: ['memories-v2'] as const,
    /** The team is a trailing segment only when scoped (ALY-156), so `graph()` prefixes every team's graph. */
    graph: (teamId?: string) =>
      typeof teamId === 'string'
        ? ([...queryKeys.memoriesV2.all, 'graph', teamId] as const)
        : ([...queryKeys.memoriesV2.all, 'graph'] as const),
    content: (id: string) => [...queryKeys.memoriesV2.all, 'content', id] as const,
  },

  // Modes
  modes: {
    all: ['modes'] as const,
    lists: () => [...queryKeys.modes.all, 'list'] as const,
    detail: (id: string) => [...queryKeys.modes.all, 'detail', id] as const,
  },


  // Skills
  skills: {
    all: ['skills'] as const,
    lists: () => [...queryKeys.skills.all, 'list'] as const,
    list: (filters?: Record<string, unknown>) => [...queryKeys.skills.lists(), filters] as const,
    personalList: (filters?: Record<string, unknown>) => [...queryKeys.skills.lists(), 'personal', filters] as const,
    detail: (id: string) => [...queryKeys.skills.all, 'detail', id] as const,
    revisions: (skillId: string) => [...queryKeys.skills.all, 'revisions', skillId] as const,
    releases: (skillId: string, filters?: Record<string, unknown>) => [...queryKeys.skills.all, 'releases', skillId, filters] as const,
    grants: (skillId: string) => [...queryKeys.skills.all, 'grants', skillId] as const,
    memoryLinks: (skillId: string) => [...queryKeys.skills.all, 'memory-links', skillId] as const,
  },

  // Skill Correlations
  skillCorrelations: {
    all: ['skill-correlations'] as const,
    bySkill: (skillId: string) => ['skill-correlations', 'by-skill', skillId] as const,
    batch: (key: string) => ['skill-correlations', 'batch', key] as const,
  },

  // Memory-Skill Links
  memorySkillLinks: {
    all: ['memory-skill-links'] as const,
    byMemory: (memoryId: string) => [...queryKeys.memorySkillLinks.all, 'by-memory', memoryId] as const,
    bySkill: (skillId: string) => [...queryKeys.memorySkillLinks.all, 'by-skill', skillId] as const,
    batch: (key: string) => [...queryKeys.memorySkillLinks.all, 'batch', key] as const,
  },

  // PATs
  pats: {
    all: ['pats'] as const,
    lists: () => [...queryKeys.pats.all, 'list'] as const,
    list: () => [...queryKeys.pats.lists()] as const,
  },

  // Paired devices (hook credentials): user-scoped across organizations, no team
  devices: {
    all: ['devices'] as const,
    list: () => [...queryKeys.devices.all, 'list'] as const,
  },

  // MCP grants (OAuth connections) of the caller, per tenant (ALY-254)
  oauth: {
    all: ['oauth'] as const,
    grants: (tenantId: string | null) => [...queryKeys.oauth.all, 'grants', tenantId] as const,
  },

  // User settings (GET/PATCH /api/user-settings): per user, no team (ALY-257 D-04, D-22)
  userSettings: {
    all: ['user-settings'] as const,
    detail: () => [...queryKeys.userSettings.all, 'detail'] as const,
  },

  // Live snapshot: the caller's own runs, no team scope (ALY-204)
  live: {
    all: ['live'] as const,
    snapshot: () => [...queryKeys.live.all, 'snapshot'] as const,
    /** Events pages of one run (ALY-259 D-50, infinite query). */
    runEventsAll: () => [...queryKeys.live.all, 'runEvents'] as const,
    runEvents: (runId: string) => [...queryKeys.live.runEventsAll(), runId] as const,
    /** `live.event` rows received for one run since its pages were fetched (cache only, never fetched). */
    runTailAll: () => [...queryKeys.live.all, 'runTail'] as const,
    runTail: (runId: string) => [...queryKeys.live.runTailAll(), runId] as const,
    /** Requests of one run (ALY-270): stripped of nonce and hash before they reach the cache. */
    requests: (runId: string) => [...queryKeys.live.all, 'requests', runId] as const,
  },

  // Comments
  comments: {
    all: ['comments'] as const,
    byEntity: (entityType: string, entityId: string) => ['comments', entityType, entityId] as const,
  },

  // Activity Events
  activityEvents: {
    all: ['activity-events'] as const,
    byEntity: (entityType: string, entityId: string, filter?: string) =>
      ['activity-events', entityType, entityId, filter] as const,
    recent: (teamId?: string, limit?: number) =>
      ['activity-events', 'recent', teamId, limit] as const,
  },

  // API Catalog
  apiCatalog: {
    all: ['api-catalog'] as const,
    lists: () => [...queryKeys.apiCatalog.all, 'list'] as const,
    list: (filters: Record<string, unknown>) => [...queryKeys.apiCatalog.lists(), filters] as const,
    details: () => [...queryKeys.apiCatalog.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.apiCatalog.details(), id] as const,
    bySlug: (slug: string) => [...queryKeys.apiCatalog.all, 'by-slug', slug] as const,
    versions: (slugOrId: string) => [...queryKeys.apiCatalog.all, 'versions', slugOrId] as const,
    environments: (slugOrId: string) => [...queryKeys.apiCatalog.all, 'environments', slugOrId] as const,
    openApiSpec: (slugOrId: string, versionId?: string) => [...queryKeys.apiCatalog.all, 'spec', slugOrId, versionId] as const,
  },

  // Organization
  organization: {
    all: ['organization'] as const,
    settings: () => [...queryKeys.organization.all, 'settings'] as const,
    tenant: () => [...queryKeys.organization.all, 'tenant'] as const,
    usage: () => [...queryKeys.organization.all, 'usage'] as const,
  },

  // Projects module (Project → Epic → Spec → Task)
  projects: {
    all: ['projects'] as const,
    lists: () => [...queryKeys.projects.all, 'list'] as const,
    list: (filters: Record<string, unknown>) => [...queryKeys.projects.lists(), filters] as const,
    details: () => [...queryKeys.projects.all, 'detail'] as const,
    detail: (idOrKey: string) => [...queryKeys.projects.details(), idOrKey] as const,
    overview: (idOrKey: string) => [...queryKeys.projects.all, 'overview', idOrKey] as const,
    /** Home lanes (ALY-185): a `home` segment keeps the cache shape apart from `list`; realtime invalidation of `projects.all` still reaches it. */
    homeList: (filters: Record<string, unknown>) => [...queryKeys.projects.all, 'home', 'list', filters] as const,
    apps: (idOrKey: string, filters: Record<string, unknown> = {}) =>
      [...queryKeys.projects.all, 'apps', idOrKey, filters] as const,
    taskGraph: (idOrKey: string, filters: Record<string, unknown> = {}) =>
      [...queryKeys.projects.all, 'task-graph', idOrKey, filters] as const,
  },

  epics: {
    all: ['epics'] as const,
    lists: () => [...queryKeys.epics.all, 'list'] as const,
    list: (filters: Record<string, unknown>) => [...queryKeys.epics.lists(), filters] as const,
    details: () => [...queryKeys.epics.all, 'detail'] as const,
    detail: (idOrKey: string) => [...queryKeys.epics.details(), idOrKey] as const,
    /** Home Me view epics per project (ALY-185). */
    homeList: (filters: Record<string, unknown>) => [...queryKeys.epics.all, 'home', 'list', filters] as const,
  },

  specs: {
    all: ['specs'] as const,
    lists: () => [...queryKeys.specs.all, 'list'] as const,
    list: (filters: Record<string, unknown>) => [...queryKeys.specs.lists(), filters] as const,
    /** Paged (first page first) variant of `list`: same filters at index 2, so it stays under `lists()` (ALY-179). */
    infinite: (filters: Record<string, unknown>) => [...queryKeys.specs.list(filters), 'infinite'] as const,
    details: () => [...queryKeys.specs.all, 'detail'] as const,
    detail: (idOrKey: string) => [...queryKeys.specs.details(), idOrKey] as const,
    versions: (idOrKey: string) => [...queryKeys.specs.all, 'versions', idOrKey] as const,
    version: (idOrKey: string, version: number) => [...queryKeys.specs.all, 'version', idOrKey, version] as const,
    diff: (idOrKey: string, from: number, to: number) => [...queryKeys.specs.all, 'diff', idOrKey, from, to] as const,
    reviewers: (idOrKey: string) => [...queryKeys.specs.all, 'reviewers', idOrKey] as const,
    anchors: (idOrKey: string) => [...queryKeys.specs.all, 'anchors', idOrKey] as const,
    coverage: (idOrKey: string) => [...queryKeys.specs.all, 'coverage', idOrKey] as const,
    dependencies: (idOrKey: string) => [...queryKeys.specs.all, 'dependencies', idOrKey] as const,
    /** Home lane page (ALY-185); filters carry the team. */
    homeLane: (lane: string, filters: Record<string, unknown>) =>
      [...queryKeys.specs.all, 'home', 'lane', lane, filters] as const,
  },

  tasks: {
    all: ['tasks'] as const,
    lists: () => [...queryKeys.tasks.all, 'list'] as const,
    list: (filters: Record<string, unknown>) => [...queryKeys.tasks.lists(), filters] as const,
    /** Paged (first page first) variant of `list`: same filters at index 2, so it stays under `lists()` (ALY-179). */
    infinite: (filters: Record<string, unknown>) => [...queryKeys.tasks.list(filters), 'infinite'] as const,
    details: () => [...queryKeys.tasks.all, 'detail'] as const,
    detail: (idOrKey: string) => [...queryKeys.tasks.details(), idOrKey] as const,
    dependencies: (idOrKey: string) => [...queryKeys.tasks.all, 'dependencies', idOrKey] as const,
    /** Home lane page (ALY-185); filters carry the team. */
    homeLane: (lane: string, filters: Record<string, unknown>) =>
      [...queryKeys.tasks.all, 'home', 'lane', lane, filters] as const,
    /** `GET /tasks/next?assignee_id=me`; the team is a trailing segment only when scoped (ALY-156). */
    nextMine: (teamId?: string) =>
      typeof teamId === 'string'
        ? ([...queryKeys.tasks.all, 'next', 'me', teamId] as const)
        : ([...queryKeys.tasks.all, 'next', 'me'] as const),
  },

  // Knowledge base (ALY-44)
  kb: {
    all: ['kb'] as const,
    /** `GET /kb/spaces`; the team is a trailing segment only when scoped (ALY-156), so `spaces()` prefixes every list. */
    spaces: (teamId?: string) =>
      typeof teamId === 'string'
        ? ([...queryKeys.kb.all, 'spaces', teamId] as const)
        : ([...queryKeys.kb.all, 'spaces'] as const),
    trees: () => [...queryKeys.kb.all, 'tree'] as const,
    tree: (space: string, parent?: string) => [...queryKeys.kb.trees(), space, parent ?? null] as const,
    pages: () => [...queryKeys.kb.all, 'page'] as const,
    page: (page: string) => [...queryKeys.kb.pages(), page] as const,
    resolved: (path: string) => [...queryKeys.kb.all, 'resolved', path] as const,
    /** Prefix of every resolved-path query (invalidation). */
    resolvedAll: () => [...queryKeys.kb.all, 'resolved'] as const,
    trash: (space: string) => [...queryKeys.kb.all, 'trash', space] as const,
    /** `GET /kb/spaces/:space/activity`; the team is a trailing segment only when scoped (ALY-156). */
    activity: (space: string, teamId?: string) =>
      typeof teamId === 'string'
        ? ([...queryKeys.kb.all, 'activity', space, teamId] as const)
        : ([...queryKeys.kb.all, 'activity', space] as const),
    versions: (page: string) => [...queryKeys.kb.all, 'versions', page] as const,
    version: (page: string, version: number) => [...queryKeys.kb.all, 'version', page, version] as const,
    diff: (page: string, from: number, to: number) => [...queryKeys.kb.all, 'diff', page, from, to] as const,
    outline: (page: string) => [...queryKeys.kb.all, 'outline', page] as const,
    backlinks: (page: string) => [...queryKeys.kb.all, 'backlinks', page] as const,
    specPages: (specUuid: string) => [...queryKeys.kb.all, 'spec-pages', specUuid] as const,
    search: (params: Record<string, unknown>) => [...queryKeys.kb.all, 'search', params] as const,
    presence: (page: string) => [...queryKeys.kb.all, 'presence', page] as const,
  },

  // Attachments
  attachments: {
    all: ['attachments'] as const,
    lists: () => [...queryKeys.attachments.all, 'list'] as const,
    list: (entityType: string, entityId: string) => [...queryKeys.attachments.lists(), entityType, entityId] as const,
  },
}
