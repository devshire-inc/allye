import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsController } from '../../../../modules/embeddings/embeddings.controller.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { MemoriesRepository, MemoryListOptions } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemorySkillLinksRepository } from '../../../../modules/memories/infrastructure/memory-skill-links.repository.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { MemoryRetentionService } from '../../../../modules/memories/memory-retention.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoryDbContext, MemorySeed, createMemoryDbContext, describeMemoryDb, insertMemoryRow, seedMemoryTenant } from './harness.js';

const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
const VECTOR = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));

/** ALY-361 AC-08 and BR-09 on a real database: the author of a team memory, before and after the team is deleted. */
describeMemoryDb('team memories of a deleted team are closed to their author (ALY-361)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let repository: MemoriesRepository;
  let service: MemoriesService;
  let links: MemorySkillLinkService;
  const embedded: string[] = [];
  const originalMode = process.env.MEMORY_RETENTION_MODE;
  /** Author's rows: in the deleted team, in an open team, personal (one still names the team), and an old one without a team. */
  let ids: Record<'closed' | 'open' | 'personal' | 'personalInTeam' | 'noTeam', string>;

  const scope = () => ({ userId: seed.users.author, tenantId: seed.tenantId, teamIds: [seed.teams.open] });
  const list = (more: Partial<MemoryListOptions> = {}) =>
    ({ includeContent: false, limit: 50, offset: 0, tenantId: seed.tenantId, ...more }) as MemoryListOptions;
  const names = (rows: Array<{ title: string | null }>) => rows.map((row) => row.title).sort();
  const everyMemory = () => ctx.prisma.memory.findMany({ where: { tenant_id: seed.tenantId }, orderBy: { id: 'asc' } });

  beforeEach(async () => {
    embedded.length = 0;
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['author'],
      teams: ['closed', 'open'],
      memberships: [{ user: 'author', team: 'closed' }, { user: 'author', team: 'open' }],
    });
    const prisma = ctx.prisma as unknown as PrismaService;
    repository = new MemoriesRepository(prisma);
    service = new MemoriesService(repository, {} as never, {} as never, {} as never);
    links = new MemorySkillLinkService(repository, new MemorySkillLinksRepository(prisma), service, { canReadSkill: async () => true } as never, prisma);
    const row = (title: string, more: object) =>
      insertMemoryRow(ctx, {
        user_id: seed.users.author, title, content: `text of ${title}`, sector: 'preferences', pinned: true,
        created_at: ago(400), last_accessed: ago(300), ...more,
      });
    ids = {
      closed: await row('closed', { scope: 'team', team_id: seed.teams.closed }),
      open: await row('open', { scope: 'team', team_id: seed.teams.open }),
      personal: await row('personal', {}),
      personalInTeam: await row('personalInTeam', { team_id: seed.teams.closed }),
      noTeam: await row('noTeam', { scope: 'team', team_id: null }),
    };
    await ctx.prisma.team.update({ where: { id: seed.teams.closed }, data: { deleted_at: new Date() } });
  });

  afterEach(async () => {
    if (originalMode === undefined) delete process.env.MEMORY_RETENTION_MODE;
    else process.env.MEMORY_RETENTION_MODE = originalMode;
    await ctx.cleanup();
  });

  const LEFT = ['noTeam', 'open', 'personal', 'personalInTeam'];

  it('the lists, the total and the preferences leave it out, also with a search text', async () => {
    const author = seed.users.author;
    expect(names(await repository.list(author, list()))).toEqual(LEFT);
    expect(names(await repository.list(author, list({ query: 'text of' })))).toEqual(LEFT);
    expect(names(await repository.listIncludingArchived(author, list({ sectors: ['preferences'] })))).toEqual(LEFT);
    await expect(repository.countList(author, list())).resolves.toBe(4);
    expect(names((await service.getPreferencesBriefing(author, seed.tenantId)).items)).toEqual(LEFT);

    await ctx.prisma.team.update({ where: { id: seed.teams.closed }, data: { deleted_at: null } });
    await expect(repository.countList(author, list())).resolves.toBe(5);
  });

  it('to open, edit, delete or link it answers 404 and changes nothing; the personal ones work as before', async () => {
    const before = await everyMemory();
    const requests: Record<string, (id: string) => Promise<unknown>> = {
      open: (id) => service.getReadable(scope(), id),
      edit: (id) => service.update(scope(), id, { priority_score: 0.9 } as never),
      'count an access': (id) => service.updateAccessCount(scope(), id),
      'list its links': (id) => links.getMemorySkillLinks(scope(), id),
      link: (id) => links.createLink(scope(), id, { skill_id: 'any' } as never),
      delete: (id) => service.delete(scope(), id),
    };
    for (const [name, run] of Object.entries(requests)) {
      const answer = await run(ids.closed).then(() => 'answered', (error) => error.status);
      expect([name, answer]).toEqual([name, 404]);
    }
    expect(await everyMemory()).toEqual(before);
    await expect(repository.getOwnedEmbeddingState(seed.users.author, seed.tenantId, ids.closed)).resolves.toBeNull();

    await expect(service.update(scope(), ids.personal, { priority_score: 0.9 } as never)).resolves.toBeDefined();
    await expect(service.delete(scope(), ids.personalInTeam)).resolves.toBeDefined();
  });

  it('the index of missing vectors never sends its text to the provider', async () => {
    const embeddings = {
      activeVersion: 'v1',
      embedDocumentDual: async (text: string) => {
        embedded.push(text);
        return { v1: { embedding: VECTOR, model: 'test-model' }, v2: null };
      },
    };
    const controller = new EmbeddingsController(embeddings as never, new EmbeddingsRepository(ctx.prisma as unknown as PrismaService));
    await expect(controller.indexMemories({ user: scope() })).resolves.toEqual({ indexed: 4 });
    expect(embedded).toHaveLength(4);
    expect(embedded.join('\n')).not.toMatch(/text of closed/);
  });

  it('the retention job leaves it as it is (BR-09)', async () => {
    process.env.MEMORY_RETENTION_MODE = 'archive';
    await ctx.prisma.memory.updateMany({ where: { tenant_id: seed.tenantId }, data: { sector: 'knowledge', pinned: false } });
    const config = { get: () => undefined } as unknown as ConfigService;
    await new MemoryRetentionService(ctx.prisma as unknown as PrismaService, config).archiveStaleMemories();
    const archived = (await everyMemory()).filter((row) => row.archived_at !== null);
    expect(names(archived)).toEqual(LEFT);
  });
});
