import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { Prisma, SkillCategory, SkillRevisionStatus, SkillScope } from '@prisma/client';
import { SkillsRepository, type SkillListOptions } from '../../../../../modules/skills/infrastructure/skills.repository.js';
import {
  calculateSkillDigest,
  SkillLifecycleRepository,
} from '../../../../../modules/skills/infrastructure/skill-lifecycle.repository.js';
import { CreateSkillDto, ForkSkillDto, InternalSkillScope, SkillCategoryEnum } from '../../../../../modules/skills/dto/create-skill.dto.js';
import { SkillLifecycleState } from '../../../../../modules/skills/dto/lifecycle.dto.js';

const TEST_USER_ID = 'test-user-id';
const TEST_TENANT_ID = 'test-tenant-id';
const TEST_TEAM_ID = 'test-team-id';
const TEST_SKILL_ID = 'skill-1';

type FixtureSkill = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
}

function matchesFixtureValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'object' && expected !== null) {
    const expectedRecord = asRecord(expected);
    if (!expectedRecord) return false;
    if ('contains' in expectedRecord) {
      return typeof actual === 'string' && actual.toLowerCase().includes(String(expectedRecord.contains).toLowerCase());
    }
    if ('has' in expectedRecord) {
      return Array.isArray(actual) && actual.includes(expectedRecord.has);
    }
    if ('not' in expectedRecord && expectedRecord.not === null) return actual !== null && actual !== undefined;
    if ('in' in expectedRecord && Array.isArray(expectedRecord.in)) return expectedRecord.in.includes(actual);
    return matchesFixtureWhere(asRecord(actual) ?? {}, expectedRecord);
  }
  return actual === expected;
}

function matchesFixtureWhere(row: FixtureSkill, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'OR' && Array.isArray(expected) && !expected.some((item) => matchesFixtureWhere(row, asRecord(item) ?? {}))) return false;
    if (key === 'AND' && Array.isArray(expected) && !expected.every((item) => matchesFixtureWhere(row, asRecord(item) ?? {}))) return false;
    if (key === 'approved_revision' && asRecord(expected)?.is) {
      const revisionWhere = asRecord(asRecord(expected)?.is) ?? {};
      if (!matchesFixtureWhere(asRecord(row.approved_revision) ?? {}, revisionWhere)) return false;
      continue;
    }
    if (key === 'revisions' && asRecord(expected)?.some) {
      const revisionWhere = asRecord(asRecord(expected)?.some) ?? {};
      const revisions = Array.isArray(row.revisions) ? row.revisions : [];
      if (!revisions.some((revision) => matchesFixtureWhere(asRecord(revision) ?? {}, revisionWhere))) return false;
      continue;
    }
    if (key === 'name' || key === 'description') {
      if (!matchesFixtureValue(row[key], expected)) return false;
      continue;
    }
    if (key === 'approved_revision_id' && asRecord(expected)?.not === null) {
      if (!row.approved_revision_id) return false;
      continue;
    }
    if (key === 'id' && asRecord(expected)?.in) {
      if (!matchesFixtureValue(row.id, expected)) return false;
      continue;
    }
    if (key in row && !matchesFixtureValue(row[key], expected)) return false;
  }
  return true;
}

type ForkTransactionDouble = {
  skillRevisionArtifact?: { create: jest.Mock };
  skill: {
    findFirst: jest.Mock;
    create: jest.Mock;
    update?: jest.Mock;
  };
  skillRevision: {
    create: jest.Mock;
  };
};

const withArtifact = (tx: ForkTransactionDouble): ForkTransactionDouble & { skillRevisionArtifact: { create: jest.Mock }; $queryRaw: jest.Mock } => ({
  ...tx,
  $queryRaw: jest.fn().mockResolvedValue([]),
  skillRevisionArtifact: tx.skillRevisionArtifact ?? { create: jest.fn().mockResolvedValue({}) },
});

const createForkDto = (overrides: Partial<ForkSkillDto> = {}): ForkSkillDto => Object.assign(
  new ForkSkillDto(),
  { scope: InternalSkillScope.PERSONAL, source_release_id: 'source-release', ...overrides },
);

const createMockSkill = (overrides: Record<string, unknown> = {}) => ({
  id: TEST_SKILL_ID,
  scope: 'personal',
  tenant_id: null,
  team_id: null,
  author_id: TEST_USER_ID,
  name: 'My Skill',
  slug: 'my-skill',
  description: 'A test skill',
  version: 1,
  category: 'general',
  source_type: 'custom',
  source_repo: null,
  source_path: null,
  source_commit: null,
  source_url: null,
  imported_at: null,
  forked_from_id: null,
  install_count: 0,
  fork_count: 0,
  rating: null,
  rating_count: 0,
  supported_agents: [],
  is_active: true,
  created_at: new Date('2026-01-10T10:00:00Z'),
  updated_at: new Date('2026-01-10T10:00:00Z'),
  author: { id: TEST_USER_ID, name: 'Test User' },
  ...overrides,
});

