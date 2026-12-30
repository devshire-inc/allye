import { Test } from '@nestjs/testing';
import { ClientModule, ModuleAction } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import {
  MemoryDbContext,
  createMemoryDbContext,
  describeFor,
  describeMemoryDb,
  insertMemoryRow,
  memoryDbMode,
  memoryTestDatabaseUrl,
  overridePrismaWith,
  seedMemoryAccessGroup,
  seedMemoryTenant,
  setSearchVector,
} from './harness.js';

const LOCAL = 'postgresql://postgres:pw@127.0.0.1:5432/memories_oauth_test';

/** An env object that fails the test if anything reads DATABASE_URL from it. */
function envForbiddingDatabaseUrl(values: Record<string, string>): NodeJS.ProcessEnv {
  return new Proxy(values, {
    get(target, key) {
      if (key === 'DATABASE_URL') throw new Error('DATABASE_URL was read');
      return target[key as string];
    },
    has(target, key) {
      if (key === 'DATABASE_URL') throw new Error('DATABASE_URL was read');
      return key in target;
    },
  }) as NodeJS.ProcessEnv;
}

describe('memories real-DB harness guard (AC-33)', () => {
  it('returns undefined when OAUTH_DATABASE_URL is missing, even if DATABASE_URL is set', () => {
    expect(memoryTestDatabaseUrl({ DATABASE_URL: LOCAL })).toBeUndefined();
    expect(memoryTestDatabaseUrl({})).toBeUndefined();
  });

  it('never reads DATABASE_URL', () => {
    expect(memoryTestDatabaseUrl(envForbiddingDatabaseUrl({ OAUTH_DATABASE_URL: LOCAL }))).toBe(LOCAL);
    expect(memoryTestDatabaseUrl(envForbiddingDatabaseUrl({}))).toBeUndefined();
    expect(memoryDbMode(envForbiddingDatabaseUrl({ CI: 'true' }))).toBe('fail');
  });

  it.each([
    'postgresql://postgres:pw@127.0.0.1:5432/memories_test',
    'postgres://postgres:pw@[::1]:5432/memories_oauth_test',
    'postgresql://postgres:pw@localhost/x_test',
    'postgresql://postgres:pw@127.0.0.1:5432/x_test?schema=public&connection_limit=5&connect_timeout=10&pool_timeout=10&sslmode=disable&statement_cache_size=0',
  ])('accepts the loopback *_test database %s', (url) => {
    expect(memoryTestDatabaseUrl({ OAUTH_DATABASE_URL: url })).toBe(url);
  });

  it.each([
    ['a non-loopback host', 'postgresql://postgres:pw@db.example.com:5432/memories_test'],
    ['a private-network host', 'postgresql://postgres:pw@10.0.0.5:5432/memories_test'],
    ['a loopback-looking subdomain', 'postgresql://postgres:pw@localhost.example.com/memories_test'],
    ['a database without the _test suffix', 'postgresql://postgres:pw@127.0.0.1:5432/memories'],
    ['a database with _test only in the middle', 'postgresql://postgres:pw@127.0.0.1:5432/memories_test_prod'],
    ['a non-postgres protocol', 'mysql://root:pw@127.0.0.1:3306/memories_test'],
    ['an unparsable URL', 'not a url'],
    ['a host query parameter', 'postgresql://postgres:pw@localhost:5432/x_test?host=db.example.com'],
    ['a hostaddr query parameter', 'postgresql://postgres:pw@127.0.0.1:5432/x_test?hostaddr=10.0.0.5'],
    ['an upper-case HOST query parameter', 'postgresql://postgres:pw@127.0.0.1:5432/x_test?HOST=db.example.com'],
    ['a unix-socket host query parameter', 'postgresql://postgres:pw@127.0.0.1:5432/x_test?host=/var/run/postgresql'],
    ['a host parameter after an allowed one', 'postgresql://postgres:pw@127.0.0.1:5432/x_test?schema=public&host=db.example.com'],
    ['an unknown query parameter', 'postgresql://postgres:pw@127.0.0.1:5432/x_test?options=-c%20search_path%3Dprod'],
  ])('refuses %s', (_label, url) => {
    expect(() => memoryTestDatabaseUrl({ OAUTH_DATABASE_URL: url })).toThrow(/Refusing/);
  });

  it('runs with a URL, fails in CI without one, and skips locally without one', () => {
    expect(memoryDbMode({ OAUTH_DATABASE_URL: LOCAL })).toBe('run');
    expect(memoryDbMode({ OAUTH_DATABASE_URL: LOCAL, CI: 'true' })).toBe('run');
    expect(memoryDbMode({ CI: 'true' })).toBe('fail');
    expect(memoryDbMode({ DATABASE_URL: LOCAL, CI: 'true' })).toBe('fail');
    expect(memoryDbMode({})).toBe('skip');
    expect(memoryDbMode({ DATABASE_URL: LOCAL })).toBe('skip');
  });

  it('maps run to describe, skip to describe.skip, and fail to a describe with one failing test', () => {
    const registered: Array<{ name: string; fn: () => unknown }> = [];
    const suites: string[] = [];
    const fakeDescribe = Object.assign(
      (name: string, body: () => void) => {
        suites.push(name);
        body();
      },
      { skip: () => undefined },
    ) as unknown as jest.Describe;
    const fakeIt = ((name: string, fn: () => unknown) => {
      registered.push({ name, fn });
    }) as unknown as jest.It;
    const api = { describe: fakeDescribe, it: fakeIt };

    expect(describeFor('run', api)).toBe(fakeDescribe);
    expect(describeFor('skip', api)).toBe(fakeDescribe.skip);

    const failing = describeFor('fail', api);
    expect(failing).not.toBe(fakeDescribe);
    failing('memories db suite', () => {
      throw new Error('the real body must not run in fail mode');
    });
    expect(suites).toEqual(['memories db suite']);
    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe('requires OAUTH_DATABASE_URL in CI');
    expect(() => registered[0].fn()).toThrow(/OAUTH_DATABASE_URL is required/);
  });

  it('refuses to create a context without a URL or on a refused URL, before connecting', async () => {
    await expect(createMemoryDbContext({})).rejects.toThrow(/OAUTH_DATABASE_URL is required/);
    await expect(
      createMemoryDbContext({ OAUTH_DATABASE_URL: 'postgresql://postgres:pw@db.example.com/memories_test' }),
    ).rejects.toThrow(/Refusing/);
  });
});

