import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import {
  CreateMemoryRelationInput,
  MemoryRelationsRepository,
} from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { RELATION_CAP_PER_SAVE } from '../../../../modules/memories/domain/limits.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { RelocationService } from '../../../../modules/memories/relocation.service.js';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service.js';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { LLM_PORT, LlmError } from '../../../../modules/llm/ports/llm.port.js';
import { createFakeLlmPort } from '../../../mocks.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-36.9 (AC-07, AC-08, AC-34): the authorship guard lives in the SQL writes. CI-only (skips
 * without OAUTH_DATABASE_URL). Design:
 *   1-2. MemoriesRepository.invalidate against real rows: author vs non-author, archived, invalidated.
 *   3.   MemoryRelationsRepository.createMany: owned/foreign source and target, the type allowlist,
 *        the per-save cap.
 *   4.   The whole SHIELD HIGH through SmartMemoryService.save with REAL repositories and a fake
 *        resolver that names a teammate's team memory as SUPERSEDE.
 *   5.   The same through RelocationService.applyRelocations.
 * Providers (embeddings, resolver, sector, skills) are fakes; the repositories, the relation
 * classifier (embedding fallback, no API key) and Postgres are real.
 */
describeMemoryDb('authorship guard (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let memories: MemoriesRepository;
  let relations: MemoryRelationsRepository;

  const invalidate = (actor: string, target: string, by: string) =>
    ctx.prisma.$transaction((tx) => memories.invalidate(tx, actor, ctx.tenantId, target, by));
  const rowOf = (id: string) =>
    ctx.prisma.memory.findUniqueOrThrow({
      where: { id },
      select: { invalidated_at: true, invalidated_by: true, content: true, scope: true, team_id: true },
    });
  const edgesFrom = async (source: string) =>
    (await ctx.prisma.memoryRelation.findMany({ where: { source_id: source }, select: { target_id: true, relation_type: true } }))
      .map((e) => `${e.target_id}:${e.relation_type}`)
      .sort();
  const input = (
    source_id: string,
    target_id: string,
    relation_type: CreateMemoryRelationInput['relation_type'],
  ): CreateMemoryRelationInput => ({ source_id, target_id, relation_type, strength: 0.9, created_by: 'system:test' });

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['author', 'saver'],
      teams: ['team'],
      memberships: [
        { user: 'author', team: 'team' },
        { user: 'saver', team: 'team' },
      ],
    });
    memories = new MemoriesRepository(ctx.prisma as unknown as PrismaService);
    relations = new MemoryRelationsRepository(ctx.prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  const teamRow = (user: string, content: string) =>
    insertMemoryRow(ctx, { user_id: seed.users[user], content, title: content, scope: 'team', team_id: seed.teams.team, sector: 'decisions' });
  const personalRow = (user: string, content: string, extra: Record<string, unknown> = {}) =>
    insertMemoryRow(ctx, { user_id: seed.users[user], content, title: content, ...extra });

  describe('MemoriesRepository.invalidate', () => {
    it('AC-07: a non-author gets 0 and the target row is untouched', async () => {
      const target = await teamRow('author', 'teammate decision A');
      const by = await personalRow('saver', 'saver newer note');

      expect(await invalidate(seed.users.saver, target, by)).toBe(0);

      const row = await rowOf(target);
      expect(row.invalidated_at).toBeNull();
      expect(row.invalidated_by).toBeNull();
    });

    it('the author gets 1 and invalidated_at / invalidated_by are set', async () => {
      const target = await teamRow('author', 'own decision B');
      const by = await personalRow('author', 'author newer note');

      expect(await invalidate(seed.users.author, target, by)).toBe(1);

      const row = await rowOf(target);
      expect(row.invalidated_at).toBeInstanceOf(Date);
      expect(row.invalidated_by).toBe(by);
    });

    it('an archived or already-invalidated target gives 0 and keeps its first invalidation', async () => {
      const archived = await personalRow('author', 'archived', { archived_at: new Date() });
      const firstBy = await personalRow('author', 'first invalidator');
      const already = await personalRow('author', 'already', { invalidated_at: new Date('2026-01-01T00:00:00Z'), invalidated_by: firstBy });
      const by = await personalRow('author', 'second invalidator');

      expect(await invalidate(seed.users.author, archived, by)).toBe(0);
      expect(await invalidate(seed.users.author, already, by)).toBe(0);
      expect((await rowOf(archived)).invalidated_at).toBeNull();
      expect((await rowOf(already)).invalidated_by).toBe(firstBy);
    });
  });

  describe('MemoryRelationsRepository.createMany', () => {
    it('AC-07: toward a non-owned target only similar/contradicts are written', async () => {
      const source = await personalRow('saver', 'new memory');
      const foreign = await teamRow('author', 'teammate memory');

      const written = await relations.createMany(
        seed.users.saver, ctx.tenantId,
        (['supersedes', 'extends', 'depends_on', 'caused_by', 'similar', 'contradicts'] as const).map((t) => input(source, foreign, t)),
      );

      expect(written).toBe(2);
      expect(await edgesFrom(source)).toEqual([`${foreign}:contradicts`, `${foreign}:similar`]);
    });

    it('every type is accepted toward a target the actor owns', async () => {
      const source = await personalRow('saver', 'new memory 2');
      const own = await personalRow('saver', 'own memory');

      const written = await relations.createMany(
        seed.users.saver, ctx.tenantId,
        (['supersedes', 'extends', 'depends_on', 'caused_by'] as const).map((t) => input(source, own, t)),
      );

      expect(written).toBe(4);
    });

    it('caps edges toward non-owned targets at RELATION_CAP_PER_SAVE per save', async () => {
      const source = await personalRow('saver', 'new memory 3');
      const foreign: string[] = [];
      for (let i = 0; i < RELATION_CAP_PER_SAVE + 3; i++) foreign.push(await teamRow('author', `teammate cap ${i}`));

      const written = await relations.createMany(seed.users.saver, ctx.tenantId, foreign.map((f) => input(source, f, 'similar')));

      expect(written).toBe(RELATION_CAP_PER_SAVE);
      expect(await edgesFrom(source)).toHaveLength(RELATION_CAP_PER_SAVE);
    });

    it('a SOURCE the actor does not own writes nothing', async () => {
      const foreignSource = await teamRow('author', 'teammate source');
      const own = await personalRow('saver', 'own target');

      expect(await relations.createMany(seed.users.saver, ctx.tenantId, [input(foreignSource, own, 'similar')])).toBe(0);
      expect(await edgesFrom(foreignSource)).toEqual([]);
    });
  });

  // ALY-37.3: a port without a provider key (ConfigError): the relation
  // classifier takes its embedding fallback, as it did with the key unset.
  const noClassifierKey = () => {
    const port = createFakeLlmPort();
    port.generateJson.mockRejectedValue(new LlmError('ConfigError', { reason: 'missing_api_key' }));
    return port;
  };

  it('4. SHIELD HIGH via SmartMemoryService.save: a non-author SUPERSEDE of a teammate memory leaves it intact', async () => {
    const teammate = await teamRow('author', 'Deploys go through the blue pipeline');
    const resolverFake = {
      resolve: jest.fn(async () => ({
        action: 'SUPERSEDE',
        targetMemoryId: teammate,
        confidence: 0.95,
        source: 'llm',
      })),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        RelationClassifierService,
        MemoriesRepository,
        MemoryRelationsRepository,
        { provide: PrismaService, useValue: ctx.prisma },
        { provide: ConflictResolverService, useValue: resolverFake },
        { provide: LLM_PORT, useValue: noClassifierKey() },
        { provide: SectorClassifierService, useValue: { classifySector: jest.fn() } },
        { provide: MemorySkillLinkService, useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
        {
          provide: EmbeddingsService,
          useValue: {
            generateDocumentEmbedding: jest.fn().mockResolvedValue(Array.from({ length: 768 }, () => 0.01)),
            formatEmbeddingForPg: jest.fn().mockReturnValue('[0]'),
          },
        },
        {
          provide: EmbeddingsRepository,
          useValue: {
            searchSimilarMemories: jest.fn().mockResolvedValue([
              { id: teammate, table: 'memories', title: 'Deploys go through the blue pipeline', content: 'Deploys go through the blue pipeline', similarity: 0.9, content_length: 36 },
            ]),
            updateMemoryEmbedding: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        { provide: RerankerService, useValue: { rerank: jest.fn() } },
      ],
    }).compile();
    const service = moduleRef.get(SmartMemoryService);

    const result = await service.save(
      { userId: seed.users.saver, activeTeamId: seed.teams.team, tenantId: seed.tenantId, teamIds: [seed.teams.team] },
      { title: 'Deploys now use green', content: 'Deploys now go through the green pipeline', tags: ['deploy'], sector: 'decisions' },
    );

    expect(result.action).toBe('created');
    const teammateRow = await rowOf(teammate);
    expect(teammateRow.invalidated_at).toBeNull();
    expect(teammateRow.invalidated_by).toBeNull();
    const created = await ctx.prisma.memory.findUniqueOrThrow({ where: { id: result.memoryId! } });
    expect(created.user_id).toBe(seed.users.saver);
    const types = (await edgesFrom(result.memoryId!)).map((e) => e.split(':')[1]);
    expect(types.every((t) => t === 'contradicts' || t === 'similar')).toBe(true);
    expect(types).not.toContain('supersedes');
    expect(await ctx.prisma.memoryRelation.count({ where: { target_id: teammate, relation_type: 'supersedes' } })).toBe(0);
  });

  it('5. SHIELD HIGH via relocation apply: a supersede decision on a teammate team row leaves it intact', async () => {
    const teammate = await teamRow('author', 'Release train leaves on Tuesdays');
    const mine = await personalRow('saver', 'Release train leaves on Thursdays now');
    const resolverFake = {
      resolve: jest.fn(async () => ({
        action: 'SUPERSEDE',
        targetMemoryId: teammate,
        confidence: 0.95,
        source: 'llm',
      })),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        RelocationService,
        MemoriesRepository,
        MemoryRelationsRepository,
        { provide: PrismaService, useValue: ctx.prisma },
        { provide: ConflictResolverService, useValue: resolverFake },
        { provide: SectorClassifierService, useValue: { classifySector: jest.fn() } },
        { provide: MemoriesService, useValue: { requireOwned: jest.fn().mockResolvedValue({}) } },
        {
          provide: EmbeddingsService,
          useValue: {
            generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1]),
            formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
          },
        },
        {
          provide: EmbeddingsRepository,
          useValue: {
            searchSimilarInTeam: jest.fn().mockResolvedValue([
              { id: teammate, table: 'memories', title: 'Release train leaves on Tuesdays', content: 'Release train leaves on Tuesdays', similarity: 0.9, content_length: 33 },
            ]),
            updateMemoryEmbedding: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();
    const service = moduleRef.get(RelocationService);

    const results = await service.applyRelocations(
      { userId: seed.users.saver, activeTeamId: seed.teams.team, tenantId: seed.tenantId, teamIds: [seed.teams.team] },
      [{ memoryId: mine, sector: 'decisions' }],
    );

    expect(results[0].action).not.toBe('superseded');
    const teammateRow = await rowOf(teammate);
    expect(teammateRow.invalidated_at).toBeNull();
    expect(teammateRow.invalidated_by).toBeNull();
    expect((await rowOf(mine)).scope).toBe('team');
    expect(await edgesFrom(mine)).toEqual([`${teammate}:contradicts`]);
  });
});
