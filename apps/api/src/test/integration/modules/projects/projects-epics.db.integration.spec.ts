import { TestingModule } from '@nestjs/testing';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { EpicsService } from '../../../../modules/epics/epics.service.js';
import { EpicStatusRecalculator } from '../../../../modules/epics/epic-status.recalculator.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asUser,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from './projects-db.harness.js';

describeDb('Projects + Epics on PostgreSQL', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let epics: EpicsService;
  let recalculator: EpicStatusRecalculator;
  let seed: ProjectsDbSeed;

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    epics = moduleRef.get(EpicsService);
    recalculator = moduleRef.get(EpicStatusRecalculator);
    seed = await seedProjectsTenant(prisma, { unlimitedProjects: true });
  }, 60_000);

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  }, 60_000);

  const keyFor = (suffix: string) => `P${suffix}${seed.tenantId.slice(0, 4).replace(/[^A-Z0-9]/gi, '').toUpperCase()}`.slice(0, 10);

  it('creates project and epics with sequential shared keys', async () => {
    const owner = asUser(seed, seed.owner, seed.teamA);
    const key = keyFor('SEQ');
    const project = await projects.create(owner, { name: 'Sequential', key });
    expect(project).toMatchObject({ key, team: { id: seed.teamA }, status: 'active', apps: [] });

    const first = await epics.create(owner, { project_id: key, title: 'First' });
    const second = await epics.create(owner, { project_id: project.id, title: 'Second' });
    expect([first.key, second.key]).toEqual([`${key}-1`, `${key}-2`]);

    const fetched = await epics.get(owner, `${key.toLowerCase()}-2`);
    expect(fetched).toMatchObject({ id: second.id, status: 'planned', specs: [] });

    const events = await prisma.activityEvent.findMany({ where: { tenant_id: seed.tenantId, entity_id: first.id } });
    expect(events).toEqual([expect.objectContaining({ event_type: 'created', metadata: expect.objectContaining({ source: 'web' }) })]);
  });

  it('allocates unique keys under 20 concurrent epic creations', async () => {
    const owner = asUser(seed, seed.owner, seed.teamA);
    const key = keyFor('CON');
    await projects.create(owner, { name: 'Concurrent', key });

    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) => epics.create(owner, { project_id: key, title: `Epic ${i}` })),
    );

    const keys = created.map((e) => e.key);
    expect(new Set(keys).size).toBe(20);
    const numbers = keys.map((k) => Number(k.split('-')[1])).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('hides a project from non-members (404 on update and read) and allows a manager', async () => {
    const owner = asUser(seed, seed.owner, seed.teamA);
    const key = keyFor('XTM');
    await projects.create(owner, { name: 'Cross team', key });

    // ALY-15 D-24: a non-member gets the same 404 as a missing key.
    await expect(
      projects.update(asUser(seed, seed.otherTeamUser, seed.teamB), key, { name: 'Hijacked' }),
    ).rejects.toMatchObject({ status: 404, response: { code: 'PROJECT_NOT_FOUND', details: { id: key } } });

    const updated = await projects.update(asUser(seed, seed.manager, seed.teamB, { mcp: true }), key, { name: 'Managed' });
    expect(updated.name).toBe('Managed');

    // ALY-15 D-18: reads need membership or manage.
    await expect(projects.get(asUser(seed, seed.otherTeamUser, seed.teamB), key)).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
    await expect(projects.get(asUser(seed, seed.manager, seed.teamB), key)).resolves.toMatchObject({ key });
  });

  it('epic cancel keeps status sticky after recalc', async () => {
    const owner = asUser(seed, seed.owner, seed.teamA);
    const key = keyFor('STK');
    const project = await projects.create(owner, { name: 'Sticky', key });
    const epic = await epics.create(owner, { project_id: key, title: 'To cancel' });
    await prisma.spec.create({
      data: {
        tenant_id: seed.tenantId,
        project_id: project.id,
        epic_id: epic.id,
        key: `${key}-99`,
        title: 'Done spec',
        status: 'done',
        owner_id: seed.owner,
        created_by: seed.owner,
      },
    });

    const cancelled = await epics.cancel(owner, epic.id, { reason: 'descoped' });
    expect(cancelled.epic.status).toBe('cancelled');
    expect(cancelled.warnings.open_specs).toEqual([]);

    const result = await prisma.$transaction((tx) => recalculator.recalc(tx, epic.id, owner));
    expect(result.changed).toBe(false);
    expect((await prisma.epic.findUniqueOrThrow({ where: { id: epic.id } })).status).toBe('cancelled');

    const reopened = await epics.reopen(owner, epic.id, {});
    expect(reopened).toMatchObject({ status: 'done', cancelled_at: null, progress: { done: 1, total: 1, percent: 100 } });
  });

  it('archives a project idempotently and blocks writes while archived', async () => {
    const owner = asUser(seed, seed.owner, seed.teamA);
    const key = keyFor('ARC');
    await projects.create(owner, { name: 'Archive', key });
    const archived = await projects.archive(owner, key);
    expect(archived.status).toBe('archived');
    await expect(epics.create(owner, { project_id: key, title: 'nope' })).rejects.toMatchObject({
      response: { code: 'PROJECT_ARCHIVED' },
    });
    await expect(projects.archive(owner, key)).resolves.toMatchObject({ status: 'archived' });
    await expect(projects.unarchive(owner, key)).resolves.toMatchObject({ status: 'active' });
  });
});
