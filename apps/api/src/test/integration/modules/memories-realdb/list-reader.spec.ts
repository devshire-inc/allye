import { randomUUID } from 'node:crypto';
import { TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import {
  MemoriesRepository,
  MemoryListOptions,
  TAG_NAMES_LIMIT,
} from '../../../../modules/memories/infrastructure/memories.repository.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-126.3 (AC-02, AC-06, AC-10, AC-11, D-11): the reader's list API against a real Postgres.
 * Stable offset paging with ties, the total agreeing between the Prisma-path list and the raw-path
 * count, scope/sector filters inside the visible union, and the tag list visibility.
 *
 * CI-only / HUMAN-GATED: skips without OAUTH_DATABASE_URL (fails when CI is set without it). A
 * skipped run proves nothing (AC-12): the assertions count as proven only once run with the
 * variable set on a loopback *_oauth_test pgvector database. The MemoriesRepository is the
 * controller-free seam: the controller passes these exact options.
 */
describeMemoryDb('memories list for the reader (real DB)', () => {
  jest.setTimeout(60_000);

  type Sort = 'updatedAt' | 'createdAt' | 'priority';
  type Order = 'asc' | 'desc';
  const SORTS: Sort[] = ['updatedAt', 'createdAt', 'priority'];
  const ORDERS: Order[] = ['asc', 'desc'];
  const ALL_SECTORS = ['decisions', 'sessions', 'patterns', 'incidents', 'plans', 'knowledge', 'preferences'];
  const PAGE = 5;
  const minute = (n: number) => new Date(Date.UTC(2026, 2, 1, 0, n, 0));

  interface Meta {
    label: string;
    owner: 'me' | 'mate' | 'outsider';
    scope: 'personal' | 'team';
    team: 't1' | 't2' | null;
    sector: string;
    /** active = not archived, not invalidated, same tenant */
    active: boolean;
  }

  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let repo: MemoriesRepository;
  const ids: Record<string, string> = {};
  const metas: Meta[] = [];

  const labelOf = (id: string) => Object.keys(ids).find((k) => ids[k] === id) ?? id;
  const labels = (rows: Array<{ id: string }>) => rows.map((r) => labelOf(r.id));

  /** What the caller `me` (member of t1) may see once archived/invalidated/foreign rows are excluded. */
  const inUnion = (m: Meta) => m.active && ((m.owner === 'me' && m.scope === 'personal') || (m.scope === 'team' && m.team === 't1'));
  const ownerOnly = (m: Meta) => m.active && m.owner === 'me';

  const teamOptions = (extra: Partial<MemoryListOptions> = {}): MemoryListOptions => ({
    includeContent: false,
    limit: 100,
    offset: 0,
    includeTeam: true,
    tenantId: seed.tenantId,
    teamIds: [seed.teams.t1],
    ...extra,
  });
  const ownerOptions = (extra: Partial<MemoryListOptions> = {}): MemoryListOptions => ({
    includeContent: false,
    limit: 100,
    offset: 0,
    tenantId: seed.tenantId,
    teamIds: [seed.teams.t1],
    ...extra,
  });

  async function addRow(meta: Meta, row: Omit<Parameters<typeof insertMemoryRow>[1], 'content' | 'user_id'>) {
    metas.push(meta);
    ids[meta.label] = await insertMemoryRow(ctx, {
      content: `c ${meta.label}`,
      title: meta.label,
      user_id: seed.users[meta.owner],
      scope: meta.scope,
      team_id: meta.team ? seed.teams[meta.team] : null,
      sector: meta.sector,
      ...row,
    });
  }

  async function walk(
    fn: (options: MemoryListOptions) => Promise<Array<{ id: string }>>,
    base: MemoryListOptions,
  ): Promise<Array<{ id: string }>[]> {
    const pages: Array<Array<{ id: string }>> = [];
    for (let offset = 0; offset < 200; offset += PAGE) {
      const rows = await fn({ ...base, limit: PAGE, offset });
      if (rows.length === 0) break;
      pages.push(rows);
    }
    return pages;
  }

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['me', 'mate', 'outsider'],
      teams: ['t1', 't2'],
      memberships: [
        { user: 'me', team: 't1', role: TeamRole.member },
        { user: 'mate', team: 't1', role: TeamRole.member },
        { user: 'outsider', team: 't2', role: TeamRole.member },
      ],
    });
    repo = new MemoriesRepository(ctx.prisma as unknown as PrismaService);

    const sectors3 = ['decisions', 'plans', 'knowledge'];
    // 12 own personal rows with ties: 3 share updated_at, 4 share created_at, all share last_accessed
    // and priority_score takes two values, so every sort has tied groups that only the id breaks.
    for (let i = 0; i < 12; i++) {
      const n = String(i).padStart(2, '0');
      await addRow(
        { label: `p${n}`, owner: 'me', scope: 'personal', team: null, sector: sectors3[i % 3], active: true },
        {
          updated_at: minute(10 + Math.floor(i / 3)),
          created_at: minute(Math.floor(i / 4)),
          priority_score: i % 2 === 0 ? 0.5 : 0.7,
          last_accessed: minute(0),
        },
      );
    }
    // 4 own team rows and 5 teammate team rows of t1, also tied.
    for (let i = 0; i < 4; i++) {
      await addRow(
        { label: `mt${i}`, owner: 'me', scope: 'team', team: 't1', sector: i % 2 ? 'patterns' : 'plans', active: true },
        { updated_at: minute(10), created_at: minute(0), priority_score: 0.5, last_accessed: minute(0) },
      );
    }
    for (let i = 0; i < 5; i++) {
      await addRow(
        { label: `tt${i}`, owner: 'mate', scope: 'team', team: 't1', sector: i < 2 ? 'decisions' : 'incidents', active: true },
        { updated_at: minute(11), created_at: minute(1), priority_score: 0.7, last_accessed: minute(0) },
      );
    }
    // Never visible to `me`.
    for (let i = 0; i < 3; i++) {
      await addRow(
        { label: `matePersonal${i}`, owner: 'mate', scope: 'personal', team: null, sector: 'decisions', active: true },
        { updated_at: minute(10) },
      );
      await addRow(
        { label: `otherTeam${i}`, owner: 'outsider', scope: 'team', team: 't2', sector: 'decisions', active: true },
        { updated_at: minute(10) },
      );
    }
    // Archived and invalidated rows: excluded by both the list and the count.
    const gone = minute(30);
    await addRow({ label: 'archivedOwn', owner: 'me', scope: 'personal', team: null, sector: 'decisions', active: false }, { archived_at: gone, updated_at: minute(10) });
    await addRow({ label: 'archivedTeam', owner: 'mate', scope: 'team', team: 't1', sector: 'decisions', active: false }, { archived_at: gone, updated_at: minute(10) });
    await addRow({ label: 'invalidOwn', owner: 'me', scope: 'personal', team: null, sector: 'decisions', active: false }, { invalidated_at: gone, updated_at: minute(10) });
    await addRow({ label: 'invalidTeam', owner: 'mate', scope: 'team', team: 't1', sector: 'decisions', active: false }, { invalidated_at: gone, updated_at: minute(10) });
    // Another tenant (a t1 team row of the teammate, retagged): never visible.
    await addRow({ label: 'foreign', owner: 'mate', scope: 'team', team: 't1', sector: 'decisions', active: false }, { updated_at: minute(10) });
    await ctx.prisma.$executeRaw`UPDATE memories SET tenant_id = ${randomUUID()} WHERE id = ${ids.foreign}`;
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  describe('stable paging (AC-02)', () => {
    const sortKey = (row: any, sort: Sort): number[] =>
      sort === 'updatedAt'
        ? [row.updated_at.getTime()]
        : sort === 'createdAt'
          ? [row.created_at.getTime()]
          : [Number(row.priority_score), row.last_accessed.getTime()];

    function expectOrdered(rows: any[], sort: Sort, order: Order) {
      for (let i = 1; i < rows.length; i++) {
        const a = sortKey(rows[i - 1], sort);
        const b = sortKey(rows[i], sort);
        for (let k = 0; k < a.length; k++) {
          if (a[k] === b[k]) continue;
          expect(order === 'asc' ? a[k] < b[k] : a[k] > b[k]).toBe(true);
          break;
        }
      }
    }

    /** Inside every run of equal sort-key values the ids ascend (hex uuid strings compare like uuid bytes). */
    function expectTiesById(rows: any[], sort: Sort) {
      for (let i = 1; i < rows.length; i++) {
        const same = sortKey(rows[i - 1], sort).every((v, k) => v === sortKey(rows[i], sort)[k]);
        if (same) expect(rows[i - 1].id < rows[i].id).toBe(true);
      }
    }

    const paths: Array<{ name: string; base: () => MemoryListOptions; expected: () => string[] }> = [
      {
        name: 'Prisma path (owner-only)',
        base: () => ownerOptions(),
        expected: () => metas.filter(ownerOnly).map((m) => m.label),
      },
      {
        name: 'raw path (include_team)',
        base: () => teamOptions(),
        expected: () => metas.filter(inUnion).map((m) => m.label),
      },
      {
        name: 'raw path (scope filter)',
        base: () => ownerOptions({ scope: 'personal' }),
        expected: () => metas.filter((m) => ownerOnly(m) && m.scope === 'personal').map((m) => m.label),
      },
      {
        name: 'raw path (sectors filter)',
        base: () => teamOptions({ sectors: ['decisions', 'plans'] }),
        expected: () => metas.filter((m) => inUnion(m) && ['decisions', 'plans'].includes(m.sector)).map((m) => m.label),
      },
    ];

    for (const path of paths) {
      for (const sort of SORTS) {
        for (const order of ORDERS) {
          it(`${path.name}: ${sort} ${order}: consecutive pages share no row, lose none, and sum to the total`, async () => {
            const base = { ...path.base(), sort, order };
            const full = await repo.list(seed.users.me, { ...base, limit: 100, offset: 0 });
            const pages = await walk((o) => repo.list(seed.users.me, o), base);
            const paged = pages.flat();
            const expected = path.expected();

            expect(expected.length).toBeGreaterThan(PAGE); // several pages, or the test proves nothing
            expect(pages.length).toBeGreaterThan(1);
            // no row twice, none lost: the pages equal the single big page, in the same order
            expect(new Set(paged.map((r) => r.id)).size).toBe(paged.length);
            expect(labels(paged)).toEqual(labels(full));
            expect(labels(paged).sort()).toEqual([...expected].sort());
            expectOrdered(full, sort, order);
            expectTiesById(full, sort);
            // the sum of pages equals the total of the same filters
            expect(paged.length).toBe(await repo.countList(seed.users.me, base));
          });
        }
      }
    }

    it('the id tie-break is identical on the Prisma path and the raw path for the same rows', async () => {
      for (const sort of SORTS) {
        for (const order of ORDERS) {
          const prismaRows = await repo.list(seed.users.me, ownerOptions({ sort, order }));
          const rawRows = await repo.list(seed.users.me, ownerOptions({ sort, order, sectors: ALL_SECTORS }));
          expect(labels(rawRows)).toEqual(labels(prismaRows));
        }
      }
    });

    it('rows tied on the sort key come out by id ascending', async () => {
      // mt0..mt3 share updated_at / created_at / priority / last_accessed exactly.
      const rows = await repo.list(
        seed.users.me,
        teamOptions({ sort: 'updatedAt', order: 'desc', scope: 'team', sectors: ['plans', 'patterns'] }),
      );
      const tied = rows.filter((r) => labelOf(r.id).startsWith('mt'));
      expect(tied.length).toBe(4);
      const tiedIds = tied.map((r) => r.id);
      expect(tiedIds).toEqual([...tiedIds].sort());
    });
  });

  describe('X-Total-Count source (AC-06, AC-11)', () => {
    it('Prisma-path list and raw-path count agree with archived and invalidated rows present (owner-only)', async () => {
      const options = ownerOptions({ sort: 'updatedAt', order: 'desc' });
      const rows = await repo.list(seed.users.me, options); // Prisma path
      const total = await repo.countList(seed.users.me, options); // raw path

      expect(rows.length).toBe(metas.filter(ownerOnly).length);
      expect(total).toBe(rows.length);
      // the excluded rows exist: a count that forgot the filters would be larger
      const [raw] = await ctx.prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT COUNT(*) AS n FROM memories WHERE tenant_id = ${seed.tenantId} AND user_id = ${seed.users.me}`;
      expect(Number(raw.n)).toBeGreaterThan(total);
      expect(labels(rows)).not.toContain('archivedOwn');
      expect(labels(rows)).not.toContain('invalidOwn');
    });

    it('the raw-path list and count agree with include_team and exclude archived, invalidated, foreign and invisible rows', async () => {
      const options = teamOptions();
      const rows = await repo.list(seed.users.me, options);
      const total = await repo.countList(seed.users.me, options);

      expect(total).toBe(rows.length);
      expect(total).toBe(metas.filter(inUnion).length);
      for (const hidden of ['archivedOwn', 'archivedTeam', 'invalidOwn', 'invalidTeam', 'foreign', 'matePersonal0', 'otherTeam0']) {
        expect(labels(rows)).not.toContain(hidden);
      }
    });

    it('the total ignores limit and offset, with and without include_team', async () => {
      for (const [base, expected] of [
        [ownerOptions(), metas.filter(ownerOnly).length],
        [teamOptions(), metas.filter(inUnion).length],
        [teamOptions({ scope: 'team', sectors: ['decisions'] }), metas.filter((m) => inUnion(m) && m.scope === 'team' && m.sector === 'decisions').length],
      ] as Array<[MemoryListOptions, number]>) {
        expect(await repo.countList(seed.users.me, base)).toBe(expected);
        expect(await repo.countList(seed.users.me, { ...base, limit: 2, offset: 4 })).toBe(expected);
        const page = await repo.list(seed.users.me, { ...base, limit: 2, offset: 4 });
        expect(page.length).toBe(Math.min(2, Math.max(0, expected - 4)));
      }
    });

    it('an offset past the end returns [] while the total stays correct', async () => {
      for (const base of [ownerOptions(), teamOptions()]) {
        const total = await repo.countList(seed.users.me, base);
        const past = { ...base, limit: PAGE, offset: total + 50 };
        expect(await repo.list(seed.users.me, past)).toEqual([]);
        expect(await repo.countList(seed.users.me, past)).toBe(total);
      }
    });
  });

  describe('scope and sectors inside the visible union (AC-04, AC-05 support)', () => {
    const listLabels = async (extra: Partial<MemoryListOptions>) =>
      labels(await repo.list(seed.users.me, teamOptions(extra))).sort();
    const expectedLabels = (pred: (m: Meta) => boolean) =>
      metas.filter((m) => inUnion(m) && pred(m)).map((m) => m.label).sort();

    it('scope=personal returns only the caller\'s personal rows; scope=team only visible team rows', async () => {
      const personal = await listLabels({ scope: 'personal' });
      expect(personal).toEqual(expectedLabels((m) => m.scope === 'personal'));
      expect(personal.some((l) => l.startsWith('matePersonal'))).toBe(false);

      const team = await listLabels({ scope: 'team' });
      expect(team).toEqual(expectedLabels((m) => m.scope === 'team'));
      expect(team.some((l) => l.startsWith('otherTeam'))).toBe(false);
      expect(team.some((l) => l.startsWith('matePersonal'))).toBe(false);
    });

    it('a single sector, several sectors, and sector AND sectors', async () => {
      expect(await listLabels({ sectors: ['plans'] })).toEqual(expectedLabels((m) => m.sector === 'plans'));
      expect(await listLabels({ sectors: ['plans', 'incidents'] })).toEqual(
        expectedLabels((m) => ['plans', 'incidents'].includes(m.sector)),
      );
      // sector narrows sectors (AND): decisions AND (decisions|plans) = decisions
      expect(await listLabels({ sector: 'decisions', sectors: ['decisions', 'plans'] })).toEqual(
        expectedLabels((m) => m.sector === 'decisions'),
      );
      // disjoint: empty
      expect(await listLabels({ sector: 'incidents', sectors: ['plans'] })).toEqual([]);
    });

    it('scope combined with sectors, and the matching count', async () => {
      const options = teamOptions({ scope: 'team', sectors: ['decisions', 'patterns'] });
      const rows = await listLabels({ scope: 'team', sectors: ['decisions', 'patterns'] });
      expect(rows).toEqual(expectedLabels((m) => m.scope === 'team' && ['decisions', 'patterns'].includes(m.sector)));
      expect(rows).not.toContain('archivedTeam');
      expect(rows).not.toContain('invalidTeam');
      expect(await repo.countList(seed.users.me, options)).toBe(rows.length);
    });

    it('a decoy sector never leaks rows of another team, a teammate\'s personal rows or other tenants', async () => {
      const decisions = await listLabels({ sectors: ['decisions'] });
      for (const l of decisions) {
        expect(l).not.toMatch(/^(matePersonal|otherTeam|archived|invalid|foreign)/);
      }
    });
  });

  describe('tags (AC-10)', () => {
    let tagCtx: MemoryDbContext;
    let tagSeed: MemorySeed;
    let tagRepo: MemoriesRepository;
    let capCtx: MemoryDbContext;
    let capSeed: MemorySeed;
    let capRepo: MemoriesRepository;

    beforeAll(async () => {
      tagCtx = await createMemoryDbContext();
      tagSeed = await seedMemoryTenant(tagCtx, {
        users: ['me', 'mate', 'outsider'],
        teams: ['t1', 't2'],
        memberships: [
          { user: 'me', team: 't1', role: TeamRole.member },
          { user: 'mate', team: 't1', role: TeamRole.member },
          { user: 'outsider', team: 't2', role: TeamRole.member },
        ],
      });
      tagRepo = new MemoriesRepository(tagCtx.prisma as unknown as PrismaService);
      const { me, mate, outsider } = tagSeed.users;
      const { t1, t2 } = tagSeed.teams;
      const gone = new Date('2026-03-02T00:00:00Z');
      const put = (user_id: string, tags: string[], extra: Partial<Parameters<typeof insertMemoryRow>[1]> = {}) =>
        insertMemoryRow(tagCtx, { user_id, content: 'c', tags, ...extra });

      // Visible: alpha x3, beta x2, gamma x2 (ties break by name), zeta x1.
      await put(me, ['alpha', 'beta']);
      await put(me, ['alpha', 'gamma'], { scope: 'team', team_id: t1 });
      await put(mate, ['alpha', 'zeta', 'gamma', 'beta'], { scope: 'team', team_id: t1 });
      // Never counted: each carries a tag repeated enough to outrank the visible ones if it leaked.
      for (let i = 0; i < 4; i++) {
        await put(mate, ['hidden-personal'], {});
        await put(outsider, ['hidden-other-team'], { scope: 'team', team_id: t2 });
        await put(me, ['hidden-archived'], { archived_at: gone });
        await put(mate, ['hidden-invalidated'], { scope: 'team', team_id: t1, invalidated_at: gone });
      }
      for (let i = 0; i < 4; i++) {
        const id = await put(mate, ['hidden-foreign'], { scope: 'team', team_id: t1 });
        await tagCtx.prisma.$executeRaw`UPDATE memories SET tenant_id = ${randomUUID()} WHERE id = ${id}`;
      }

      capCtx = await createMemoryDbContext();
      capSeed = await seedMemoryTenant(capCtx, { users: ['me'], teams: [], memberships: [] });
      capRepo = new MemoriesRepository(capCtx.prisma as unknown as PrismaService);
      const many = Array.from({ length: TAG_NAMES_LIMIT + 20 }, (_, i) => `t${String(i).padStart(3, '0')}`);
      await insertMemoryRow(capCtx, { user_id: capSeed.users.me, content: 'c', tags: many });
    });

    afterAll(async () => {
      await Promise.allSettled([tagCtx?.cleanup(), capCtx?.cleanup()]);
    });

    it('counts only the caller\'s visible active memories, ordered by frequency then name', async () => {
      const tags = await tagRepo.listTagNames(tagSeed.users.me, [tagSeed.teams.t1], tagSeed.tenantId);
      expect(tags).toEqual(['alpha', 'beta', 'gamma', 'zeta']);
      expect(tags.some((t) => t.startsWith('hidden'))).toBe(false);
    });

    it('a member of another team sees none of this team\'s tags', async () => {
      const tags = await tagRepo.listTagNames(tagSeed.users.outsider, [tagSeed.teams.t2], tagSeed.tenantId);
      expect(tags).toEqual(['hidden-other-team']);
    });

    it('a user in no team sees only their own personal tags', async () => {
      const tags = await tagRepo.listTagNames(tagSeed.users.me, [], tagSeed.tenantId);
      // no team ids: team rows are invisible, so gamma (only on team rows) is absent
      expect(tags).toEqual(['alpha', 'beta']);
      expect(tags).not.toContain('gamma');
    });

    it('is capped at TAG_NAMES_LIMIT (100)', async () => {
      const tags = await capRepo.listTagNames(capSeed.users.me, [], capSeed.tenantId);
      expect(tags).toHaveLength(TAG_NAMES_LIMIT);
      expect(tags[0]).toBe('t000');
      expect(tags[TAG_NAMES_LIMIT - 1]).toBe(`t${String(TAG_NAMES_LIMIT - 1).padStart(3, '0')}`);
    });
  });
});