describe('SkillsRepository', () => {
  let repository: SkillsRepository;
  let mockPrisma: {
    skill: {
      findMany: jest.Mock;
      count: jest.Mock;
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    skillRating: {
      upsert: jest.Mock;
      aggregate: jest.Mock;
      findUnique: jest.Mock;
    };
    $transaction: jest.Mock;
    $queryRaw: jest.Mock;
  };

  beforeEach(async () => {
    mockPrisma = {
      skill: {
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      skillRating: {
        upsert: jest.fn(),
        aggregate: jest.fn(),
        findUnique: jest.fn(),
      },
      $transaction: jest.fn((callback: (client: unknown) => unknown) => callback(mockPrisma)),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SkillsRepository,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    repository = module.get<SkillsRepository>(SkillsRepository);
  });


  // ─── list() ───────────────────────────────────────────────────────────

  describe('list()', () => {
    it('should build OR clause for visibility scoping and apply pagination', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);
      mockPrisma.skill.count.mockResolvedValue(0);

      const result = await repository.list(TEST_USER_ID, TEST_TENANT_ID, TEST_TEAM_ID, {
        limit: 10,
        offset: 5,
      });

      expect(result).toEqual({ data: [], total: 0, limit: 10, offset: 5 });
      expect(mockPrisma.skill.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            is_active: true,
            approved_revision_id: { not: null },
            OR: [
              { scope: 'personal', author_id: TEST_USER_ID },
              { scope: 'team', team_id: TEST_TEAM_ID, tenant_id: TEST_TENANT_ID },
              { scope: 'organization', tenant_id: TEST_TENANT_ID },
            ],
          }),
          take: 10,
          skip: 5,
          orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
        }),
      );
      expect(mockPrisma.skill.count).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ is_active: true }),
      }));
    });

    it('requires an approved current revision for official library reads', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID, 'team-2'], {
        limit: 10,
        offset: 0,
      });

      expect(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where).toEqual(
        expect.objectContaining({
          approved_revision_id: { not: null },
          approved_revision: { is: { status: 'approved' } },
        }),
      );
    });

    it('does not include marketplace rows in the default library listing', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, TEST_TEAM_ID, {
        limit: 10,
        offset: 0,
      });

      const call = mockPrisma.skill.findMany.mock.calls.at(-1)?.[0];
      expect(call.where.OR).not.toEqual(expect.arrayContaining([{ scope: 'marketplace' }]));
    });

    it('rejects an explicit marketplace scope before any persistence query', async () => {
      await expect(repository.list(TEST_USER_ID, TEST_TENANT_ID, TEST_TEAM_ID, {
        limit: 10,
        offset: 0,
        scope: SkillScope.marketplace,
      })).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'MARKETPLACE_RETIRED' }),
      });
      expect(mockPrisma.skill.findMany).not.toHaveBeenCalled();
    });



    it('should apply category, owner, lifecycle, and runtime filters together', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID, 'team-2'], {
        limit: 20,
        offset: 0,
        scope: SkillScope.team,
        category: SkillCategory.backend,
        ownerId: 'team-2',
        lifecycle: SkillRevisionStatus.approved,
        runtime: 'claude',
      });

      const where = mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where;
      expect(where).toEqual(expect.objectContaining({
        category: 'backend',
        approved_revision_id: { not: null },
        approved_revision: { is: { status: 'approved', supported_agents: { has: 'claude' } } },
        OR: [{ scope: 'team', tenant_id: TEST_TENANT_ID, team_id: 'team-2' }],
      }));
    });

    it('should make an unauthorized team owner filter return no shared rows', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], {
        limit: 20,
        offset: 0,
        scope: SkillScope.team,
        ownerId: 'other-team',
      });

      const where = mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where;
      expect(where.OR).toEqual([]);
    });

    it.each([
      ['personal owner', TEST_USER_ID, [{ scope: 'personal', author_id: TEST_USER_ID }]],
      ['team owner', TEST_TEAM_ID, [{ scope: 'team', tenant_id: TEST_TENANT_ID, team_id: TEST_TEAM_ID }]],
      ['organization owner', TEST_TENANT_ID, [{ scope: 'organization', tenant_id: TEST_TENANT_ID }]],
    ])('maps %s to its container without crossing scope boundaries', async (_label, ownerId, expected) => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], {
        limit: 20,
        offset: 0,
        ownerId,
      });

      expect(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where.OR).toEqual(expected);
    });

    it('should not map an owner from another tenant to the organization scope', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], {
        limit: 20,
        offset: 0,
        ownerId: 'other-tenant',
      });

      expect(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where.OR).toEqual([]);
    });

    it.each(['draft', 'in_review', 'rejected'])('excludes non-published %s from official reads', async (lifecycle) => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], {
        limit: 20,
        offset: 0,
        lifecycle: lifecycle as SkillRevisionStatus,
      });

      const where = mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where;
      expect(where).toEqual(expect.objectContaining({
        approved_revision_id: { not: null },
        approved_revision: { is: { status: 'approved' } },
        id: { in: [] },
      }));
    });



    it('preserves page order and total when hydration returns rows out of order', async () => {
      const newest = createMockSkill({
        id: 'newest-workspace',
        name: 'Old approved name',
        category: SkillCategory.backend,
        revisions: [{
          id: 'newest-revision',
          name: 'Latest-only query',
          category: SkillCategory.frontend,
          updated_at: new Date('2026-09-17T12:00:00.000Z'),
        }],
      });
      const older = createMockSkill({
        id: 'older-workspace',
        name: 'Another old approved name',
        category: SkillCategory.backend,
        revisions: [{
          id: 'older-revision',
          name: 'Latest-only query two',
          category: SkillCategory.frontend,
          updated_at: new Date('2026-09-16T12:00:00.000Z'),
        }],
      });
      mockPrisma.$queryRaw
        .mockResolvedValueOnce([
          { id: 'newest-workspace' },
          { id: 'older-workspace' },
        ])
        .mockResolvedValueOnce([{ total: 4n }]);
      // Prisma hydration does not promise IN-list order; repository restores the
      // bounded SQL page order selected by latest revision updated_at.
      mockPrisma.skill.findMany.mockResolvedValue([older, newest]);

      const page = await repository.list(
        TEST_USER_ID,
        TEST_TENANT_ID,
        [TEST_TEAM_ID],
        {
          limit: 2,
          offset: 1,
          officialOnly: false,
          category: SkillCategory.frontend,
          query: 'latest-only',
        },
      );

      expect(page).toEqual({
        data: [newest, older],
        total: 4,
        limit: 2,
        offset: 1,
      });
    });

    it('keeps authorization as the outer visibility set before query filtering', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, ['authorized-team'], {
        limit: 20,
        offset: 0,
        query: 'deploy',
      });

      const where = mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where;
      expect(where.OR).toEqual([
        { scope: 'personal', author_id: TEST_USER_ID },
        { scope: 'team', team_id: 'authorized-team', tenant_id: TEST_TENANT_ID },
        { scope: 'organization', tenant_id: TEST_TENANT_ID },
      ]);
      expect(where.AND).toEqual([{
        OR: [
          { name: { contains: 'deploy', mode: 'insensitive' } },
          { description: { contains: 'deploy', mode: 'insensitive' } },
        ],
      }]);
    });

    it('applies the server authorization and official filters to a mixed canonical fixture', async () => {
      // Canonical cross-surface contract fixture is shared literally by API,
      // MCP and App tests; this seam owns the only mixed-to-official step.
      const fixture = JSON.parse(readFileSync(join(__dirname, '../../../../fixtures/tema-2210-canonical-skill-page.json'), 'utf8')) as {
        filters: { query: string; scope: string; category: string; ownerId: string; lifecycle: string; runtime: string; limit: number; offset: number; orderBy: string };
        mixed: FixtureSkill[];
        orderBy: Array<Record<string, string>>;
        officialPage: { data: FixtureSkill[]; total: number; limit: number; offset: number };
      };
      const { filters, mixed, officialPage } = fixture;
      mockPrisma.skill.findMany.mockImplementation(({ where, skip, take }: { where: Record<string, unknown>; skip: number; take: number }) =>
        Promise.resolve(mixed.filter((row) => matchesFixtureWhere(row, where)).slice(skip, skip + take)),
      );
      mockPrisma.skill.count.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(mixed.filter((row) => matchesFixtureWhere(row, where)).length),
      );

      const page = await repository.list('user-1', 'tenant-1', ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'], {
        query: filters.query,
        scope: filters.scope as SkillScope,
        category: filters.category as SkillCategory,
        ownerId: filters.ownerId,
        lifecycle: filters.lifecycle as SkillRevisionStatus,
        runtime: filters.runtime,
        limit: filters.limit,
        offset: filters.offset,
        orderBy: 'updated_at',
      });

      expect(page).toEqual(officialPage);
      expect(page.data.map((row) => row.id)).not.toEqual(expect.arrayContaining([
        'unauthorized-homonym', 'draft-deploy', 'in-review-deploy', 'rejected-deploy', 'archived-deploy', 'revoked-deploy',
      ]));
      expect(page.total).toBe(officialPage.total);
      expect(page.limit).toBe(officialPage.limit);
      expect(page.offset).toBe(officialPage.offset);
      expect(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].orderBy).toEqual(fixture.orderBy);
    });

    it('keeps two page offsets coherent without repeating server rows', async () => {
      const first = createMockSkill({ id: 'page-1' });
      const second = createMockSkill({ id: 'page-2' });
      mockPrisma.skill.findMany
        .mockResolvedValueOnce([first])
        .mockResolvedValueOnce([second]);
      mockPrisma.skill.count.mockResolvedValue(2);

      const page0 = await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], { limit: 1, offset: 0 });
      const page1 = await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], { limit: 1, offset: 1 });

      expect(page0).toMatchObject({ data: [first], total: 2, limit: 1, offset: 0 });
      expect(page1).toMatchObject({ data: [second], total: 2, limit: 1, offset: 1 });
      expect(new Set([...page0.data, ...page1.data].map((row) => row.id)).size).toBe(2);
    });

    it('excludes an unauthorized homonymous team row from the server list page', async () => {
      const authorized = createMockSkill({ id: 'authorized-deploy', scope: SkillScope.team, team_id: 'authorized-team', tenant_id: TEST_TENANT_ID, name: 'Deploy' });
      const unauthorized = createMockSkill({ id: 'unauthorized-deploy', scope: SkillScope.team, team_id: 'other-team', tenant_id: TEST_TENANT_ID, name: 'Deploy' });
      mockPrisma.skill.findMany.mockResolvedValue([authorized]);
      mockPrisma.skill.count.mockResolvedValue(1);

      const result = await repository.list(TEST_USER_ID, TEST_TENANT_ID, ['authorized-team'], {
        query: 'deploy', limit: 20, offset: 0,
      });

      expect(result.data).toEqual([authorized]);
      expect(result.data).not.toContain(unauthorized);
      expect(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where.OR).toEqual([
        { scope: 'personal', author_id: TEST_USER_ID },
        { scope: 'team', team_id: 'authorized-team', tenant_id: TEST_TENANT_ID },
        { scope: 'organization', tenant_id: TEST_TENANT_ID },
      ]);
    });

    it('returns a compatible page from the authorized filtered set before pagination', async () => {
      const row = { id: 'authorized-row', scope: 'team', team_id: TEST_TEAM_ID };
      mockPrisma.skill.findMany.mockResolvedValue([row]);
      mockPrisma.skill.count.mockResolvedValue(3);

      const result = await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], {
        scope: SkillScope.team,
        category: SkillCategory.backend,
        ownerId: TEST_TEAM_ID,
        lifecycle: SkillRevisionStatus.approved,
        runtime: 'codex',
        query: 'deploy',
        limit: 1,
        offset: 2,
        orderBy: 'updated_at',
      });

      expect(result).toEqual({ data: [row], total: 3, limit: 1, offset: 2 });
      expect(mockPrisma.skill.count.mock.calls.at(-1)?.[0].where)
        .toBe(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where);
      expect(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].orderBy)
        .toEqual([{ updated_at: 'desc' }, { id: 'asc' }]);
    });

    it('uses only supported_agents for runtime compatibility, never planner/refinement fields', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID], {
        limit: 20,
        offset: 0,
        runtime: 'claude',
      });

      const compatibility = mockPrisma.skill.findMany.mock.calls.at(-1)?.[0]
        .where.approved_revision.is;
      expect(compatibility).toEqual({ status: 'approved', supported_agents: { has: 'claude' } });
      expect(compatibility).not.toHaveProperty('planner');
      expect(compatibility).not.toHaveProperty('refinement');
    });

    it('should apply search query filter with AND/OR on name and description', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);
      mockPrisma.skill.count.mockResolvedValue(0);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, TEST_TEAM_ID, {
        limit: 20,
        offset: 0,
        query: 'deploy',
      });

      expect(mockPrisma.skill.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: [
              {
                OR: [
                  { name: { contains: 'deploy', mode: 'insensitive' } },
                  { description: { contains: 'deploy', mode: 'insensitive' } },
                ],
              },
            ],
          }),
        }),
      );
    });

    it('does not use public popularity fields for internal ordering', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);
      mockPrisma.skill.count.mockResolvedValue(0);

      await repository.list(TEST_USER_ID, TEST_TENANT_ID, TEST_TEAM_ID, {
        limit: 20,
        offset: 0,
        orderBy: 'rating',
      });

      expect(mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].orderBy).toEqual([
        { updated_at: 'desc' },
        { id: 'asc' },
      ]);
    });
  });

  // ─── list() team_id filter (ALY-155 BR-05..BR-07, AC-12) ───────────────

  describe('list() team_id filter', () => {
    const TEAM_A = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const TEAM_B = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
    const FOREIGN_TEAM = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
    const AUTHORIZED = [TEAM_A, TEAM_B];
    // Captured from the workspace queries at base 722d5c7 (before team_id).
    const WORKSPACE_PAGE_SQL_AT_BASE = [
      '',
      '        SELECT s.id',
      '        ',
      '      FROM skills s',
      '      LEFT JOIN LATERAL (',
      '        SELECT',
      '          revision.skill_id,',
      '          revision.name,',
      '          revision.description,',
      '          revision.category,',
      '          revision.status,',
      '          revision.supported_agents,',
      '          revision.updated_at',
      '        FROM skill_revisions revision',
      '        WHERE revision.skill_id = s.id',
      '        ORDER BY revision.revision_number DESC',
      '        LIMIT 1',
      '      ) latest ON TRUE',
      '      WHERE s.is_active = true AND ((s.scope::text = \'personal\' AND s.author_id = $1) OR (',
      '            s.scope::text = \'team\'',
      '            AND s.tenant_id = $2',
      '            AND s.team_id IN ($3,$4)',
      '          ) OR (s.scope::text = \'organization\' AND s.tenant_id = $5))',
      '    ',
      '        ORDER BY COALESCE(latest.updated_at, s.updated_at) DESC, s.id ASC',
      '        LIMIT $6',
      '        OFFSET $7',
      '      ',
    ].join('\n');
    const WORKSPACE_COUNT_SQL_AT_BASE = [
      '',
      '        SELECT COUNT(*) AS total',
      '        ',
      '      FROM skills s',
      '      LEFT JOIN LATERAL (',
      '        SELECT',
      '          revision.skill_id,',
      '          revision.name,',
      '          revision.description,',
      '          revision.category,',
      '          revision.status,',
      '          revision.supported_agents,',
      '          revision.updated_at',
      '        FROM skill_revisions revision',
      '        WHERE revision.skill_id = s.id',
      '        ORDER BY revision.revision_number DESC',
      '        LIMIT 1',
      '      ) latest ON TRUE',
      '      WHERE s.is_active = true AND ((s.scope::text = \'personal\' AND s.author_id = $1) OR (',
      '            s.scope::text = \'team\'',
      '            AND s.tenant_id = $2',
      '            AND s.team_id IN ($3,$4)',
      '          ) OR (s.scope::text = \'organization\' AND s.tenant_id = $5))',
      '    ',
      '      ',
    ].join('\n');

    const personalVisibility = { scope: 'personal', author_id: TEST_USER_ID };
    const teamVisibility = (teamId: string) => ({ scope: 'team', team_id: teamId, tenant_id: TEST_TENANT_ID });
    const organizationVisibility = { scope: 'organization', tenant_id: TEST_TENANT_ID };

    const officialRow = (id: string, overrides: Record<string, unknown>): FixtureSkill => ({
      id,
      is_active: true,
      tenant_id: TEST_TENANT_ID,
      team_id: null,
      author_id: 'someone-else',
      approved_revision_id: `${id}-revision`,
      approved_revision: { status: 'approved' },
      ...overrides,
    });
    const libraryRows: FixtureSkill[] = [
      officialRow('personal', { scope: 'personal', author_id: TEST_USER_ID }),
      officialRow('team-a', { scope: 'team', team_id: TEAM_A }),
      officialRow('team-b', { scope: 'team', team_id: TEAM_B }),
      officialRow('organization', { scope: 'organization' }),
    ];

    const officialWhere = () => mockPrisma.skill.findMany.mock.calls.at(-1)?.[0].where;
    const workspaceQueries = () => mockPrisma.$queryRaw.mock.calls.map(([query]) => query as Prisma.Sql);
    const listOfficial = async (options: Partial<SkillListOptions>) => {
      const page = await repository.list(TEST_USER_ID, TEST_TENANT_ID, AUTHORIZED, {
        limit: 20,
        offset: 0,
        ...options,
      });
      return { ids: page.data.map((row) => String(row.id)).sort(), total: page.total };
    };

    beforeEach(() => {
      mockPrisma.skill.findMany.mockImplementation(({ where, skip, take }: { where: Record<string, unknown>; skip: number; take: number }) =>
        Promise.resolve(libraryRows.filter((row) => matchesFixtureWhere(row, where)).slice(skip, skip + take)),
      );
      mockPrisma.skill.count.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(libraryRows.filter((row) => matchesFixtureWhere(row, where)).length),
      );
    });

    describe('official listing', () => {
      it('keeps the exact current where without team_id (AC-12)', async () => {
        await expect(listOfficial({})).resolves.toEqual({
          ids: ['organization', 'personal', 'team-a', 'team-b'],
          total: 4,
        });

        expect(officialWhere()).toStrictEqual({
          is_active: true,
          OR: [personalVisibility, teamVisibility(TEAM_A), teamVisibility(TEAM_B), organizationVisibility],
          approved_revision_id: { not: null },
          approved_revision: { is: { status: 'approved' } },
        });
      });

      it('narrows only the team branch to the requested team (BR-05)', async () => {
        await expect(listOfficial({ teamId: TEAM_A })).resolves.toEqual({
          ids: ['organization', 'personal', 'team-a'],
          total: 3,
        });

        expect(officialWhere().OR).toStrictEqual([
          personalVisibility,
          teamVisibility(TEAM_A),
          organizationVisibility,
        ]);
        expect(mockPrisma.skill.count.mock.calls.at(-1)?.[0].where).toBe(officialWhere());
      });

      it('matches a stored mixed-case team id against the lowercased team_id', async () => {
        const storedId = TEAM_A.toUpperCase();

        await repository.list(TEST_USER_ID, TEST_TENANT_ID, [storedId, TEAM_B], {
          limit: 20,
          offset: 0,
          teamId: TEAM_A,
        });

        expect(officialWhere().OR).toStrictEqual([
          personalVisibility,
          teamVisibility(storedId),
          organizationVisibility,
        ]);
      });

      it('returns no team skills for a team the caller is not authorized for (BR-06)', async () => {
        await expect(listOfficial({ teamId: FOREIGN_TEAM })).resolves.toEqual({
          ids: ['organization', 'personal'],
          total: 2,
        });

        expect(officialWhere().OR).toStrictEqual([personalVisibility, organizationVisibility]);
      });

      it('returns only the requested team skills with scope=team', async () => {
        await expect(listOfficial({ scope: SkillScope.team, teamId: TEAM_A })).resolves.toEqual({
          ids: ['team-a'],
          total: 1,
        });
        expect(officialWhere().scope).toBe('team');
      });

      it.each([
        [SkillScope.personal, ['personal']],
        [SkillScope.organization, ['organization']],
      ])('ignores team_id with scope=%s', async (scope, expectedIds) => {
        const unfiltered = await listOfficial({ scope });
        const member = await listOfficial({ scope, teamId: TEAM_A });
        const foreign = await listOfficial({ scope, teamId: FOREIGN_TEAM });

        expect(unfiltered).toEqual({ ids: expectedIds, total: 1 });
        expect(member).toEqual(unfiltered);
        expect(foreign).toEqual(unfiltered);
      });

      it('combines owner_id and team_id by AND (BR-07)', async () => {
        await expect(listOfficial({ ownerId: TEAM_A, teamId: TEAM_A })).resolves.toEqual({
          ids: ['team-a'],
          total: 1,
        });
        expect(officialWhere().OR).toStrictEqual([teamVisibility(TEAM_A)]);

        await expect(listOfficial({ ownerId: TEAM_B, teamId: TEAM_A })).resolves.toEqual({
          ids: [],
          total: 0,
        });
        expect(officialWhere().OR).toStrictEqual([]);
      });
    });

    describe('workspace listing (officialOnly=false)', () => {
      const listWorkspace = (options: Partial<SkillListOptions>) =>
        repository.list(TEST_USER_ID, TEST_TENANT_ID, AUTHORIZED, {
          limit: 20,
          offset: 0,
          officialOnly: false,
          ...options,
        });

      it('keeps the exact current page and count SQL without team_id (AC-12)', async () => {
        await listWorkspace({});

        const [page, count] = workspaceQueries();
        expect(page.text).toBe(WORKSPACE_PAGE_SQL_AT_BASE);
        expect(page.values).toStrictEqual([
          TEST_USER_ID, TEST_TENANT_ID, TEAM_A, TEAM_B, TEST_TENANT_ID, 20, 0,
        ]);
        expect(count.text).toBe(WORKSPACE_COUNT_SQL_AT_BASE);
        expect(count.values).toStrictEqual([TEST_USER_ID, TEST_TENANT_ID, TEAM_A, TEAM_B, TEST_TENANT_ID]);
      });

      it('narrows the team predicate of both the page and the count (BR-05)', async () => {
        await listWorkspace({ teamId: TEAM_A });

        const [page, count] = workspaceQueries();
        for (const query of [page, count]) {
          expect(query.text).toContain("s.scope::text = 'team'");
          expect(query.text).toContain("s.scope::text = 'personal'");
          expect(query.text).toContain("s.scope::text = 'organization'");
          expect(query.values).toContain(TEAM_A);
          expect(query.values).not.toContain(TEAM_B);
        }
        expect(count.values).toStrictEqual([TEST_USER_ID, TEST_TENANT_ID, TEAM_A, TEST_TENANT_ID]);
      });

      it('hydrates the page with the same narrowed visibility', async () => {
        mockPrisma.$queryRaw
          .mockResolvedValueOnce([{ id: 'team-a' }])
          .mockResolvedValueOnce([{ total: 1n }]);
        mockPrisma.skill.findMany.mockResolvedValue([createMockSkill({ id: 'team-a' })]);

        const page = await listWorkspace({ teamId: TEAM_A });

        expect(page).toMatchObject({ total: 1, data: [{ id: 'team-a' }] });
        expect(officialWhere()).toStrictEqual({
          is_active: true,
          OR: [personalVisibility, teamVisibility(TEAM_A), organizationVisibility],
          id: { in: ['team-a'] },
        });
      });

      it('drops every team predicate for a team the caller is not authorized for (BR-06)', async () => {
        await listWorkspace({ teamId: FOREIGN_TEAM });

        for (const query of workspaceQueries()) {
          expect(query.text).not.toContain("s.scope::text = 'team'");
          expect(query.text).toContain("s.scope::text = 'personal'");
          expect(query.text).toContain("s.scope::text = 'organization'");
          expect(query.values).not.toEqual(expect.arrayContaining([TEAM_A]));
          expect(query.values).not.toEqual(expect.arrayContaining([TEAM_B]));
          expect(query.values).not.toEqual(expect.arrayContaining([FOREIGN_TEAM]));
        }
      });

      it('keeps the scope predicate with scope=team and the requested team only', async () => {
        await listWorkspace({ scope: SkillScope.team, teamId: TEAM_A });

        for (const query of workspaceQueries()) {
          expect(query.values).toEqual(expect.arrayContaining([TEAM_A, 'team']));
          expect(query.values).not.toContain(TEAM_B);
        }
      });

      it('combines owner_id and team_id by AND (BR-07)', async () => {
        await listWorkspace({ ownerId: TEAM_A, teamId: TEAM_A });
        const [matchPage, matchCount] = workspaceQueries();
        expect(matchCount.values).toStrictEqual([TEST_TENANT_ID, TEAM_A]);
        expect(matchPage.text).toContain("s.scope::text = 'team'");

        mockPrisma.$queryRaw.mockClear();
        await listWorkspace({ ownerId: TEAM_B, teamId: TEAM_A });
        const [mismatchPage, mismatchCount] = workspaceQueries();
        for (const query of [mismatchPage, mismatchCount]) {
          expect(query.text).not.toContain("s.scope::text = 'team'");
          expect(query.text).toContain('FALSE');
        }
        expect(mismatchCount.values).toStrictEqual([]);
      });
    });
  });

  describe('findInstallViewer() (D-15)', () => {
    const build = (tenantUser: unknown, teamMember: unknown) => {
      const prisma = {
        tenantUser: { findFirst: jest.fn().mockResolvedValue(tenantUser) },
        teamMember: { findUnique: jest.fn().mockResolvedValue(teamMember) },
      };
      return { prisma, repo: new SkillsRepository(prisma as unknown as PrismaService) };
    };
    const teamSkill = { scope: SkillScope.team, tenant_id: TEST_TENANT_ID, team_id: TEST_TEAM_ID };
    const orgSkill = { scope: SkillScope.organization, tenant_id: TEST_TENANT_ID, team_id: null };

    it('projects an active tenant member of the skill team from persisted membership only', async () => {
      const { prisma, repo } = build({ id: 'tu-1' }, { team: { tenant_id: TEST_TENANT_ID } });

      await expect(repo.findInstallViewer(teamSkill, TEST_USER_ID)).resolves.toEqual({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, teamIds: [TEST_TEAM_ID] });
      expect(prisma.tenantUser.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { tenant_id: TEST_TENANT_ID, user_id: TEST_USER_ID, status: 'active' } }));
      expect(prisma.teamMember.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { user_id_team_id: { user_id: TEST_USER_ID, team_id: TEST_TEAM_ID } } }));
    });

    it('drops the team when the user left it or the team belongs to another tenant', async () => {
      await expect(build({ id: 'tu-1' }, null).repo.findInstallViewer(teamSkill, TEST_USER_ID)).resolves.toEqual({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, teamIds: [] });
      await expect(build({ id: 'tu-1' }, { team: { tenant_id: 'other' } }).repo.findInstallViewer(teamSkill, TEST_USER_ID)).resolves.toEqual({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, teamIds: [] });
    });

    it('returns no tenant when the user is not an active tenant member, even if still in the team', async () => {
      const { prisma, repo } = build(null, { team: { tenant_id: TEST_TENANT_ID } });

      await expect(repo.findInstallViewer(teamSkill, TEST_USER_ID)).resolves.toEqual({ userId: TEST_USER_ID, tenantId: null, teamIds: [] });
      expect(prisma.teamMember.findUnique).not.toHaveBeenCalled();
    });

    it('needs only tenant membership for organization skills and no lookup for personal skills', async () => {
      const org = build({ id: 'tu-1' }, null);
      await expect(org.repo.findInstallViewer(orgSkill, TEST_USER_ID)).resolves.toEqual({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, teamIds: [] });
      expect(org.prisma.teamMember.findUnique).not.toHaveBeenCalled();

      const personal = build({ id: 'tu-1' }, null);
      await expect(personal.repo.findInstallViewer({ scope: SkillScope.personal, tenant_id: null, team_id: null }, TEST_USER_ID)).resolves.toEqual({ userId: TEST_USER_ID, tenantId: null, teamIds: [] });
      expect(personal.prisma.tenantUser.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('active legacy updates', () => {
    it('revalidates active state under the skill lock before updating', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
        skill: {
          update: jest.fn().mockRejectedValue({ code: 'P2025' }),
        },
      };
      const prisma = {
        $transaction: jest.fn(
          (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
        ),
      } as unknown as PrismaService;
      const updateRepository = new SkillsRepository(prisma);

      await expect(
        updateRepository.update(TEST_SKILL_ID, { name: 'Too late' }),
      ).rejects.toThrow(ConflictException);
      expect(tx.$queryRaw.mock.calls[0][1]).toBe(TEST_SKILL_ID);
      expect(tx.skill.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: TEST_SKILL_ID, is_active: true },
        }),
      );
    });
  });

  describe('draft discard persistence', () => {
    const eligibleSnapshot = () => ({
      is_active: true,
      approved_revision_id: null,
      revisions: [{ id: 'revision-1', status: SkillRevisionStatus.draft }],
      _count: {
        submissions: 0,
        distributions: 0,
        maintainer_audits: 0,
      },
    });

    it('soft-discards an eligible draft while preserving its revision and artifact history', async () => {
      let active = true;
      const revisions = [{ id: 'revision-1', status: SkillRevisionStatus.draft }];
      const artifacts = [{ revision_id: 'revision-1', package_digest: 'digest-1' }];
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
        skill: {
          findUnique: jest.fn().mockResolvedValue({
            ...eligibleSnapshot(),
            revisions,
          }),
          updateMany: jest.fn().mockImplementation(() => {
            active = false;
            return Promise.resolve({ count: 1 });
          }),
        },
      };
      const prisma = {
        $transaction: jest.fn(
          (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
        ),
      } as unknown as PrismaService;
      const discardRepository = new SkillsRepository(prisma);

      await expect(discardRepository.discardDraft(TEST_SKILL_ID)).resolves.toEqual({
        id: TEST_SKILL_ID,
        is_active: false,
      });
      expect(tx.$queryRaw.mock.calls[0][1]).toBe(TEST_SKILL_ID);
      expect(active).toBe(false);
      expect(revisions).toEqual([
        { id: 'revision-1', status: SkillRevisionStatus.draft },
      ]);
      expect(artifacts).toEqual([
        { revision_id: 'revision-1', package_digest: 'digest-1' },
      ]);
    });

    it.each([
      [
        'approved revision',
        {
          ...eligibleSnapshot(),
          approved_revision_id: 'revision-1',
          revisions: [{ id: 'revision-1', status: SkillRevisionStatus.approved }],
        },
      ],
      [
        'submission history',
        {
          ...eligibleSnapshot(),
          _count: { submissions: 1, distributions: 0, maintainer_audits: 0 },
        },
      ],
      [
        'distribution history',
        {
          ...eligibleSnapshot(),
          _count: { submissions: 0, distributions: 1, maintainer_audits: 0 },
        },
      ],
      [
        'grant audit history',
        {
          ...eligibleSnapshot(),
          _count: { submissions: 0, distributions: 0, maintainer_audits: 1 },
        },
      ],
    ])('retains a skill with %s', async (_history, snapshot) => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
        skill: {
          findUnique: jest.fn().mockResolvedValue(snapshot),
          updateMany: jest.fn(),
        },
      };
      const prisma = {
        $transaction: jest.fn(
          (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
        ),
      } as unknown as PrismaService;
      const discardRepository = new SkillsRepository(prisma);

      await expect(
        discardRepository.discardDraft(TEST_SKILL_ID),
      ).rejects.toThrow(ConflictException);
      expect(tx.skill.updateMany).not.toHaveBeenCalled();
    });

    it('returns a conflict when another lifecycle operation wins after eligibility is read', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
        skill: {
          findUnique: jest.fn().mockResolvedValue(eligibleSnapshot()),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      };
      const prisma = {
        $transaction: jest.fn(
          (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
        ),
      } as unknown as PrismaService;
      const discardRepository = new SkillsRepository(prisma);

      await expect(
        discardRepository.discardDraft(TEST_SKILL_ID),
      ).rejects.toThrow(ConflictException);
    });

    it('serializes a concurrent grant before discard so retained audit history wins', async () => {
      let grant: Record<string, unknown> | null = null;
      let grantAudits = 0;
      let tail: Promise<void> = Promise.resolve();
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
        skill: {
          findFirst: jest.fn().mockResolvedValue({ id: TEST_SKILL_ID }),
          findUnique: jest.fn().mockImplementation(() =>
            Promise.resolve({
              ...eligibleSnapshot(),
              _count: {
                submissions: 0,
                distributions: 0,
                maintainer_audits: grantAudits,
              },
            }),
          ),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        skillMaintainerGrant: {
          findUnique: jest.fn().mockImplementation(() => Promise.resolve(grant)),
          create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
            grant = { ...data, id: 'grant-1', revoked_at: null };
            return Promise.resolve(grant);
          }),
          update: jest.fn(),
        },
        skillMaintainerGrantAudit: {
          create: jest.fn().mockImplementation(() => {
            grantAudits += 1;
            return Promise.resolve({ id: 'audit-1' });
          }),
        },
      };
      const prisma = {
        $transaction: jest.fn(
          async (callback: (client: typeof tx) => Promise<unknown>) => {
            const previous = tail;
            let release!: () => void;
            tail = new Promise<void>((resolve) => {
              release = resolve;
            });
            await previous;
            try {
              return await callback(tx);
            } finally {
              release();
            }
          },
        ),
      } as unknown as PrismaService;
      const concurrentRepository = new SkillsRepository(prisma);

      const [grantResult, discardResult] = await Promise.allSettled([
        concurrentRepository.grantMaintainer(
          TEST_SKILL_ID,
          'maintainer-1',
          TEST_USER_ID,
        ),
        concurrentRepository.discardDraft(TEST_SKILL_ID),
      ]);

      expect(grantResult.status).toBe('fulfilled');
      expect(discardResult.status).toBe('rejected');
      if (discardResult.status === 'rejected') {
        expect(discardResult.reason).toBeInstanceOf(ConflictException);
      }
      expect(grantAudits).toBe(1);
      expect(tx.skill.updateMany).not.toHaveBeenCalled();
      expect(tx.$queryRaw.mock.calls.map((call) => call[1])).toEqual([
        TEST_SKILL_ID,
        `${TEST_SKILL_ID}:maintainer-1`,
        TEST_SKILL_ID,
      ]);
    });
  });

  describe('library trash persistence', () => {
    it('atomically hides an active skill with governed history without deleting artifacts', async () => {
      const timestamp = new Date('2026-09-17T12:00:00.000Z');
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
        skill: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        auditLog: {
          create: jest.fn().mockResolvedValue({ created_at: timestamp }),
        },
        skillRevision: { deleteMany: jest.fn() },
        skillRevisionArtifact: { deleteMany: jest.fn() },
        skillDistribution: { deleteMany: jest.fn() },
      };
      const prisma = {
        $transaction: jest.fn(
          (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
        ),
      } as unknown as PrismaService;
      const trashRepository = new SkillsRepository(prisma);

      await expect(
        trashRepository.trashLibraryItem(
          TEST_SKILL_ID,
          TEST_USER_ID,
          {
            tenantId: TEST_TENANT_ID,
            scope: 'team',
            ownerId: TEST_TEAM_ID,
            teamId: TEST_TEAM_ID,
            channel: 'mcp',
            correlationId: 'correlation-1',
            requestId: 'request-1',
          },
          timestamp,
        ),
      ).resolves.toEqual({ id: TEST_SKILL_ID, is_active: false });

      expect(tx.$queryRaw.mock.calls[0][1]).toBe(TEST_SKILL_ID);
      expect(tx.skill.updateMany).toHaveBeenCalledWith({
        where: { id: TEST_SKILL_ID, is_active: true },
        data: { is_active: false, updated_at: timestamp },
      });
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'SKILL_TRASH',
          entity: 'skill',
          entity_id: TEST_SKILL_ID,
          resource: `skills/${TEST_SKILL_ID}/trash`,
          user_id: TEST_USER_ID,
          tenant_id: TEST_TENANT_ID,
          metadata: JSON.stringify({
            skill_id: TEST_SKILL_ID,
            actor_id: TEST_USER_ID,
            action: 'trash',
            timestamp: timestamp.toISOString(),
            scope: 'team',
            result: 'success',
            channel: 'mcp',
            correlationId: 'correlation-1',
            requestId: 'request-1',
            ownerId: TEST_TEAM_ID,
            teamId: TEST_TEAM_ID,
          }),
        }),
      });
      expect(tx.skillRevision.deleteMany).not.toHaveBeenCalled();
      expect(tx.skillRevisionArtifact.deleteMany).not.toHaveBeenCalled();
      expect(tx.skillDistribution.deleteMany).not.toHaveBeenCalled();
    });

    it('rejects a stale trash attempt before writing an audit record', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
        skill: {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        auditLog: { create: jest.fn() },
      };
      const prisma = {
        $transaction: jest.fn(
          (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
        ),
      } as unknown as PrismaService;
      const trashRepository = new SkillsRepository(prisma);

      await expect(
        trashRepository.trashLibraryItem(
          TEST_SKILL_ID,
          TEST_USER_ID,
          {
            tenantId: TEST_TENANT_ID,
            scope: 'organization',
            ownerId: TEST_TENANT_ID,
          },
        ),
      ).rejects.toThrow(ConflictException);
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('administrative lifecycle persistence', () => {
    it('atomically deactivates a published skill and records its immutable lifecycle audit', async () => {
      const timestamp = new Date('2026-09-01T12:00:00.000Z');
      const tx = {
        skill: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        auditLog: {
          create: jest.fn().mockResolvedValue({ created_at: timestamp }),
        },
      };
      const prisma = {
        $transaction: jest.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
      };
      const lifecycleRepository = new SkillsRepository(prisma as unknown as PrismaService);

      const transition = await lifecycleRepository.transitionLifecycle(
        TEST_SKILL_ID,
        TEST_USER_ID,
        SkillLifecycleState.REVOKED,
        'Compromised release',
        TEST_TENANT_ID,
        timestamp,
      );

      expect(tx.skill.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          id: TEST_SKILL_ID,
          is_active: true,
          approved_revision_id: { not: null },
          approved_revision: { is: { status: 'approved' } },
        }),
        data: { is_active: false, updated_at: timestamp },
      }));
      // Archive/revoke is lifecycle-only: it has no distribution/install writer,
      // does not increment install_count, and cannot create an install event.
      expect(tx.skill.updateMany.mock.calls[0][0].data).toEqual({ is_active: false, updated_at: timestamp });
      expect((tx as { skillInstallEvent?: unknown }).skillInstallEvent).toBeUndefined();
      expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        action: 'SKILL_REVOKED',
        entity: 'skill',
        entity_id: TEST_SKILL_ID,
        resource: `skills/${TEST_SKILL_ID}/lifecycle`,
        user_id: TEST_USER_ID,
        tenant_id: TEST_TENANT_ID,
        old_values: JSON.stringify({ state: 'published' }),
        new_values: JSON.stringify({ state: 'revoked' }),
        metadata: JSON.stringify({
          skill_id: TEST_SKILL_ID,
          actor_id: TEST_USER_ID,
          resource: `skills/${TEST_SKILL_ID}`,
          previous_state: 'published',
          state: 'revoked',
          reason: 'Compromised release',
          timestamp: timestamp.toISOString(),
        }),
      }) });
      expect(transition).toEqual({
        skill_id: TEST_SKILL_ID,
        previous_state: 'published',
        state: 'revoked',
        actor_id: TEST_USER_ID,
        resource: `skills/${TEST_SKILL_ID}`,
        reason: 'Compromised release',
        timestamp,
      });
    });

    it('rolls back the deactivation if its required audit event cannot be written', async () => {
      let active = true;
      const tx = {
        skill: {
          updateMany: jest.fn().mockImplementation(() => {
            active = false;
            return Promise.resolve({ count: 1 });
          }),
        },
        auditLog: { create: jest.fn().mockRejectedValue(new Error('audit insert failed')) },
      };
      const prisma = {
        $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => {
          try {
            return await callback(tx);
          } catch (error) {
            active = true;
            throw error;
          }
        }),
      };
      const lifecycleRepository = new SkillsRepository(prisma as unknown as PrismaService);

      await expect(lifecycleRepository.transitionLifecycle(
        TEST_SKILL_ID, TEST_USER_ID, SkillLifecycleState.ARCHIVED, 'Obsolete', TEST_TENANT_ID,
      )).rejects.toThrow('audit insert failed');
      expect(active).toBe(true);
    });

    it('rejects an invalid state without writing audit or mutating approved content', async () => {      const tx = {
        skill: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        auditLog: { create: jest.fn() },
      };
      const prisma = {
        $transaction: jest.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
      };
      const lifecycleRepository = new SkillsRepository(prisma as unknown as PrismaService);

      await expect(lifecycleRepository.transitionLifecycle(
        TEST_SKILL_ID, TEST_USER_ID, SkillLifecycleState.ARCHIVED, 'Obsolete', TEST_TENANT_ID,
      )).rejects.toThrow(ConflictException);
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('findCandidates()', () => {
    it('keeps team namespace candidates inside the authenticated tenant', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.findCandidates('deploy', TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID]);

      expect(mockPrisma.skill.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          is_active: true,
          approved_revision_id: { not: null },
          approved_revision: { is: { status: 'approved' } },
          OR: expect.arrayContaining([
            { scope: 'team', tenant_id: TEST_TENANT_ID, team_id: { in: [TEST_TEAM_ID] } },
          ]),
        }),
      }));
    });

    it('limits blocked lifecycle candidates to the authenticated tenant and authorized teams before resolution', async () => {
      mockPrisma.skill.findMany.mockResolvedValue([]);

      await repository.findLifecycleCandidates('deploy', TEST_USER_ID, TEST_TENANT_ID, [TEST_TEAM_ID]);

      expect(mockPrisma.skill.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          slug: 'deploy',
          approved_revision_id: { not: null },
          approved_revision: { is: { status: { in: [
            SkillRevisionStatus.approved,
            SkillRevisionStatus.deprecated,
            SkillRevisionStatus.revoked,
          ] } } },
          OR: [
            { scope: SkillScope.personal, author_id: TEST_USER_ID },
            { scope: SkillScope.organization, tenant_id: TEST_TENANT_ID },
            { scope: SkillScope.team, tenant_id: TEST_TENANT_ID, team_id: { in: [TEST_TEAM_ID] } },
          ],
        },
        select: expect.any(Object),
      }));
    });
  });

  // ─── get() ────────────────────────────────────────────────────────────

  describe('get()', () => {
    it('should find skill by id with content included in select', async () => {
      const skill = createMockSkill({ content: '# My Skill Content' });
      mockPrisma.skill.findUnique.mockResolvedValue(skill);

      const result = await repository.get(TEST_SKILL_ID);

      expect(result).toEqual(skill);
      expect(mockPrisma.skill.findUnique).toHaveBeenCalledWith({
        where: { id: TEST_SKILL_ID },
        select: expect.objectContaining({
          id: true,
          name: true,
          content: true,
          approved_revision_id: true,
          approved_revision: {
            include: {
              artifact: {
                select: {
                  revision_id: true, package_digest: true, origin: true,
                  license: true, compatibility: true, validation_result: true,
                },
              },
            },
          },
          author: { select: { id: true, name: true } },
        }),
      });
    });

    it('uses the same minimal artifact projection for detail without a second artifact query', async () => {
      const skill = createMockSkill({
        approved_revision_id: 'revision-1',
        approved_revision: {
          id: 'revision-1', artifact: {
            revision_id: 'revision-1', package_digest: 'a'.repeat(64), origin: null,
            license: null, compatibility: null, validation_result: { valid: true },
          },
        },
      });
      mockPrisma.skill.findUnique.mockResolvedValue(skill);

      await expect(repository.get(TEST_SKILL_ID)).resolves.toEqual(skill);
      const select = mockPrisma.skill.findUnique.mock.calls[0][0].select;
      expect(select.approved_revision.include.artifact.select).toEqual({
        revision_id: true, package_digest: true, origin: true, license: true, compatibility: true,
        validation_result: true,
      });
      expect((mockPrisma as Record<string, unknown>).skillRevisionArtifact).toBeUndefined();
    });

    it('should return null when skill is not found', async () => {
      mockPrisma.skill.findUnique.mockResolvedValue(null);

      const result = await repository.get('nonexistent');

      expect(result).toBeNull();
    });
  });

  // ─── create() ─────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create a skill with generated slug and correct scope mapping', async () => {
      const dto: CreateSkillDto = Object.assign(new CreateSkillDto(), {
        name: 'Code Review Helper',
        description: 'Helps with code reviews',
        content: '# Instructions\nReview the code.',
        scope: InternalSkillScope.TEAM,
        category: SkillCategoryEnum.OTHER,
        supported_agents: ['claude'],
      });
      const created = createMockSkill({
        name: dto.name,
        slug: 'code-review-helper',
        scope: 'team',
        tenant_id: TEST_TENANT_ID,
        team_id: TEST_TEAM_ID,
      });
      mockPrisma.skill.create.mockResolvedValue(created);

      const result = await repository.create(
        TEST_USER_ID,
        {
          scope: 'team',
          ownerId: TEST_TEAM_ID,
          tenantId: TEST_TENANT_ID,
          teamId: TEST_TEAM_ID,
        },
        dto,
      );

      expect(result).toEqual(created);
      expect(mockPrisma.skill.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          author_id: TEST_USER_ID,
          tenant_id: TEST_TENANT_ID,
          team_id: TEST_TEAM_ID,
          name: 'Code Review Helper',
          slug: 'code-review-helper',
          description: 'Helps with code reviews',
          content: '# Instructions\nReview the code.',
          scope: 'team',
          category: 'other',
          source_type: 'custom',
          supported_agents: ['claude'],
        }),
        select: expect.objectContaining({ id: true, content: true }),
      });
    });
  });

  describe('createMany()', () => {
    it('rolls back earlier inserts when a later revision creation fails', async () => {
      const persisted: string[] = [];
      const tx = {
        skill: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
          create: jest.fn().mockImplementation(async ({ data }: { data: { id?: string } }) => {
            const id = data.id ?? `skill-${persisted.length + 1}`;
            persisted.push(id);
            return createMockSkill({ id, slug: data.id ?? id });
          }),
        },
        skillRevision: {},
      };
      const lifecycle = {
        createInitialRevision: jest.fn()
          .mockResolvedValueOnce({ id: 'revision-1' })
          .mockRejectedValueOnce(new Error('revision insert failed')),
      };
      mockPrisma.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => {
        try {
          return await callback(tx);
        } catch (error) {
          persisted.length = 0;
          throw error;
        }
      });
      repository = new SkillsRepository(
        mockPrisma as unknown as PrismaService,
        lifecycle as unknown as SkillLifecycleRepository,
      );

      const dto: CreateSkillDto = {
        scope: InternalSkillScope.PERSONAL,
        name: 'Imported skill',
        content: '# Imported',
        category: SkillCategoryEnum.BACKEND,
      };

      await expect(repository.createMany(
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        [dto, { ...dto, name: 'Second skill' }],
      )).rejects.toThrow('revision insert failed');

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.skill.create).toHaveBeenCalledTimes(2);
      expect(persisted).toEqual([]);
    });
  });

  describe('fork()', () => {
    it('rejects a release that is not the source skill current approved revision before opening a transaction', async () => {
      const source = createMockSkill({
        id: 'source-skill',
        scope: 'team',
        tenant_id: TEST_TENANT_ID,
        team_id: TEST_TEAM_ID,
        approved_revision_id: 'release-1',
        approved_revision: {
          id: 'release-1',
          skill_id: 'source-skill',
          status: 'approved',
          version: '1.0.0',
          content: '# Snapshot',
          content_digest: 'digest-1',
        },
      });
      mockPrisma.skill.findFirst.mockResolvedValue(null);

      await expect(repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ source_release_id: 'release-2' }),
      )).rejects.toThrow('current approved release');

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.skill.findFirst).toHaveBeenCalledTimes(1);
    });

    it('does not update public fork counters when creating a pinned snapshot', async () => {
      const source = createMockSkill({
        id: 'source-skill',
        scope: 'team',
        tenant_id: TEST_TENANT_ID,
        team_id: TEST_TEAM_ID,
        content: '# Legacy column content',
        approved_revision_id: 'release-1',
        approved_revision: {
          id: 'release-1',
          skill_id: 'source-skill',
          status: 'approved',
          version: '3.0.0',
          content: '# Pinned release content',
          content_digest: calculateSkillDigest('# Pinned release content'),
          name: 'Pinned name',
          description: 'Pinned description',
          category: 'backend',
          supported_agents: ['claude'],
          origin_kind: 'manual',
        },
      });
      const tx = {
        skill: {
          findFirst: jest.fn().mockResolvedValue(source),
          create: jest.fn().mockResolvedValue({
            ...source,
            id: 'forked-skill',
            name: 'Pinned name',
            description: 'Pinned description',
            content: '# Pinned release content',
            version: '3.0.0',
            category: 'backend',
            supported_agents: ['claude'],
            scope: 'personal',
            tenant_id: null,
            team_id: null,
            author_id: TEST_USER_ID,
            forked_from_id: 'source-skill',
            forked_from_revision_id: 'release-1',
          }),
        },
        skillRevision: { create: jest.fn().mockResolvedValue({ id: 'draft-1' }) },
      } satisfies ForkTransactionDouble;
      const lifecycle = new SkillLifecycleRepository(mockPrisma as unknown as PrismaService);
      mockPrisma.skill.findFirst.mockResolvedValueOnce(source).mockResolvedValueOnce(null);
      mockPrisma.$transaction.mockImplementation(async (callback: (tx: ForkTransactionDouble) => unknown) => callback(withArtifact(tx)));
      repository = new SkillsRepository(mockPrisma as unknown as PrismaService, lifecycle);

      await repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ source_release_id: 'release-1' }),
      );

      expect(tx.skill.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          content: '# Pinned release content',
          version: '3.0.0',
          forked_from_revision_id: 'release-1',
        }),
      }));
      expect(tx.skillRevision.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          content_digest: expect.any(String),
          status: 'draft',
        }),
      }));
      expect(tx.skillRevision.create.mock.calls[0][0].data.content_digest)
        .toBe(calculateSkillDigest(tx.skillRevision.create.mock.calls[0][0].data.content));
      expect(tx.skill).not.toHaveProperty('update');
      expect(mockPrisma.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    });

    const sourceRelease = {
      id: 'source-release',
      skill_id: 'source-skill',
      name: 'Pinned source',
      description: 'Pinned description',
      content: '# Pinned release',
      category: 'backend',
      version: '2.0.0',
      supported_agents: ['claude'],
      status: 'approved',
      content_digest: expect.any(String),
      origin_kind: 'local_file',
      source_repo: null,
      source_path: 'SKILL.md',
      source_branch: null,
      source_commit: null,
      source_url: 'file:///workspace/SKILL.md',
      imported_at: new Date('2026-01-01T00:00:00Z'),
    };
    const source = createMockSkill({
      id: 'source-skill',
      scope: 'team',
      tenant_id: TEST_TENANT_ID,
      team_id: TEST_TEAM_ID,
      author_id: 'source-author',
      content: '# Mutable legacy column',
      approved_revision_id: sourceRelease.id,
      approved_revision: sourceRelease,
    });

    it('rolls back the skill snapshot when draft revision creation fails', async () => {
      let persistedSkill = false;
      const tx = {
        skill: {
          findFirst: jest.fn().mockResolvedValue(source),
          create: jest.fn().mockImplementation(() => {
            persistedSkill = true;
            return Promise.resolve({
              ...source,
              id: 'forked-skill',
              content: sourceRelease.content,
              version: sourceRelease.version,
              description: sourceRelease.description,
              category: sourceRelease.category,
              supported_agents: sourceRelease.supported_agents,
            });
          }),
        },
        skillRevision: {
          create: jest.fn().mockRejectedValue(new Error('draft insert failed')),
        },
      } satisfies ForkTransactionDouble;
      const lifecycle = new SkillLifecycleRepository(mockPrisma as unknown as PrismaService);
      mockPrisma.skill.findFirst
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(null);
      mockPrisma.$transaction.mockImplementation(async (callback: (tx: ForkTransactionDouble) => unknown) => {
        try {
          return await callback(withArtifact(tx));
        } catch (error) {
          persistedSkill = false;
          throw error;
        }
      });
      repository = new SkillsRepository(mockPrisma as unknown as PrismaService, lifecycle);

      await expect(repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ source_release_id: sourceRelease.id }),
      )).rejects.toThrow('draft insert failed');

      expect(tx.skill.create).toHaveBeenCalledTimes(1);
      expect(tx.skillRevision.create).toHaveBeenCalledTimes(1);
      expect(persistedSkill).toBe(false);
      expect(mockPrisma.skill.update).not.toHaveBeenCalled();
    });

    it('maps a serializable transaction conflict to a safe retry without partial copy', async () => {
      let persistedSkill = false;
      const tx = {
        skill: {
          findFirst: jest.fn().mockResolvedValue(source),
          create: jest.fn().mockImplementation(() => {
            persistedSkill = true;
            return Promise.resolve({
              ...source,
              id: 'forked-skill',
              content: sourceRelease.content,
              version: sourceRelease.version,
              description: sourceRelease.description,
              category: sourceRelease.category,
              supported_agents: sourceRelease.supported_agents,
            });
          }),
        },
        skillRevision: {
          create: jest.fn().mockResolvedValue({ id: 'draft-1' }),
        },
      } satisfies ForkTransactionDouble;
      const lifecycle = new SkillLifecycleRepository(mockPrisma as unknown as PrismaService);
      mockPrisma.skill.findFirst
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(null);
      mockPrisma.$transaction.mockImplementation(async (callback: (tx: ForkTransactionDouble) => unknown) => {
        await callback(withArtifact(tx));
        persistedSkill = false;
        throw { code: 'P2034' } satisfies { code: string };
      });
      repository = new SkillsRepository(mockPrisma as unknown as PrismaService, lifecycle);

      await expect(repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ source_release_id: sourceRelease.id }),
      )).rejects.toThrow(ConflictException);
      await expect(repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ source_release_id: sourceRelease.id }),
      )).rejects.toThrow('retry the request safely');

      expect(tx.skill.create).toHaveBeenCalledTimes(2);
      expect(tx.skillRevision.create).toHaveBeenCalledTimes(2);
      expect(persistedSkill).toBe(false);
      expect(mockPrisma.skill.update).not.toHaveBeenCalled();
    });

    it('rejects a retry collision without a partial copy or public counter update', async () => {
      mockPrisma.skill.findFirst
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce({ id: 'existing-skill' });

      await expect(repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ source_release_id: sourceRelease.id }),
      )).rejects.toThrow('choose an explicit slug');
      expect(mockPrisma.skill.findFirst).toHaveBeenLastCalledWith({
        where: expect.objectContaining({ author_id: TEST_USER_ID }),
      });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.skill.update).not.toHaveBeenCalled();
    });

    it('does not treat another user personal namespace as a collision', async () => {
      mockPrisma.skill.findFirst
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(null);
      const tx = {
        skill: {
          findFirst: jest.fn().mockResolvedValue(source),
          create: jest.fn().mockResolvedValue({
            ...source,
            id: 'forked-skill',
            author_id: TEST_USER_ID,
            content: sourceRelease.content,
            version: sourceRelease.version,
            description: sourceRelease.description,
            category: sourceRelease.category,
            supported_agents: sourceRelease.supported_agents,
          }),
        },
        skillRevision: { create: jest.fn().mockResolvedValue({ id: 'draft-1' }) },
      } satisfies ForkTransactionDouble;
      const lifecycle = new SkillLifecycleRepository(mockPrisma as unknown as PrismaService);
      mockPrisma.$transaction.mockImplementation(async (callback: (tx: ForkTransactionDouble) => unknown) => callback(withArtifact(tx)));
      repository = new SkillsRepository(mockPrisma as unknown as PrismaService, lifecycle);

      await repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ slug: 'shared-name', source_release_id: sourceRelease.id }),
      );

      expect(mockPrisma.skill.findFirst).toHaveBeenLastCalledWith({
        where: expect.objectContaining({
          scope: 'personal',
          slug: 'shared-name',
          author_id: TEST_USER_ID,
        }),
      });
      expect(tx.skill.create).toHaveBeenCalled();
    });

    it('preserves the pinned release provenance for the fork draft', async () => {
      const tx = {
        skill: {
          findFirst: jest.fn().mockResolvedValue(source),
          create: jest.fn().mockResolvedValue({
            ...source,
            id: 'forked-skill',
            content: sourceRelease.content,
            version: sourceRelease.version,
            description: sourceRelease.description,
            category: sourceRelease.category,
            supported_agents: sourceRelease.supported_agents,
          }),
        },
        skillRevision: { create: jest.fn().mockResolvedValue({ id: 'draft-1' }) },
      } satisfies ForkTransactionDouble;
      const lifecycle = new SkillLifecycleRepository(mockPrisma as unknown as PrismaService);
      mockPrisma.skill.findFirst
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(null);
      mockPrisma.$transaction.mockImplementation(async (callback: (tx: ForkTransactionDouble) => unknown) => callback(withArtifact(tx)));
      repository = new SkillsRepository(mockPrisma as unknown as PrismaService, lifecycle);

      await repository.fork(
        'source-skill', TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ slug: 'local-fork', source_release_id: sourceRelease.id }),
      );

      expect(tx.skillRevision.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          origin_kind: 'local_file',
          source_path: 'SKILL.md',
          source_url: 'file:///workspace/SKILL.md',
          content_digest: expect.any(String),
        }),
      }));
    });

    it('blocks legacy marketplace or unpinned sources before creation', async () => {
      mockPrisma.skill.findFirst.mockResolvedValue(null);

      await expect(repository.fork(
        'source-skill', TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ source_release_id: sourceRelease.id }),
      )).rejects.toThrow('current approved release');
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('creates an independent personal snapshot without public counters', async () => {
      const tx = {
        skill: {
          findFirst: jest.fn().mockResolvedValue(source),
          create: jest.fn().mockResolvedValue({
            ...source,
            id: 'forked-skill',
            author_id: TEST_USER_ID,
            content: sourceRelease.content,
            version: sourceRelease.version,
            description: sourceRelease.description,
            category: sourceRelease.category,
            supported_agents: sourceRelease.supported_agents,
            scope: 'personal',
            tenant_id: null,
            team_id: null,
            forked_from_id: 'source-skill',
            forked_from_revision_id: sourceRelease.id,
          }),
        },
        skillRevision: { create: jest.fn().mockResolvedValue({ id: 'draft-1' }) },
      } satisfies ForkTransactionDouble;
      const lifecycle = new SkillLifecycleRepository(mockPrisma as unknown as PrismaService);
      mockPrisma.skill.findFirst
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(null);
      mockPrisma.$transaction.mockImplementation(async (callback: (tx: ForkTransactionDouble) => unknown) => callback(withArtifact(tx)));
      repository = new SkillsRepository(mockPrisma as unknown as PrismaService, lifecycle);

      const result = await repository.fork(
        'source-skill',
        TEST_USER_ID,
        { scope: 'personal', ownerId: TEST_USER_ID, tenantId: null, teamId: null },
        createForkDto({ slug: 'snapshot-key', source_release_id: sourceRelease.id }),
      );

      expect(result).toMatchObject({
        id: 'forked-skill',
        author_id: TEST_USER_ID,
        forked_from_id: 'source-skill',
        forked_from_revision_id: sourceRelease.id,
      });
      expect(tx.skillRevision.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          origin_kind: 'local_file',
          content_digest: expect.any(String),
          status: 'draft',
        }),
      }));
      expect(tx.skill).not.toHaveProperty('update');
    });
  });


  // ─── rateSkill() ──────────────────────────────────────────────────────

  describe('rateSkill()', () => {
    it('should upsert rating, aggregate stats, and update skill', async () => {
      mockPrisma.skillRating.upsert.mockResolvedValue({
        skill_id: TEST_SKILL_ID,
        user_id: TEST_USER_ID,
        rating: 4,
      });
      mockPrisma.skillRating.aggregate.mockResolvedValue({
        _avg: { rating: 4.5 },
        _count: { rating: 10 },
      });
      const updatedSkill = createMockSkill({ rating: 4.5, rating_count: 10 });
      mockPrisma.skill.update.mockResolvedValue(updatedSkill);

      const result = await repository.rateSkill(TEST_SKILL_ID, TEST_USER_ID, 4);

      expect(result).toEqual(updatedSkill);

      expect(mockPrisma.skillRating.upsert).toHaveBeenCalledWith({
        where: {
          skill_id_user_id: {
            skill_id: TEST_SKILL_ID,
            user_id: TEST_USER_ID,
          },
        },
        create: {
          skill_id: TEST_SKILL_ID,
          user_id: TEST_USER_ID,
          rating: 4,
        },
        update: {
          rating: 4,
          updated_at: expect.any(Date),
        },
      });

      expect(mockPrisma.skillRating.aggregate).toHaveBeenCalledWith({
        where: { skill_id: TEST_SKILL_ID },
        _avg: { rating: true },
        _count: { rating: true },
      });

      expect(mockPrisma.skill.update).toHaveBeenCalledWith({
        where: { id: TEST_SKILL_ID },
        data: {
          rating: 4.5,
          rating_count: 10,
        },
      });
    });
  });
});

