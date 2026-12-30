/**
 * Memory 2.0 sector taxonomy and tag-based classification heuristic.
 *
 * Single source of truth for the canonical sector list (reused by the
 * backfill script and by REST DTO validation).
 */
export const MEMORY_SECTORS = [
  'decisions',
  'sessions',
  'patterns',
  'incidents',
  'plans',
  'knowledge',
  'preferences',
] as const;

export type MemorySector = (typeof MEMORY_SECTORS)[number];

/**
 * Sector precedence when multiple tags match:
 * decisions > incidents > plans > sessions > patterns > preferences.
 * Anything unmatched falls back to 'knowledge'.
 */
const SECTOR_TAG_MAP: ReadonlyArray<{
  sector: MemorySector;
  tags: ReadonlySet<string>;
}> = [
  { sector: 'decisions', tags: new Set(['decision', 'trade-off', 'tradeoff', 'decisao']) },
  { sector: 'incidents', tags: new Set(['blocker', 'incident', 'bug', 'regression']) },
  { sector: 'plans', tags: new Set(['plan', 'plano-de-acao', 'roadmap']) },
  { sector: 'sessions', tags: new Set(['session-state', 'session', 'handover']) },
  { sector: 'patterns', tags: new Set(['pattern', 'convention']) },
  { sector: 'preferences', tags: new Set(['preference', 'preferencia', 'pref']) },
];

/**
 * Classifies a memory into a sector from its tags (case-insensitive,
 * trimmed). Evaluation is deterministic: sectors are checked in fixed
 * precedence order and the first one with a matching tag wins.
 */
export function inferSectorFromTags(tags?: string[]): MemorySector {
  if (!tags || tags.length === 0) {
    return 'knowledge';
  }

  const normalized = new Set(tags.map((tag) => tag.trim().toLowerCase()));

  for (const { sector, tags: sectorTags } of SECTOR_TAG_MAP) {
    for (const tag of normalized) {
      if (sectorTags.has(tag)) {
        return sector;
      }
    }
  }

  return 'knowledge';
}

/**
 * Scopes assignable at save time. `tenant` exists in the data model but
 * is only reachable through governed promotion (Phase 4, TEMA-2023) —
 * never derived here.
 */
export const MEMORY_SCOPES = ['personal', 'team'] as const;

export type MemoryScope = (typeof MEMORY_SCOPES)[number];

const PERSONAL_SECTORS: ReadonlySet<MemorySector> = new Set([
  'sessions',
  'preferences',
]);

/** sessions/preferences are personal; every other sector defaults to team. */
export function deriveScopeFromSector(sector: MemorySector): MemoryScope {
  return PERSONAL_SECTORS.has(sector) ? 'personal' : 'team';
}

export interface MemoryPlacementInput {
  /** Sector from the DTO (already validated by IsIn) — absent = infer from tags. */
  sector?: string;
  tags?: string[];
  activeTeamId: string | null;
  teamIds: readonly string[];
}

export interface MemoryPlacement {
  sector: MemorySector;
  scope: MemoryScope;
  teamId: string | null;
  pinned: boolean;
}

/**
 * Resolves where a memory lands (sector/scope/team/pinned) at save time.
 *
 * GRACEFUL FALLBACK (decisão travada 2026-06-25): a team-scoped sector
 * saved without a usable active team degrades to personal — the save
 * NEVER fails because of scope. The membership check against teamIds is
 * defense in depth on top of AuthGuard's own validation.
 */
export function resolveMemoryPlacement(
  input: MemoryPlacementInput,
): MemoryPlacement {
  const sector = (MEMORY_SECTORS as readonly string[]).includes(
    input.sector ?? '',
  )
    ? (input.sector as MemorySector)
    : inferSectorFromTags(input.tags);

  const hasUsableTeam =
    input.activeTeamId !== null && input.teamIds.includes(input.activeTeamId);

  const scope: MemoryScope =
    deriveScopeFromSector(sector) === 'team' && hasUsableTeam
      ? 'team'
      : 'personal';

  return {
    sector,
    scope,
    teamId: scope === 'team' ? input.activeTeamId : null,
    pinned: sector === 'preferences',
  };
}
