import { randomUUID } from 'node:crypto';
import { Prisma, TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import {
  MemoryAccessPolicy,
  MemoryVisibilityScope,
  buildVisibilityFragment,
} from '../../../../modules/memories/domain/memory-access.policy.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
  setSearchVector,
} from './harness.js';

/**
 * ALY-36.4 (AC-04, AC-06, AC-31, AC-37): search candidates, hydration, stats and
 * GET /memories?include_team=true all agree with the one shared visibility
 * predicate, row by row against MemoryAccessPolicy.canRead. CI-only (skips
 * without OAUTH_DATABASE_URL); search_vector is a plain column under db push, so
 * setSearchVector runs after every insert.
 */
describeMemoryDb('memory visibility parity (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let repo: MemoriesRepository;
  let embeddings: EmbeddingsRepository;
  const policy = new MemoryAccessPolicy();
  const ids: Record<string, string> = {};
  let scope: MemoryVisibilityScope;
  const sameTime = new Date('2026-03-01T00:00:00Z');

  const insert = async (
    label: string,
    row: Omit<Parameters<typeof insertMemoryRow>[1], 'content'>,
  ) => {
    ids[label] = await insertMemoryRow(ctx, {
      content: `zebra ${label}`,
      title: label,
      priority_score: 0.5,
      created_at: sameTime,
      updated_at: sameTime,
      last_accessed: sameTime,
      ...row,
    });
    await setSearchVector(ctx, ids[label]);
  };
  const edge = (from: string, to: string, invalidated = false) =>
    ctx.prisma.memoryRelation.create({
      data: {
        source_id: ids[from],
        target_id: ids[to],
        relation_type: 'extends',
        strength: 0.8,
        created_by: 'test',
        invalidated_at: invalidated ? new Date() : null,
      },
    });
  const labelOf = (id: string) => Object.keys(ids).find((k) => ids[k] === id) ?? id;
  const labels = (rows: Array<{ id: string }>) => rows.map((r) => labelOf(r.id)).sort();

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['me', 'mate', 'leaver', 'outsider'],
      teams: ['t1', 't2'],
      memberships: [
        { user: 'me', team: 't1', role: TeamRole.member },
        { user: 'mate', team: 't1', role: TeamRole.member },
        { user: 'outsider', team: 't2', role: TeamRole.member },
      ],
    });
    const { me, mate, leaver, outsider } = seed.users;
    const { t1, t2 } = seed.teams;
    await insert('pOwn', { user_id: me });
    await insert('pOther', { user_id: mate });
    await insert('tVis', { user_id: mate, scope: 'team', team_id: t1 });
    await insert('tOwnVis', { user_id: me, scope: 'team', team_id: t1 });
    await insert('tOtherTeam', { user_id: outsider, scope: 'team', team_id: t2 });
    // team scope whose team was deleted (team_id SET NULL)
    await insert('tNull', { user_id: mate, scope: 'team', team_id: null });
    // author who left the team: no membership row any more, memory still in t1
    await insert('tLeft', { user_id: leaver, scope: 'team', team_id: t1 });
    await insert('tInval', {
      user_id: mate,
      scope: 'team',
      team_id: t1,
      invalidated_at: new Date('2026-03-02T00:00:00Z'),
    });
    await insert('tArchived', {
      user_id: mate,
      scope: 'team',
      team_id: t1,
      archived_at: new Date('2026-03-02T00:00:00Z'),
    });
    // another tenant's row sharing the team id (memories.tenant_id has no FK)
    await insert('tForeign', { user_id: mate, scope: 'team', team_id: t1 });
    await ctx.prisma.$executeRaw`UPDATE memories SET tenant_id = ${randomUUID()} WHERE id = ${ids.tForeign}`;

    // the leaver's own rows: personal, and a team-scope row whose team is NULL
    await insert('pLeaver', { user_id: leaver });
    await insert('tLeftNull', { user_id: leaver, scope: 'team', team_id: null });
    await edge('pLeaver', 'tLeft'); // peer invisible to the leaver (no teams)
    await edge('tLeft', 'tLeftNull'); // invisible to everyone but the author

    await edge('pOwn', 'tVis'); // both visible
    await edge('tOwnVis', 'pOther'); // peer not visible
    await edge('tNull', 'tVis'); // source not visible
    await edge('tVis', 'tOtherTeam'); // peer in another team
    await edge('tVis', 'tForeign'); // peer of another tenant
    await edge('tInval', 'pOwn'); // invalidated but readable peer

    scope = { userId: me, tenantId: seed.tenantId, teamIds: [t1] };
    repo = new MemoriesRepository(ctx.prisma as unknown as PrismaService);
    embeddings = new EmbeddingsRepository(ctx.prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  /** Expected visible rows, not archived, straight from the policy. */
  async function policyVisible(includeInvalidated = false) {
    const rows = await ctx.prisma.memory.findMany({
      where: { user_id: { in: Object.values(seed.users) }, archived_at: null },
      select: { id: true, user_id: true, scope: true, team_id: true, tenant_id: true, invalidated_at: true },
    });
    return rows.filter((r) => policy.canRead(scope, r, { includeInvalidated }));
  }

  it('the SQL fragment equals MemoryAccessPolicy.canRead on every seeded row', async () => {
    for (const includeInvalidated of [false, true]) {
      const all = await ctx.prisma.memory.findMany({
        where: { user_id: { in: Object.values(seed.users) } },
        select: { id: true, user_id: true, scope: true, team_id: true, tenant_id: true, invalidated_at: true },
      });
      const fromSql = await ctx.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT m.id FROM memories m
        WHERE m.user_id = ANY(${Object.values(seed.users)}::text[])
          AND ${buildVisibilityFragment(scope.userId, scope.teamIds, scope.tenantId, 'm', { includeInvalidated })}
      `);
      const expected = all.filter((r) => policy.canRead(scope, r, { includeInvalidated }));
      expect(labels(fromSql)).toEqual(labels(expected));
    }
    // sanity: the fixture really exercises the interesting rows
    expect(labels(await policyVisible())).toEqual(['pOwn', 'tLeft', 'tOwnVis', 'tVis']);
  });

  it('hydration (findManyByIdsScoped) returns exactly the visible rows, with user_id for owned', async () => {
    const rows = await repo.findManyByIdsScoped(Object.values(ids), scope.userId, scope.teamIds, {
      tenantId: scope.tenantId,
    });

    expect(labels(rows)).toEqual(labels(await policyVisible()));
    for (const row of rows) {
      expect(row).not.toHaveProperty('tenant_id');
      expect(row.user_id === seed.users.me).toBe(['pOwn', 'tOwnVis'].includes(labelOf(row.id)));
    }
  });

  it('search candidates narrowed by hydration agree with the predicate (AC-04)', async () => {
    const candidates = await embeddings.searchMemoriesFts(scope.userId, 'zebra', 50, false, scope.teamIds, undefined, seed.tenantId);
    const hydrated = await repo.findManyByIdsScoped(
      candidates.map((c) => c.id),
      scope.userId,
      scope.teamIds,
      { tenantId: scope.tenantId },
    );

    const expected = labels(await policyVisible());
    expect(labels(hydrated)).toEqual(expected);
    // whatever the candidate query lets through, nothing outside the predicate survives
    expect(labels(candidates).filter((l) => !expected.includes(l))).not.toContain('tOtherTeam');
    expect(labels(hydrated)).not.toContain('tForeign');
  });

  it('getVisible reads a visible invalidated row and hides the invisible ones', async () => {
    const inval = await repo.getVisible(scope, ids.tInval, { includeInvalidated: true });
    expect(inval?.invalidated_at).toBeInstanceOf(Date);
    expect(await repo.getVisible(scope, ids.tInval)).toBeNull();
    for (const hidden of ['pOther', 'tOtherTeam', 'tNull', 'tForeign', 'tArchived']) {
      expect(await repo.getVisible(scope, ids[hidden], { includeInvalidated: true })).toBeNull();
    }
    expect((await repo.getVisible(scope, ids.tVis))?.id).toBe(ids.tVis);
  });

  describe('an author who left the team (no memberships) and own NULL-team rows (AC-04, AC-31)', () => {
    const leaverOptions = () => ({
      includeContent: false,
      limit: 50,
      offset: 0,
      includeTeam: true,
      tenantId: seed.tenantId,
      teamIds: [] as string[],
    });

    it('every shared-predicate read excludes the rows they authored in the team or with a NULL team', async () => {
      const leaver = seed.users.leaver;
      const opts = leaverOptions();

      expect(labels(await repo.list(leaver, opts))).toEqual(['pLeaver']);
      expect(await repo.countList(leaver, opts)).toBe(1);

      const hydrated = await repo.findManyByIdsScoped(Object.values(ids), leaver, [], {
        tenantId: seed.tenantId,
      });
      expect(labels(hydrated)).toEqual(['pLeaver']);

      const candidates = await embeddings.searchMemoriesFts(leaver, 'zebra', 50, false, [], undefined, seed.tenantId);
      const searched = await repo.findManyByIdsScoped(
        candidates.map((c) => c.id),
        leaver,
        [],
        { tenantId: seed.tenantId },
      );
      expect(labels(searched)).toEqual(['pLeaver']);

      const leaverScope = { userId: leaver, tenantId: seed.tenantId, teamIds: [] };
      expect(await repo.getVisible(leaverScope, ids.tLeft)).toBeNull();
      expect(await repo.getVisible(leaverScope, ids.tLeftNull)).toBeNull();
      expect((await repo.getVisible(leaverScope, ids.pLeaver))?.id).toBe(ids.pLeaver);
    });

    it('the default owner-only list still returns all their own rows', async () => {
      const own = await repo.list(seed.users.leaver, { ...leaverOptions(), includeTeam: false });
      expect(labels(own)).toEqual(['pLeaver', 'tLeft', 'tLeftNull']);
    });

    it('stats agree and list orphans equal stats orphans', async () => {
      const leaver = seed.users.leaver;
      const stats = await repo.getStats(leaver, [], seed.tenantId);

      expect(stats.total).toBe(1);
      expect(stats.active).toBe(1);
      expect(stats.relationsTotal).toBe(0);
      const orphans = await repo.list(leaver, { ...leaverOptions(), orphansOnly: true });
      expect(labels(orphans)).toEqual(['pLeaver']);
      expect(orphans).toHaveLength(stats.orphans);
      expect(await repo.countList(leaver, { ...leaverOptions(), orphansOnly: true })).toBe(stats.orphans);
    });
  });

  describe('list include_team and stats', () => {
    const listOptions = {
      includeContent: false,
      limit: 50,
      offset: 0,
      includeTeam: true,
      get tenantId() {
        return seed.tenantId;
      },
      get teamIds() {
        return [seed.teams.t1];
      },
    };

    it('lists own plus visible team memories, with the total equal to the rows across pages', async () => {
      const all = await repo.list(seed.users.me, listOptions);
      expect(labels(all)).toEqual(['pOwn', 'tLeft', 'tOwnVis', 'tVis']);

      const total = await repo.countList(seed.users.me, listOptions);
      expect(total).toBe(all.length);

      const paged: string[] = [];
      for (let offset = 0; offset < total; offset += 1) {
        const page = await repo.list(seed.users.me, { ...listOptions, limit: 1, offset });
        paged.push(...page.map((r) => r.id));
      }
      expect(paged).toHaveLength(total);
      expect(new Set(paged).size).toBe(total);
      // identical sort keys everywhere: the id tiebreak makes the order stable and ascending
      expect(paged).toEqual([...paged].sort());
    });

    it('stays owner-only without include_team', async () => {
      const own = await repo.list(seed.users.me, { ...listOptions, includeTeam: false });
      expect(labels(own)).toEqual(['pOwn', 'tOwnVis']);
    });

    it('stats count the same visible set; edges to invisible peers are dropped', async () => {
      const stats = await repo.getStats(seed.users.me, [seed.teams.t1], seed.tenantId);

      // visible incl. invalidated: pOwn tVis tOwnVis tLeft tInval. The mate's tArchived is never
      // counted (no count-only oracle); the caller has no archived row of their own.
      expect(stats.total).toBe(5);
      expect(stats.active).toBe(4);
      expect(stats.archived).toBe(0);
      // only pOwn->tVis and tInval->pOwn have both endpoints visible
      expect(stats.relationsTotal).toBe(2);
      expect(stats.byScope.reduce((n, s) => n + s.count, 0)).toBe(stats.active);
    });

    it('list orphans equal stats orphans (AC-31)', async () => {
      const stats = await repo.getStats(seed.users.me, [seed.teams.t1], seed.tenantId);
      const orphans = await repo.list(seed.users.me, { ...listOptions, orphansOnly: true });
      const total = await repo.countList(seed.users.me, { ...listOptions, orphansOnly: true });

      expect(labels(orphans)).toEqual(['tLeft', 'tOwnVis']);
      expect(orphans).toHaveLength(stats.orphans);
      expect(total).toBe(stats.orphans);

      // owner-only default judges peers by the same visible set
      const own = await repo.list(seed.users.me, { ...listOptions, includeTeam: false, orphansOnly: true });
      expect(labels(own)).toEqual(['tOwnVis']);
    });
  });
});
