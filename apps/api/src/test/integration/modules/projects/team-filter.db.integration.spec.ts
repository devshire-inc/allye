import { randomUUID } from 'node:crypto';
import { TestingModule } from '@nestjs/testing';
import { ActivityEntityType } from '@prisma/client';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { SpecTransitionsService } from '../../../../modules/specs/spec-transitions.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { TaskBulkService } from '../../../../modules/tasks/task-bulk.service.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asMember,
  asUser,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from './projects-db.harness.js';

/**
 * ALY-154: the explicit `team_id` read filter on tasks and specs, on real PostgreSQL (CI/HML only,
 * skipped without OAUTH_DATABASE_URL). `asUser()` sets only `teamIds: [teamId]`, so the multi-team
 * context is built by hand with `asMember` and the owner is added to team B in this suite.
 */
describeDb('GET /tasks, /tasks/next and /specs team_id filter on PostgreSQL (ALY-154)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let specs: SpecsService;
  let specTransitions: SpecTransitionsService;
  let tasks: TasksService;
  let bulk: TaskBulkService;
  let seed: ProjectsDbSeed;

  let projectA: { id: string; key: string };
  let projectB: { id: string; key: string };
  let specA: { key: string; id: string };
  let specB: { key: string; id: string };
  let staleA: { key: string };
  let staleB: { key: string };
  let freshA: { key: string };
  let freshB: { key: string };
  let tasksA: string[];
  let tasksB: string[];

  /** The multi-team caller: active team A (header), member of A and B. */
  const both = () => asMember(seed, seed.owner, seed.teamA, [seed.teamA, seed.teamB]);
  /** Single-team caller of A. */
  const onlyA = () => asUser(seed, seed.owner, seed.teamA);
  /** A projects:manage holder of team B (not a member of A). */
  const managerB = () => asUser(seed, seed.manager, seed.teamB);

  const content = (label: string) => ['## Rules', `- [BR-01] ${label}`, '## Acceptance', `- [AC-01] ${label}`].join('\n');

  async function approvedSpec(project: { key: string }, title: string, approver: ReturnType<typeof asUser>) {
    const spec = await specs.create(both(), { project_id: project.key, title, content: content(title) });
    await specTransitions.submit(both(), spec.key);
    await specTransitions.approve(approver, spec.key);
    return spec;
  }

  async function addTasks(specKey: string, count: number, label: string): Promise<string[]> {
    const created = await bulk.bulkCreate(both(), specKey, {
      tasks: Array.from({ length: count }, (_, i) => ({ temp_id: `${label}${i}`, title: `${label} ${i}`, refs: ['AC-01'], assignee_id: seed.owner })),
    });
    return created.created.map((t) => t.key);
  }

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    specs = moduleRef.get(SpecsService);
    specTransitions = moduleRef.get(SpecTransitionsService);
    tasks = moduleRef.get(TasksService);
    bulk = moduleRef.get(TaskBulkService);
    seed = await seedProjectsTenant(prisma);
    // The same user belongs to both teams.
    await prisma.teamMember.create({ data: { user_id: seed.owner, team_id: seed.teamB } });

    const suffix = seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase();
    projectA = await projects.create(both(), { name: 'Filter A', key: `FA${suffix}`.slice(0, 8), team_id: seed.teamA });
    projectB = await projects.create(both(), { name: 'Filter B', key: `FB${suffix}`.slice(0, 8), team_id: seed.teamB });

    specA = await approvedSpec(projectA, 'Spec in A', asUser(seed, seed.reviewer, seed.teamA));
    specB = await approvedSpec(projectB, 'Spec in B', managerB());
    tasksA = await addTasks(specA.key, 5, 'a');
    tasksB = await addTasks(specB.key, 3, 'b');

    // Stale = in_progress without activity (spec updated_at and activity events) for N days, so the
    // stale specs are forced to in_progress and backdated; the fresh in_progress specs are per-team controls.
    staleA = await specs.create(both(), { project_id: projectA.key, title: 'Stale A' });
    staleB = await specs.create(both(), { project_id: projectB.key, title: 'Stale B' });
    freshA = await specs.create(both(), { project_id: projectA.key, title: 'Fresh A' });
    freshB = await specs.create(both(), { project_id: projectB.key, title: 'Fresh B' });
    const old = new Date(Date.now() - 30 * 86_400_000);
    for (const s of [staleA, staleB, freshA, freshB]) {
      await prisma.spec.updateMany({ where: { tenant_id: seed.tenantId, key: s.key }, data: { status: 'in_progress' } });
    }
    for (const s of [staleA, staleB]) {
      const row = await prisma.spec.findFirstOrThrow({ where: { tenant_id: seed.tenantId, key: s.key }, select: { id: true } });
      await prisma.activityEvent.updateMany({
        where: { tenant_id: seed.tenantId, entity_type: ActivityEntityType.spec, entity_id: row.id },
        data: { created_at: old },
      });
      await prisma.spec.update({ where: { id: row.id }, data: { updated_at: old } });
    }
  }, 120_000);

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  }, 120_000);

  const taskKeys = async (ctx: ReturnType<typeof both>, query: Record<string, unknown> = {}) =>
    (await tasks.list(ctx, { limit: 100, ...query })).items.map((t) => t.key).sort();
  const specKeys = async (ctx: ReturnType<typeof both>, query: Record<string, unknown> = {}) =>
    (await specs.list(ctx, { limit: 100, ...query })).items.map((s) => s.key).sort();

  describe('tasks', () => {
    it('AC-02: without team_id a member of A and B sees both teams (the active team A never narrows)', async () => {
      expect(await taskKeys(both())).toEqual([...tasksA, ...tasksB].sort());
    });

    it('AC-01 / AC-04: team_id=A returns only team A tasks, also with mine=true (the user has tasks assigned in B)', async () => {
      expect(await taskKeys(both(), { team_id: seed.teamA })).toEqual([...tasksA].sort());
      expect(await taskKeys(both(), { team_id: seed.teamA, mine: true })).toEqual([...tasksA].sort());
      expect(await taskKeys(both(), { team_id: seed.teamB, mine: true })).toEqual([...tasksB].sort());
      expect(await taskKeys(both(), { mine: true })).toEqual([...tasksA, ...tasksB].sort());
    });

    it('AC-05: next with assignee_id=me and team_id=A never returns a task of B', async () => {
      const a = await tasks.next(both(), { assignee_id: 'me', team_id: seed.teamA });
      expect(tasksA).toContain(a.task!.key);
      const b = await tasks.next(both(), { assignee_id: 'me', team_id: seed.teamB });
      expect(tasksB).toContain(b.task!.key);
    });

    it('AC-11: a limit/offset walk with team_id equals the narrowed set and total is the narrowed total', async () => {
      const walked: string[] = [];
      let total = -1;
      for (let offset = 0; offset < 10; offset += 2) {
        const page = await tasks.list(both(), { team_id: seed.teamA, limit: 2, offset });
        total = page.total!;
        walked.push(...page.items.map((t) => t.key));
      }
      expect(total).toBe(tasksA.length);
      expect(walked.sort()).toEqual([...tasksA].sort());
      expect(new Set(walked).size).toBe(walked.length);
    });

    it('AC-08: project_id of B with team_id=A is empty; an unreadable project is still 404 with or without team_id', async () => {
      expect(await taskKeys(both(), { project_id: projectB.key, team_id: seed.teamA })).toEqual([]);
      expect(await taskKeys(both(), { project_id: projectB.key, team_id: seed.teamB })).toEqual([...tasksB].sort());
      const without = await tasks.list(onlyA(), { project_id: projectB.key }).then(() => null, (e) => e);
      const withTeam = await tasks.list(onlyA(), { project_id: projectB.key, team_id: seed.teamA }).then(() => null, (e) => e);
      expect(without).toMatchObject({ status: 404 });
      expect(withTeam).toMatchObject({ status: 404, response: { code: without.response.code } });
    });

    it('AC-03: a foreign team and a random UUID are indistinguishable (payload shape and total), also for a projects:manage holder', async () => {
      const random = randomUUID();
      const foreign = await tasks.list(onlyA(), { team_id: seed.teamB, limit: 7, offset: 3 });
      const unknown = await tasks.list(onlyA(), { team_id: random, limit: 7, offset: 3 });
      expect(foreign).toEqual({ items: [], total: 0, limit: 7, offset: 3 });
      expect(unknown).toEqual(foreign);
      // The manager of B is not a member of A: team A is foreign to them, even with projects:manage.
      expect(await tasks.list(managerB(), { team_id: seed.teamA })).toEqual({ items: [], total: 0, limit: 50, offset: 0 });
      const nextForeign = await tasks.next(onlyA(), { team_id: seed.teamB });
      expect(nextForeign).toEqual({ task: null, reason: 'no_ready_tasks' });
      expect(await tasks.next(onlyA(), { team_id: random })).toEqual(nextForeign);
    });

    it('AC-10: a single-team caller sending its own team_id gets the same items and total as without it', async () => {
      const without = await tasks.list(onlyA(), { limit: 100 });
      const withTeam = await tasks.list(onlyA(), { limit: 100, team_id: seed.teamA });
      expect(withTeam.items.map((t) => t.key)).toEqual(without.items.map((t) => t.key));
      expect(withTeam.total).toBe(without.total);
    });
  });

  describe('specs', () => {
    const inA = () => [specA.key, staleA.key, freshA.key].sort();
    const inB = () => [specB.key, staleB.key, freshB.key].sort();

    it('AC-02: without team_id a member of A and B sees the specs of both teams', async () => {
      expect(await specKeys(both())).toEqual([...inA(), ...inB()].sort());
    });

    it('AC-06: team_id=A keeps the other filters (owner_id=me, status, q) and returns only team A specs', async () => {
      expect(await specKeys(both(), { team_id: seed.teamA })).toEqual(inA());
      expect(await specKeys(both(), { team_id: seed.teamA, owner_id: 'me', status: ['approved'] })).toEqual([specA.key]);
      expect(await specKeys(both(), { team_id: seed.teamA, q: 'Spec in B' })).toEqual([]);
      expect(await specKeys(both(), { team_id: seed.teamB, q: 'Spec in B' })).toEqual([specB.key]);
    });

    it('AC-07: stale_days with team_id computes staleness over the specs of that team only', async () => {
      expect(await specKeys(both(), { stale_days: 1 })).toEqual([staleA.key, staleB.key].sort());
      expect(await specKeys(both(), { team_id: seed.teamA, stale_days: 1 })).toEqual([staleA.key]);
      expect(await specKeys(both(), { team_id: seed.teamB, stale_days: 1 })).toEqual([staleB.key]);
    });

    it('AC-11: a limit/offset walk with team_id equals the narrowed set and total is the narrowed total', async () => {
      const walked: string[] = [];
      let total = -1;
      for (let offset = 0; offset < 4; offset += 1) {
        const page = await specs.list(both(), { team_id: seed.teamB, limit: 1, offset });
        total = page.total!;
        walked.push(...page.items.map((s) => s.key));
      }
      expect(total).toBe(inB().length);
      expect(walked.sort()).toEqual(inB());
    });

    it('AC-08: project_id of B with team_id=A is empty; an unreadable project is still 404', async () => {
      expect(await specKeys(both(), { project_id: projectB.key, team_id: seed.teamA })).toEqual([]);
      const without = await specs.list(onlyA(), { project_id: projectB.key }).then(() => null, (e) => e);
      const withTeam = await specs.list(onlyA(), { project_id: projectB.key, team_id: seed.teamA }).then(() => null, (e) => e);
      expect(without).toMatchObject({ status: 404 });
      expect(withTeam).toMatchObject({ status: 404, response: { code: without.response.code } });
    });

    it('AC-03: a foreign team and a random UUID are indistinguishable, also for a projects:manage holder', async () => {
      const foreign = await specs.list(onlyA(), { team_id: seed.teamB, limit: 7, offset: 3 });
      const unknown = await specs.list(onlyA(), { team_id: randomUUID(), limit: 7, offset: 3 });
      expect(foreign).toEqual({ items: [], total: 0, limit: 7, offset: 3 });
      expect(unknown).toEqual(foreign);
      expect(await specs.list(managerB(), { team_id: seed.teamA })).toEqual({ items: [], total: 0, limit: 50, offset: 0 });
    });

    it('AC-10: a single-team caller sending its own team_id gets the same items and total as without it', async () => {
      const without = await specs.list(onlyA(), { limit: 100 });
      const withTeam = await specs.list(onlyA(), { limit: 100, team_id: seed.teamA });
      expect(withTeam.items.map((s) => s.key)).toEqual(without.items.map((s) => s.key));
      expect(withTeam.total).toBe(without.total);
    });
  });
});
