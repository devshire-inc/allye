import { TestingModule } from '@nestjs/testing';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { EpicsService } from '../../../../modules/epics/epics.service.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { SpecTransitionsService } from '../../../../modules/specs/spec-transitions.service.js';
import { SpecInsightsService } from '../../../../modules/specs/spec-insights.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { TaskBulkService } from '../../../../modules/tasks/task-bulk.service.js';
import { TaskTransitionsService } from '../../../../modules/tasks/task-transitions.service.js';
import { TaskDependenciesService } from '../../../../modules/tasks/task-dependencies.service.js';
import { ProjectInsightsService } from '../../../../modules/tasks/project-insights.service.js';
import { TaskBulkUpdateService } from '../../../../modules/tasks/task-bulk-update.service.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asUser,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../projects/projects-db.harness.js';

const CONTENT = [
  '## Rules',
  '- [BR-01] Only current results',
  '## Acceptance',
  '- [AC-01] Keep old versions',
  '- [AC-02] Notify owner',
  '- [AC-03] Audit log',
].join('\n');

describeDb('Projects flow (Project → Epic → Spec → Task) on PostgreSQL', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let epics: EpicsService;
  let specs: SpecsService;
  let specTransitions: SpecTransitionsService;
  let tasks: TasksService;
  let bulk: TaskBulkService;
  let transitions: TaskTransitionsService;
  let dependencies: TaskDependenciesService;
  let insights: ProjectInsightsService;
  let specInsights: SpecInsightsService;
  let bulkUpdates: TaskBulkUpdateService;
  let seed: ProjectsDbSeed;
  let counter = 0;

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    epics = moduleRef.get(EpicsService);
    specs = moduleRef.get(SpecsService);
    specTransitions = moduleRef.get(SpecTransitionsService);
    tasks = moduleRef.get(TasksService);
    bulk = moduleRef.get(TaskBulkService);
    transitions = moduleRef.get(TaskTransitionsService);
    dependencies = moduleRef.get(TaskDependenciesService);
    insights = moduleRef.get(ProjectInsightsService);
    specInsights = moduleRef.get(SpecInsightsService);
    bulkUpdates = moduleRef.get(TaskBulkUpdateService);
    seed = await seedProjectsTenant(prisma, { unlimitedProjects: true });
  }, 60_000);

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  }, 60_000);

  const owner = (mcp = false) => asUser(seed, seed.owner, seed.teamA, { mcp });
  const reviewer = (mcp = false) => asUser(seed, seed.reviewer, seed.teamA, { mcp });

  async function newProject() {
    counter += 1;
    const key = `T${counter}${seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase()}`.slice(0, 8);
    return projects.create(owner(), { name: `Flow ${counter}`, key });
  }

  /** Project + epic + approved spec (CONTENT). */
  async function approvedSpec() {
    const project = await newProject();
    const epic = await epics.create(owner(), { project_id: project.key, title: 'Reprocessing' });
    const spec = await specs.create(owner(), { project_id: project.key, epic_id: epic.key, title: 'Reprocess', content: CONTENT });
    await specTransitions.submit(owner(), spec.key);
    await specTransitions.approve(reviewer(), spec.key);
    return { project, epic, spec };
  }

  /** start → submit → complete. */
  async function finish(key: string, mcp = false) {
    await transitions.start(owner(mcp), key);
    await transitions.submit(owner(mcp), key);
    return transitions.complete(owner(mcp), key);
  }

  const status = async (model: 'spec' | 'epic', id: string) =>
    model === 'spec'
      ? (await prisma.spec.findUniqueOrThrow({ where: { id } })).status
      : (await prisma.epic.findUniqueOrThrow({ where: { id } })).status;

  it('spec → submit → approve → bulk tasks → start/submit/complete all → spec done → epic done', async () => {
    const { project, epic, spec } = await approvedSpec();

    const created = await bulk.bulkCreate(owner(true), spec.key, {
      tasks: [
        { temp_id: 'model', title: 'Add versioned model', refs: ['AC-01', 'BR-01'], files: ['api:src/model.ts'], verify: 'npm test' },
        { temp_id: 'notify', title: 'Notify owner', refs: ['AC-02'], depends_on_temp_ids: ['model'] },
        { temp_id: 'docs', title: 'Write docs' },
      ],
    });
    expect(created.created.map((t) => t.key)).toEqual([`${spec.key}.1`, `${spec.key}.2`, `${spec.key}.3`]);
    expect(created.existing).toEqual([]);
    expect(Object.keys(created.temp_id_map)).toEqual(['model', 'notify', 'docs']);
    expect(created.warnings.uncovered_acs).toEqual(['AC-03']);
    expect(created.coverage.tasks_without_refs.map((t) => t.key)).toEqual([`${spec.key}.3`]);
    expect(created.created[1]).toMatchObject({ blocked: true, blocked_by: [{ key: `${spec.key}.1`, status: 'todo' }] });

    const [t1, t2, t3] = created.created;
    const started = await transitions.start(owner(true), t1.key);
    expect(started).toMatchObject({
      transition: { action: 'start', from: 'todo', to: 'in_progress' },
      spec_transition: { key: spec.key, from: 'approved', to: 'in_progress' },
      epic_transition: { key: epic.key, from: 'planned', to: 'in_progress' },
      warnings: { uncovered_acs: ['AC-03'] },
      task: { assignee: { id: seed.owner }, refs_detail: [{ anchor: 'AC-01', text: 'Keep old versions', deprecated: false }, { anchor: 'BR-01', deprecated: false }] },
    });
    expect(started.task.started_at).not.toBeNull();

    await transitions.submit(owner(), t1.key);
    await expect(transitions.complete(owner(), t2.key)).rejects.toMatchObject({ response: { code: 'TASK_INVALID_TRANSITION' } });
    await transitions.complete(owner(), t1.key);
    await finish(t2.key, true);
    expect(await status('spec', spec.id)).toBe('in_progress');

    const last = await finish(t3.key);
    expect(last).toMatchObject({
      transition: { action: 'complete', from: 'in_review', to: 'done' },
      spec_transition: { key: spec.key, from: 'in_progress', to: 'done' },
      epic_transition: { key: epic.key, from: 'in_progress', to: 'done' },
    });
    expect(last.task.completed_at).not.toBeNull();
    const doneSpec = await specs.get(owner(), spec.key);
    expect(doneSpec).toMatchObject({ status: 'done', task_stats: { total: 3, done: 3, cancelled: 0 } });
    expect(doneSpec.done_at).not.toBeNull();
    expect(await status('epic', epic.id)).toBe('done');

    // Activity: task transitions carry source; automatic spec/epic changes carry automatic + trigger.
    const taskEvents = await prisma.activityEvent.findMany({ where: { entity_type: 'task', entity_id: t1.id, event_type: 'status_changed' } });
    expect(taskEvents.map((e) => (e.metadata as any).source).sort()).toEqual(['mcp', 'web', 'web']);
    const specAuto = await prisma.activityEvent.findMany({ where: { entity_type: 'spec', entity_id: spec.id, event_type: 'status_changed' }, orderBy: { created_at: 'asc' } });
    expect(specAuto.slice(-2).map((e) => [e.old_value, e.new_value, (e.metadata as any).automatic, (e.metadata as any).trigger])).toEqual([
      ['approved', 'in_progress', true, 'task'],
      ['in_progress', 'done', true, 'task'],
    ]);
    const epicAuto = await prisma.activityEvent.findMany({ where: { entity_type: 'epic', entity_id: epic.id, event_type: 'status_changed' } });
    expect(epicAuto.every((e) => (e.metadata as any).automatic === true && typeof (e.metadata as any).source === 'string')).toBe(true);
    const sse = await prisma.sseEvent.findMany({ where: { tenant_id: seed.tenantId, team_id: project.team.id } });
    const types = sse.map((e) => e.event_type);
    expect(types).toEqual(expect.arrayContaining(['task.bulk_created', 'task.status_changed', 'spec.status_changed', 'epic.status_changed']));
  });

  it('bulk replay is idempotent and consumes no keys; refs and structure are validated', async () => {
    const { spec } = await approvedSpec();
    const payload = {
      tasks: [
        { temp_id: 'a', title: 'First', refs: ['AC-01'] },
        { temp_id: 'b', title: 'Second', refs: ['AC-02'], depends_on_temp_ids: ['a'] },
      ],
    };
    const first = await bulk.bulkCreate(owner(), spec.key, payload);
    const counterAfter = (await prisma.spec.findUniqueOrThrow({ where: { id: spec.id } })).next_task_number;

    const replay = await bulk.bulkCreate(owner(), spec.key, payload);
    expect(replay.created).toEqual([]);
    expect(replay.existing.map((t) => t.key)).toEqual(first.created.map((t) => t.key));
    expect(replay.temp_id_map).toEqual(first.temp_id_map);
    expect((await prisma.spec.findUniqueOrThrow({ where: { id: spec.id } })).next_task_number).toBe(counterAfter);

    // Partial replay: the existing item maps to its id so a new item can depend on it.
    const partial = await bulk.bulkCreate(owner(), spec.key, {
      tasks: [...payload.tasks, { temp_id: 'c', title: 'Third', refs: ['AC-03'], depends_on_temp_ids: ['b'] }],
    });
    expect(partial.created.map((t) => t.key)).toEqual([`${spec.key}.3`]);
    expect(partial.created[0].blocked_by).toEqual([{ key: `${spec.key}.2`, status: 'todo' }]);
    expect(partial.warnings.uncovered_acs).toEqual([]);

    await expect(
      bulk.bulkCreate(owner(), spec.key, { tasks: [{ temp_id: 'x', title: 'Bad refs', refs: ['AC-09', 'AC-01'] }] }),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'TASK_INVALID_REFS', details: { unknown: ['AC-09'], valid: ['AC-01'], items: [{ index: 0, temp_id: 'x', unknown: ['AC-09'] }] } },
    });
    await expect(
      bulk.bulkCreate(owner(), spec.key, { tasks: Array.from({ length: 51 }, (_, i) => ({ temp_id: `t${i}`, title: `Task ${i}` })) }),
    ).rejects.toMatchObject({ status: 422, response: { code: 'BULK_INVALID' } });
    await expect(
      bulk.bulkCreate(owner(), spec.key, {
        tasks: [
          { temp_id: 'p', title: 'P', depends_on_temp_ids: ['q'] },
          { temp_id: 'q', title: 'Q', depends_on_temp_ids: ['p'] },
        ],
      }),
    ).rejects.toMatchObject({ status: 422, response: { code: 'DEPENDENCY_CYCLE', details: { path: ['p', 'q', 'p'] } } });
    expect(await prisma.task.count({ where: { spec_id: spec.id } })).toBe(3);
  });

  it('start blocked until dependency done; cancelled dependency does not block; spec must be approved', async () => {
    const { project } = await approvedSpec();
    const draft = await specs.create(owner(), { project_id: project.key, title: 'Draft spec', content: CONTENT });
    const draftTask = await tasks.create(owner(), { spec_id: draft.key, title: 'Early task', refs: ['AC-01'] });
    expect(draftTask.key).toBe(`${draft.key}.1`);
    await expect(transitions.start(owner(), draftTask.key)).rejects.toMatchObject({
      status: 422,
      response: { code: 'TASK_SPEC_NOT_STARTABLE', details: { spec_status: 'draft' } },
    });

    const { spec } = await approvedSpec();
    const base = await tasks.create(owner(), { spec_id: spec.id, title: 'Base' });
    const other = await tasks.create(owner(), { spec_id: spec.key, title: 'Other' });
    const dependent = await tasks.create(owner(), { spec_id: spec.key, title: 'Dependent', depends_on_task_ids: [base.key, other.id] });
    expect(dependent).toMatchObject({ blocked: true, depends_on: [{ key: base.key }, { key: other.key }] });

    await expect(transitions.start(owner(), dependent.key)).rejects.toMatchObject({
      status: 422,
      response: {
        code: 'TASK_BLOCKED',
        message: `task ${dependent.key} blocked by ${base.key} (todo), ${other.key} (todo)`,
        details: { blocked_by: [{ key: base.key, status: 'todo' }, { key: other.key, status: 'todo' }] },
      },
    });
    await finish(base.key);
    await transitions.cancel(owner(), other.key, { comment: 'not needed' });
    const started = await transitions.start(owner(), dependent.key);
    expect(started.task).toMatchObject({ status: 'in_progress', blocked: false });

    await expect(tasks.create(owner(), { spec_id: spec.key, title: 'x', depends_on_task_ids: [draftTask.key] })).rejects.toMatchObject({
      response: { code: 'DEPENDENCY_CROSS_PROJECT' },
    });
  });

  it('reopen task reopens spec and epic; done spec rejects new tasks; cancelling the last open task completes the spec', async () => {
    const { epic, spec } = await approvedSpec();
    const a = await tasks.create(owner(), { spec_id: spec.key, title: 'A' });
    const b = await tasks.create(owner(), { spec_id: spec.key, title: 'B' });
    await finish(a.key);
    await transitions.start(owner(), b.key);
    const cancelled = await transitions.cancel(owner(), b.key);
    expect(cancelled).toMatchObject({ spec_transition: { from: 'in_progress', to: 'done' }, epic_transition: { to: 'done' } });

    await expect(tasks.create(owner(), { spec_id: spec.key, title: 'Late' })).rejects.toMatchObject({
      status: 409,
      response: { code: 'SPEC_NOT_ACCEPTING_TASKS' },
    });
    await expect(tasks.update(owner(), a.key, { title: 'Renamed' })).rejects.toMatchObject({
      status: 409,
      response: { code: 'TASK_READ_ONLY', details: { allowed_fields: ['branch_name', 'pr_url'] } },
    });
    const linked = await tasks.update(owner(), a.key, { branch_name: 'feat/a', pr_url: 'https://github.com/acme/api/pull/1' });
    expect(linked).toMatchObject({ branch_name: 'feat/a', pr_url: 'https://github.com/acme/api/pull/1' });

    const reopened = await transitions.reopen(owner(), a.key);
    expect(reopened).toMatchObject({
      transition: { from: 'done', to: 'in_progress' },
      spec_transition: { from: 'done', to: 'in_progress' },
      epic_transition: { from: 'done', to: 'in_progress' },
      task: { completed_at: null },
    });
    const spec2 = await prisma.spec.findUniqueOrThrow({ where: { id: spec.id } });
    expect(spec2.done_at).toBeNull();

    const back = await transitions.reopen(owner(), b.key);
    expect(back.transition).toEqual({ action: 'reopen', from: 'cancelled', to: 'todo' });
    expect(await status('epic', epic.id)).toBe('in_progress');

    await specTransitions.cancel(owner(), spec.key);
    await transitions.cancel(owner(), b.key);
    await expect(transitions.reopen(owner(), b.key)).rejects.toMatchObject({ status: 409, response: { code: 'SPEC_READ_ONLY' } });
  });

  it('parallel completion of the last two tasks results in spec done', async () => {
    const { epic, spec } = await approvedSpec();
    const created = await bulk.bulkCreate(owner(), spec.key, {
      tasks: [{ temp_id: '1', title: 'One' }, { temp_id: '2', title: 'Two' }],
    });
    for (const t of created.created) {
      await transitions.start(owner(), t.key);
      await transitions.submit(owner(), t.key);
    }
    const results = await Promise.all(created.created.map((t) => transitions.complete(reviewer(), t.key)));
    expect(results.filter((r) => r.spec_transition?.to === 'done')).toHaveLength(1);
    expect(await status('spec', spec.id)).toBe('done');
    expect(await status('epic', epic.id)).toBe('done');
  });

  it('progress excludes cancelled specs and cancelled specs carry no coverage warnings', async () => {
    const project = await newProject();
    const epic = await epics.create(owner(), { project_id: project.key, title: 'Abandoned' });
    const first = await specs.create(owner(), { project_id: project.key, epic_id: epic.key, title: 'First', content: CONTENT });
    const second = await specs.create(owner(), { project_id: project.key, epic_id: epic.key, title: 'Second', content: CONTENT });

    const open = await specs.get(owner(), first.key);
    expect(open.warnings).toEqual({ uncovered_acs: ['AC-01', 'AC-02', 'AC-03'] });

    const cancelled = await specTransitions.cancel(owner(), first.key);
    expect(cancelled.transition).toMatchObject({ action: 'cancel', to: 'cancelled' });
    expect(cancelled.warnings).toEqual({});
    expect(cancelled.spec.warnings).toEqual({});
    await specTransitions.cancel(owner(), second.key);
    expect((await specs.get(owner(), first.key)).warnings).toEqual({});
    expect((await specInsights.context(owner(), first.key)).warnings).toEqual({});

    const summary = (await projects.list(owner(), { q: project.name })).items.find((p) => p.id === project.id);
    expect(summary).toMatchObject({ specs_count: 0, specs_total: 2, specs_done: 0, specs_done_percent: 0, tasks_total: 0, tasks_done: 0 });
    expect(await projects.get(owner(), project.key)).toMatchObject({ specs_count: 0, specs_total: 2 });
    expect((await epics.get(owner(), epic.key)).progress).toEqual({ done: 0, total: 0, percent: 0 });
    expect(await insights.overview(owner(), project.key)).toMatchObject({
      specs_count: 0,
      specs_cancelled: 2,
      specs_total: 2,
      specs_done: 0,
      specs_done_percent: 0,
      velocity_specs_per_week: 0,
    });

    const reopened = await specTransitions.reopen(owner(), second.key);
    expect(reopened.warnings).toEqual({ uncovered_acs: ['AC-01', 'AC-02', 'AC-03'] });
    expect(await projects.get(owner(), project.key)).toMatchObject({ specs_count: 1, specs_total: 2, specs_done_percent: 0 });
    expect(await insights.overview(owner(), project.key)).toMatchObject({ specs_count: 1, specs_cancelled: 1, specs_total: 2 });
    expect((await epics.get(owner(), epic.key)).progress).toEqual({ done: 0, total: 1, percent: 0 });
  });

  it('complete lists only dependents whose every dependency is resolved as unblocked', async () => {
    const { spec } = await approvedSpec();
    const created = await bulk.bulkCreate(owner(), spec.key, {
      tasks: [
        { temp_id: 'a', title: 'A' },
        { temp_id: 'b', title: 'B' },
        { temp_id: 'd', title: 'D', depends_on_temp_ids: ['a', 'b'] },
        { temp_id: 'e', title: 'E', depends_on_temp_ids: ['a'] },
      ],
    });
    const [a, b, d, e] = created.created;
    expect((await finish(a.key)).unblocked).toEqual([{ id: e.id, key: e.key, title: 'E' }]);
    expect((await transitions.cancel(owner(), b.key)).unblocked).toEqual([{ id: d.id, key: d.key, title: 'D' }]);
  });

  it('task-graph and overview reflect the final state', async () => {
    const { project, epic, spec } = await approvedSpec();
    const created = await bulk.bulkCreate(owner(), spec.key, {
      tasks: [
        { temp_id: 'a', title: 'A', priority: 'high' },
        { temp_id: 'b', title: 'B', depends_on_temp_ids: ['a'] },
        { temp_id: 'c', title: 'C', depends_on_temp_ids: ['b'] },
      ],
    });
    const [a, b, c] = created.created;
    const completedA = await finish(a.key);
    expect(completedA.unblocked).toEqual([{ id: b.id, key: b.key, title: 'B' }]);
    const cancelledC = await transitions.cancel(owner(), c.key);
    expect(cancelledC.unblocked).toEqual([]);

    const graph = await insights.taskGraph(owner(), project.key);
    expect(graph.nodes.map((n) => [n.key, n.status, n.blocked])).toEqual([
      [a.key, 'done', false],
      [b.key, 'todo', false],
    ]);
    expect(graph.edges).toEqual([{ from: a.id, to: b.id }]);
    const withCancelled = await insights.taskGraph(owner(), project.key, { include_cancelled: true, include_done: false, spec_id: spec.key });
    expect(withCancelled.nodes.map((n) => n.key)).toEqual([b.key, c.key]);
    expect(withCancelled.nodes[1]).toMatchObject({ blocked: true, spec_key: spec.key });
    expect(withCancelled.edges).toEqual([{ from: b.id, to: c.id }]);

    await finish(b.key);
    const overview = await insights.overview(owner(), project.id);
    expect(overview).toMatchObject({
      specs_count: 1,
      specs_cancelled: 0,
      specs_total: 1,
      specs_done: 1,
      tasks_total: 2,
      tasks_done: 2,
      specs_by_status: { draft: 0, in_review: 0, approved: 0, in_progress: 0, done: 1, cancelled: 0 },
      specs_done_percent: 100,
      velocity_specs_per_week: 0.3,
      tasks_by_status: { todo: 0, in_progress: 0, in_review: 0, done: 2, cancelled: 1 },
      epics: [{ id: epic.id, key: epic.key, status: 'done', progress: { done: 1, total: 1, percent: 100 } }],
    });
    expect(overview.avg_approved_to_done_days).toEqual(expect.any(Number));
    expect(overview.avg_approved_to_done_days).toBeGreaterThanOrEqual(0);
  });

  it('ALY-184: MCP bulk create assigns omitted items to the caller, keeps explicit null and ids; web stays unassigned', async () => {
    const { project, spec } = await approvedSpec();
    const mcp = await bulk.bulkCreate(owner(true), spec.key, {
      tasks: [
        { temp_id: 'a', title: 'Defaulted' },
        { temp_id: 'b', title: 'Explicit null', assignee_id: null },
        { temp_id: 'c', title: 'Explicit id', assignee_id: seed.reviewer },
      ],
    });
    expect(mcp.created.map((t) => t.assignee?.id ?? null)).toEqual([seed.owner, null, seed.reviewer]);
    const web = await bulk.bulkCreate(owner(), spec.key, { tasks: [{ temp_id: 'w', title: 'Web omitted' }] });
    expect(web.created.map((t) => t.assignee?.id ?? null)).toEqual([null]);
    expect((await tasks.list(owner(), { project_id: project.key, mine: true })).items.map((t) => t.title)).toEqual(['Defaulted']);
  });

  it('dependencies, next, lists and team rules', async () => {
    const { project, spec } = await approvedSpec();
    const [a, b, c] = (
      await bulk.bulkCreate(owner(), spec.key, {
        tasks: [
          { temp_id: 'a', title: 'A', priority: 'low' },
          { temp_id: 'b', title: 'B', priority: 'critical' },
          { temp_id: 'c', title: 'C', priority: 'critical', assignee_id: seed.reviewer },
        ],
      })
    ).created;

    const deps = await dependencies.add(owner(true), b.key, a.key);
    expect(deps).toEqual({ depends_on: [expect.objectContaining({ key: a.key })], blocks: [], team: project.team }); // ALY-24 AC-11
    expect(await dependencies.add(owner(), b.key, a.id)).toEqual(deps); // idempotent
    await dependencies.add(owner(), c.key, b.key);
    await expect(dependencies.add(owner(), a.key, c.key)).rejects.toMatchObject({
      status: 422,
      response: { code: 'DEPENDENCY_CYCLE', details: { path: [a.key, c.key, b.key, a.key] } },
    });
    await expect(dependencies.add(owner(), a.key, a.key)).rejects.toMatchObject({ response: { code: 'DEPENDENCY_CYCLE', details: { path: [a.key, a.key] } } });
    await expect(dependencies.add(asUser(seed, seed.otherTeamUser, seed.teamB), a.key, c.key)).rejects.toMatchObject({
      status: 404,
      response: { code: 'TASK_NOT_FOUND', details: { id: a.key } },
    });

    // next: B and C are blocked → A (low) is the only ready task.
    expect((await tasks.next(owner(), { project_id: project.key })).task?.key).toBe(a.key);
    await dependencies.remove(owner(), c.key, b.key);
    // C is critical but assigned to the reviewer: visible to the reviewer, not to the owner's filter.
    expect((await tasks.next(reviewer(), { project_id: project.key, assignee_id: 'me' })).task?.key).toBe(c.key);
    expect((await tasks.next(owner(), { project_id: project.key, assignee_id: 'me' })).task?.key).toBe(a.key);
    expect(await tasks.next(owner(), { spec_id: spec.key, assignee_id: seed.manager })).toEqual({ task: expect.objectContaining({ key: a.key }) });

    await transitions.cancel(owner(), a.key);
    const defaults = await tasks.list(owner(), { project_id: project.key });
    expect(defaults.items.map((t) => t.key)).toEqual([b.key, c.key]);
    const all = await tasks.list(owner(), { project_id: project.key, include_cancelled: true });
    expect(all.total).toBe(3);
    expect((await tasks.list(reviewer(), { project_id: project.key, mine: true })).items.map((t) => t.key)).toEqual([c.key]);
    expect((await tasks.list(owner(), { spec_id: spec.key, status: ['cancelled'] })).items.map((t) => t.key)).toEqual([a.key]);
    expect((await tasks.list(owner(), { spec_id: spec.key, blocked: false })).items.map((t) => t.key)).toEqual([b.key, c.key]);

    await expect(tasks.get(asUser(seed, seed.otherTeamUser, seed.teamB), b.key)).rejects.toMatchObject({ status: 404, response: { code: 'TASK_NOT_FOUND' } });
    // ALY-15 BR-03 / D-18: sub-resources and list filters of another team behave like a missing key.
    await expect(dependencies.list(asUser(seed, seed.otherTeamUser, seed.teamB), b.key)).rejects.toMatchObject({
      status: 404,
      response: { code: 'TASK_NOT_FOUND', details: { id: b.key } },
    });
    await expect(tasks.list(asUser(seed, seed.otherTeamUser, seed.teamB), { spec_id: spec.key })).rejects.toMatchObject({
      status: 404,
      response: { code: 'SPEC_NOT_FOUND', details: { id: spec.key } },
    });
    expect((await dependencies.list(asUser(seed, seed.manager, seed.teamB), b.key)).depends_on).toEqual([expect.objectContaining({ key: a.key })]);
    const detail = await tasks.get(asUser(seed, seed.manager, seed.teamB), b.key);
    expect(detail).toMatchObject({ depends_on: [{ key: a.key, status: 'cancelled' }], blocked: false });
    await expect(tasks.update(owner(), b.key, { assignee_id: seed.otherTeamUser })).rejects.toMatchObject({
      response: { code: 'USER_NOT_TEAM_MEMBER' },
    });
    const updated = await tasks.update(owner(true), b.key, { refs: ['AC-02', 'AC-01'], assignee_id: seed.reviewer, notes: 'hint' });
    expect(updated).toMatchObject({ refs: ['AC-02', 'AC-01'], assignee: { id: seed.reviewer }, notes: 'hint' });
    const events = await prisma.activityEvent.findMany({ where: { entity_type: 'task', entity_id: b.id, batch_id: { not: null } } });
    expect(events.map((e) => e.event_type)).toEqual(expect.arrayContaining(['refs_changed', 'assignment_changed', 'description_changed']));
    await expect(tasks.update(owner(), b.key, { refs: ['AC-99'] })).rejects.toMatchObject({ response: { code: 'TASK_INVALID_REFS' } });

    // Manager (team B, projects:manage) can transition a team A task.
    const managed = await transitions.start(asUser(seed, seed.manager, seed.teamB), b.key);
    expect(managed.task.assignee?.id).toBe(seed.reviewer);
  });
  it('spec card stats on list/detail, task bulk update (per-task results) and sorting', async () => {
    const { project, spec } = await approvedSpec();
    const created = await bulk.bulkCreate(owner(), spec.key, {
      tasks: Array.from({ length: 11 }, (_, i) => ({
        temp_id: `t${i + 1}`,
        title: `Task ${i + 1}`,
        refs: i === 0 ? ['AC-01'] : i === 1 ? ['AC-02'] : [],
      })),
    });
    const t = created.created;
    expect(t.map((x) => x.key)).toEqual(Array.from({ length: 11 }, (_, i) => `${spec.key}.${i + 1}`));

    // Transition: not all-or-nothing, unknown refs reported per task.
    const started = await bulkUpdates.bulkUpdate(owner(true), { task_ids: [t[0].key, t[1].id, 'NOPE-1.1'], transition: 'start' });
    expect(started.results).toEqual([
      expect.objectContaining({ id: t[0].id, key: t[0].key, ok: true, task: expect.objectContaining({ status: 'in_progress' }) }),
      expect.objectContaining({ id: t[1].id, ok: true }),
      expect.objectContaining({ ref: 'NOPE-1.1', id: null, ok: false, error: expect.objectContaining({ code: 'TASK_NOT_FOUND' }) }),
    ]);
    await bulkUpdates.bulkUpdate(owner(), { task_ids: [t[0].key], transition: 'submit' });
    const completed = await bulkUpdates.bulkUpdate(owner(), { task_ids: [t[0].key, t[2].key], transition: 'complete' });
    expect(completed.results.map((r) => r.ok)).toEqual([true, false]);
    expect(completed.results[1]).toMatchObject({ error: { code: 'TASK_INVALID_TRANSITION', details: { from: 'todo' } } });
    await bulkUpdates.bulkUpdate(owner(), { task_ids: [t[1].key], transition: 'cancel' });

    // Set: done tasks are read-only; activity carries metadata.source.
    const set = await bulkUpdates.bulkUpdate(owner(true), { task_ids: [t[0].key, t[2].key, t[3].key], set: { priority: 'high', assignee_id: seed.reviewer } });
    expect(set.results.map((r) => r.ok)).toEqual([false, true, true]);
    expect(set.results[0]).toMatchObject({ error: { code: 'TASK_READ_ONLY' } });
    expect(set.results[1]).toMatchObject({ task: { priority: 'high', assignee: { id: seed.reviewer } } });
    const events = await prisma.activityEvent.findMany({ where: { entity_type: 'task', entity_id: t[2].id, event_type: 'priority_changed' } });
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({ source: 'mcp' });
    await expect(
      bulkUpdates.bulkUpdate(owner(), { task_ids: [t[2].key], set: { assignee_id: seed.otherTeamUser } }),
    ).rejects.toMatchObject({ response: { code: 'USER_NOT_TEAM_MEMBER' } });
    // ALY-15 D-24: another team's task comes back exactly like a missing ref.
    expect(
      await bulkUpdates.bulkUpdate(asUser(seed, seed.otherTeamUser, seed.teamB), { task_ids: [t[2].key], transition: 'start' }),
    ).toEqual({
      results: [
        { ref: t[2].key, id: null, key: null, ok: false, error: { code: 'TASK_NOT_FOUND', message: `task ${t[2].key} not found`, details: { id: t[2].key } } },
      ],
    });

    // Cross-project requests are rejected as a whole.
    const other = await newProject();
    const otherSpec = await specs.create(owner(), { project_id: other.key, title: 'Other' });
    const otherTask = await tasks.create(owner(), { spec_id: otherSpec.key, title: 'Other task' });
    await expect(bulkUpdates.bulkUpdate(owner(), { task_ids: [t[2].key, otherTask.key], transition: 'cancel' })).rejects.toMatchObject({
      response: { code: 'BULK_INVALID' },
    });

    // Task sorting and priority filter.
    const byKey = await tasks.list(owner(), { spec_id: spec.key, include_cancelled: true, sort: 'key', limit: 3, offset: 8 });
    expect(byKey.items.map((x) => x.key)).toEqual([`${spec.key}.9`, `${spec.key}.10`, `${spec.key}.11`]);
    expect(byKey.total).toBe(11);
    const desc = await tasks.list(owner(), { spec_id: spec.key, sort: '-key', limit: 2 });
    expect(desc.items.map((x) => x.key)).toEqual([`${spec.key}.11`, `${spec.key}.10`]);
    expect((await tasks.list(owner(), { spec_id: spec.key, sort: 'priority', limit: 2 })).items.map((x) => x.key)).toEqual([t[2].key, t[3].key]);
    expect((await tasks.list(owner(), { spec_id: spec.key, priority: ['high', 'critical'] })).items.map((x) => x.key)).toEqual([t[2].key, t[3].key]);
    const recent = await tasks.list(owner(), { spec_id: spec.key, sort: '-updated_at', limit: 1 });
    expect([t[2].key, t[3].key]).toContain(recent.items[0].key);

    // Card stats: draft spec with open items and comments in the same project.
    const draft = await specs.create(owner(), {
      project_id: project.key,
      title: 'Draft',
      priority: 'critical',
      content: `${CONTENT}\n- [Q-01] Which SLA?\n- [Q-02] (resolved) Retention → 30 days\n- [Q-03] Region? → eu-west (Resolved)\nTBD [NEEDS CLARIFICATION]`,
    });
    const comment = (resolved: boolean) =>
      prisma.comment.create({
        data: {
          tenant_id: seed.tenantId,
          team_id: seed.teamA,
          entity_type: 'spec',
          entity_id: draft.id,
          created_by: seed.owner,
          content: 'hm',
          ...(resolved ? { resolved_at: new Date(), resolved_by: seed.owner } : {}),
        },
      });
    await comment(false);
    await comment(true);

    const list = await specs.list(owner(), { project_id: project.key, sort: 'key' });
    expect(list.items.map((x) => x.key)).toEqual([spec.key, draft.key]);
    expect(list.items[0].stats).toEqual({ ac_total: 3, ac_covered: 1, open_items: 0, comments_open: 0, tasks_total: 10, tasks_done: 1, has_content: true });
    expect(list.items[1].stats).toEqual({ ac_total: 3, ac_covered: 0, open_items: 2, comments_open: 1, tasks_total: 0, tasks_done: 0, has_content: true });
    expect((await specs.get(owner(), draft.key)).stats).toEqual(list.items[1].stats);
    expect((await specs.get(owner(), spec.key)).stats).toEqual(list.items[0].stats);
    expect((await specs.list(owner(), { project_id: project.key, sort: 'priority' })).items.map((x) => x.key)).toEqual([draft.key, spec.key]);
    expect((await specs.list(owner(), { project_id: project.key, sort: '-key' })).items.map((x) => x.key)).toEqual([draft.key, spec.key]);
  });
});
