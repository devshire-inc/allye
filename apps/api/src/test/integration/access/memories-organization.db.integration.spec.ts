import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import request from 'supertest';
import { JwtService } from '../../../access/jwt/jwt.service.js';
import { PatService } from '../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { clearAllUserContext } from '../../../common/cache/user-context.cache.js';
import { createValidationPipe } from '../../../common/http/api-error.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { EmbeddingsController } from '../../../modules/embeddings/embeddings.controller.js';
import { EmbeddingsService } from '../../../modules/embeddings/embeddings.service.js';
import {
  EmbeddingsRepository,
  buildMemoryEmbeddingText,
  embeddedTextHash,
} from '../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { ConflictResolverService } from '../../../modules/memories/conflict-resolver.service.js';
import { MemoriesRepository } from '../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../modules/memories/infrastructure/memory-relations.repository.js';
import { MemorySkillLinksRepository } from '../../../modules/memories/infrastructure/memory-skill-links.repository.js';
import { MemoriesController } from '../../../modules/memories/memories.controller.js';
import { MemoriesService } from '../../../modules/memories/memories.service.js';
import { MemoryGraphService } from '../../../modules/memories/memory-graph.service.js';
import { MemoryScopeGuard } from '../../../modules/memories/memory-scope.guard.js';
import { MemorySkillLinkService } from '../../../modules/memories/memory-skill-link.service.js';
import { RelocationService } from '../../../modules/memories/relocation.service.js';
import { SectorClassifierService } from '../../../modules/memories/sector-classifier.service.js';
import { SmartMemoryService } from '../../../modules/memories/smart-memory.service.js';
import { SkillsService } from '../../../modules/skills/skills.service.js';
import { createMockI18nService } from '../../mocks.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedUserTenantMembership } from './hook-credentials-db.harness.js';

/**
 * ALY-331 AC-01, AC-05, BR-01 on real PostgreSQL and over HTTP: one person wrote memories in organization A and in B.
 * The guard, tokens, controllers, services and repositories are real; the embedding provider, the sector classifier and
 * the skills view rule are stood in. Needs the disposable loopback *_oauth_test database; a skipped run is never evidence.
 */
// ciOnly
// The access tokens of this file have no scopes, like the ones from before scopes existed.
Object.assign(process.env, { PAT_REQUIRE_SCOPES: 'false', PAT_LEGACY_FULL_ACCESS_UNTIL: '2999-01-01T00:00:00Z' });