// ALY-332 AC-25; which people the query finds is proven on PostgreSQL in admin-account-limit.db.integration.spec.ts
describe('SkillsRepository.isMaintainerTargetValid', () => {
  const build = (membership: unknown, row: unknown) => {
    const prisma = { teamMember: { findUnique: jest.fn(async () => membership) }, tenantUser: { findFirst: jest.fn(async (_args: any) => row) } };
    return { prisma, repository: new SkillsRepository(prisma as never) };
  };
  const team = { scope: 'team', tenant_id: 'tenant-1', team_id: 'team-1' };
  const inTeam = { team: { tenant_id: 'tenant-1' } };

  it('accepts a person of the team, and refuses one with a pending invite', async () => {
    await expect(build(inTeam, null).repository.isMaintainerTargetValid(team, 'u1')).resolves.toBe(true);

    const { repository, prisma } = build(inTeam, { id: 'tu-1' });
    await expect(repository.isMaintainerTargetValid(team, 'u1')).resolves.toBe(false);
    expect(prisma.tenantUser.findFirst.mock.calls[0][0].where).toMatchObject({ user_id: 'u1', tenant: { id: 'tenant-1' } });
  });

  it.each([null, { team: { tenant_id: 'tenant-2' } }])('refuses a person outside the team (%j)', async (membership) => {
    await expect(build(membership, null).repository.isMaintainerTargetValid(team, 'u1')).resolves.toBe(false);
  });

  it('organization skill: only a member who accepted', async () => {
    const { repository, prisma } = build(null, { id: 'tu-1' });
    await expect(repository.isMaintainerTargetValid({ scope: 'organization', tenant_id: 'tenant-1', team_id: null }, 'u1')).resolves.toBe(true);
    expect(prisma.tenantUser.findFirst.mock.calls[0][0].where).toEqual({ tenant_id: 'tenant-1', user_id: 'u1', status: 'active', user: { status: { not: 'invited' } } });
  });
});
