import { randomUUID } from 'node:crypto';
import { HttpException, NotFoundException } from '@nestjs/common';
import { SkillScope } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { MemorySkillLinksRepository } from '../../../../modules/memories/infrastructure/memory-skill-links.repository.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoryVisibilityScope } from '../../../../modules/memories/domain/memory-access.policy.js';
import { SkillsRepository } from '../../../../modules/skills/infrastructure/skills.repository.js';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-36.13 (AC-20, AC-34): skill-link exposure against real Postgres. CI-only (skips without
 * OAUTH_DATABASE_URL). Real: Postgres, MemorySkillLinkService, MemorySkillLinksRepository,
 * MemoriesRepository/Service and SkillsService (its repository reads the real skills table, so
 * `canReadSkill` is the production view rule). Skills are inserted with ctx.prisma.
 *
 * Users: alice (author) and bob are in `team`; alice is also in `other`; carol is in the tenant
 * but in no team. Cases: 1 auto-link (personal never to a shared skill), 2 createLink on a memory
 * of someone else, 3 createLink to an unviewable skill (same 404 as a missing id), 4 listing,
 * 5 already-exposed links filtered on read (both directions), 6 repository write guard,
 * 7 no author identity on rows.
 */
describeMemoryDb('skill-link exposure (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let service: MemorySkillLinkService;
  let links: MemorySkillLinksRepository;

  const scopeOf = (user: string, teams: string[] = []): MemoryVisibilityScope => ({
    userId: seed.users[user],
    tenantId: seed.tenantId,
    teamIds: teams.map((t) => seed.teams[t]),
  });
  const ALICE = () => scopeOf('alice', ['team', 'other']);
  const BOB = () => scopeOf('bob', ['team']);
  const CAROL = () => scopeOf('carol');

  const token = () => `tk${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const skill = async (author: string, kind: SkillScope, name: string, team?: string) =>
    (
      await ctx.prisma.skill.create({
        data: {
          scope: kind,
          tenant_id: seed.tenantId,
          team_id: kind === 'team' ? seed.teams[team!] : null,
          author_id: seed.users[author],
          name,
          slug: `${name}-${randomUUID().slice(0, 6)}`,
        },
      })
    ).id;
  const personal = (user: string, tags: string[] = [], extra: Record<string, unknown> = {}) =>
    insertMemoryRow(ctx, { user_id: seed.users[user], content: `c-${randomUUID()}`, title: `t-${randomUUID().slice(0, 6)}`, tags, ...extra });
  const teamMemory = (user: string, team: string, tags: string[] = []) =>
    insertMemoryRow(ctx, {
      user_id: seed.users[user],
      content: `c-${randomUUID()}`,
      title: `t-${randomUUID().slice(0, 6)}`,
      tags,
      scope: 'team',
      team_id: seed.teams[team],
      sector: 'decisions',
    });
  const rawLink = (memory_id: string, skill_id: string, strength = 0.5) =>
    ctx.prisma.memorySkillLink.create({ data: { memory_id, skill_id, strength, created_by: 'system' } });
  const skillsOf = async (memory_id: string) =>
    (await ctx.prisma.memorySkillLink.findMany({ where: { memory_id }, select: { skill_id: true } })).map((l) => l.skill_id).sort();
  const caught = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return error as HttpException;
    }
    throw new Error('expected the call to throw');
  };

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['alice', 'bob', 'carol'],
      teams: ['team', 'other'],
      memberships: [
        { user: 'alice', team: 'team' },
        { user: 'bob', team: 'team' },
        { user: 'alice', team: 'other' },
      ],
    });
    const prisma = ctx.prisma as unknown as PrismaService;
    const memoriesRepo = new MemoriesRepository(prisma);
    const memoriesService = new MemoriesService(
      memoriesRepo,
      new MemoryRelationsRepository(prisma),
      {} as never,
      {} as never,
    );
    links = new MemorySkillLinksRepository(prisma);
    service = new MemorySkillLinkService(
      memoriesRepo,
      links,
      memoriesService,
      new SkillsService(new SkillsRepository(prisma)),
      prisma,
    );
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  describe('1. autoLinkSkills', () => {
    it('a personal memory is linked only to the author\'s personal skill, never to a shared one', async () => {
      const tag = token();
      const mine = await skill('alice', 'personal', `${tag}-mine`);
      await skill('alice', 'organization', `${tag}-org`);
      await skill('alice', 'team', `${tag}-team`, 'team');
      const memory = await personal('alice', [tag]);

      const created = await service.autoLinkSkills(ALICE(), memory, [tag]);

      expect(created).toBe(1);
      expect(await skillsOf(memory)).toEqual([mine]);
    });

    it('a team memory is linked to skills visible in that team, not to another team\'s skill', async () => {
      const tag = token();
      const mine = await skill('alice', 'personal', `${tag}-mine`);
      const teamSkill = await skill('alice', 'team', `${tag}-team`, 'team');
      const otherTeamSkill = await skill('alice', 'team', `${tag}-other`, 'other');
      const memory = await teamMemory('alice', 'team', [tag]);

      await service.autoLinkSkills(ALICE(), memory, [tag]);

      const linked = await skillsOf(memory);
      expect(linked).toEqual([mine, teamSkill].sort());
      expect(linked).not.toContain(otherTeamSkill);
    });

    it('a team memory links to an organization skill of the tenant, and a tenant member outside the team does not see the memory through it', async () => {
      const tag = token();
      const orgSkill = await skill('alice', 'organization', `${tag}-org`);
      const memory = await teamMemory('alice', 'team', [tag]);

      await service.autoLinkSkills(ALICE(), memory, [tag]);

      expect(await skillsOf(memory)).toEqual([orgSkill]);
      expect(await service.getSkillMemoryLinks(CAROL(), orgSkill)).toEqual([]);
      expect((await service.getSkillMemoryLinks(BOB(), orgSkill)).map((l) => l.memoryId)).toEqual([memory]);
    });

    it('a tag of % or _ is a plain character: it links no skill', async () => {
      const name = `${token()}-org`;
      await skill('alice', 'personal', name);
      await skill('alice', 'organization', `${name}-b`);
      const memory = await teamMemory('alice', 'team', ['%', '_', '\\']);

      expect(await service.autoLinkSkills(ALICE(), memory, ['%', '_', '\\'])).toBe(0);
      expect(await skillsOf(memory)).toEqual([]);
    });

    it('never links a skill the author cannot view any more (team left)', async () => {
      const tag = token();
      const teamSkill = await skill('alice', 'team', `${tag}-team`, 'team');
      const memory = await teamMemory('alice', 'team', [tag]);

      // The author's current scope no longer contains the team.
      await service.autoLinkSkills(scopeOf('alice', ['other']), memory, [tag]);

      expect(await skillsOf(memory)).not.toContain(teamSkill);
    });

    it('does not link another user\'s memory (actor guard in the statement)', async () => {
      const tag = token();
      await skill('bob', 'personal', `${tag}-bobs`);
      const aliceMemory = await personal('alice', [tag]);

      expect(await service.autoLinkSkills(BOB(), aliceMemory, [tag])).toBe(0);
      expect(await skillsOf(aliceMemory)).toEqual([]);
    });
  });

  describe('2. createLink on a memory the caller does not own', () => {
    it('a visible teammate memory is 403 and nothing is written', async () => {
      const s = await skill('bob', 'organization', `${token()}-org`);
      const aliceTeam = await teamMemory('alice', 'team');

      const error = await caught(service.createLink(BOB(), aliceTeam, { skill_id: s }));

      expect(error.getStatus()).toBe(403);
      expect(await skillsOf(aliceTeam)).toEqual([]);
    });

    it('an invisible memory is the same 404 as a nonexistent one and nothing is written', async () => {
      const s = await skill('bob', 'organization', `${token()}-org`);
      const alicePersonal = await personal('alice');

      const hidden = await caught(service.createLink(BOB(), alicePersonal, { skill_id: s }));
      const missing = await caught(service.createLink(BOB(), randomUUID(), { skill_id: s }));

      expect(hidden.getStatus()).toBe(404);
      expect(hidden.getStatus()).toBe(missing.getStatus());
      expect(hidden.getResponse()).toEqual(missing.getResponse());
      expect(await skillsOf(alicePersonal)).toEqual([]);
    });

    it('the owner links an organization skill', async () => {
      const s = await skill('bob', 'organization', `${token()}-org`);
      const memory = await personal('alice');

      const result = await service.createLink(ALICE(), memory, { skill_id: s });

      expect(result.skillId).toBe(s);
      expect(await skillsOf(memory)).toEqual([s]);
    });
  });

  describe('3. createLink to a skill the caller cannot view', () => {
    it('answers exactly like a nonexistent skill id (status and body) and writes nothing', async () => {
      const bobsPersonal = await skill('bob', 'personal', `${token()}-bobs`);
      const otherTeamSkill = await skill('alice', 'team', `${token()}-other`, 'other');
      const bobMemory = await personal('bob');
      const inactive = await skill('bob', 'organization', `${token()}-off`);
      await ctx.prisma.skill.update({ where: { id: inactive }, data: { is_active: false } });

      const missing = await caught(service.createLink(BOB(), bobMemory, { skill_id: randomUUID() }));
      const hidden = [
        await caught(service.createLink(scopeOf('bob', ['team']), bobMemory, { skill_id: otherTeamSkill })),
        await caught(service.createLink(CAROL(), await personal('carol'), { skill_id: bobsPersonal })),
        await caught(service.createLink(BOB(), bobMemory, { skill_id: inactive })),
      ];

      expect(missing).toBeInstanceOf(NotFoundException);
      for (const error of hidden) {
        expect(error.getStatus()).toBe(missing.getStatus());
        expect(error.getResponse()).toEqual(missing.getResponse());
      }
      expect(await skillsOf(bobMemory)).toEqual([]);
    });
  });

  describe('4-5. listing GET /skills/:id/memory-links and already-exposed links', () => {
    it('a skill the caller cannot view is the same 404 as a nonexistent one', async () => {
      const bobsPersonal = await skill('bob', 'personal', `${token()}-bobs`);
      const memory = await personal('bob');
      await rawLink(memory, bobsPersonal);

      const missing = await caught(service.getSkillMemoryLinks(ALICE(), randomUUID()));
      const hidden = await caught(service.getSkillMemoryLinks(ALICE(), bobsPersonal));

      expect(hidden.getStatus()).toBe(404);
      expect(hidden.getStatus()).toBe(missing.getStatus());
      expect(hidden.getResponse()).toEqual(missing.getResponse());
    });

    it('lists only the memories the caller can see; exposed and stale rows are filtered on read', async () => {
      const shared = await skill('alice', 'organization', `${token()}-org`);
      const bobOwn = await personal('bob');
      const aliceTeam = await teamMemory('alice', 'team');
      const alicePersonal = await personal('alice'); // already exposed: personal memory on a shared skill
      const otherTeam = await teamMemory('alice', 'other'); // bob left / never joined this team
      const invalidated = await teamMemory('alice', 'team');
      await ctx.prisma.memory.update({ where: { id: invalidated }, data: { invalidated_at: new Date() } });
      const archived = await personal('bob', [], { archived_at: new Date() });
      for (const memory of [bobOwn, aliceTeam, alicePersonal, otherTeam, invalidated, archived]) {
        await rawLink(memory, shared);
      }

      const forBob = (await service.getSkillMemoryLinks(BOB(), shared)).map((l) => l.memoryId).sort();
      const forAlice = (await service.getSkillMemoryLinks(ALICE(), shared)).map((l) => l.memoryId).sort();
      const forCarol = (await service.getSkillMemoryLinks(CAROL(), shared)).map((l) => l.memoryId);

      expect(forBob).toEqual([bobOwn, aliceTeam].sort());
      expect(forBob).not.toContain(alicePersonal);
      expect(forBob).not.toContain(otherTeam);
      expect(forAlice).toEqual([aliceTeam, alicePersonal, otherTeam].sort());
      expect(forCarol).toEqual([]);
    });

    it('reverse listing (memory -> skills) drops links to skills the caller cannot view', async () => {
      const visible = await skill('alice', 'organization', `${token()}-org`);
      const bobsPersonal = await skill('bob', 'personal', `${token()}-bobs`);
      const memory = await personal('alice');
      await rawLink(memory, visible);
      await rawLink(memory, bobsPersonal); // exposed before this slice

      const result = await service.getMemorySkillLinks(ALICE(), memory);

      expect(result.map((l) => l.skillId)).toEqual([visible]);
    });
  });

  describe('6. repository write guard (AC-34)', () => {
    it('delete / updateStrength / create / createMany change nothing for a non-author', async () => {
      const s = await skill('alice', 'organization', `${token()}-org`);
      const memory = await personal('alice');
      await rawLink(memory, s, 0.4);
      const bob = seed.users.bob;
      const alice = seed.users.alice;

      expect(await links.delete(bob, ctx.tenantId, memory, s)).toEqual({ count: 0 });
      expect(await links.updateStrength(bob, ctx.tenantId, memory, s, 0.9)).toEqual({ count: 0 });
      const other = await personal('alice');
      expect(await links.create(bob, ctx.tenantId, { memory_id: other, skill_id: s, created_by: bob })).toBeNull();
      expect(await links.createMany(bob, ctx.tenantId, [{ memory_id: other, skill_id: s, created_by: 'system' }])).toEqual({ count: 0 });

      expect(await skillsOf(other)).toEqual([]);
      const row = await ctx.prisma.memorySkillLink.findFirstOrThrow({ where: { memory_id: memory, skill_id: s } });
      expect(row.strength).toBe(0.4);

      expect(await links.updateStrength(alice, ctx.tenantId, memory, s, 0.9)).toEqual({ count: 1 });
      expect(await links.createMany(alice, ctx.tenantId, [{ memory_id: other, skill_id: s, created_by: 'system' }])).toEqual({ count: 1 });
      expect(await links.delete(alice, ctx.tenantId, memory, s)).toEqual({ count: 1 });
    });

    it('a non-owner delete and patch through the service are 403 (visible) / 404 (invisible) and leave the row intact', async () => {
      const s = await skill('alice', 'organization', `${token()}-org`);
      const aliceTeam = await teamMemory('alice', 'team');
      const alicePersonal = await personal('alice');
      await rawLink(aliceTeam, s, 0.4);
      await rawLink(alicePersonal, s, 0.4);

      const calls = [
        [aliceTeam, 403],
        [alicePersonal, 404],
      ] as const;
      for (const [memory, status] of calls) {
        const del = await caught(service.deleteLink(BOB(), memory, s));
        const upd = await caught(service.updateStrength(BOB(), memory, s, 0.9));
        expect(del.getStatus()).toBe(status);
        expect(upd.getStatus()).toBe(status);
        const rows = await ctx.prisma.memorySkillLink.findMany({ where: { memory_id: memory, skill_id: s } });
        expect(rows).toHaveLength(1);
        expect(rows[0].strength).toBe(0.4);
      }
    });

    it('a link to a missing skill writes nothing and raises no foreign-key error', async () => {
      const memory = await personal('alice');
      const alice = seed.users.alice;

      expect(await links.create(alice, ctx.tenantId, { memory_id: memory, skill_id: randomUUID(), created_by: alice })).toBeNull();
      expect(await links.createMany(alice, ctx.tenantId, [{ memory_id: memory, skill_id: randomUUID(), created_by: 'system' }])).toEqual({ count: 0 });
    });
  });

  describe('7. no author identity on rows', () => {
    it('the skill-side listing exposes neither user_id nor created_by, also for non-owned rows', async () => {
      const shared = await skill('alice', 'organization', `${token()}-org`);
      const aliceTeam = await teamMemory('alice', 'team');
      await rawLink(aliceTeam, shared);

      const [row] = await service.getSkillMemoryLinks(BOB(), shared);

      expect(row.memoryId).toBe(aliceTeam);
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(seed.users.alice);
      expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['createdBy']));
      expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['user_id']));
    });
  });
});