describeDb('memories stay in their own organization (ALY-331)', () => {
  const prisma = new PrismaService();
  const tracker = createHookSeedTracker();
  const pats = new PatService(prisma, new PlanLimitsService(prisma));
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const settings: Record<string, string> = {
    API_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    API_JWT_KID: 'memories-organization-test',
  };
  const jwt = new JwtService({ get: (key: string) => settings[key] } as unknown as ConfigService);
  const vector = Array.from({ length: 768 }, (_, i) => (i + 1) / 1000);
  const embeddings = {
    activeVersion: 'v1',
    embedDocumentDual: jest.fn(async (_text: string) => ({ v1: { embedding: vector, model: 'test-model', dimensions: 768 }, v2: null })),
    recordV2WriteFailure: jest.fn(),
  };
  const environment = { ...process.env };
  const memories = new MemoriesRepository(prisma);
  const relations = new MemoryRelationsRepository(prisma);
  const links = new MemorySkillLinksRepository(prisma);
  const vectors = new EmbeddingsRepository(prisma, { get: () => undefined } as never);

  let app: INestApplication;
  let person: string;
  let a: string;
  let b: string;
  let teamOfA: string;
  let teamOfB: string;
  let ofA: { personal: string; team: string };
  let ofB: string;
  let skill: string;

  const session = (tenantId: string) =>
    jwt.sign({
      sub: person,
      email: 'p@example.invalid',
      name: 'P',
      tenantId,
      auth_time: Math.floor(Date.now() / 1000) - 100,
      mfaVerifiedAt: new Date().toISOString(),
    });
  const accessToken = async (tenantId: string) => (await pats.create(person, tenantId, { name: 'ci' } as never)).token;
  const send = (token: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
    const call = request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${token}`);
    return body ? call.send(body) : call;
  };
  const remember = async (tenant_id: string, title: string, team_id?: string) =>
    (
      await prisma.memory.create({
        data: { user_id: person, tenant_id, title, content: `text of ${title}`, tags: ['shared'], ...(team_id && { scope: 'team', team_id }) },
      })
    ).id;
  const rowsOfA = () =>
    prisma.$queryRaw`SELECT to_jsonb(m) AS row FROM memories m WHERE m.tenant_id = ${a} ORDER BY m.id` as Promise<unknown[]>;
  const linksOfA = () => prisma.memorySkillLink.findMany({ where: { memory: { tenant_id: a } }, orderBy: { id: 'asc' } });
  const teamOf = async (tenant_id: string, prefix: string) => {
    const team = await prisma.team.create({ data: { id: randomUUID(), tenant_id, name: prefix, prefix } });
    await prisma.teamMember.create({ data: { user_id: person, team_id: team.id } });
    return team.id;
  };

  beforeAll(async () => {
    await prisma.$connect();
    Object.assign(process.env, { PAT_LEGACY_FULL_ACCESS_UNTIL: '2999-01-01T00:00:00Z' });
    const module = await Test.createTestingModule({
      controllers: [MemoriesController, EmbeddingsController],
      providers: [
        MemoriesService,
        MemoryGraphService,
        MemorySkillLinkService,
        RelocationService,
        { provide: MemoriesRepository, useValue: memories },
        { provide: MemoryRelationsRepository, useValue: relations },
        { provide: MemorySkillLinksRepository, useValue: links },
        { provide: EmbeddingsRepository, useValue: vectors },
        { provide: EmbeddingsService, useValue: embeddings },
        { provide: SmartMemoryService, useValue: {} },
        { provide: ConflictResolverService, useValue: {} },
        { provide: SectorClassifierService, useValue: { classifySector: async () => ({ sector: 'decisions', confidence: 1, source: 'llm' }) } },
        { provide: SkillsService, useValue: { canReadSkill: async () => true } },
        { provide: PrismaService, useValue: prisma },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue(new AuthGuard(jwt, pats, prisma, { listMfaFactors: async () => ({ factors: [] }) } as never, new Reflector()))
      .overrideGuard(MemoryScopeGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    await app.init();
  });

  beforeEach(async () => {
    for (const level of ['logInfo', 'logWarn'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    embeddings.embedDocumentDual.mockClear();
    clearAllUserContext();
    const inA = await seedUserTenantMembership(prisma, tracker);
    person = inA.userId;
    a = inA.tenantId;
    b = (await seedUserTenantMembership(prisma, tracker, { userId: person })).tenantId;
    [teamOfA, teamOfB] = [await teamOf(a, 'AT'), await teamOf(b, 'BT')];
    ofA = { personal: await remember(a, 'personal of A'), team: await remember(a, 'team of A', teamOfA) };
    ofB = await remember(b, 'personal of B');
    skill = (
      await prisma.skill.create({
        data: { name: 'Shared', slug: `shared-${randomUUID()}`, content: 'x', category: 'other', author_id: person, scope: 'personal' } as never,
      })
    ).id;
    for (const memory_id of [ofA.personal, ofA.team, ofB]) {
      await prisma.memorySkillLink.create({ data: { memory_id, skill_id: skill, created_by: person } });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    process.env = environment;
    const [inTenants, byPerson] = [{ tenant_id: { in: [...tracker.tenantIds] } }, { in: [...tracker.userIds] }];
    await prisma.memory.deleteMany({ where: { user_id: byPerson } });
    await prisma.skill.deleteMany({ where: { author_id: byPerson } });
    await prisma.teamMember.deleteMany({ where: { team: inTenants } });
    await prisma.team.deleteMany({ where: inTenants });
    await prisma.authPat.deleteMany({ where: { user_id: byPerson } });
    await cleanupHookSeeds(prisma, tracker);
    await app?.close();
    await prisma.$disconnect();
  });

  describe.each(['active', 'suspended'] as const)('while the person is %s in A', (statusInA) => {
    beforeEach(() => prisma.tenantUser.updateMany({ where: { tenant_id: a, user_id: person }, data: { status: statusInA } }));

    it.each([
      ['an access token', accessToken],
      ['a web session', session],
    ])('BR-01: %s of B lists only the memories of B', async (_kind, credential) => {
      const token = await credential(b);

      for (const filter of ['', '&include_team=true', '&scope=personal', '&sectors=knowledge', '&orphans=true', '&query=text', '&tags=shared']) {
        const answer = await send(token, 'get', `/memories?content=true${filter}`).expect(200);
        expect([filter, answer.body.map((m: { id: string }) => m.id), answer.headers['x-total-count']]).toEqual([filter, [ofB], '1']);
      }
      expect((await send(token, 'get', '/memories?scope=team').expect(200)).body).toEqual([]);
      const candidates = (await send(token, 'get', '/memories/relocation-candidates').expect(200)).body;
      expect([candidates.candidates.map((m: { id: string }) => m.id), candidates.total]).toEqual([[ofB], 1]);
      expect((await send(token, 'get', '/memories/stats').expect(200)).body).toMatchObject({ total: 1, active: 1 });
      expect((await send(token, 'get', '/memories/graph').expect(200)).body.nodes.map((n: { id: string }) => n.id)).toEqual([ofB]);
    });

    it.each([
      ['an access token', accessToken],
      ['a web session', session],
    ])('BR-01: %s of B gets 404 on every route of a memory of A, and nothing of A changes', async (kind, credential) => {
      const token = await credential(b);
      const before = [await rowsOfA(), await linksOfA()];

      for (const id of [ofA.personal, ofA.team]) {
        const requests: Array<[Parameters<typeof send>[1], string, object?]> = [
          ['get', `/memories/${id}?content=true`],
          ['patch', `/memories/${id}`, { title: 'changed' }],
          ['patch', `/memories/${id}`, { tags: ['changed'] }],
          ['delete', `/memories/${id}`],
          ['post', `/memories/${id}/access`],
          ['get', `/memories/${id}/graph`],
          ['get', `/memories/${id}/relations`],
          ['get', `/memories/${id}/skill-links`],
          ['post', `/memories/${id}/skill-links`, { skill_id: skill }],
          ['patch', `/memories/${id}/skill-links/${skill}`, { strength: 0.9 }],
          ['delete', `/memories/${id}/skill-links/${skill}`],
          ['post', '/memories/relocation-candidates/apply', { relocations: [ofB, id].map((memoryId) => ({ memoryId, sector: 'decisions', teamId: teamOfB })) }],
        ];
        for (const [method, path, body] of requests) {
          const { status } = await send(token, method, path, body);
          // a delete asks for step-up first, which no access token can give
          const refused = method === 'delete' && path === `/memories/${id}` && kind === 'an access token' ? 403 : 404;
          expect([method, path, status]).toEqual([method, path, refused]);
        }
      }

      expect([await rowsOfA(), await linksOfA()]).toEqual(before);
      // the batch with a memory of A is refused before its first item
      expect(await prisma.memory.findUniqueOrThrow({ where: { id: ofB } })).toMatchObject({ scope: 'personal', team_id: null });
    });

    it('BR-01: indexing in B sends no text of A to the provider and writes no vector of A', async () => {
      const before = await rowsOfA();

      const answer = await send(await accessToken(b), 'post', '/embeddings/index/memories').expect(201);

      expect(answer.body).toEqual({ indexed: 1 });
      expect(embeddings.embedDocumentDual.mock.calls.map(([text]) => text)).toEqual([
        buildMemoryEmbeddingText('personal of B', 'text of personal of B'),
      ]);
      expect(await rowsOfA()).toEqual(before);
    });
  });

  it('the same routes still work in the own organization', async () => {
    const token = await session(a);
    const listed = (await send(token, 'get', '/memories').expect(200)).body.map((m: { id: string }) => m.id);
    expect(listed.sort()).toEqual([ofA.personal, ofA.team].sort());
    await send(token, 'patch', `/memories/${ofA.team}`, { title: 'renamed' }).expect(200);
    await send(token, 'patch', `/memories/${ofA.personal}/skill-links/${skill}`, { strength: 0.9 }).expect(200);
    await send(token, 'delete', `/memories/${ofA.personal}`).expect(200);
    expect(await prisma.memory.findMany({ where: { tenant_id: a }, select: { id: true, title: true } })).toEqual([{ id: ofA.team, title: 'renamed' }]);
  });

  describe('each author-only repository call', () => {
    const title = 'personal of A';
    const content = `text of ${title}`;
    const newVector = { embedding: vector, model: 'test-model' };
    const guarded = { ...newVector, expectedContentHash: embeddedTextHash(title, content) };
    const changed = { kind: 'write' as const, content: 'changed', tags: [] };
    /** Every call names a memory of A; `none` is what it answers when nothing matched. */
    const calls = (): Array<[string, (tenantId: string) => Promise<unknown>, unknown]> => [
      ['getOwned', (t) => memories.getOwned(person, t, ofA.personal), null],
      ['getOwnedEmbeddingState', (t) => memories.getOwnedEmbeddingState(person, t, ofA.personal), null],
      ['findManyByIds', (t) => memories.findManyByIds(person, t, [ofA.personal]), []],
      ['update of the text', (t) => memories.update(person, t, ofA.personal, { title: 'x' }), 'refused'],
      ['update of a field', (t) => memories.update(person, t, ofA.personal, { priority_score: 0.9 }), 'refused'],
      ['updateWithEmbedding', (t) => memories.updateWithEmbedding(person, t, ofA.personal, { title: 'x' }, newVector, { title, content }), 'refused'],
      ['updateAccessCount', (t) => memories.updateAccessCount(person, t, ofA.personal), 'refused'],
      ['invalidate', (t) => prisma.$transaction((tx) => memories.invalidate(tx, person, t, ofA.personal, ofB)), 0],
      ['updateAggregatedLocked', (t) => memories.updateAggregatedLocked(person, t, ofA.personal, () => changed), { kind: 'not_found' }],
      ['relocateToTeam', (t) => memories.relocateToTeam(person, t, ofA.personal, { sector: 'decisions', teamId: teamOfB, pinned: false }), null],
      ['delete', (t) => memories.delete(person, t, ofA.personal), 'refused'],
      [
        'relation from B to A',
        (t) => relations.createMany(person, t, [{ source_id: ofB, target_id: ofA.team, relation_type: 'similar', strength: 1, created_by: 'test' }]),
        0,
      ],
      [
        'relation from A to B',
        (t) => relations.createMany(person, t, [{ source_id: ofA.personal, target_id: ofB, relation_type: 'similar', strength: 1, created_by: 'test' }]),
        0,
      ],
      ['skill link create', (t) => links.create(person, t, { memory_id: ofA.personal, skill_id: skill, strength: 0.9, created_by: person }), null],
      ['skill link createMany', (t) => links.createMany(person, t, [{ memory_id: ofA.personal, skill_id: skill, created_by: person }]), { count: 0 }],
      ['skill link updateStrength', (t) => links.updateStrength(person, t, ofA.personal, skill, 0.9), { count: 0 }],
      ['skill link delete', (t) => links.delete(person, t, ofA.personal, skill), { count: 0 }],
      ['skill links of memories', (t) => links.findByMemories([ofA.personal], person, t), []],
      ['updateMemoryEmbedding', (t) => vectors.updateMemoryEmbedding(person, t, ofA.personal, guarded), 0],
      ['updateMemoryEmbeddingV2', (t) => vectors.updateMemoryEmbeddingV2(person, t, ofA.personal, guarded), 0],
    ];

    it('BR-01: matches nothing of A with the organization B, and refuses an empty organization', async () => {
      const before = [await rowsOfA(), await linksOfA()];
      for (const [name, run, none] of calls()) {
        expect([name, await run(b).catch(() => 'refused')]).toEqual([name, none]);
        expect([name, await run('').then(() => 'answered', () => 'refused')]).toEqual([name, 'refused']);
      }
      for (const read of [
        () => memories.list(person, { includeContent: true, limit: 10, offset: 0, tenantId: null }),
        () => memories.countList(person, { includeContent: false, limit: 10, offset: 0, tenantId: null }),
        () => memories.getStats(person, [], null),
        () => memories.listTagNames(person, [], null),
        () => memories.getVisible({ userId: person, tenantId: null, teamIds: [] }, ofA.personal),
        () => memories.listRelocationCandidates(person, null, { limit: 10, offset: 0 }),
        () => vectors.getMemoriesWithoutEmbedding(person, ''),
      ]) {
        await expect((async () => read())()).rejects.toThrow(/organization|tenant/i);
      }
      expect([await rowsOfA(), await linksOfA()]).toEqual(before);
      expect(await prisma.memoryRelation.count({ where: { source: { user_id: person } } })).toBe(0);
    });
  });
});
