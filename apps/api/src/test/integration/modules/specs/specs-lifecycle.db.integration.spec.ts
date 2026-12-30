import { TestingModule } from '@nestjs/testing';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { ProjectAppsService } from '../../../../modules/projects/project-apps.service.js';
import { EpicsService } from '../../../../modules/epics/epics.service.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { SpecTransitionsService } from '../../../../modules/specs/spec-transitions.service.js';
import { SpecVersionsService } from '../../../../modules/specs/spec-versions.service.js';
import { SpecRelationsService } from '../../../../modules/specs/spec-relations.service.js';
import { SpecInsightsService } from '../../../../modules/specs/spec-insights.service.js';
import { SpecProgressRecalculator } from '../../../../modules/specs/spec-progress.recalculator.js';
import { SpecsRepository } from '../../../../modules/specs/infrastructure/specs.repository.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asUser,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../projects/projects-db.harness.js';

const CONTENT = ['## Rules', '- [BR-01] Only current results', '## Acceptance', '- [AC-01] Keep old versions', '- [AC-02] Notify owner'].join('\n');

describeDb('Specs lifecycle on PostgreSQL', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let apps: ProjectAppsService;
  let epics: EpicsService;
  let specs: SpecsService;
  let transitions: SpecTransitionsService;
  let versions: SpecVersionsService;
  let relations: SpecRelationsService;
  let insights: SpecInsightsService;
  let progress: SpecProgressRecalculator;
  let repository: SpecsRepository;
  let seed: ProjectsDbSeed;
  let counter = 0;

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    apps = moduleRef.get(ProjectAppsService);
    epics = moduleRef.get(EpicsService);
    specs = moduleRef.get(SpecsService);
    transitions = moduleRef.get(SpecTransitionsService);
    versions = moduleRef.get(SpecVersionsService);
    relations = moduleRef.get(SpecRelationsService);
    insights = moduleRef.get(SpecInsightsService);
    progress = moduleRef.get(SpecProgressRecalculator);
    repository = moduleRef.get(SpecsRepository);
    seed = await seedProjectsTenant(prisma, { unlimitedProjects: true });
  }, 60_000);

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  }, 60_000);

  const owner = () => asUser(seed, seed.owner, seed.teamA);
  const reviewer = (mcp = false) => asUser(seed, seed.reviewer, seed.teamA, { mcp });

  /** Fresh project per test (keys are unique per tenant). */
  async function newProject() {
    counter += 1;
    const key = `S${counter}${seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase()}`.slice(0, 8);
    return projects.create(owner(), { name: `Specs ${counter}`, key });
  }

  /** Spec in in_review with CONTENT. */
  async function specInReview(projectKey: string, extra: Record<string, unknown> = {}) {
    const spec = await specs.create(owner(), { project_id: projectKey, title: 'Reprocess results', content: CONTENT, ...extra });
    await transitions.submit(owner(), spec.key);
    return spec;
  }

  /** Moves an approved spec to in_progress through the F3 hook (a started task). */
  async function startViaTask(spec: { id: string; key: string; project_id: string }) {
    await prisma.task.create({
      data: {
        tenant_id: seed.tenantId,
        project_id: spec.project_id,
        spec_id: spec.id,
        key: `${spec.key}.1`,
        title: 'Implement',
        status: 'in_progress',
        refs: ['AC-01'],
        created_by: seed.owner,
      },
    });
    const ctx = owner();
    const result = await prisma.$transaction(async (tx) => {
      await repository.lockSpecChain(tx, spec.id);
      return progress.recalcFromTasks(tx, spec.id, ctx, { task_key: `${spec.key}.1`, action: 'start' });
    });
    progress.publish(ctx, result);
    return result;
  }

  it('approve → edit → approvals invalidated and status back to in_review', async () => {
    const project = await newProject();
    const spec = await specInReview(project.key);

    const approved = await transitions.approve(reviewer(), spec.key, { comment: 'LGTM', version: 1 });
    expect(approved).toMatchObject({
      transition: { action: 'approve', from: 'in_review', to: 'approved' },
      previous_status: 'in_review',
      spec: { status: 'approved', approvals_on_current: 1, current_version: 1 },
    });
    expect(approved.spec.approved_at).not.toBeNull();

    const edited = await specs.update(owner(), spec.key, { content: `${CONTENT}\n- [AC-03] Audit log`, base_version: 1 });
    expect(edited).toMatchObject({ status: 'in_review', current_version: 2, approvals_on_current: 0, approved_at: null });
    expect(edited.approvals).toEqual([expect.objectContaining({ version: 1, is_current_version: false, comment: 'LGTM' })]);

    await expect(specs.update(owner(), spec.key, { title: 'stale', base_version: 1 })).rejects.toMatchObject({
      response: { code: 'SPEC_VERSION_CONFLICT', details: { current_version: 2 } },
    });
    await expect(transitions.approve(reviewer(), spec.key, { version: 1 })).rejects.toMatchObject({
      response: { code: 'SPEC_VERSION_CONFLICT' },
    });
    const reapproved = await transitions.approve(reviewer(), spec.key, { version: 2 });
    expect(reapproved.spec).toMatchObject({ status: 'approved', approvals_on_current: 1 });

    const events = await prisma.activityEvent.findMany({
      where: { tenant_id: seed.tenantId, entity_id: spec.id, event_type: 'status_changed' },
      orderBy: { created_at: 'asc' },
    });
    expect(events.map((e) => `${e.old_value}->${e.new_value}`)).toEqual([
      'draft->in_review',
      'in_review->approved',
      'approved->in_review',
      'in_review->approved',
    ]);
    expect(events[2].metadata).toMatchObject({ automatic: true, reason: 'approvals_invalidated', source: 'web' });
  });

  it('self-approval via mcp stores source and self_approval', async () => {
    const project = await newProject();
    const spec = await specInReview(project.key);

    const result = await transitions.approve(asUser(seed, seed.owner, seed.teamA, { mcp: true }), spec.key);
    expect(result.approval).toMatchObject({ source: 'mcp', self_approval: true, is_current_version: true });
    expect(result.spec.approvals).toEqual([expect.objectContaining({ source: 'mcp', self_approval: true })]);

    const row = await prisma.specApproval.findFirstOrThrow({ where: { spec_id: spec.id } });
    expect(row).toMatchObject({ source: 'mcp', version: 1, user_id: seed.owner });
    const event = await prisma.activityEvent.findFirstOrThrow({ where: { entity_id: spec.id, event_type: 'approval_added' } });
    expect(event.metadata).toEqual({ version: 1, self_approval: true, source: 'mcp' });

    await expect(transitions.removeApproval(reviewer(), spec.key)).rejects.toMatchObject({ response: { code: 'SPEC_APPROVAL_NOT_FOUND' } });
    const removed = await transitions.removeApproval(owner(), spec.key);
    expect(removed).toMatchObject({ transition: { from: 'approved', to: 'in_review' }, spec: { status: 'in_review', approvals: [] } });
  });

  it('submit fails with open Q then passes after deprecating it', async () => {
    const project = await newProject();
    const spec = await specs.create(owner(), {
      project_id: project.id,
      title: 'With questions',
      content: `${CONTENT}\n- [Q-01] Which SLA?\n\n[NEEDS CLARIFICATION] retention`,
    });
    expect(spec.open_items).toEqual([
      { type: 'question', anchor: 'Q-01', line: 6 },
      { type: 'needs_clarification', marker: '[NEEDS CLARIFICATION]', line: 8 },
    ]);
    await expect(transitions.submit(owner(), spec.key)).rejects.toMatchObject({
      status: 422,
      response: { code: 'SPEC_HAS_OPEN_ITEMS', message: `spec ${spec.key} has open items: Q-01, [NEEDS CLARIFICATION] at line 8` },
    });

    await specs.update(owner(), spec.key, { content: CONTENT });
    const submitted = await transitions.submit(owner(), spec.key);
    expect(submitted.spec.status).toBe('in_review');

    const anchors = await insights.anchors(owner(), spec.key, true);
    expect(anchors.find((a) => a.anchor === 'Q-01')).toMatchObject({ deprecated: true, version: 1 });
    expect((await insights.anchors(owner(), spec.key)).map((a) => a.anchor)).toEqual(['AC-01', 'AC-02', 'BR-01']);
  });

  it('resolved questions do not block submit and are exposed as resolved anchors', async () => {
    const project = await newProject();
    const spec = await specs.create(owner(), {
      project_id: project.id,
      title: 'Resolved questions',
      content: `${CONTENT}\n- [Q-01] Which SLA?`,
    });
    await expect(transitions.submit(owner(), spec.key)).rejects.toMatchObject({
      response: { code: 'SPEC_HAS_OPEN_ITEMS', details: { open_items: [{ type: 'question', anchor: 'Q-01', line: 6 }] } },
    });

    const updated = await specs.update(owner(), spec.key, { content: `${CONTENT}\n- [Q-01] (Resolved) Which SLA? → 5 min` });
    expect(updated.open_items).toEqual([]);
    const submitted = await transitions.submit(owner(), spec.key);
    expect(submitted.spec.status).toBe('in_review');

    const anchors = await insights.anchors(owner(), spec.key);
    expect(anchors.find((a) => a.anchor === 'Q-01')).toMatchObject({ resolved: true, deprecated: false, kind: 'Q' });
    expect(anchors.find((a) => a.anchor === 'AC-01')).toMatchObject({ resolved: false });
    const context = await insights.context(owner(), spec.key);
    expect(context.open_items).toEqual([]);
    expect(context.anchors.find((a) => a.anchor === 'Q-01')?.resolved).toBe(true);
  });

  it('anchors deprecated, never deleted; restored anchors are reactivated', async () => {
    const project = await newProject();
    const spec = await specs.create(owner(), { project_id: project.key, title: 'Anchors', content: CONTENT });
    await specs.update(owner(), spec.key, { content: '- [BR-01] Only current results' });
    await specs.update(owner(), spec.key, { content: '- [BR-01] Only current results\n- [AC-02] Notify owner (again)' });

    const rows = await prisma.specAnchor.findMany({ where: { spec_id: spec.id }, orderBy: { anchor: 'asc' } });
    expect(rows.map((r) => [r.anchor, r.deprecated, r.version])).toEqual([
      ['AC-01', true, 1],
      ['AC-02', false, 3],
      ['BR-01', false, 3],
    ]);
    expect(rows.find((r) => r.anchor === 'AC-02')?.text).toBe('Notify owner (again)');

    await expect(specs.update(owner(), spec.key, { content: '- [AC-02] a\n- [AC-02] b' })).rejects.toMatchObject({
      response: { code: 'SPEC_DUPLICATE_ANCHOR' },
    });
    const listed = await versions.list(owner(), spec.key);
    expect(listed.map((v) => v.version)).toEqual([3, 2, 1]);
    const diff = await versions.diff(owner(), spec.key, 1, 3);
    expect(diff.stats).toEqual({ additions: 1, deletions: 4 });
  });

  it('in_progress amendment requires change_note and keeps status (D-27)', async () => {
    const project = await newProject();
    const epic = await epics.create(owner(), { project_id: project.key, title: 'Epic' });
    const spec = await specInReview(project.key, { epic_id: epic.key });
    await transitions.approve(reviewer(), spec.key);

    const started = await startViaTask(spec);
    expect(started.spec).toMatchObject({ from: 'approved', to: 'in_progress' });
    expect(started.epic).toMatchObject({ changed: true, from: 'planned', to: 'in_progress' });
    expect((await epics.get(owner(), epic.key)).status).toBe('in_progress');

    await expect(specs.update(owner(), spec.key, { content: `${CONTENT}\nmore` })).rejects.toMatchObject({
      status: 422,
      response: { code: 'SPEC_CHANGE_NOTE_REQUIRED' },
    });
    const amended = await specs.update(owner(), spec.key, { content: `${CONTENT}\nmore`, change_note: 'Clarify AC-02' });
    expect(amended).toMatchObject({ status: 'in_progress', current_version: 2 });
    const version = await prisma.activityEvent.findFirstOrThrow({ where: { entity_id: spec.id, event_type: 'version_created' } });
    expect(version.metadata).toMatchObject({ version: 2, change_note: 'Clarify AC-02', highlight: true });

    const context = await insights.context(owner(), spec.key);
    expect(context).toMatchObject({
      project: { key: project.key, name: project.name },
      epic: { key: epic.key, title: 'Epic' },
      tasks: [{ key: `${spec.key}.1`, status: 'in_progress', refs: ['AC-01'], blocked: false }],
      coverage: { uncovered: [{ anchor: 'AC-02', text: 'Notify owner' }] },
      warnings: { uncovered_acs: ['AC-02'] },
      approvals: { count: 0, approvers: [] },
    });

    // cancel → epic recalculated (only cancelled specs left → planned); reopen cancelled → draft
    const cancelled = await transitions.cancel(owner(), spec.key, { reason: 'descoped' });
    expect(cancelled.spec.status).toBe('cancelled');
    expect((await epics.get(owner(), epic.key)).status).toBe('planned');
    await expect(specs.update(owner(), spec.key, { title: 'x' })).rejects.toMatchObject({ response: { code: 'SPEC_READ_ONLY' } });
    const reopened = await transitions.reopen(owner(), spec.key);
    expect(reopened).toMatchObject({ previous_status: 'cancelled', spec: { status: 'draft', submitted_at: null, approved_at: null } });
  });

  it('concurrent approve and edit do not leave approved spec on stale version', async () => {
    const project = await newProject();
    for (let round = 0; round < 5; round++) {
      const spec = await specInReview(project.key);
      await Promise.allSettled([
        transitions.approve(reviewer(), spec.key),
        specs.update(owner(), spec.key, { content: `${CONTENT}\n- [D-0${round + 1}] decided` }),
      ]);
      const row = await prisma.spec.findUniqueOrThrow({ where: { id: spec.id } });
      const onCurrent = await prisma.specApproval.count({ where: { spec_id: spec.id, version: row.current_version } });
      expect(row.current_version).toBe(2);
      if (row.status === 'approved') expect(onCurrent).toBe(1);
      else expect([row.status, onCurrent]).toEqual(['in_review', 0]);
    }
  });

  it('enforces team writes, cross-project and acyclic dependencies, and returns updated lists', async () => {
    const project = await newProject();
    const other = await newProject();
    const a = await specs.create(owner(), { project_id: project.key, title: 'A' });
    const b = await specs.create(owner(), { project_id: project.key, title: 'B' });
    const c = await specs.create(owner(), { project_id: project.key, title: 'C' });
    const foreign = await specs.create(owner(), { project_id: other.key, title: 'Foreign' });

    await expect(transitions.cancel(asUser(seed, seed.otherTeamUser, seed.teamB), a.key)).rejects.toMatchObject({
      status: 404,
      response: { code: 'SPEC_NOT_FOUND', details: { id: a.key } },
    });
    // ALY-15 BR-03 / D-18: reads of another team's spec come back exactly like a missing key.
    const nonMember = asUser(seed, seed.otherTeamUser, seed.teamB);
    const reads = [
      () => versions.list(nonMember, a.key),
      () => versions.get(nonMember, a.key, 1),
      () => insights.context(nonMember, a.key),
      () => relations.listDependencies(nonMember, a.key),
    ];
    for (const read of reads) {
      await expect(read()).rejects.toMatchObject({ status: 404, response: { code: 'SPEC_NOT_FOUND', details: { id: a.key } } });
    }
    await expect(insights.context(asUser(seed, seed.manager, seed.teamB), a.key)).resolves.toMatchObject({ spec: { key: a.key } });
    await expect(relations.addDependency(owner(), a.key, foreign.key)).rejects.toMatchObject({ response: { code: 'DEPENDENCY_CROSS_PROJECT' } });

    // ALY-24 AC-10: dependency add/remove/list responses carry the spec's project team label.
    const teamLabel = await prisma.team.findUniqueOrThrow({ where: { id: seed.teamA }, select: { id: true, name: true, prefix: true } });
    expect(await relations.addDependency(owner(), a.key, b.key)).toEqual({
      depends_on: [{ id: b.id, key: b.key, title: 'B', status: 'draft' }],
      consumers: [],
      team: teamLabel,
    });
    await relations.addDependency(owner(), b.key, c.id);
    await relations.addDependency(owner(), b.key, c.key); // idempotent
    await expect(relations.addDependency(owner(), c.key, a.key)).rejects.toMatchObject({
      response: { code: 'DEPENDENCY_CYCLE', details: { path: [c.key, a.key, b.key, c.key] } },
    });
    expect((await specs.get(owner(), b.key)).dependencies).toEqual({
      depends_on: [expect.objectContaining({ key: c.key })],
      consumers: [expect.objectContaining({ key: a.key })],
    });
    expect(await relations.removeDependency(owner(), a.key, b.key)).toEqual({ depends_on: [], consumers: [], team: teamLabel });

    // reviewers: team members only; DELETE returns the list
    await expect(relations.addReviewers(owner(), a.key, [seed.otherTeamUser])).rejects.toMatchObject({ response: { code: 'USER_NOT_TEAM_MEMBER' } });
    expect((await relations.addReviewers(owner(), a.key, [seed.reviewer, seed.reviewer])).map((r) => r.user.id)).toEqual([seed.reviewer]);
    expect(await relations.removeReviewer(owner(), a.key, seed.reviewer)).toEqual([]);
  });

  it('archived apps cannot be added but existing links are kept; list filters honor done/cancelled', async () => {
    const project = await newProject();
    const api = await apps.create(owner(), project.key, { name: 'api' });
    const web = await apps.create(owner(), project.key, { name: 'web' });
    const spec = await specs.create(owner(), { project_id: project.key, title: 'Linked', app_ids: [api.id] });
    await apps.archive(owner(), project.key, 'api');

    await expect(specs.update(owner(), spec.key, { app_ids: [api.id, web.id] })).resolves.toMatchObject({
      apps: [{ id: api.id, name: 'api', archived: true }, { id: web.id, name: 'web', archived: false }],
    });
    const fresh = await specs.create(owner(), { project_id: project.key, title: 'Fresh' });
    await expect(specs.update(owner(), fresh.key, { app_ids: [api.id] })).rejects.toMatchObject({ response: { code: 'PROJECT_APP_ARCHIVED' } });

    await transitions.cancel(owner(), fresh.key);
    const keys = async (query: Record<string, unknown>) =>
      (await specs.list(owner(), { project_id: project.key, ...query })).items.map((s) => s.key).sort();
    expect(await keys({})).toEqual([spec.key]);
    expect(await keys({ include_cancelled: true })).toEqual([spec.key, fresh.key].sort());
    expect(await keys({ status: ['cancelled'] })).toEqual([fresh.key]);
    expect(await keys({ app_id: web.id })).toEqual([spec.key]);
    expect(await keys({ q: 'linked' })).toEqual([spec.key]);
    expect(await keys({ stale_days: 1 })).toEqual([]);
  });

  it('list returns submitted_at/approved_at/done_at equal to the detail and sorts by them with nulls last (ALY-183)', async () => {
    const project = await newProject();
    const draft = await specs.create(owner(), { project_id: project.key, title: 'Never submitted', content: CONTENT });
    const first = await specInReview(project.key);
    await new Promise((r) => setTimeout(r, 15));
    const second = await specInReview(project.key);
    await transitions.approve(reviewer(), second.key);

    const list = async (sort?: string) => (await specs.list(owner(), { project_id: project.key, sort })).items;
    const keysOf = async (sort?: string) => (await list(sort)).map((s) => s.key);

    for (const item of await list()) {
      const detail = await specs.get(owner(), item.key);
      expect([item.submitted_at, item.approved_at, item.done_at]).toEqual([detail.submitted_at, detail.approved_at, detail.done_at]);
    }
    expect((await list()).find((s) => s.key === draft.key)).toMatchObject({ submitted_at: null, approved_at: null, done_at: null });

    expect(await keysOf('submitted_at')).toEqual([first.key, second.key, draft.key]);
    expect(await keysOf('-submitted_at')).toEqual([second.key, first.key, draft.key]);
    const byApproval = await keysOf('-approved_at');
    expect(byApproval[0]).toBe(second.key);
    expect(byApproval.slice(1).sort()).toEqual([draft.key, first.key].sort());
    expect((await keysOf('-done_at')).sort()).toEqual([draft.key, first.key, second.key].sort());
  });

  describe('validate (BR-01: nothing is persisted)', () => {
    /** Rows validate must never touch: tenant-scoped counts plus the project's key counter. */
    async function snapshot(projectId: string) {
      const tenant_id = seed.tenantId;
      const [spec, specVersion, specAnchor, activity, task, project] = await Promise.all([
        prisma.spec.count({ where: { tenant_id } }),
        prisma.specVersion.count({ where: { spec: { tenant_id } } }),
        prisma.specAnchor.count({ where: { spec: { tenant_id } } }),
        prisma.activityEvent.count({ where: { tenant_id } }),
        prisma.task.count({ where: { tenant_id } }),
        prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { next_key_number: true, updated_at: true } }),
      ]);
      return { spec, specVersion, specAnchor, activity, task, next_key_number: project.next_key_number, project_updated_at: project.updated_at };
    }

    it('well-formed draft → valid with parsed anchors and empty errors; no row changes', async () => {
      const project = await newProject();
      const epic = await epics.create(owner(), { project_id: project.key, title: 'Epic' });
      const app = await apps.create(owner(), project.key, { name: 'api' });
      await specs.create(owner(), { project_id: project.key, title: 'Existing', content: CONTENT });
      const before = await snapshot(project.id);

      const report = await specs.validate(owner(), {
        project_id: project.key,
        epic_id: epic.key,
        title: 'Draft',
        content: CONTENT,
        app_ids: [app.id],
        tasks: [{ temp_id: 't1', title: 'Implement', refs: ['AC-01', 'BR-01'] }],
      });

      expect(report).toMatchObject({ valid: true, errors: [], submit_ready: true, open_items: [] });
      expect(report.anchors).toEqual([
        { id: 'BR-01', kind: 'BR' },
        { id: 'AC-01', kind: 'AC' },
        { id: 'AC-02', kind: 'AC' },
      ]);
      expect(report.task_refs).toEqual([{ index: 0, temp_id: 't1', valid: expect.arrayContaining(['AC-01', 'BR-01']), unknown: [] }]);
      expect(await snapshot(project.id)).toEqual(before);
    });

    it('duplicate anchors → SPEC_DUPLICATE_ANCHOR (same anchors create rejects); no row changes', async () => {
      const project = await newProject();
      const content = `${CONTENT}\n- [AC-01] again\n- [BR-01] again`;
      const before = await snapshot(project.id);

      const report = await specs.validate(owner(), { project_id: project.key, content });

      expect(report.valid).toBe(false);
      expect(report.submit_ready).toBe(false);
      const duplicates = report.errors.filter((e) => e.code === 'SPEC_DUPLICATE_ANCHOR');
      expect(duplicates).toEqual([expect.objectContaining({ scope: 'create', anchors: ['AC-01', 'BR-01'] })]);
      await expect(specs.create(owner(), { project_id: project.key, title: 'Dup', content })).rejects.toMatchObject({
        response: { code: 'SPEC_DUPLICATE_ANCHOR' },
      });
      expect(await snapshot(project.id)).toEqual(before);
    });

    it('unknown task ref → TASK_INVALID_REFS with items[] and one task_refs entry per task; no row changes', async () => {
      const project = await newProject();
      const before = await snapshot(project.id);

      const report = await specs.validate(owner(), {
        project_id: project.id,
        content: CONTENT,
        tasks: [
          { temp_id: 'ok', title: 'Fine', refs: ['AC-01'] },
          { temp_id: 'bad', title: 'Broken', refs: ['AC-02', 'AC-09'] },
        ],
      });

      expect(report.valid).toBe(false);
      const invalid = report.errors.filter((e) => e.code === 'TASK_INVALID_REFS');
      expect(invalid).toEqual([
        expect.objectContaining({ scope: 'create', unknown: ['AC-09'], items: [{ index: 1, temp_id: 'bad', unknown: ['AC-09'], deprecated: [] }] }),
      ]);
      expect(report.task_refs).toEqual([
        { index: 0, temp_id: 'ok', valid: ['AC-01'], unknown: [] },
        { index: 1, temp_id: 'bad', valid: ['AC-02'], unknown: ['AC-09'] },
      ]);
      expect(await snapshot(project.id)).toEqual(before);
    });

    it('unknown project, epic or app → 404 and no row changes', async () => {
      const project = await newProject();
      const before = await snapshot(project.id);

      await expect(specs.validate(owner(), { project_id: 'NOPE404', content: CONTENT })).rejects.toMatchObject({
        status: 404,
        response: { code: 'PROJECT_NOT_FOUND' },
      });
      await expect(specs.validate(owner(), { project_id: project.key, epic_id: `${project.key}-999`, content: CONTENT })).rejects.toMatchObject({
        status: 404,
        response: { code: 'EPIC_NOT_FOUND' },
      });
      await expect(
        specs.validate(owner(), { project_id: project.key, content: CONTENT, app_ids: ['99999999-9999-4999-8999-999999999999'] }),
      ).rejects.toMatchObject({ status: 404, response: { code: 'PROJECT_APP_NOT_FOUND' } });
      expect(await snapshot(project.id)).toEqual(before);
    });
  });
});