describeMemoryDb('memories real-DB harness (pgvector Postgres)', () => {
  let ctx: MemoryDbContext;
  let other: MemoryDbContext | undefined;

  beforeEach(async () => {
    ctx = await createMemoryDbContext();
  });

  afterEach(async () => {
    // Both cleanups always run; the first failure is reported after both settle.
    const results = await Promise.allSettled([ctx?.cleanup(), other?.cleanup()]);
    other = undefined;
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  });

  it('runs on a database with the pgvector extension', async () => {
    const rows = await ctx.prisma.$queryRaw<Array<{ extname: string }>>`
      SELECT extname FROM pg_extension WHERE extname = 'vector'`;
    expect(rows).toHaveLength(1);
  });

  it('seeds an isolated tenant and inserts a memory with a bound vector and a search vector', async () => {
    const seed = await seedMemoryTenant(ctx, {
      users: ['alice', 'bob'],
      teams: ['core'],
      memberships: [{ user: 'alice', team: 'core', role: 'owner' }, { user: 'bob', team: 'core' }],
    });
    expect(await ctx.prisma.teamMember.count({ where: { team_id: seed.teams.core } })).toBe(2);
    expect(await ctx.prisma.tenantUser.count({ where: { tenant_id: ctx.tenantId } })).toBe(2);

    const embedding = Array.from({ length: 768 }, (_, i) => (i % 7) / 7);
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.alice,
      team_id: seed.teams.core,
      scope: 'team',
      title: 'Harness title',
      content: 'harness content',
      tags: ['Alpha'],
      embedding,
    });
    await setSearchVector(ctx, id);

    const [row] = await ctx.prisma.$queryRaw<Array<{ dims: number; matches: boolean; tenant_id: string }>>`
      SELECT vector_dims(embedding) AS dims,
             search_vector @@ plainto_tsquery('simple', 'harness') AS matches,
             tenant_id
        FROM memories WHERE id = ${id}`;
    expect(row).toEqual({ dims: 768, matches: true, tenant_id: ctx.tenantId });
  });

  it('inserts aged and accessed rows with explicit bookkeeping columns', async () => {
    const seed = await seedMemoryTenant(ctx, { users: ['u'], teams: [], memberships: [] });
    const aged = new Date('2025-01-02T03:04:05.000Z');
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.u,
      content: 'aged',
      created_at: aged,
      last_accessed: aged,
      access_count: 7,
      embedded_at: aged,
      embedding_model: 'test-model',
      invalidated_at: aged,
      invalidated_by: 'superseded-by-test',
    });
    const row = await ctx.prisma.memory.findUniqueOrThrow({ where: { id } });
    expect(row).toEqual(
      expect.objectContaining({
        tenant_id: ctx.tenantId,
        created_at: aged,
        last_accessed: aged,
        access_count: 7,
        embedded_at: aged,
        embedding_model: 'test-model',
        invalidated_at: aged,
        invalidated_by: 'superseded-by-test',
      }),
    );

    const plain = await ctx.prisma.memory.findUniqueOrThrow({
      where: { id: await insertMemoryRow(ctx, { user_id: seed.users.u, content: 'plain' }) },
    });
    expect(plain).toEqual(
      expect.objectContaining({ access_count: 0, embedded_at: null, embedding_model: 'gemini-embedding-001', invalidated_by: null }),
    );
  });

  it('seeds tenant-scoped access groups with permission rows assigned to seeded users', async () => {
    const seed = await seedMemoryTenant(ctx, { users: ['alice', 'bob'], teams: [], memberships: [] });
    const groupId = await seedMemoryAccessGroup(ctx, seed, {
      name: 'Readers',
      permissions: [
        { module: ClientModule.skills, action: ModuleAction.select },
        { module: ClientModule.projects, action: ModuleAction.update },
      ],
      members: ['alice'],
    });
    const group = await ctx.prisma.accessGroup.findUniqueOrThrow({
      where: { id: groupId },
      include: { group_permissions: true, tenant_users: { include: { user: true } } },
    });
    expect(group.tenant_id).toBe(ctx.tenantId);
    expect(group.group_permissions).toHaveLength(2);
    expect(group.tenant_users.map((link) => link.user.user_id)).toEqual([seed.users.alice]);
  });

  it('opens a second, independent connection', async () => {
    const second = ctx.second();
    expect(second).not.toBe(ctx.prisma);
    const [row] = await second.$queryRaw<Array<{ one: number }>>`SELECT 1::int AS one`;
    expect(row.one).toBe(1);
  });

  it('wires Nest providers to the context client', async () => {
    const moduleRef = await overridePrismaWith(
      Test.createTestingModule({ providers: [PrismaService] }),
      ctx,
    ).compile();
    expect(moduleRef.get(PrismaService)).toBe(ctx.prisma);
    await moduleRef.close();
  });

  it('cleans up only its own tenant: memories, relations, skills with their child rows, access groups, teams, tenant and users', async () => {
    other = await createMemoryDbContext();
    const spec = { users: ['u', 'v'], teams: ['t'], memberships: [{ user: 'u', team: 't' }] };
    // Seeded concurrently: both race on the shared plan upsert (P2002 must be tolerated).
    const [mine, theirs] = await Promise.all([seedMemoryTenant(ctx, spec), seedMemoryTenant(other, spec)]);
    const u = mine.users.u;
    const groupId = await seedMemoryAccessGroup(ctx, mine, {
      name: 'G',
      permissions: [{ module: ClientModule.skills, action: ModuleAction.select }],
      members: ['u', 'v'],
    });

    const a = await insertMemoryRow(ctx, { user_id: u, content: 'a' });
    const b = await insertMemoryRow(ctx, { user_id: u, content: 'b', team_id: mine.teams.t, scope: 'team' });
    await ctx.prisma.memoryRelation.create({
      data: { source_id: a, target_id: b, relation_type: 'similar', strength: 0.5, created_by: 'test' },
    });

    const p = ctx.prisma;
    const digest = 'a'.repeat(64);
    const skill = await p.skill.create({
      data: { scope: 'team', tenant_id: ctx.tenantId, team_id: mine.teams.t, author_id: u, name: 'S', slug: `s-${ctx.tenantId}` },
    });
    const revision = await p.skillRevision.create({
      data: { skill_id: skill.id, revision_number: 1, name: 'S', content: 'c', category: 'other', content_digest: digest, created_by: u },
    });
    await p.skill.update({ where: { id: skill.id }, data: { approved_revision_id: revision.id } });
    const fork = await p.skill.create({
      data: {
        scope: 'personal', tenant_id: ctx.tenantId, author_id: mine.users.v, name: 'F', slug: `f-${ctx.tenantId}`,
        forked_from_id: skill.id, forked_from_revision_id: revision.id,
      },
    });
    await p.skillRevisionIntegrity.create({
      data: {
        revision_id: revision.id, digest_algorithm: 'sha256', canonical_hash: digest, canonicalization_version: 'v1',
        canonical_skill_contract_version: 'v1', calculated_at: new Date(),
      },
    });
    await p.skillRevisionRiskFinding.create({
      data: { revision_id: revision.id, code: 'X', severity: 'low', evidence: {}, blocking: false },
    });
    await p.skillRevisionArtifact.create({
      data: { revision_id: revision.id, package_digest: digest, manifest: {}, validation_result: {} },
    });
    await p.skillRevisionArtifactFile.create({
      data: { revision_id: revision.id, path: 'SKILL.md', content: Buffer.from('c'), byte_length: 1, sha256: digest },
    });
    await p.skillSubmission.create({
      data: {
        skill_id: skill.id, revision_id: revision.id, submitter_id: u, decided_by: mine.users.v, owner_id: u,
        tenant_id: ctx.tenantId, scope: 'team', name: 'S', content: 'c', version: '1.0.0', content_digest: digest,
      },
    });
    await p.skillDistribution.create({
      data: {
        skill_id: skill.id, release_id: revision.id, previous_release_id: revision.id, runtime: 'r', target: 't',
        expected_hash: digest, base_observed_hash: digest, idempotency_key: 'k', requested_by: u, origin: 'test',
      },
    });
    await p.skillMaintainerGrant.create({ data: { skill_id: skill.id, user_id: mine.users.v, granted_by: u } });
    await p.skillMaintainerGrantAudit.create({
      data: { skill_id: skill.id, maintainer_user_id: mine.users.v, actor_user_id: u, action: 'grant' },
    });
    await p.skillCorrelation.create({ data: { skill_a_id: skill.id, skill_b_id: fork.id, created_by: u } });
    await p.memorySkillLink.create({ data: { memory_id: a, skill_id: skill.id, created_by: u } });
    const kept = await insertMemoryRow(other, { user_id: theirs.users.u, content: 'kept' });

    await ctx.cleanup();

    const q = other.prisma;
    expect(await q.memory.count({ where: { id: { in: [a, b] } } })).toBe(0);
    expect(await q.memoryRelation.count({ where: { source_id: a } })).toBe(0);
    expect(await q.memorySkillLink.count({ where: { memory_id: a } })).toBe(0);
    expect(await q.skill.count({ where: { id: { in: [skill.id, fork.id] } } })).toBe(0);
    expect(await q.skillRevision.count({ where: { skill_id: skill.id } })).toBe(0);
    expect(await q.skillSubmission.count({ where: { skill_id: skill.id } })).toBe(0);
    expect(await q.skillDistribution.count({ where: { skill_id: skill.id } })).toBe(0);
    expect(await q.skillMaintainerGrantAudit.count({ where: { skill_id: skill.id } })).toBe(0);
    expect(await q.accessGroup.count({ where: { id: groupId } })).toBe(0);
    expect(await q.team.count({ where: { tenant_id: ctx.tenantId } })).toBe(0);
    expect(await q.tenant.count({ where: { id: ctx.tenantId } })).toBe(0);
    expect(await q.user.count({ where: { id: { in: [u, mine.users.v] } } })).toBe(0);

    expect(await q.memory.count({ where: { id: kept } })).toBe(1);
    expect(await q.tenant.count({ where: { id: other.tenantId } })).toBe(1);
    expect(await q.user.count({ where: { id: theirs.users.u } })).toBe(1);
  });
});
