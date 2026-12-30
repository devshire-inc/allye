import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { SkillCategory, SkillRevisionStatus, SkillScope } from '@prisma/client';
import { SkillsController } from '../../../../modules/skills/skills.controller.js';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import { SkillDistributionRepository } from '../../../../modules/skills/infrastructure/skill-distribution.repository.js';
import { SkillDistributionService } from '../../../../modules/skills/skill-distribution.service.js';
import { SkillsRepository } from '../../../../modules/skills/infrastructure/skills.repository.js';
import {
  PrismaService,
  ProjectsDbSeed,
  cleanupProjectsTenant,
  describeDb,
  seedProjectsTenant,
} from '../projects/projects-db.harness.js';

/**
 * ALY-155.6 (AC-08..AC-11, plus the AC-12 regression and AC-13 at controller level): the optional
 * `team_id` filter of `GET /skills` against a REAL PostgreSQL, through the real SkillsController
 * (query parsing), SkillsService and SkillsRepository (Prisma official listing and raw-SQL workspace
 * listing). Only the controller dependencies `findAll` never touches are stubbed.
 *
 * The caller is the seed's owner, added to team B in this suite, so it is a member of A and B. Its
 * `req.user` mirrors the AuthGuard JWT projection: active team A (X-Team-Id) and `teamIds` [A, B].
 *
 * CI-ONLY: needs the disposable CI database (OAUTH_DATABASE_URL). Skipped locally (describeDb), fails
 * in CI without it. A skipped run is not evidence: the CI log must show this suite executed.
 */

type SkillLabel =
  | 'personal'
  | 'othersPersonal'
  | 'organization'
  | 'teamA'
  | 'draftA'
  | 'teamB'
  | 'draftB'
  | 'teamC';

interface SkillSeed {
  scope: SkillScope;
  team?: 'A' | 'B' | 'C';
  author: 'owner' | 'reviewer' | 'otherTeamUser' | 'manager';
  /** Approved skills get an approved revision pointed to by approved_revision_id (official listing). */
  approved: boolean;
}

/**
 * `personal` is the caller's own; `othersPersonal` belongs to another user and is never visible.
 * `draftA`/`draftB` have only a draft revision, so only the workspace listing shows them. Team C is a
 * team of the same tenant the caller is NOT a member of, so `teamC` is never visible.
 */
const SKILLS: Record<SkillLabel, SkillSeed> = {
  personal: { scope: SkillScope.personal, author: 'owner', approved: true },
  othersPersonal: { scope: SkillScope.personal, author: 'reviewer', approved: true },
  organization: { scope: SkillScope.organization, author: 'reviewer', approved: true },
  teamA: { scope: SkillScope.team, team: 'A', author: 'reviewer', approved: true },
  draftA: { scope: SkillScope.team, team: 'A', author: 'reviewer', approved: false },
  teamB: { scope: SkillScope.team, team: 'B', author: 'otherTeamUser', approved: true },
  draftB: { scope: SkillScope.team, team: 'B', author: 'otherTeamUser', approved: false },
  teamC: { scope: SkillScope.team, team: 'C', author: 'manager', approved: true },
};

type Listing = 'official' | 'workspace';

/** The official listing is the default; the workspace listing opts out with officialOnly=false. */
const LISTINGS: Array<[Listing, Record<string, string>]> = [
  ['official', {}],
  ['workspace', { officialOnly: 'false' }],
];

/** The team skills of A and B each listing shows (the workspace listing also shows draft-only skills). */
const TEAM_SKILLS: Record<Listing, Record<'A' | 'B', SkillLabel[]>> = {
  official: { A: ['teamA'], B: ['teamB'] },
  workspace: { A: ['teamA', 'draftA'], B: ['teamB', 'draftB'] },
};

/** Personal (the caller's) and organization skills: never narrowed by team_id. */
const SHARED: SkillLabel[] = ['personal', 'organization'];

const sorted = (labels: SkillLabel[]): string[] => [...labels].sort();

