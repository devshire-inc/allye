import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { RelocationService } from '../../../../modules/memories/relocation.service.js';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-36.21 (AC-29): relocation applies through the same apply path as save, on real Postgres.
 * CI-only (skips without the test database URL). The resolver, the embedding provider and the
 * similarity search are fakes (canned team hits); the repositories and every guarded write are real.
 *   1. An own row keeps the REQUESTED sector and team.
 *   2. A source longer than 500 characters merges with its FULL content into a long own target.
 *   3. A teammate's row is never touched, whatever the resolver decides.
 *   4. LLM down (fallback NOOP at 0.98 with DIFFERENT content) relocates; it does not noop.
 *   5. One item whose embedding fails is skipped; the others in the batch are still processed.
 */
describeMemoryDb('relocation apply (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;

  const resolve = jest.fn();
  const generateDocumentEmbedding = jest.fn();
  const searchSimilarInTeam = jest.fn();
  const updateMemoryEmbedding = jest.fn();

  const callerCtx = () => ({
    userId: seed.users.saver,
    activeTeamId: seed.teams.team,
    tenantId: seed.tenantId,
    teamIds: [seed.teams.team],
  });
  const rowOf = (id: string) =>
    ctx.prisma.memory.findUniqueOrThrow({
      where: { id },
      select: { scope: true, team_id: true, sector: true, content: true, invalidated_at: true, invalidated_by: true },
    });
  const personalRow = (user: string, content: string) =>
    insertMemoryRow(ctx, { user_id: seed.users[user], content, title: content.slice(0, 40) });
  const teamRow = (user: string, content: string) =>
    insertMemoryRow(ctx, {
      user_id: seed.users[user],
      content,
      title: content.slice(0, 40),
      scope: 'team',
      team_id: seed.teams.team,
      sector: 'decisions',
    });
  const hit = (id: string, content: string, similarity: number) => ({
    id,
    table: 'memories',
    title: content.slice(0, 40),
    content: content.slice(0, 500),
    content_length: content.length,
    sector: 'decisions',
    scope: 'team',
    similarity,
  });

  async function buildService() {
    const moduleRef = await Test.createTestingModule({
      providers: [
        RelocationService,
        MemoriesRepository,
        MemoryRelationsRepository,
        { provide: PrismaService, useValue: ctx.prisma },
        { provide: ConflictResolverService, useValue: { resolve } },
        { provide: SectorClassifierService, useValue: { classifySector: jest.fn() } },
        { provide: MemoriesService, useValue: { requireOwned: jest.fn().mockResolvedValue({}) } },
        {
          provide: EmbeddingsService,
          useValue: { generateDocumentEmbedding, formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]') },
        },
        { provide: EmbeddingsRepository, useValue: { searchSimilarInTeam, updateMemoryEmbedding } },
      ],
    }).compile();
    return moduleRef.get(RelocationService);
  }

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
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    generateDocumentEmbedding.mockResolvedValue([0.1]);
    searchSimilarInTeam.mockResolvedValue([]);
    updateMemoryEmbedding.mockResolvedValue(undefined);
  });

  it('1. an own row keeps the requested sector and team and its content', async () => {
    const mine = await personalRow('saver', 'Plan the Q3 migration');
    const service = await buildService();

    const results = await service.applyRelocations(callerCtx(), [{ memoryId: mine, sector: 'plans' }]);

    expect(results[0]).toMatchObject({ memoryId: mine, action: 'relocated' });
    expect(await rowOf(mine)).toMatchObject({
      scope: 'team',
      team_id: seed.teams.team,
      sector: 'plans',
      content: 'Plan the Q3 migration',
      invalidated_at: null,
    });
  });

  it('2. a source over 500 characters merges with its FULL content into a long own target', async () => {
    const target = `${'target body words '.repeat(60)}TARGET-TAIL`;
    const source = `${'source body words '.repeat(60)}SOURCE-TAIL`;
    const targetId = await teamRow('saver', target);
    const mine = await personalRow('saver', source);
    searchSimilarInTeam.mockResolvedValue([hit(targetId, target, 0.8)]);
    resolve.mockResolvedValue({ action: 'UPDATE', targetMemoryId: targetId, confidence: 0.9, source: 'llm' });
    const service = await buildService();

    const results = await service.applyRelocations(callerCtx(), [{ memoryId: mine, sector: 'decisions' }]);

    expect(results[0]).toMatchObject({ action: 'merged', targetMemoryId: targetId });
    const merged = await rowOf(targetId);
    expect(merged.content.startsWith(target)).toBe(true);
    expect(merged.content).toContain('TARGET-TAIL');
    expect(merged.content.endsWith(source)).toBe(true);
    expect((await rowOf(mine)).invalidated_by).toBe(targetId);
    // The locked merge stored NULL; the vector is repaired after the commit.
    expect(updateMemoryEmbedding).toHaveBeenCalledWith(
      seed.users.saver,
      ctx.tenantId,
      targetId,
      expect.objectContaining({ onlyIfMissing: true }),
    );
  });

  it('3. a teammate row is never touched: UPDATE and SUPERSEDE decisions relocate the item instead', async () => {
    const teammate = await teamRow('author', 'Release train leaves on Tuesdays');
    const first = await personalRow('saver', 'Release train leaves on Thursdays now');
    const second = await personalRow('saver', 'The release train moved to Thursday');
    searchSimilarInTeam.mockResolvedValue([hit(teammate, 'Release train leaves on Tuesdays', 0.9)]);
    const service = await buildService();

    resolve.mockResolvedValueOnce({ action: 'UPDATE', targetMemoryId: teammate, confidence: 0.9, source: 'llm' });
    resolve.mockResolvedValueOnce({ action: 'SUPERSEDE', targetMemoryId: teammate, confidence: 0.9, source: 'llm' });
    const results = await service.applyRelocations(callerCtx(), [
      { memoryId: first, sector: 'decisions' },
      { memoryId: second, sector: 'decisions' },
    ]);

    expect(results.map((r) => r.action)).toEqual(['relocated', 'relocated']);
    const row = await rowOf(teammate);
    expect(row.content).toBe('Release train leaves on Tuesdays');
    expect(row.invalidated_at).toBeNull();
    expect(row.invalidated_by).toBeNull();
  });

  it('4. LLM down: a fallback NOOP at 0.98 with different content relocates, identical content is a noop', async () => {
    const targetText = `${'completely different words '.repeat(30)}END`;
    const targetId = await teamRow('saver', targetText);
    const different = await personalRow('saver', 'A short note about something else');
    const identical = await personalRow('saver', targetText);
    const service = await buildService();
    const fallbackNoop = { action: 'NOOP', targetMemoryId: targetId, confidence: 0.98, source: 'fallback' };

    searchSimilarInTeam.mockResolvedValue([hit(targetId, targetText, 0.98)]);
    resolve.mockResolvedValue(fallbackNoop);
    const [diffResult, sameResult] = await service.applyRelocations(callerCtx(), [
      { memoryId: different, sector: 'decisions' },
      { memoryId: identical, sector: 'decisions' },
    ]);

    expect(diffResult).toMatchObject({ memoryId: different, action: 'relocated' });
    expect((await rowOf(different)).invalidated_at).toBeNull();
    expect(sameResult).toMatchObject({ memoryId: identical, action: 'noop', targetMemoryId: targetId });
    expect((await rowOf(identical)).invalidated_by).toBe(targetId);
  });

  it('5. one item whose embedding fails is skipped; the rest of the batch is processed', async () => {
    const bad = await personalRow('saver', 'This one cannot be embedded');
    const good = await personalRow('saver', 'This one can');
    generateDocumentEmbedding.mockRejectedValueOnce(new Error('provider down'));
    const service = await buildService();

    const results = await service.applyRelocations(callerCtx(), [
      { memoryId: bad, sector: 'decisions' },
      { memoryId: good, sector: 'decisions' },
    ]);

    expect(results[0]).toMatchObject({ memoryId: bad, action: 'skipped' });
    expect(results[1]).toMatchObject({ memoryId: good, action: 'relocated' });
    expect((await rowOf(bad)).scope).toBe('personal');
    expect((await rowOf(good)).scope).toBe('team');
  });
});
