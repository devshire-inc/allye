import { ActivityEventType } from '@prisma/client';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { domainError, notFound } from '../../../../modules/projects/shared/projects-errors.js';
import { createMockProject, createMockProjectApp, TEST_TENANT_ID } from '../../../factories.js';
import {
  createMockAccess,
  createMockPublisher,
  createMockRecorder,
  createTxPrisma,
  projectsCtx,
} from '../projects/projects-test-helpers.js';
import {
  archivedApp,
  createMockEpicRecalculator,
  createMockSpecsRepository,
  OTHER_EPIC_ID,
  OTHER_USER_ID,
  specDetailRecord,
  specWithProject,
  teamLabel,
  TEST_EPIC_ID,
  TEST_PROJECT_ID,
  TEST_SPEC_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from './specs-test-helpers.js';

const APP_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const APP_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('SpecsService', () => {
  let tx: any;
  let prisma: any;
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let epicRecalc: ReturnType<typeof createMockEpicRecalculator>;
  let insights: { uncoveredAcKeys: jest.Mock };
  let service: SpecsService;

  const changesOf = (call = 0) => recorder.recordInTx.mock.calls[call][2] as Array<{ event_type: string; metadata?: any }>;

  beforeEach(() => {
    tx = { project: { update: jest.fn().mockResolvedValue({ key: 'ALY', next_key_number: 8 }) } };
    prisma = createTxPrisma(tx);
    repository = createMockSpecsRepository();
    repository.findDetail.mockImplementation(async () => specDetailRecord());
    access = createMockAccess();
    access.loadProjectOrFail.mockResolvedValue(createMockProject());
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    epicRecalc = createMockEpicRecalculator();
    insights = { uncoveredAcKeys: jest.fn(async () => []) };
    service = new SpecsService(prisma, repository as any, access as any, recorder as any, publisher as any, epicRecalc as any, insights as any);
  });

  describe('create', () => {
    it('creates v1 and indexes anchors', async () => {
      const content = '## Rules\r\n- [BR-01] Rule\n- [AC-01] Criterion\n- [Q-01] Open?';
      await service.create(projectsCtx(), { project_id: 'ALY', title: '  Pay with card ', content });

      expect(access.assertCanCreateIn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ team_id: TEST_TEAM_ID }), { entity: 'project', idOrKey: 'ALY' });
      expect(tx.project.update).toHaveBeenCalledWith(expect.objectContaining({ data: { next_key_number: { increment: 1 } } }));
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({
        key: 'ALY-7',
        title: 'Pay with card',
        type: 'functional',
        owner_id: TEST_USER_ID,
        content: '## Rules\n- [BR-01] Rule\n- [AC-01] Criterion\n- [Q-01] Open?',
        current_version: 1,
        epic_id: null,
      }));
      expect(repository.createVersion).toHaveBeenCalledWith(tx, expect.objectContaining({ version: 1, title: 'Pay with card', change_note: null }));
      expect(repository.applyAnchorSync).toHaveBeenCalledWith(tx, TEST_SPEC_ID, {
        upserts: [
          { anchor: 'BR-01', kind: 'BR', text: 'Rule', version: 1 },
          { anchor: 'AC-01', kind: 'AC', text: 'Criterion', version: 1 },
          { anchor: 'Q-01', kind: 'Q', text: 'Open?', version: 1 },
        ],
        deprecations: [],
        reactivations: [],
      });
      expect(changesOf()).toEqual([{ event_type: ActivityEventType.created, metadata: { key: 'ALY-7', version: 1, epic_key: null } }]);
      expect(epicRecalc.recalc).not.toHaveBeenCalled();
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'spec.created', expect.objectContaining({ key: 'ALY-7' }));
    });

    it('AC-03: opens the transaction with explicit timeout and maxWait', async () => {
      await service.create(projectsCtx(), { project_id: 'ALY', title: 'x' });
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: 15000, maxWait: 5000 }));
    });

    describe('AC-07: write duration log', () => {
      const MARKER = 'SECRET-MARKER-xyz';
      const lines = (spy: jest.SpyInstance) => spy.mock.calls.filter((c) => c[0] === 'spec.write');
      let spy: jest.SpyInstance;
      beforeEach(() => {
        spy = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
      });
      afterEach(() => spy.mockRestore());

      it('logs one success line with id, anchors, bytes, duration and no title/content', async () => {
        const content = `- [AC-01] ${MARKER} é\n- [AC-02] b`;
        await service.create(projectsCtx(), { project_id: 'ALY', title: MARKER, content });
        expect(lines(spy)).toHaveLength(1);
        const ctx = lines(spy)[0][1].data;
        expect(ctx).toEqual({
          specId: TEST_SPEC_ID,
          anchorCount: 2,
          contentBytes: Buffer.byteLength(content, 'utf8'),
          durationMs: expect.any(Number),
          outcome: 'success',
        });
        expect(ctx.durationMs).toBeGreaterThanOrEqual(0);
        expect(JSON.stringify(spy.mock.calls)).not.toContain(MARKER);
      });

      it('logs one failure line (specId null before the id exists) and rethrows the same error', async () => {
        const boom = new Error('tx failed');
        repository.create.mockRejectedValue(boom);
        await expect(service.create(projectsCtx(), { project_id: 'ALY', title: MARKER, content: `- [AC-01] ${MARKER}` })).rejects.toBe(boom);
        expect(lines(spy)).toHaveLength(1);
        expect(lines(spy)[0][1].data).toMatchObject({ specId: null, anchorCount: 1, outcome: 'failure' });
        expect(JSON.stringify(spy.mock.calls)).not.toContain(MARKER);
      });
    });

    it('defaults owner to caller and validates owner and reviewers as team members', async () => {
      await service.create(projectsCtx(), { project_id: 'ALY', title: 'x', reviewer_ids: [OTHER_USER_ID] });
      expect(repository.teamMemberIds).toHaveBeenCalledWith(prisma, TEST_TEAM_ID, [TEST_USER_ID, OTHER_USER_ID]);
      expect(repository.addReviewers).toHaveBeenCalledWith(tx, TEST_SPEC_ID, [OTHER_USER_ID], TEST_USER_ID);
    });

    it('rejects owner outside team', async () => {
      repository.teamMemberIds.mockResolvedValue(new Set([TEST_USER_ID]));
      await expect(service.create(projectsCtx(), { project_id: 'ALY', title: 'x', owner_id: OTHER_USER_ID })).rejects.toMatchObject({
        response: { code: 'USER_NOT_TEAM_MEMBER', details: { user_ids: [OTHER_USER_ID] } },
        status: 422,
      });
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('rejects adding archived app (D-32)', async () => {
      repository.appsOfProject.mockResolvedValue([archivedApp(APP_A, 'legacy')]);
      await expect(service.create(projectsCtx(), { project_id: 'ALY', title: 'x', app_ids: [APP_A] })).rejects.toMatchObject({
        response: { code: 'PROJECT_APP_ARCHIVED' },
        status: 422,
      });
    });

    it('rejects apps of another project', async () => {
      repository.appsOfProject.mockResolvedValue([]);
      await expect(service.create(projectsCtx(), { project_id: 'ALY', title: 'x', app_ids: [APP_A] })).rejects.toMatchObject({
        response: { code: 'PROJECT_APP_NOT_FOUND' },
      });
    });

    it('duplicate anchors rejected', async () => {
      await expect(
        service.create(projectsCtx(), { project_id: 'ALY', title: 'x', content: '- [AC-01] a\n- [AC-01] b' }),
      ).rejects.toMatchObject({ response: { code: 'SPEC_DUPLICATE_ANCHOR', details: { anchors: ['AC-01'] } }, status: 422 });
    });

    it('rejects a cancelled or foreign epic', async () => {
      repository.findEpic.mockResolvedValue({ id: TEST_EPIC_ID, key: 'ALY-1', project_id: TEST_PROJECT_ID, status: 'cancelled' });
      await expect(service.create(projectsCtx(), { project_id: 'ALY', epic_id: 'ALY-1', title: 'x' })).rejects.toMatchObject({
        response: { code: 'EPIC_CANCELLED' },
      });
      repository.findEpic.mockResolvedValue({ id: TEST_EPIC_ID, key: 'OTH-1', project_id: 'other', status: 'planned' });
      await expect(service.create(projectsCtx(), { project_id: 'ALY', epic_id: 'OTH-1', title: 'x' })).rejects.toMatchObject({
        response: { code: 'EPIC_NOT_FOUND' },
      });
    });

    it('locks and recalculates the epic in the same transaction', async () => {
      repository.findEpic.mockResolvedValue({ id: TEST_EPIC_ID, key: 'ALY-1', project_id: TEST_PROJECT_ID, status: 'done' });
      epicRecalc.recalc.mockResolvedValue({ changed: true, epicId: TEST_EPIC_ID, key: 'ALY-1', projectId: TEST_PROJECT_ID, teamId: TEST_TEAM_ID, from: 'done', to: 'in_progress', batch: null });
      await service.create(projectsCtx(), { project_id: 'ALY', epic_id: 'ALY-1', title: 'x' });
      expect(repository.lockEpics).toHaveBeenCalledWith(tx, [TEST_EPIC_ID]);
      expect(epicRecalc.recalc).toHaveBeenCalledWith(tx, TEST_EPIC_ID, expect.anything());
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'epic.status_changed', expect.objectContaining({ from: 'done', to: 'in_progress', automatic: true }));
    });
  });

  describe('get', () => {
    it('get returns uncovered_acs warning and detail fields', async () => {
      repository.findDetailByIdOrKey.mockResolvedValue(
        specDetailRecord({ content: '- [Q-01] open', current_version: 2, owner_id: TEST_USER_ID }, {
          approvals: [
            { id: 'a1', version: 1, user_id: TEST_USER_ID, comment: null, source: 'mcp', created_at: new Date(), user: { id: TEST_USER_ID, name: 'Owner' } },
            { id: 'a2', version: 2, user_id: OTHER_USER_ID, comment: 'ok', source: 'web', created_at: new Date(), user: { id: OTHER_USER_ID, name: 'Rev' } },
          ],
          apps: [{ app: createMockProjectApp({ id: APP_B, name: 'zeta' }) }, { app: archivedApp(APP_A, 'alpha') }],
        }),
      );
      repository.detailCoverageInputs.mockResolvedValue({
        taskStats: { total: 3, done: 1, cancelled: 1 },
        anchors: [{ anchor: 'AC-02', kind: 'AC', text: 'x', deprecated: false }],
        tasks: [],
        comments: [],
      });

      const detail = await service.get(projectsCtx(), 'ALY-2');

      expect(detail.warnings).toEqual({ uncovered_acs: ['AC-02'] });
      expect(detail.open_items).toEqual([{ type: 'question', anchor: 'Q-01', line: 1 }]);
      expect(detail.approvals_on_current).toBe(1);
      expect(detail.approvals).toEqual([
        expect.objectContaining({ id: 'a1', is_current_version: false, source: 'mcp', self_approval: true }),
        expect.objectContaining({ id: 'a2', is_current_version: true, source: 'web', self_approval: false }),
      ]);
      expect(detail.apps).toEqual([{ id: APP_A, name: 'alpha', archived: true }, { id: APP_B, name: 'zeta', archived: false }]);
      expect(detail.task_stats).toEqual({ total: 3, done: 1, cancelled: 1 });
      expect(detail.stats).toEqual({ ac_total: 0, ac_covered: 0, open_items: 0, comments_open: 0, tasks_total: 0, tasks_done: 0, has_content: false });
      // The detail already has the content, the anchors, the tasks and the comment counts: no second read of any.
      expect(repository.cardStats).toHaveBeenCalledWith(
        expect.anything(),
        TEST_TENANT_ID,
        [TEST_SPEC_ID],
        new Map([[TEST_SPEC_ID, '- [Q-01] open']]),
        { anchors: [{ spec_id: TEST_SPEC_ID, anchor: 'AC-02' }], tasks: [], comments: [] },
      );
      expect(detail).not.toHaveProperty('tenant_id');
    });

    it('404s unknown specs', async () => {
      repository.findDetailByIdOrKey.mockResolvedValue(null);
      await expect(service.get(projectsCtx(), 'ALY-404')).rejects.toMatchObject({ response: { code: 'SPEC_NOT_FOUND' }, status: 404 });
      expect(repository.detailCoverageInputs).not.toHaveBeenCalled();
    });

    it('ALY-180 BR-03: reads the spec once (no findByIdOrKey, no second findDetail) and authorizes on that same project row before any stats', async () => {
      const record = specDetailRecord();
      repository.findDetailByIdOrKey.mockResolvedValue(record);
      access.assertCanRead.mockImplementation(async () => {
        expect(repository.detailCoverageInputs).not.toHaveBeenCalled(); // nothing of the detail is built before the check
      });

      await service.get(projectsCtx(), 'ALY-2');

      expect(repository.findDetailByIdOrKey).toHaveBeenCalledTimes(1);
      expect(repository.findByIdOrKey).not.toHaveBeenCalled();
      expect(repository.findDetail).not.toHaveBeenCalled();
      expect(access.assertCanRead).toHaveBeenCalledWith(expect.anything(), record.project, { entity: 'spec', idOrKey: 'ALY-2' });
      expect(repository.detailCoverageInputs).toHaveBeenCalledTimes(1);
      expect(insights.uncoveredAcKeys).not.toHaveBeenCalled();
    });

    it('AC-10: a non-member gets the same 404 as a missing or soft-deleted spec or project, and no detail is built', async () => {
      const missing = await service.get(projectsCtx(), 'ALY-2').catch((e) => e);
      repository.findDetailByIdOrKey.mockResolvedValue(null);
      const gone = await service.get(projectsCtx(), 'ALY-2').catch((e) => e);
      repository.findDetailByIdOrKey.mockResolvedValue(specDetailRecord());
      access.assertCanRead.mockRejectedValue(notFound('spec', 'ALY-2'));
      const foreign = await service.get(projectsCtx(), 'ALY-2').catch((e) => e);
      expect(gone.getStatus()).toBe(404);
      expect(foreign.getStatus()).toBe(404);
      expect(foreign.getResponse()).toEqual(gone.getResponse());
      expect(missing).toBeDefined();
      expect(repository.detailCoverageInputs).not.toHaveBeenCalled();
    });
  });

  describe('list', () => {
    it('maps filters (project key, epic none, owner me, defaults for done/cancelled)', async () => {
      await service.list(projectsCtx(), { project_id: 'ALY', epic_id: 'none', owner_id: 'me' });
      expect(repository.list).toHaveBeenCalledWith(
        'test-tenant-id',
        expect.objectContaining({ project_id: TEST_PROJECT_ID, epic_id: null, owner_id: TEST_USER_ID, include_done: true, include_cancelled: false }),
        { limit: 50, offset: 0 },
        undefined,
        true,
      );
    });

    it('resolves an epic key and 404s unknown epics', async () => {
      repository.findEpic.mockResolvedValueOnce({ id: TEST_EPIC_ID }).mockResolvedValueOnce(null);
      await service.list(projectsCtx(), { epic_id: 'ALY-1' });
      expect(repository.list.mock.calls[0][1]).toMatchObject({ epic_id: TEST_EPIC_ID });
      await expect(service.list(projectsCtx(), { epic_id: 'ALY-9' })).rejects.toMatchObject({ response: { code: 'EPIC_NOT_FOUND' } });
    });

    it('stale_days keeps only specs without recent activity and returns last_activity_at', async () => {
      const old = new Date(Date.now() - 30 * 86_400_000);
      const recent = new Date();
      repository.staleCandidateIds.mockResolvedValue(['s1', 's2', 's3']);
      repository.specIdsWithEventsSince.mockResolvedValue(new Set(['s2']));
      repository.lastActivity.mockResolvedValue(new Map([['s1', old]]));
      repository.list.mockResolvedValue({
        items: [{ ...specDetailRecord({ id: 's1', updated_at: new Date(Date.now() - 40 * 86_400_000) }), apps: [] }],
        total: 1,
      } as any);

      const result = await service.list(projectsCtx(), { stale_days: 7 });

      expect(repository.list.mock.calls[0][3]).toEqual(['s1', 's3']);
      expect(result.items[0].last_activity_at).toEqual(old);
      // ALY-180: the full lastActivity is computed for the PAGE only, never for every candidate
      expect(repository.lastActivity).toHaveBeenCalledTimes(1);
      expect(repository.lastActivity.mock.calls[0][1]).toEqual(['s1']);
      expect(repository.specIdsWithEventsSince.mock.calls[0][1]).toEqual(['s1', 's2', 's3']);
    });

    it('returns approvals on current version and task stats per spec', async () => {
      repository.list.mockResolvedValue({ items: [{ ...specDetailRecord(), apps: [] }], total: 1 } as any);
      repository.approvalsOnCurrent.mockResolvedValue(new Map([[TEST_SPEC_ID, 2]]));
      const stats = { ac_total: 3, ac_covered: 2, open_items: 1, comments_open: 4, tasks_total: 5, tasks_done: 2, has_content: true };
      repository.cardStats.mockResolvedValue(new Map([[TEST_SPEC_ID, stats]]));
      const result = await service.list(projectsCtx(), {});
      expect(result).toMatchObject({ total: 1, items: [{ approvals_on_current: 2, task_stats: { total: 0, done: 0, cancelled: 0 }, stats }] });
      // One batched call for the whole page (no N+1).
      expect(repository.cardStats).toHaveBeenCalledTimes(1);
      expect(repository.cardStats).toHaveBeenCalledWith(expect.anything(), TEST_TENANT_ID, [TEST_SPEC_ID]);
      expect(result.items[0]).not.toHaveProperty('last_activity_at');
      expect(result.items[0]).not.toHaveProperty('content');
    });
  });

  describe('explicit team_id read filter (ALY-154)', () => {
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '22222222-2222-4222-8222-222222222222';
    const ctxAB = () => projectsCtx({ teamId: A, teamIds: [A, B] });
    it('AC-02: ctx {teamId: A, teamIds: [A, B]} without team_id applies [A, B] (the header never narrows)', async () => {
      await service.list(ctxAB(), {});
      expect(repository.list.mock.calls[0][1].team_ids).toEqual([A, B]);
    });

    it('AC-06: a member team_id narrows and keeps the other filters (also the stale candidates, AC-07)', async () => {
      await service.list(ctxAB(), { team_id: A, owner_id: 'me', q: 'x', stale_days: 7 });
      expect(repository.staleCandidateIds.mock.calls[0][1]).toMatchObject({ team_ids: [A], q: 'x' });
      expect(repository.list.mock.calls[0][1]).toMatchObject({ team_ids: [A], owner_id: TEST_USER_ID });
    });

    it('AC-03: a foreign or random team_id is empty with the same payload and no repository call', async () => {
      const a = await service.list(ctxAB(), { team_id: '33333333-3333-4333-8333-333333333333', limit: 5, offset: 10 });
      const b = await service.list(ctxAB(), { team_id: '44444444-4444-4444-8444-444444444444', limit: 5, offset: 10 });
      expect(a).toEqual({ items: [], total: 0, limit: 5, offset: 10 });
      expect(b).toEqual(a);
      expect(repository.list).not.toHaveBeenCalled();
      expect(repository.staleCandidateIds).not.toHaveBeenCalled();
    });

    it('AC-08 / D-06: the project filter is resolved first (404 kept) and ANDed with team_id', async () => {
      await service.list(ctxAB(), { project_id: 'ALY', team_id: B });
      expect(repository.list.mock.calls[0][1]).toMatchObject({ project_id: TEST_PROJECT_ID, team_ids: [B] });
    });
  });

  describe('team scoping and labels (ALY-15 BR-04, BR-05)', () => {
    it('AC-06: a list without a project filter is scoped to the caller teams (managers too), also for stale candidates', async () => {
      await service.list(projectsCtx({ teamIds: ['team-a', 'team-b'] }), {});
      expect(repository.list.mock.calls[0][1]).toMatchObject({ team_ids: ['team-a', 'team-b'] });
      await service.list(projectsCtx({ teamIds: ['team-a'] }), { stale_days: 7 });
      expect(repository.staleCandidateIds.mock.calls[0][1]).toMatchObject({ team_ids: ['team-a'] });
    });

    it('empty teamIds keeps an empty team filter (never dropped)', async () => {
      await service.list(projectsCtx({ teamIds: [] }), {});
      expect(repository.list.mock.calls[0][1].team_ids).toEqual([]);
    });

    it('a project or epic filter is authorized by the read assertion and adds no team filter (D-23)', async () => {
      await service.list(projectsCtx(), { project_id: 'ALY' });
      repository.findEpic.mockResolvedValueOnce({ id: TEST_EPIC_ID, project_id: TEST_PROJECT_ID });
      await service.list(projectsCtx(), { epic_id: 'ALY-1' });
      expect(repository.list.mock.calls[0][1]).not.toHaveProperty('team_ids');
      expect(repository.list.mock.calls[1][1]).not.toHaveProperty('team_ids');
    });

    it('BR-05: list items and the detail carry team {id, name, prefix}', async () => {
      repository.list.mockResolvedValue({ items: [{ ...specDetailRecord(), apps: [] }], total: 1 } as any);
      const result = await service.list(projectsCtx(), {});
      expect(result.items[0].team).toEqual(teamLabel);
      repository.findDetailByIdOrKey.mockResolvedValue(specDetailRecord());
      expect((await service.get(projectsCtx(), 'ALY-2')).team).toEqual(teamLabel);
    });
  });

  describe('update', () => {
    const arrange = (overrides: any = {}) => {
      const spec = specWithProject({ content: '- [AC-01] a', title: 'T', ...overrides });
      repository.findByIdOrKey.mockResolvedValue(spec);
      return spec;
    };

    it('AC-03: opens the transaction with explicit timeout and maxWait', async () => {
      arrange({ status: 'approved', current_version: 3 });
      repository.listAnchors.mockResolvedValue([{ anchor: 'AC-01', kind: 'AC', text: 'a', deprecated: false, version: 3 }]);
      await service.update(projectsCtx(), 'ALY-2', { content: '- [AC-02] b' });
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: 15000, maxWait: 5000 }));
    });

    describe('AC-07: write duration log', () => {
      const MARKER = 'SECRET-MARKER-xyz';
      const lines = (spy: jest.SpyInstance) => spy.mock.calls.filter((c) => c[0] === 'spec.write');
      let spy: jest.SpyInstance;
      beforeEach(() => {
        spy = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
      });
      afterEach(() => spy.mockRestore());

      it('logs one success line with parsed anchor count and content bytes', async () => {
        arrange({ status: 'approved', current_version: 3 });
        repository.listAnchors.mockResolvedValue([]);
        const content = `- [AC-02] ${MARKER} é`;
        await service.update(projectsCtx(), 'ALY-2', { title: MARKER, content });
        expect(lines(spy)).toHaveLength(1);
        expect(lines(spy)[0][1].data).toEqual({
          specId: TEST_SPEC_ID,
          anchorCount: 1,
          contentBytes: Buffer.byteLength(content, 'utf8'),
          durationMs: expect.any(Number),
          outcome: 'success',
        });
        expect(JSON.stringify(spy.mock.calls)).not.toContain(MARKER);
      });

      it('without content change logs anchorCount 0 and contentBytes 0', async () => {
        arrange();
        await service.update(projectsCtx(), 'ALY-2', { priority: 'high' });
        expect(lines(spy)).toHaveLength(1);
        expect(lines(spy)[0][1].data).toMatchObject({ specId: TEST_SPEC_ID, anchorCount: 0, contentBytes: 0, outcome: 'success' });
      });

      it('logs one failure line and rethrows the same error', async () => {
        arrange({ status: 'approved', current_version: 3 });
        const boom = new Error('tx failed');
        repository.lockSpec.mockRejectedValue(boom);
        await expect(service.update(projectsCtx(), 'ALY-2', { title: MARKER, content: `- [AC-02] ${MARKER}` })).rejects.toBe(boom);
        expect(lines(spy)).toHaveLength(1);
        expect(lines(spy)[0][1].data).toMatchObject({ specId: TEST_SPEC_ID, anchorCount: 0, outcome: 'failure' });
        expect(JSON.stringify(spy.mock.calls)).not.toContain(MARKER);
      });
    });

    it('editing approved spec creates version and returns to in_review', async () => {
      arrange({ status: 'approved', current_version: 3 });
      repository.listAnchors.mockResolvedValue([{ anchor: 'AC-01', kind: 'AC', text: 'a', deprecated: false, version: 3 }]);

      await service.update(projectsCtx(), 'ALY-2', { content: '- [AC-02] b' });

      expect(repository.lockSpec).toHaveBeenCalledWith(tx, TEST_SPEC_ID);
      expect(repository.createVersion).toHaveBeenCalledWith(tx, expect.objectContaining({ version: 4, content: '- [AC-02] b', change_note: null }));
      expect(repository.applyAnchorSync).toHaveBeenCalledWith(tx, TEST_SPEC_ID, {
        upserts: [{ anchor: 'AC-02', kind: 'AC', text: 'b', version: 4 }],
        deprecations: ['AC-01'],
        reactivations: [],
      });
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, expect.objectContaining({
        content: '- [AC-02] b',
        current_version: 4,
        status: 'in_review',
        approved_at: null,
      }));
      expect(changesOf().map((c) => c.event_type)).toEqual(['version_created', 'status_changed']);
      expect(changesOf()[1].metadata).toMatchObject({ automatic: true, reason: 'approvals_invalidated' });
      expect(epicRecalc.recalc).toHaveBeenCalledWith(tx, TEST_EPIC_ID, expect.anything());
      expect(publisher.publish.mock.calls.map((c) => c[2])).toEqual(expect.arrayContaining(['spec.version_created', 'spec.status_changed']));
    });

    it('editing in_progress spec without change_note fails with SPEC_CHANGE_NOTE_REQUIRED (422)', async () => {
      arrange({ status: 'in_progress' });
      await expect(service.update(projectsCtx(), 'ALY-2', { content: 'changed' })).rejects.toMatchObject({
        response: { code: 'SPEC_CHANGE_NOTE_REQUIRED' },
        status: 422,
      });
      expect(repository.createVersion).not.toHaveBeenCalled();
    });

    it('editing in_progress spec with change_note keeps status and approvals and highlights version', async () => {
      arrange({ status: 'in_progress', current_version: 2 });
      await service.update(projectsCtx(), 'ALY-2', { title: 'T2', change_note: 'Amend AC wording' });
      const data = repository.update.mock.calls[0][2];
      expect(data).toMatchObject({ title: 'T2', current_version: 3 });
      expect(data).not.toHaveProperty('status');
      expect(changesOf()[0]).toMatchObject({ event_type: 'version_created', metadata: { version: 3, change_note: 'Amend AC wording', highlight: true, title_changed: true } });
      expect(changesOf().map((c) => c.event_type)).toEqual(['version_created', 'title_changed']);
      expect(epicRecalc.recalc).not.toHaveBeenCalled();
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'spec.version_created', expect.objectContaining({ version: 3, highlight: true }));
    });

    it('editing done spec fails with SPEC_READ_ONLY', async () => {
      arrange({ status: 'done' });
      await expect(service.update(projectsCtx(), 'ALY-2', { priority: 'high' })).rejects.toMatchObject({
        response: { code: 'SPEC_READ_ONLY' },
        status: 409,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('non-content fields do not create versions', async () => {
      arrange({ status: 'approved', priority: 'medium', type: 'functional', tags: ['a'] });
      await service.update(projectsCtx(), 'ALY-2', { priority: 'high', type: 'bugfix', tags: [' b ', 'b', ''], content: '- [AC-01] a', owner_id: OTHER_USER_ID });
      expect(repository.createVersion).not.toHaveBeenCalled();
      expect(repository.update.mock.calls[0][2]).toEqual({ priority: 'high', type: 'bugfix', tags: ['b'], owner_id: OTHER_USER_ID });
      expect(changesOf().map((c) => c.event_type)).toEqual(['priority_changed', 'type_changed', 'tags_changed', 'assignment_changed']);
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'spec.updated', expect.objectContaining({ fields: ['priority', 'type', 'tags', 'owner_id'] }));
    });

    it('is a no-op when nothing changes', async () => {
      arrange();
      await service.update(projectsCtx(), 'ALY-2', { title: 'T', change_note: 'ignored' });
      expect(repository.update).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('base_version mismatch returns SPEC_VERSION_CONFLICT', async () => {
      arrange({ current_version: 5 });
      await expect(service.update(projectsCtx(), 'ALY-2', { content: 'x', base_version: 4 })).rejects.toMatchObject({
        response: { code: 'SPEC_VERSION_CONFLICT', details: { current_version: 5 } },
        status: 409,
      });
    });

    it('moving loose spec into epic recalculates the new epic (D-31)', async () => {
      arrange({ epic_id: null });
      repository.findEpic.mockResolvedValue({ id: OTHER_EPIC_ID, key: 'ALY-9', project_id: TEST_PROJECT_ID, status: 'planned' });
      await service.update(projectsCtx(), 'ALY-2', { epic_id: 'ALY-9' });
      expect(repository.lockEpics).toHaveBeenCalledWith(tx, [null, OTHER_EPIC_ID]);
      expect(repository.update.mock.calls[0][2]).toEqual({ epic_id: OTHER_EPIC_ID });
      expect(epicRecalc.recalc.mock.calls.map((c) => c[1])).toEqual([OTHER_EPIC_ID]);
      expect(changesOf()[0]).toMatchObject({ event_type: 'epic_changed', old_value: null, new_value: 'ALY-9' });
    });

    it('moving between epics recalculates both; null makes it loose', async () => {
      arrange({ epic_id: TEST_EPIC_ID });
      repository.findEpic.mockResolvedValue({ id: OTHER_EPIC_ID, key: 'ALY-9', project_id: TEST_PROJECT_ID, status: 'planned' });
      await service.update(projectsCtx(), 'ALY-2', { epic_id: 'ALY-9' });
      expect(epicRecalc.recalc.mock.calls.map((c) => c[1]).sort()).toEqual([TEST_EPIC_ID, OTHER_EPIC_ID].sort());

      epicRecalc.recalc.mockClear();
      await service.update(projectsCtx(), 'ALY-2', { epic_id: null });
      expect(epicRecalc.recalc.mock.calls.map((c) => c[1])).toEqual([TEST_EPIC_ID]);
    });

    it('rejects moving into a cancelled epic but accepts re-sending the current one', async () => {
      arrange();
      repository.findEpic.mockResolvedValue({ id: OTHER_EPIC_ID, key: 'ALY-9', project_id: TEST_PROJECT_ID, status: 'cancelled' });
      await expect(service.update(projectsCtx(), 'ALY-2', { epic_id: 'ALY-9' })).rejects.toMatchObject({ response: { code: 'EPIC_CANCELLED' } });

      repository.findEpic.mockResolvedValue({ id: TEST_EPIC_ID, key: 'ALY-1', project_id: TEST_PROJECT_ID, status: 'cancelled' });
      await service.update(projectsCtx(), 'ALY-2', { epic_id: 'ALY-1', priority: 'high' });
      expect(repository.update.mock.calls[0][2]).toEqual({ priority: 'high' });
    });

    it('keeps existing link to archived app and rejects adding a new archived app', async () => {
      arrange();
      repository.linkedAppIds.mockResolvedValue([APP_A]);
      repository.appsOfProject.mockResolvedValue([archivedApp(APP_A, 'legacy'), createMockProjectApp({ id: APP_B, name: 'web' })]);
      await service.update(projectsCtx(), 'ALY-2', { app_ids: [APP_A, APP_B] });
      expect(repository.linkApps).toHaveBeenCalledWith(tx, TEST_SPEC_ID, [APP_B]);
      expect(repository.unlinkApps).toHaveBeenCalledWith(tx, TEST_SPEC_ID, []);
      expect(changesOf().map((c) => c.event_type)).toEqual(['app_linked']);

      repository.linkedAppIds.mockResolvedValue([APP_B]);
      await expect(service.update(projectsCtx(), 'ALY-2', { app_ids: [APP_A, APP_B] })).rejects.toMatchObject({
        response: { code: 'PROJECT_APP_ARCHIVED' },
      });
    });

    it('unlinks removed apps', async () => {
      arrange();
      repository.linkedAppIds.mockResolvedValue([APP_A, APP_B]);
      repository.appsOfProject.mockResolvedValue([createMockProjectApp({ id: APP_B, name: 'web' })]);
      await service.update(projectsCtx(), 'ALY-2', { app_ids: [APP_B] });
      expect(repository.unlinkApps).toHaveBeenCalledWith(tx, TEST_SPEC_ID, [APP_A]);
      expect(changesOf().map((c) => c.event_type)).toEqual(['app_unlinked']);
    });

    it('requires projects:update on the project team and an active project', async () => {
      arrange();
      access.assertCanWrite.mockRejectedValue(new Error('forbidden'));
      await expect(service.update(projectsCtx(), 'ALY-2', { title: 'x' })).rejects.toThrow('forbidden');
    });
  });
  describe('validate', () => {
    const expectNoWrites = () => {
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.project.update).not.toHaveBeenCalled();
      for (const write of ['create', 'update', 'createVersion', 'applyAnchorSync', 'linkApps', 'unlinkApps', 'addReviewers', 'lockEpics', 'lockSpec']) {
        expect(repository[write]).not.toHaveBeenCalled();
      }
      expect(recorder.recordInTx).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
      expect(epicRecalc.recalc).not.toHaveBeenCalled();
    };

    it('reports a well-formed draft as valid without writing or create checks (AC-01, BR-01, BR-07, NFR-01)', async () => {
      repository.findEpic.mockResolvedValue({ id: TEST_EPIC_ID, key: 'ALY-1', project_id: TEST_PROJECT_ID, status: 'planned' });
      repository.appsOfProject.mockResolvedValue([createMockProjectApp({ id: APP_A })]);
      const report = await service.validate(projectsCtx(), {
        project_id: 'ALY',
        epic_id: 'ALY-1',
        app_ids: [APP_A],
        content: '- [BR-01] Rule\n- [AC-01] Criterion',
        tasks: [{ temp_id: 't1', title: 'Do it', refs: ['AC-01'] }],
      });

      expect(report).toEqual(expect.objectContaining({
        valid: true,
        submit_ready: true,
        errors: [],
        anchors: [{ id: 'BR-01', kind: 'BR' }, { id: 'AC-01', kind: 'AC' }],
      }));
      expect(access.loadProjectOrFail).toHaveBeenCalledWith(null, TEST_TENANT_ID, 'ALY');
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(access.assertCanCreate).not.toHaveBeenCalled();
      expect(repository.teamMemberIds).not.toHaveBeenCalled();
      expectNoWrites();
    });

    it('hides a project the caller cannot read behind the same 404, without writing (ALY-15 BR-03)', async () => {
      access.assertCanRead.mockRejectedValueOnce(domainError('PROJECT_NOT_FOUND', 'project ALY not found'));
      await expect(service.validate(projectsCtx(), { project_id: 'ALY', content: '- [AC-01] a' })).rejects.toMatchObject({
        response: { code: 'PROJECT_NOT_FOUND' },
        status: 404,
      });
      expect(access.assertCanRead).toHaveBeenCalledWith(expect.anything(), expect.anything(), { entity: 'project', idOrKey: 'ALY' });
      expectNoWrites();
    });

    it('rejects a missing project, epic or app with the usual 404 (AC-06)', async () => {
      access.loadProjectOrFail.mockRejectedValueOnce(domainError('PROJECT_NOT_FOUND', 'project NOPE not found'));
      await expect(service.validate(projectsCtx(), { project_id: 'NOPE', content: '' })).rejects.toMatchObject({
        response: { code: 'PROJECT_NOT_FOUND' },
        status: 404,
      });

      repository.findEpic.mockResolvedValue(null);
      await expect(service.validate(projectsCtx(), { project_id: 'ALY', epic_id: 'ALY-9', content: '' })).rejects.toMatchObject({
        response: { code: 'EPIC_NOT_FOUND' },
        status: 404,
      });

      repository.appsOfProject.mockResolvedValue([]);
      await expect(service.validate(projectsCtx(), { project_id: 'ALY', app_ids: [APP_A], content: '' })).rejects.toMatchObject({
        response: { code: 'PROJECT_APP_NOT_FOUND' },
        status: 404,
      });
      expectNoWrites();
    });

    it('reports archived project, cancelled epic and archived app as create-scope errors (AC-07)', async () => {
      access.assertNotArchived.mockImplementation(() => {
        throw domainError('PROJECT_ARCHIVED', 'project ALY is archived; unarchive it first', { key: 'ALY' });
      });
      repository.findEpic.mockResolvedValue({ id: TEST_EPIC_ID, key: 'ALY-1', project_id: TEST_PROJECT_ID, status: 'cancelled' });
      repository.appsOfProject.mockResolvedValue([archivedApp(APP_A, 'legacy')]);

      const report = await service.validate(projectsCtx(), {
        project_id: 'ALY',
        epic_id: 'ALY-1',
        app_ids: [APP_A],
        content: '- [AC-01] Criterion',
      });

      expect(report.valid).toBe(false);
      expect(report.submit_ready).toBe(false);
      expect(report.errors).toEqual([
        { code: 'PROJECT_ARCHIVED', scope: 'create', message: 'project ALY is archived; unarchive it first', key: 'ALY' },
        { code: 'EPIC_CANCELLED', scope: 'create', message: 'epic ALY-1 is cancelled; reopen it before adding specs', key: 'ALY-1' },
        {
          code: 'PROJECT_APP_ARCHIVED',
          scope: 'create',
          message: 'app legacy is archived; unarchive before linking',
          app_ids: [APP_A],
          names: ['legacy'],
        },
      ]);
      expectNoWrites();
    });

    it('rethrows unexpected errors instead of reporting them', async () => {
      access.assertNotArchived.mockImplementation(() => {
        throw new Error('boom');
      });
      await expect(service.validate(projectsCtx(), { project_id: 'ALY', content: '' })).rejects.toThrow('boom');
    });

    it('normalizes CRLF content before building the report (BR-02)', async () => {
      const lf = await service.validate(projectsCtx(), { project_id: 'ALY', content: '- [AC-01] a\n- [AC-01] b\n- [Q-01] open?' });
      const crlf = await service.validate(projectsCtx(), { project_id: 'ALY', content: '- [AC-01] a\r\n- [AC-01] b\r\n- [Q-01] open?' });
      expect(crlf).toEqual(lf);
      expect(lf.valid).toBe(false);
    });
  });
});
