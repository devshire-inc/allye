import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { ProjectsDomainError } from '../../../../modules/projects/shared/projects-errors.js';
import {
  createMockAccess,
  createMockPublisher,
  createMockRecorder,
  createTxPrisma,
  projectsCtx,
} from '../projects/projects-test-helpers.js';
import {
  createMockProgress,
  createMockSpecsRepositoryForTasks,
  createMockSpecsService,
  createMockTasksRepository,
  MEMBER_ID,
  OTHER_TASK_ID,
  specWithProject,
  taskDetailRecord,
  taskWithContext,
  teamLabel,
  TEST_EPIC_ID,
  TEST_PROJECT_ID,
  TEST_SPEC_ID,
  TEST_TASK_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from './tasks-test-helpers.js';

describe('TasksService', () => {
  let tx: any;
  let prisma: any;
  let repository: ReturnType<typeof createMockTasksRepository>;
  let specsRepository: ReturnType<typeof createMockSpecsRepositoryForTasks>;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let specs: ReturnType<typeof createMockSpecsService>;
  let progress: ReturnType<typeof createMockProgress>;
  let service: TasksService;

  const changes = (call = 0) => recorder.recordInTx.mock.calls[call][2] as Array<Record<string, any>>;

  beforeEach(() => {
    tx = {};
    prisma = createTxPrisma(tx);
    repository = createMockTasksRepository();
    specsRepository = createMockSpecsRepositoryForTasks();
    access = createMockAccess();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    specs = createMockSpecsService();
    progress = createMockProgress();
    service = new TasksService(
      prisma,
      repository as any,
      specsRepository as any,
      access as any,
      recorder as any,
      publisher as any,
      specs as any,
      progress as any,
    );
  });

  describe('create', () => {
    it('creates task with spec-derived key ALY-2.1 inside the spec lock and recalculates the spec', async () => {
      repository.findManyByIdsOrKeys.mockResolvedValue([{ id: OTHER_TASK_ID, key: 'ALY-2.9', title: 'Dep', status: 'todo', project_id: TEST_PROJECT_ID }]);
      repository.nextPosition.mockResolvedValue(4);
      const result = await service.create(projectsCtx({ source: 'mcp' }), {
        spec_id: 'ALY-2',
        title: '  Add card form ',
        refs: ['AC-01', 'BR-01', 'AC-01'],
        files: [' api:src/a.ts ', 'api:src/a.ts', ''],
        verify: 'npm test',
        notes: '   ',
        depends_on_task_ids: ['ALY-2.9'],
      });

      expect(access.assertCanCreateIn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ team_id: TEST_TEAM_ID }), { entity: 'spec', idOrKey: 'ALY-2' });
      expect(specsRepository.lockSpecChain).toHaveBeenCalledWith(tx, TEST_SPEC_ID);
      expect(specs.loadOrFail).toHaveBeenLastCalledWith(expect.anything(), TEST_SPEC_ID, tx);
      expect(repository.allocateTaskKeys).toHaveBeenCalledWith(tx, TEST_SPEC_ID, 1);
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({
        key: 'ALY-2.1',
        title: 'Add card form',
        refs: ['AC-01', 'BR-01'],
        files: ['api:src/a.ts'],
        verify: 'npm test',
        notes: null,
        position: 4,
        assignee_id: TEST_USER_ID,
        created_by: TEST_USER_ID,
      }));
      expect(repository.addDependencies).toHaveBeenCalledWith(tx, [{ task_id: TEST_TASK_ID, depends_on_task_id: OTHER_TASK_ID }]);
      expect(changes()).toEqual([{ event_type: 'created', metadata: { key: 'ALY-2.1', spec_key: 'ALY-2', depends_on: ['ALY-2.9'] } }]);
      expect(progress.recalcFromTasks).toHaveBeenCalledWith(tx, TEST_SPEC_ID, expect.anything(), { task_key: 'ALY-2.1', action: 'create' });
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.created', expect.objectContaining({ id: TEST_TASK_ID, key: 'ALY-2.1', spec_id: TEST_SPEC_ID, epic_id: TEST_EPIC_ID }));
      expect(progress.publish).toHaveBeenCalled();
      expect(result).toMatchObject({ id: TEST_TASK_ID, refs_detail: [] });
    });

    describe('default assignee for MCP-delegated creates (ALY-184)', () => {
      const assigneeOf = () => (repository.create.mock.calls[0][1] as { assignee_id: string | null }).assignee_id;

      it('AC-01: mcp + assignee omitted + caller in the project team assigns the caller', async () => {
        await service.create(projectsCtx({ source: 'mcp' }), { spec_id: 'ALY-2', title: 'x' });
        expect(assigneeOf()).toBe(TEST_USER_ID);
        expect(specs.assertTeamMembers).not.toHaveBeenCalled();
      });

      it('AC-03: mcp + explicit null stays unassigned', async () => {
        await service.create(projectsCtx({ source: 'mcp' }), { spec_id: 'ALY-2', title: 'x', assignee_id: null });
        expect(assigneeOf()).toBeNull();
      });

      it('mcp + explicit assignee is honoured with the membership check', async () => {
        await service.create(projectsCtx({ source: 'mcp' }), { spec_id: 'ALY-2', title: 'x', assignee_id: MEMBER_ID.toUpperCase() });
        expect(assigneeOf()).toBe(MEMBER_ID);
        expect(specs.assertTeamMembers).toHaveBeenCalledWith(TEST_TEAM_ID, [MEMBER_ID]);
      });

      it('AC-04: web source + assignee omitted stays unassigned', async () => {
        await service.create(projectsCtx({ source: 'web' }), { spec_id: 'ALY-2', title: 'x' });
        expect(assigneeOf()).toBeNull();
      });

      it('AC-05: mcp caller outside the project team gets an unassigned task and no error', async () => {
        await expect(
          service.create(projectsCtx({ source: 'mcp', teamIds: ['other-team'] }), { spec_id: 'ALY-2', title: 'x' }),
        ).resolves.toBeDefined();
        expect(assigneeOf()).toBeNull();
      });
    });

    it('rejects unknown and deprecated refs with 422', async () => {
      await expect(service.create(projectsCtx(), { spec_id: 'ALY-2', title: 'x', refs: ['AC-02', 'AC-09'] })).rejects.toMatchObject({
        status: 422,
        response: { code: 'TASK_INVALID_REFS', details: { unknown: ['AC-09'], deprecated: ['AC-02'], valid: [] } },
      });
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('rejects creation on done spec', async () => {
      specs.loadOrFail.mockResolvedValue(specWithProject({ status: 'done' }));
      await expect(service.create(projectsCtx(), { spec_id: 'ALY-2', title: 'x' })).rejects.toMatchObject({
        status: 409,
        response: { code: 'SPEC_NOT_ACCEPTING_TASKS', details: { status: 'done', allowed_actions: ['reopen'] } },
      });
    });

    it('re-checks the spec status inside the transaction', async () => {
      specs.loadOrFail.mockResolvedValueOnce(specWithProject({ status: 'approved' })).mockResolvedValueOnce(specWithProject({ status: 'cancelled' }));
      await expect(service.create(projectsCtx(), { spec_id: 'ALY-2', title: 'x' })).rejects.toMatchObject({ response: { code: 'SPEC_NOT_ACCEPTING_TASKS' } });
    });

    it('rejects cross-project dependency', async () => {
      repository.findManyByIdsOrKeys.mockResolvedValue([{ id: OTHER_TASK_ID, key: 'OTH-1.1', title: 'x', status: 'todo', project_id: 'other' }]);
      await expect(service.create(projectsCtx(), { spec_id: 'ALY-2', title: 'x', depends_on_task_ids: [OTHER_TASK_ID] })).rejects.toMatchObject({
        status: 422,
        response: { code: 'DEPENDENCY_CROSS_PROJECT', message: 'a new task cannot depend on OTH-1.1: dependencies must stay in the same project', details: { task_key: null, depends_on_key: 'OTH-1.1' } },
      });
    });

    it('rejects an unknown dependency with TASK_NOT_FOUND', async () => {
      await expect(service.create(projectsCtx(), { spec_id: 'ALY-2', title: 'x', depends_on_task_ids: ['ALY-2.77'] })).rejects.toMatchObject({
        status: 404,
        response: { code: 'TASK_NOT_FOUND' },
      });
    });

    it('validates the assignee against the project team', async () => {
      specs.assertTeamMembers.mockRejectedValue(new ProjectsDomainError('USER_NOT_TEAM_MEMBER', 'nope', { user_ids: [MEMBER_ID] }));
      await expect(service.create(projectsCtx(), { spec_id: 'ALY-2', title: 'x', assignee_id: MEMBER_ID.toUpperCase() })).rejects.toMatchObject({
        response: { code: 'USER_NOT_TEAM_MEMBER' },
      });
      expect(specs.assertTeamMembers).toHaveBeenCalledWith(TEST_TEAM_ID, [MEMBER_ID]);
    });

    it('propagates the archived project guard', async () => {
      access.assertCanCreateIn.mockRejectedValue(new ProjectsDomainError('PROJECT_ARCHIVED', 'archived'));
      await expect(service.create(projectsCtx(), { spec_id: 'ALY-2', title: 'x' })).rejects.toMatchObject({ response: { code: 'PROJECT_ARCHIVED' } });
    });
  });

  describe('list', () => {
    it('list hides cancelled by default and shows done', async () => {
      await service.list(projectsCtx(), {});
      expect(repository.list).toHaveBeenCalledWith('test-tenant-id', expect.objectContaining({ include_done: true, include_cancelled: false }), { limit: 50, offset: 0 }, true);
    });

    it('mine filter uses caller and resolves project/spec/epic keys', async () => {
      access.loadProjectOrFail.mockResolvedValue({ id: TEST_PROJECT_ID });
      await service.list(projectsCtx(), { mine: true, assignee_id: MEMBER_ID, project_id: 'ALY', spec_id: 'ALY-2', epic_id: 'ALY-1', include_cancelled: true, blocked: true, limit: 10, offset: 5 });
      expect(repository.list).toHaveBeenCalledWith(
        'test-tenant-id',
        { include_done: true, include_cancelled: true, statuses: undefined, blocked: true, project_id: TEST_PROJECT_ID, spec_id: TEST_SPEC_ID, epic_id: TEST_EPIC_ID, assignee_id: TEST_USER_ID },
        { limit: 10, offset: 5 },
        true,
      );
    });

    it('assignee_id=me maps to the caller and explicit ids are lowercased', async () => {
      await service.list(projectsCtx(), { assignee_id: 'me' });
      expect(repository.list.mock.calls[0][1].assignee_id).toBe(TEST_USER_ID);
      await service.list(projectsCtx(), { assignee_id: MEMBER_ID.toUpperCase() });
      expect(repository.list.mock.calls[1][1].assignee_id).toBe(MEMBER_ID);
    });

    it('maps items to the Task shape with blocked_by', async () => {
      repository.list.mockResolvedValue({
        items: [taskDetailRecord({}, { depends_on: [{ depends_on: { id: 'd', key: 'ALY-2.3', title: 'x', status: 'in_review' } }] })],
        total: 1,
      });
      const result = await service.list(projectsCtx(), {});
      expect(result.items[0]).toMatchObject({ key: 'ALY-2.1', blocked: true, blocked_by: [{ key: 'ALY-2.3', status: 'in_review' }], spec: { key: 'ALY-2' } });
      expect(result.total).toBe(1);
    });

    it('404 when the spec or epic filter does not exist', async () => {
      repository.findSpec.mockResolvedValue(null);
      await expect(service.list(projectsCtx(), { spec_id: 'ALY-404' })).rejects.toMatchObject({ response: { code: 'SPEC_NOT_FOUND' } });
      repository.findEpic.mockResolvedValue(null);
      await expect(service.list(projectsCtx(), { epic_id: 'ALY-404' })).rejects.toMatchObject({ response: { code: 'EPIC_NOT_FOUND' } });
    });
  });

  describe('get / next', () => {
    it('returns TaskDetail with refs_detail (missing anchors count as deprecated)', async () => {
      repository.findDetail.mockResolvedValue(
        taskDetailRecord(
          { refs: ['AC-01', 'AC-02', 'AC-77'] },
          { blocks: [{ task: { id: 'b', key: 'ALY-2.10', title: 'b', status: 'todo' } }, { task: { id: 'a', key: 'ALY-2.9', title: 'a', status: 'todo' } }] },
        ),
      );
      const detail = await service.get(projectsCtx(), 'ALY-2.1');
      expect(detail.refs_detail).toEqual([
        { anchor: 'AC-01', text: 'First', deprecated: false },
        { anchor: 'AC-02', text: 'Second', deprecated: true },
        { anchor: 'AC-77', text: null, deprecated: true },
      ]);
      expect(detail.blocks.map((b) => b.key)).toEqual(['ALY-2.9', 'ALY-2.10']);
    });

    it('404 for an unknown task', async () => {
      repository.findByIdOrKey.mockResolvedValue(null);
      await expect(service.get(projectsCtx(), 'ALY-2.99')).rejects.toMatchObject({ status: 404, response: { code: 'TASK_NOT_FOUND' } });
    });

    it('next returns no_ready_tasks when nothing is ready', async () => {
      expect(await service.next(projectsCtx(), {})).toEqual({ task: null, reason: 'no_ready_tasks' });
      expect(repository.findNext).toHaveBeenCalledWith('test-tenant-id', { project_id: undefined, spec_id: undefined, assignee_id: undefined, team_ids: ['test-team-id'] });
    });

    it('next resolves filters and returns the task detail', async () => {
      access.loadProjectOrFail.mockResolvedValue({ id: TEST_PROJECT_ID });
      repository.findNext.mockResolvedValue({ id: TEST_TASK_ID });
      const result = await service.next(projectsCtx(), { project_id: 'ALY', spec_id: 'ALY-2', assignee_id: 'me' });
      expect(repository.findNext).toHaveBeenCalledWith('test-tenant-id', { project_id: TEST_PROJECT_ID, spec_id: TEST_SPEC_ID, assignee_id: TEST_USER_ID });
      expect(result.task?.id).toBe(TEST_TASK_ID);
    });

    it('summaries keeps the requested order and skips missing ids', async () => {
      repository.findDetails.mockResolvedValue([taskDetailRecord({ id: 'b' }), taskDetailRecord({ id: 'a' })]);
      expect((await service.summaries(projectsCtx(), ['a', 'x', 'b'])).map((t) => t.id)).toEqual(['a', 'b']);
    });
  });

  describe('explicit team_id read filter (ALY-154)', () => {
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '22222222-2222-4222-8222-222222222222';
    const ctxAB = () => projectsCtx({ teamId: A, teamIds: [A, B] });
    it('AC-02: ctx {teamId: A, teamIds: [A, B]} without team_id applies [A, B] (the header never narrows)', async () => {
      await service.list(ctxAB(), {});
      await service.next(ctxAB(), {});
      expect(repository.list.mock.calls[0][1].team_ids).toEqual([A, B]);
      expect(repository.findNext.mock.calls[0][1].team_ids).toEqual([A, B]);
    });

    it('AC-01/AC-04/AC-05: a member team_id narrows list and next to that team, combined with mine', async () => {
      await service.list(ctxAB(), { team_id: B, mine: true });
      expect(repository.list.mock.calls[0][1]).toMatchObject({ team_ids: [B], assignee_id: TEST_USER_ID });
      await service.next(ctxAB(), { team_id: B, assignee_id: 'me' });
      expect(repository.findNext.mock.calls[0][1]).toMatchObject({ team_ids: [B], assignee_id: TEST_USER_ID });
    });

    it('AC-03: a foreign or random team_id is empty, with no repository call and the same payload', async () => {
      const foreign = '33333333-3333-4333-8333-333333333333';
      const random = '44444444-4444-4444-8444-444444444444';
      const a = await service.list(ctxAB(), { team_id: foreign, limit: 5, offset: 10 });
      const b = await service.list(ctxAB(), { team_id: random, limit: 5, offset: 10 });
      expect(a).toEqual({ items: [], total: 0, limit: 5, offset: 10 });
      expect(b).toEqual(a);
      expect(await service.next(ctxAB(), { team_id: foreign })).toEqual({ task: null, reason: 'no_ready_tasks' });
      expect(repository.list).not.toHaveBeenCalled();
      expect(repository.findNext).not.toHaveBeenCalled();
    });

    it('BR-04: team_id is ANDed with an addressed filter (project filter keeps its own resolution)', async () => {
      access.loadProjectOrFail.mockResolvedValue({ id: TEST_PROJECT_ID });
      await service.list(ctxAB(), { project_id: 'ALY', team_id: A });
      expect(repository.list.mock.calls[0][1]).toMatchObject({ project_id: TEST_PROJECT_ID, team_ids: [A] });
      repository.list.mockClear();
      access.loadProjectOrFail.mockRejectedValueOnce(new Error('PROJECT_NOT_FOUND'));
      await expect(service.list(ctxAB(), { project_id: 'NOPE', team_id: B })).rejects.toThrow('PROJECT_NOT_FOUND');
      expect(repository.list).not.toHaveBeenCalled();
    });

    it('team_id matches member ids case-insensitively', async () => {
      await service.list(ctxAB(), { team_id: A.toUpperCase() });
      expect(repository.list.mock.calls[0][1].team_ids).toEqual([A]);
    });
  });

  describe('team scoping and labels (ALY-15 BR-04, BR-05)', () => {
    it('AC-06: list and next without a project are scoped to the caller teams', async () => {
      const ctx = projectsCtx({ teamIds: ['team-a', 'team-b'] });
      await service.list(ctx, {});
      expect(repository.list.mock.calls[0][1]).toMatchObject({ team_ids: ['team-a', 'team-b'] });
      await service.next(ctx, {});
      expect(repository.findNext.mock.calls[0][1]).toMatchObject({ team_ids: ['team-a', 'team-b'] });
    });

    it('empty teamIds keeps an empty team filter on list and next (never dropped)', async () => {
      await service.list(projectsCtx({ teamIds: [] }), {});
      await service.next(projectsCtx({ teamIds: [] }), {});
      expect(repository.list.mock.calls[0][1].team_ids).toEqual([]);
      expect(repository.findNext.mock.calls[0][1].team_ids).toEqual([]);
    });

    it('project, spec or epic filters are authorized by the read assertion and add no team filter (D-23)', async () => {
      access.loadProjectOrFail.mockResolvedValue({ id: TEST_PROJECT_ID });
      await service.list(projectsCtx(), { project_id: 'ALY' });
      await service.list(projectsCtx(), { spec_id: 'ALY-2' });
      await service.list(projectsCtx(), { epic_id: 'ALY-1' });
      await service.next(projectsCtx(), { project_id: 'ALY' });
      await service.next(projectsCtx(), { spec_id: 'ALY-2' });
      for (const call of repository.list.mock.calls) expect(call[1]).not.toHaveProperty('team_ids');
      for (const call of repository.findNext.mock.calls) expect(call[1]).not.toHaveProperty('team_ids');
    });

    it('BR-05: list, detail, next and summaries carry team {id, name, prefix}', async () => {
      repository.list.mockResolvedValue({ items: [taskDetailRecord()], total: 1 });
      expect((await service.list(projectsCtx(), {})).items[0].team).toEqual(teamLabel);
      expect((await service.get(projectsCtx(), 'ALY-2.1')).team).toEqual(teamLabel);
      repository.findNext.mockResolvedValue({ id: TEST_TASK_ID });
      expect((await service.next(projectsCtx(), {})).task?.team).toEqual(teamLabel);
      expect((await service.summaries(projectsCtx(), [TEST_TASK_ID]))[0].team).toEqual(teamLabel);
    });
  });

  describe('update', () => {
    it('update records refs_changed and other granular events', async () => {
      repository.findByIdOrKey.mockResolvedValue(taskWithContext({ refs: ['AC-01'], files: ['a'], verify: 'old', notes: null, priority: 'medium', branch_name: 'b', pr_url: null }));
      await service.update(projectsCtx(), 'ALY-2.1', {
        title: 'New title',
        refs: ['BR-01', 'AC-01'],
        files: ['a', 'b'],
        verify: 'new',
        notes: 'hint',
        priority: 'high',
        assignee_id: MEMBER_ID,
        position: 3,
        branch_name: null,
        pr_url: 'https://github.com/acme/api/pull/1',
      });
      expect(specsRepository.lockSpecChain).toHaveBeenCalledWith(tx, TEST_SPEC_ID);
      expect(repository.lockTask).toHaveBeenCalledWith(tx, TEST_TASK_ID);
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_TASK_ID, {
        title: 'New title',
        refs: ['BR-01', 'AC-01'],
        files: ['a', 'b'],
        verify: 'new',
        notes: 'hint',
        priority: 'high',
        assignee_id: MEMBER_ID,
        position: 3,
        branch_name: null,
        pr_url: 'https://github.com/acme/api/pull/1',
      });
      expect(changes().map((c) => [c.event_type, c.field])).toEqual([
        ['title_changed', 'title'],
        ['refs_changed', 'refs'],
        ['files_changed', 'files'],
        ['description_changed', 'verify'],
        ['description_changed', 'notes'],
        ['priority_changed', 'priority'],
        ['assignment_changed', 'assignee_id'],
        ['branch_unlinked', 'branch_name'],
        ['pr_linked', 'pr_url'],
      ]);
      expect(changes()[1]).toMatchObject({ old_value: 'AC-01', new_value: 'BR-01, AC-01' });
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.updated', expect.objectContaining({
        fields: ['title', 'refs', 'files', 'verify', 'notes', 'priority', 'assignee_id', 'position', 'branch_name', 'pr_url'],
      }));
      expect(specs.assertTeamMembers).toHaveBeenCalledWith(TEST_TEAM_ID, [MEMBER_ID]);
    });

    it('unchanged values produce no update, event or SSE', async () => {
      repository.findByIdOrKey.mockResolvedValue(taskWithContext({ refs: ['AC-01'], branch_name: 'b', pr_url: 'https://x.io/1' }));
      await service.update(projectsCtx(), 'ALY-2.1', { refs: ['AC-01'], title: 'Add card form', branch_name: 'b', pr_url: 'https://x.io/1', assignee_id: null, position: 0, verify: '', notes: null, files: [], priority: 'medium' });
      expect(repository.update).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
      expect(repository.specAnchors).toHaveBeenCalledTimes(1); // only for the detail response
    });

    it('rejects invalid new refs', async () => {
      await expect(service.update(projectsCtx(), 'ALY-2.1', { refs: ['AC-55'] })).rejects.toMatchObject({ response: { code: 'TASK_INVALID_REFS' } });
    });

    it('done task accepts only branch_name and pr_url', async () => {
      repository.findByIdOrKey.mockResolvedValue(taskWithContext({ status: 'done', pr_url: 'https://x.io/1' }));
      await expect(service.update(projectsCtx(), 'ALY-2.1', { title: 'x', pr_url: 'https://x.io/2' })).rejects.toMatchObject({
        status: 409,
        response: { code: 'TASK_READ_ONLY', details: { allowed_fields: ['branch_name', 'pr_url'], rejected_fields: ['title'] } },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      await service.update(projectsCtx(), 'ALY-2.1', { branch_name: 'feat/x', pr_url: null });
      expect(changes().map((c) => c.event_type)).toEqual(['branch_linked', 'pr_unlinked']);
    });

    it('an empty body returns the detail without a transaction', async () => {
      await service.update(projectsCtx(), 'ALY-2.1', {});
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(access.assertCanWrite).toHaveBeenCalled();
    });
  });
});