describeDb('GET /skills team_id filter on PostgreSQL (ALY-155)', () => {
  let prisma: PrismaService;
  let seed: ProjectsDbSeed;
  let controller: SkillsController;
  let teamC: string;
  const skillIds: string[] = [];
  const labelById = new Map<string, SkillLabel>();

  /** The multi-team caller as AuthGuard builds it for a JWT: active team A (header), member of A and B. */
  const caller = () => ({
    user: { userId: seed.owner, tenantId: seed.tenantId, teamId: seed.teamA, teamIds: [seed.teamA, seed.teamB] },
    headers: {},
  });

  /** Lists through the controller; rows are named by their seed label (any other row shows as foreign:<id>). */
  async function list(query: Record<string, string>): Promise<{ labels: string[]; total: number }> {
    const page = await controller.findAll(caller(), query);
    const labels = page.data.map((skill) => labelById.get(skill.id) ?? `foreign:${skill.id}`).sort();
    return { labels, total: page.total };
  }

  async function seedSkill(label: SkillLabel, def: SkillSeed, run: string): Promise<void> {
    const author = seed[def.author];
    const teamId = def.team === 'A' ? seed.teamA : def.team === 'B' ? seed.teamB : def.team === 'C' ? teamC : null;
    const skill = await prisma.skill.create({
      data: {
        scope: def.scope,
        tenant_id: def.scope === SkillScope.personal ? null : seed.tenantId,
        team_id: teamId,
        author_id: author,
        name: `ALY-155 ${label}`,
        slug: `aly155-${label.toLowerCase()}-${run}`,
      },
    });
    skillIds.push(skill.id);
    labelById.set(skill.id, label);
    const revision = await prisma.skillRevision.create({
      data: {
        skill_id: skill.id,
        revision_number: 1,
        name: `ALY-155 ${label}`,
        content: label,
        category: SkillCategory.other,
        content_digest: 'a'.repeat(64),
        created_by: author,
        status: def.approved ? SkillRevisionStatus.approved : SkillRevisionStatus.draft,
      },
    });
    if (def.approved) {
      await prisma.skill.update({ where: { id: skill.id }, data: { approved_revision_id: revision.id } });
    }
  }

  beforeAll(async () => {
    prisma = new PrismaService();
    // Validates the disposable test database before the first write.
    seed = await seedProjectsTenant(prisma);
    // The same user belongs to both teams.
    await prisma.teamMember.create({ data: { user_id: seed.owner, team_id: seed.teamB } });
    const run = randomUUID().slice(0, 8);
    teamC = randomUUID();
    await prisma.team.create({ data: { id: teamC, tenant_id: seed.tenantId, name: 'Team C', prefix: `C${run}` } });
    for (const [label, def] of Object.entries(SKILLS) as Array<[SkillLabel, SkillSeed]>) {
      await seedSkill(label, def, run);
    }
    controller = new SkillsController(
      new SkillsService(new SkillsRepository(prisma)),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }, 120_000);

  afterAll(async () => {
    // cleanupProjectsTenant deletes neither skills nor their revisions (and personal skills have no
    // tenant_id), so the tracked skills go first: their author FK would block the user cleanup.
    if (skillIds.length > 0) {
      await prisma.skillDistribution.deleteMany({ where: { skill_id: { in: skillIds } } });
      await prisma.skill.updateMany({ where: { id: { in: skillIds } }, data: { forked_from_id: null, forked_from_revision_id: null } });
      await prisma.skill.updateMany({ where: { id: { in: skillIds } }, data: { approved_revision_id: null } });
      await prisma.skillRevision.deleteMany({ where: { skill_id: { in: skillIds } } });
      await prisma.skill.deleteMany({ where: { id: { in: skillIds } } });
    }
    await cleanupProjectsTenant(prisma, seed);
    await prisma?.$disconnect();
  }, 120_000);

  describe.each(LISTINGS)('%s listing', (listing, mode) => {
    it('AC-08: team_id=A returns the personal, organization and team A skills and no team B skill', async () => {
      const page = await list({ ...mode, team_id: seed.teamA });

      expect(page.labels).toEqual(sorted([...SHARED, ...TEAM_SKILLS[listing].A]));
      for (const label of TEAM_SKILLS[listing].B) expect(page.labels).not.toContain(label);
      expect(page.total).toBe(page.labels.length);

      // The explicit parameter wins over the active team A of the header.
      const pageB = await list({ ...mode, team_id: seed.teamB });
      expect(pageB.labels).toEqual(sorted([...SHARED, ...TEAM_SKILLS[listing].B]));
      expect(pageB.total).toBe(pageB.labels.length);
    });

    it('AC-09: scope=team with team_id=A returns only the team A skills', async () => {
      const page = await list({ ...mode, scope: 'team', team_id: seed.teamA });

      expect(page.labels).toEqual(sorted(TEAM_SKILLS[listing].A));
      expect(page.total).toBe(page.labels.length);
    });

    it.each([
      ['personal', ['personal']],
      ['organization', ['organization']],
    ] as Array<[string, SkillLabel[]]>)(
      'AC-09: scope=%s ignores team_id (same rows as without it)',
      async (scope, expected) => {
        const without = await list({ ...mode, scope });
        expect(without.labels).toEqual(sorted(expected));
        expect(without.total).toBe(expected.length);

        for (const teamId of [seed.teamA, seed.teamB, teamC, randomUUID()]) {
          expect(await list({ ...mode, scope, team_id: teamId })).toEqual(without);
        }
      },
    );

    it('AC-10: team_id of a team the caller is not in returns no team skills and keeps personal and organization', async () => {
      // Team C exists in the tenant and owns a team skill; a random UUID is no team at all.
      for (const foreign of [teamC, randomUUID()]) {
        const page = await list({ ...mode, team_id: foreign });

        expect(page.labels).toEqual(sorted(SHARED));
        expect(page.total).toBe(SHARED.length);
      }
    });

    it('AC-11: owner_id=B with team_id=A returns no team skills (AND)', async () => {
      for (const ownerKey of ['owner_id', 'ownerId']) {
        const page = await list({ ...mode, [ownerKey]: seed.teamB, team_id: seed.teamA });

        expect(page.labels).toEqual([]);
        expect(page.total).toBe(0);
      }

      // Controls: each filter alone still matches, so the empty page comes from the AND.
      const ownerOnly = await list({ ...mode, owner_id: seed.teamB });
      expect(ownerOnly.labels).toEqual(sorted(TEAM_SKILLS[listing].B));
      const sameTeam = await list({ ...mode, owner_id: seed.teamA, team_id: seed.teamA });
      expect(sameTeam.labels).toEqual(sorted(TEAM_SKILLS[listing].A));
    });

    it('AC-12 regression: without team_id lists personal, organization, team A and team B skills as before', async () => {
      // The active team A of the header never narrows the read; an empty team_id is no filter.
      const expected = sorted([...SHARED, ...TEAM_SKILLS[listing].A, ...TEAM_SKILLS[listing].B]);
      for (const query of [mode, { ...mode, team_id: '' }]) {
        const page = await list(query);

        expect(page.labels).toEqual(expected);
        expect(page.total).toBe(expected.length);
      }
    });
  });

  it('AC-13: a malformed team_id is a 400 (BadRequestException) from the controller', () => {
    expect(() => controller.findAll(caller(), { team_id: 'not-a-uuid' })).toThrow(BadRequestException);
  });

  describe('a deleted team (ALY-361 AC-09)', () => {
    const TOKEN = 'Bearer execution-token';
    let skillB: string;
    let releaseB: string;
    let install: { id: string };
    /** Team A is open, team B is deleted: the identity no longer names B. */
    const after = () => ({ userId: seed.owner, tenantId: seed.tenantId, teamId: seed.teamA, teamIds: [seed.teamA], permissions: [] });
    const answer = (run: Promise<unknown>) => run.then(() => 'answered', (error) => error.status);
    const skillsService = () => new SkillsService(new SkillsRepository(prisma));

    beforeAll(async () => {
      skillB = [...labelById].find(([, label]) => label === 'teamB')![0];
      releaseB = (await prisma.skill.findUniqueOrThrow({ where: { id: skillB } })).approved_revision_id!;
      install = await prisma.skillDistribution.create({
        data: {
          skill_id: skillB, release_id: releaseB, runtime: 'claude', target: 'claude:global', expected_hash: 'a'.repeat(64),
          base_observed_hash: 'b'.repeat(64), idempotency_key: 'aly361', requested_by: seed.owner, origin: 'test',
        },
      });
      const personal = [...labelById].find(([, label]) => label === 'personal')![0];
      await prisma.skill.update({ where: { id: personal }, data: { forked_from_id: skillB, forked_from_revision_id: releaseB } });
    });

    afterEach(() => prisma.team.update({ where: { id: seed.teamB }, data: { deleted_at: null } }));

    it('nobody finds the skill or its install, also with the token of the running install; the record does not change', async () => {
      const claims = {
        actor: seed.owner, skillId: skillB, distributionId: install.id, releaseId: releaseB,
        runtime: 'claude', target: 'claude:global', expectedHash: 'a'.repeat(64),
      };
      const access = { canReadAllDistributions: async () => true, assertInstallAccessFromMembership: async () => undefined };
      const installs = new SkillDistributionService(
        new SkillDistributionRepository(prisma), access as never, {} as never, { verifySkillDistributionExecutionBearer: async () => claims } as never,
      );
      const before = await prisma.skillDistribution.findUniqueOrThrow({ where: { id: install.id } });
      await expect(new SkillDistributionRepository(prisma).findById(install.id)).resolves.toMatchObject({ id: install.id });
      await prisma.team.update({ where: { id: seed.teamB }, data: { deleted_at: new Date() } });

      await expect(answer(skillsService().get(skillB, after()))).resolves.toBe(404);
      const requester = after();
      const administrator = { ...after(), userId: seed.manager };
      const requests: Record<string, () => Promise<unknown>> = {
        'open, requester': () => installs.get(requester, skillB, install.id),
        'open, administrator': () => installs.get(administrator, skillB, install.id),
        results: () => installs.multiRuntimeResults(requester, skillB, [install.id]),
        preflight: () => installs.preflight(requester, skillB, install.id, TOKEN),
        complete: () => installs.complete(requester, skillB, install.id, {} as never, TOKEN),
        fail: () => installs.fail(requester, skillB, install.id, { code: 'X', diagnostic: 'x' } as never, TOKEN),
      };
      for (const [name, run] of Object.entries(requests)) expect([name, await answer(run())]).toEqual([name, 404]);
      expect(await prisma.skillDistribution.findUniqueOrThrow({ where: { id: install.id } })).toEqual(before);
    });

    it('a personal copy names only the id of its source, in the list and when it is opened', async () => {
      const copy = async () => {
        const id = [...labelById].find(([, label]) => label === 'personal')![0];
        const listed = await controller.findAll({ user: after(), headers: {} }, { scope: 'personal' });
        return [listed.data[0], await skillsService().get(id, after())] as any[];
      };
      for (const answered of await copy()) {
        expect(answered.sourceRelease).toMatchObject({ id: releaseB });
        expect(JSON.stringify(answered)).not.toContain('deleted_at');
      }
      expect((await copy())[1].forkedFrom).toMatchObject({ id: skillB, name: 'ALY-155 teamB' });

      await prisma.team.update({ where: { id: seed.teamB }, data: { deleted_at: new Date() } });
      for (const answered of await copy()) {
        expect(answered.forkedFrom).toEqual({ id: skillB });
        expect(answered.sourceRelease).toBeNull();
        expect(JSON.stringify(answered)).not.toMatch(new RegExp(`ALY-155 teamB|${releaseB}|deleted_at`));
      }
    });
  });
});
