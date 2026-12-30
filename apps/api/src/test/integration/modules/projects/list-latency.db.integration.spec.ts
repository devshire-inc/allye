import { randomUUID } from 'node:crypto';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TestingModule } from '@nestjs/testing';
import { ClientModule, ModuleAction } from '@prisma/client';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { median } from '../../../../common/perf/query-counter.js';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { SpecTransitionsService } from '../../../../modules/specs/spec-transitions.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { compareKeys } from '../../../../modules/projects/shared/list-sort.js';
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

jest.setTimeout(180_000);

const TASKS = 1_900;

/**
 * ALY-180 on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL, failed in CI without it;
 * a skipped run is never evidence, it is owed to the CI run_integration dispatch). Seeds a synthetic tenant
 * (random ids, no real data) with a 1,900-task project, then proves the list contracts of 180.2 (page identity,
 * include_total, natural key order, stable paging, foreign team, stale_days, offset walk) and prints the
 * statement counts and p50 per route (counts and durations only, never parameters) for the runbook table.
 */
describeDb('list latency contracts and statement counts on PostgreSQL (ALY-180)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let specs: SpecsService;
  let transitions: SpecTransitionsService;
  let tasks: TasksService;
  let permissions: PermissionsService;
  let seed: ProjectsDbSeed;
  let statements = 0;
  let project: { id: string; key: string };
  let spec: { id: string; key: string };
  const originalLog = process.env.PRISMA_LOG_QUERIES;

  const member = () => asMember(seed, seed.owner, seed.teamA, [seed.teamA]);
  const outsider = () => asUser(seed, seed.otherTeamUser, seed.teamB);

  /** p50 per label, recorded and printed only (never asserted: no wall-clock bound in tests, ALY-54 AC-03). */
  const p50ByLabel: Record<string, number> = {};

  /** Statements of `fn` (the last of `runs` runs); its p50 goes to `p50ByLabel`. */
  async function countStatements(label: string, fn: () => Promise<unknown>, runs = 5): Promise<number> {
    const times: number[] = [];
    let count = 0;
    for (let i = 0; i < runs; i++) {
      statements = 0;
      const started = Date.now();
      await fn();
      times.push(Date.now() - started);
      await new Promise((resolve) => setTimeout(resolve, 50)); // Prisma delivers query events asynchronously
      count = statements;
    }
    p50ByLabel[label] = median(times);
    return count;
  }

  beforeAll(async () => {
    process.env.PRISMA_LOG_QUERIES = 'true'; // PrismaService emits query events (counts only are read here)
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    (prisma as unknown as { $on(e: 'query', cb: () => void): void }).$on('query', () => {
      statements += 1;
    });
    projects = moduleRef.get(ProjectsService);
    specs = moduleRef.get(SpecsService);
    transitions = moduleRef.get(SpecTransitionsService);
    tasks = moduleRef.get(TasksService);
    permissions = moduleRef.get(PermissionsService);
    seed = await seedProjectsTenant(prisma);

    const suffix = seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase();
    project = await projects.create(member(), { name: 'Latency', key: `LT${suffix}`.slice(0, 8), team_id: seed.teamA });
    spec = await specs.create(member(), {
      project_id: project.key,
      title: 'Latency spec',
      content: ['## Acceptance', '- [AC-01] one', '- [AC-02] two'].join('\n'),
    });
    await transitions.submit(member(), spec.key);
    await transitions.approve(asUser(seed, seed.reviewer, seed.teamA), spec.key);
    await prisma.task.createMany({
      data: Array.from({ length: TASKS }, (_, i) => ({
        tenant_id: seed.tenantId,
        project_id: project.id,
        spec_id: spec.id,
        key: `${spec.key}.${i + 1}`,
        title: `Task ${i + 1}`,
        status: i % 4 === 0 ? ('done' as const) : ('todo' as const),
        refs: i % 2 === 0 ? ['AC-01'] : [],
        position: i,
        created_by: seed.owner,
      })),
    });
  });

  afterAll(async () => {
    if (originalLog === undefined) delete process.env.PRISMA_LOG_QUERIES;
    else process.env.PRISMA_LOG_QUERIES = originalLog;
    await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  });

  const open = { include_done: false } as const; // include_done=false: the board's first page

  describe('tasks (AC-01, AC-08, AC-09, AC-11)', () => {
    it('include_total=false returns the identical page and items, only the total is omitted', async () => {
      const full = await tasks.list(member(), { ...open, limit: 200 });
      const lean = await tasks.list(member(), { ...open, limit: 200, include_total: false });
      expect(full.total).toBe(TASKS - Math.ceil(TASKS / 4));
      expect(lean.total).toBeUndefined();
      expect(lean.items.map((t) => t.key)).toEqual(full.items.map((t) => t.key));
      expect(Object.keys(lean.items[0]).sort()).toEqual(Object.keys(full.items[0]).sort());
    });

    it('ordering is stable across pages: an offset walk returns every task once, no duplicate, no gap', async () => {
      const seen: string[] = [];
      for (let offset = 0; offset < 1_500; offset += 200) {
        seen.push(...(await tasks.list(member(), { ...open, limit: 200, offset, include_total: false })).items.map((t) => t.key));
      }
      expect(new Set(seen).size).toBe(seen.length);
      const all = (await tasks.list(member(), { ...open, limit: 200, offset: 0 })).total!;
      expect(seen.length).toBe(Math.min(1_500, all));
    });

    it('sort=key is natural (X.2 before X.10) and returns the filtered total', async () => {
      const page = await tasks.list(member(), { ...open, sort: 'key', limit: 50 });
      const keys = page.items.map((t) => t.key);
      expect(keys).toEqual([...keys].sort(compareKeys));
      expect(page.total).toBe(TASKS - Math.ceil(TASKS / 4));
    });

    it('a foreign team_id answers an empty page (200, items [], total 0), never an error; X-Team-Id (ctx.teamId) never widens', async () => {
      const foreign = await tasks.list(member(), { team_id: seed.teamB });
      expect(foreign).toEqual({ items: [], total: 0, limit: 50, offset: 0 });
      const stranger = await tasks.list(outsider(), { team_id: seed.teamA });
      expect(stranger.items).toEqual([]);
      expect(stranger.total).toBe(0);
      expect((await tasks.list(outsider(), {})).items).toEqual([]); // header team B never exposes team A tasks
    });
  });

  describe('specs (AC-02, AC-08, AC-10)', () => {
    it('stale_days returns the in_progress specs with no spec update, task update or event since the cutoff', async () => {
      const stale = await specs.create(member(), { project_id: project.key, title: 'Stale one' });
      const fresh = await specs.create(member(), { project_id: project.key, title: 'Fresh one' });
      const old = new Date(Date.now() - 30 * 86_400_000);
      for (const s of [stale, fresh]) await prisma.spec.update({ where: { id: s.id }, data: { status: 'in_progress' } });
      await prisma.activityEvent.deleteMany({ where: { tenant_id: seed.tenantId, entity_id: { in: [stale.id, fresh.id] } } });
      await prisma.spec.update({ where: { id: stale.id }, data: { updated_at: old } });
      await prisma.spec.update({ where: { id: fresh.id }, data: { updated_at: old } });
      await prisma.task.create({
        data: { tenant_id: seed.tenantId, project_id: project.id, spec_id: fresh.id, key: `${fresh.key}.1`, title: 'recent', created_by: seed.owner },
      });
      const result = await specs.list(member(), { stale_days: 7, limit: 50 });
      expect(result.items.map((s) => s.key)).toEqual([stale.key]);
      expect(result.total).toBe(1);
      expect(result.items[0].last_activity_at).toBeDefined();
    });

    it('include_total=false omits the total on specs; the default keeps it', async () => {
      expect((await specs.list(member(), { limit: 10, include_total: false })).total).toBeUndefined();
      expect((await specs.list(member(), { limit: 10 })).total).toBeGreaterThan(0);
    });

    it('the detail answers the identical 404 for a non-member and for a soft-deleted spec or project', async () => {
      const failure = (p: Promise<unknown>) => p.then(() => null, (e: { getStatus(): number; getResponse(): unknown }) => ({ status: e.getStatus(), body: e.getResponse() }));
      await expect(specs.get(member(), spec.key)).resolves.toMatchObject({ key: spec.key });
      const nonMember = await failure(specs.get(outsider(), spec.key));
      expect(nonMember?.status).toBe(404);

      const doomed = await specs.create(member(), { project_id: project.key, title: 'Doomed' });
      await prisma.spec.update({ where: { id: doomed.id }, data: { deleted_at: new Date() } });
      const deletedSpec = await failure(specs.get(member(), doomed.key));
      expect(deletedSpec?.status).toBe(404);
      expect(Object.keys(deletedSpec!.body as object).sort()).toEqual(Object.keys(nonMember!.body as object).sort());

      const other = await projects.create(member(), { name: 'Gone', key: `GN${seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase()}`.slice(0, 8), team_id: seed.teamA });
      const inGone = await specs.create(member(), { project_id: other.key, title: 'In gone' });
      await prisma.project.update({ where: { id: other.id }, data: { deleted_at: new Date() } });
      const deletedProject = await failure(specs.get(member(), inGone.key));
      expect(deletedProject?.status).toBe(404);
      expect(Object.keys(deletedProject!.body as object).sort()).toEqual(Object.keys(nonMember!.body as object).sort());
    });
  });

  describe('statements per request (counts and p50 only; copy the printed table into the runbook)', () => {
    it('guard: one permission statement per request; hasPermission and grantedActions one each', async () => {
      const guard = new PermissionsGuard(
        { get: (k: string) => (k === 'permissions' ? [{ module: 'projects', action: 'select' }] : undefined) } as unknown as Reflector,
        prisma,
      );
      const run = () =>
        guard.canActivate({
          switchToHttp: () => ({ getRequest: () => ({ user: { userId: seed.owner, tenantId: seed.tenantId } }) }),
          getHandler: () => jest.fn(),
        } as unknown as ExecutionContext);
      const guardCount = await countStatements('guard', run);
      const manage = await countStatements('has_permission', () => permissions.hasPermission(seed.owner, seed.tenantId, ClientModule.projects, ModuleAction.manage));
      const granted = await countStatements('granted_actions', () => permissions.grantedActions(seed.owner, seed.tenantId, ClientModule.projects, [ModuleAction.select, ModuleAction.manage]));
      expect(guardCount).toBe(1);
      expect(manage).toBe(1);
      expect(granted).toBe(1);
      console.log(JSON.stringify({ route: 'guard', statements: guardCount, hasPermission: manage, grantedActions: granted, p50Ms: p50ByLabel }));
    });

    it('prints the table for the list and detail routes and checks the lean list needs fewer statements', async () => {
      const counts: Record<string, number> = {
        tasks_first_page: await countStatements('tasks_first_page', () => tasks.list(member(), { ...open, limit: 50 })),
        tasks_first_page_no_total: await countStatements('tasks_first_page_no_total', () => tasks.list(member(), { ...open, limit: 50, include_total: false })),
        tasks_sort_key: await countStatements('tasks_sort_key', () => tasks.list(member(), { ...open, limit: 50, sort: 'key' })),
        specs_first_page: await countStatements('specs_first_page', () => specs.list(member(), { limit: 50 })),
        specs_stale_days: await countStatements('specs_stale_days', () => specs.list(member(), { limit: 50, stale_days: 7 })),
        spec_detail: await countStatements('spec_detail', () => specs.get(member(), spec.key)),
      };
      console.log(JSON.stringify({ route: 'lists_and_detail', statements: counts, p50Ms: p50ByLabel }));
      expect(counts.tasks_first_page_no_total).toBeLessThan(counts.tasks_first_page);
      expect(counts.spec_detail).toBeLessThanOrEqual(22); // before ALY-180: 22-27 (static audit, runbook)
    });
  });

  it('a random id never leaks: an unknown spec key is a plain 404', async () => {
    await expect(specs.get(member(), `NOPE-${randomUUID().slice(0, 4)}`)).rejects.toMatchObject({ status: 404 });
  });
});
