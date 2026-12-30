import {
  MEMORY_SECTORS,
  MEMORY_SCOPES,
  deriveScopeFromSector,
  inferSectorFromTags,
  resolveMemoryPlacement,
} from '../../../../modules/memories/sector-heuristics.js';

describe('MEMORY_SECTORS', () => {
  it('contains the 7 canonical sectors', () => {
    expect(MEMORY_SECTORS).toEqual([
      'decisions',
      'sessions',
      'patterns',
      'incidents',
      'plans',
      'knowledge',
      'preferences',
    ]);
  });
});

describe('inferSectorFromTags()', () => {
  describe('direct tag mapping', () => {
    it.each([
      ['decision', 'decisions'],
      ['trade-off', 'decisions'],
      ['tradeoff', 'decisions'],
      ['decisao', 'decisions'],
      ['blocker', 'incidents'],
      ['incident', 'incidents'],
      ['bug', 'incidents'],
      ['regression', 'incidents'],
      ['plan', 'plans'],
      ['plano-de-acao', 'plans'],
      ['roadmap', 'plans'],
      ['session-state', 'sessions'],
      ['session', 'sessions'],
      ['handover', 'sessions'],
      ['pattern', 'patterns'],
      ['convention', 'patterns'],
      ['preference', 'preferences'],
      ['preferencia', 'preferences'],
      ['pref', 'preferences'],
    ])('maps tag "%s" to sector "%s"', (tag, expected) => {
      expect(inferSectorFromTags([tag])).toBe(expected);
    });
  });

  describe('fallback to knowledge', () => {
    it('returns knowledge for unmapped tags', () => {
      expect(inferSectorFromTags(['context', 'allye-api', 'typescript'])).toBe(
        'knowledge',
      );
    });

    it('returns knowledge for the literal "knowledge" tag', () => {
      expect(inferSectorFromTags(['knowledge'])).toBe('knowledge');
    });

    it('returns knowledge for an empty array', () => {
      expect(inferSectorFromTags([])).toBe('knowledge');
    });

    it('returns knowledge for undefined tags', () => {
      expect(inferSectorFromTags(undefined)).toBe('knowledge');
    });
  });

  describe('precedence on conflicting tags (decisions > incidents > plans > sessions > patterns > preferences)', () => {
    it('prefers decisions over incidents regardless of tag order', () => {
      expect(inferSectorFromTags(['bug', 'decision'])).toBe('decisions');
      expect(inferSectorFromTags(['decision', 'bug'])).toBe('decisions');
    });

    it('prefers incidents over plans', () => {
      expect(inferSectorFromTags(['roadmap', 'blocker'])).toBe('incidents');
    });

    it('prefers plans over sessions', () => {
      expect(inferSectorFromTags(['handover', 'plan'])).toBe('plans');
    });

    it('prefers sessions over patterns', () => {
      expect(inferSectorFromTags(['convention', 'session'])).toBe('sessions');
    });

    it('prefers patterns over preferences', () => {
      expect(inferSectorFromTags(['pref', 'pattern'])).toBe('patterns');
    });
  });

  describe('normalization', () => {
    it('matches case-insensitively', () => {
      expect(inferSectorFromTags(['Decision'])).toBe('decisions');
      expect(inferSectorFromTags(['SESSION-STATE'])).toBe('sessions');
    });

    it('trims surrounding whitespace before matching', () => {
      expect(inferSectorFromTags(['  bug  '])).toBe('incidents');
    });
  });
});

// TEMA-2111 — scope derivation and full placement resolution

describe('MEMORY_SCOPES / deriveScopeFromSector()', () => {
  it('contains only personal and team (tenant is Phase 4 promotion only)', () => {
    expect(MEMORY_SCOPES).toEqual(['personal', 'team']);
  });

  it.each([
    ['sessions', 'personal'],
    ['preferences', 'personal'],
    ['decisions', 'team'],
    ['incidents', 'team'],
    ['plans', 'team'],
    ['patterns', 'team'],
    ['knowledge', 'team'],
  ] as const)('derives sector %s -> scope %s', (sector, scope) => {
    expect(deriveScopeFromSector(sector)).toBe(scope);
  });
});

describe('resolveMemoryPlacement()', () => {
  const noTeam = { activeTeamId: null, teamIds: [] as string[] };
  const withTeam = { activeTeamId: 'team-1', teamIds: ['team-1', 'team-2'] };

  it('respects an explicit sector and ignores tags', () => {
    const placement = resolveMemoryPlacement({
      sector: 'plans',
      tags: ['decision'],
      ...withTeam,
    });
    expect(placement.sector).toBe('plans');
  });

  it('infers sector from tags when absent', () => {
    const placement = resolveMemoryPlacement({
      tags: ['decision'],
      ...withTeam,
    });
    expect(placement.sector).toBe('decisions');
  });

  it('defaults to knowledge when sector absent and tags unmapped', () => {
    const placement = resolveMemoryPlacement({ tags: ['misc'], ...noTeam });
    expect(placement.sector).toBe('knowledge');
  });

  it('team sector with an active team resolves to scope=team with that team', () => {
    const placement = resolveMemoryPlacement({
      sector: 'decisions',
      ...withTeam,
    });
    expect(placement).toEqual({
      sector: 'decisions',
      scope: 'team',
      teamId: 'team-1',
      pinned: false,
    });
  });

  it('preferences is always personal and pinned, even with an active team', () => {
    const placement = resolveMemoryPlacement({
      sector: 'preferences',
      ...withTeam,
    });
    expect(placement).toEqual({
      sector: 'preferences',
      scope: 'personal',
      teamId: null,
      pinned: true,
    });
  });

  it('sessions is personal and not pinned', () => {
    const placement = resolveMemoryPlacement({
      sector: 'sessions',
      ...withTeam,
    });
    expect(placement).toEqual({
      sector: 'sessions',
      scope: 'personal',
      teamId: null,
      pinned: false,
    });
  });

  it('GRACEFUL FALLBACK: team sector without an active team degrades to personal (never throws)', () => {
    const placement = resolveMemoryPlacement({
      sector: 'decisions',
      ...noTeam,
    });
    expect(placement).toEqual({
      sector: 'decisions',
      scope: 'personal',
      teamId: null,
      pinned: false,
    });
  });

  it('defensive membership: activeTeamId outside teamIds is treated as no team', () => {
    const placement = resolveMemoryPlacement({
      sector: 'decisions',
      activeTeamId: 'team-x',
      teamIds: ['team-y'],
    });
    expect(placement).toEqual({
      sector: 'decisions',
      scope: 'personal',
      teamId: null,
      pinned: false,
    });
  });

  it('inferred knowledge default with an active team still lands on scope=team', () => {
    const placement = resolveMemoryPlacement({ ...withTeam });
    expect(placement).toEqual({
      sector: 'knowledge',
      scope: 'team',
      teamId: 'team-1',
      pinned: false,
    });
  });
});
