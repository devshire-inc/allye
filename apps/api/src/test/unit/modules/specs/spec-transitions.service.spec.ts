import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SpecTransitionsService } from '../../../../modules/specs/spec-transitions.service.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import {
  createMockAccess,
  createMockPublisher,
  createMockRecorder,
  createTxPrisma,
  projectsCtx,
} from '../projects/projects-test-helpers.js';
import {
  approvalRecord,
  createMockEpicRecalculator,
  createMockSpecsRepository,
  OTHER_USER_ID,
  specDetailRecord,
  specWithProject,
  TEST_EPIC_ID,
  TEST_SPEC_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from './specs-test-helpers.js';

describe('SpecTransitionsService', () => {
  let tx: any;
  let prisma: any;
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let epicRecalc: ReturnType<typeof createMockEpicRecalculator>;
  let insights: { uncoveredAcKeys: jest.Mock };
  let specs: SpecsService;
  let service: SpecTransitionsService;

  const arrange = (overrides: any = {}) => {
    const spec = specWithProject({ content: '- [AC-01] Criterion', ...overrides });
    repository.findByIdOrKey.mockResolvedValue(spec);
    repository.findDetail.mockResolvedValue(specDetailRecord({ ...overrides }));
    // detail() reads anchors and tasks once (ALY-180): AC-01 has no task, so it is uncovered
    repository.detailCoverageInputs.mockResolvedValue({
      taskStats: undefined,
      anchors: [{ anchor: 'AC-01', kind: 'AC', text: 'Criterion', deprecated: false }],
      tasks: [],
      comments: [],
    });
    return spec;
  };
  const changes = () => recorder.recordInTx.mock.calls[0][2] as Array<{ event_type: string; metadata?: any; old_value?: string; new_value?: string }>;
  const sseTypes = () => publisher.publish.mock.calls.map((c) => c[2]);

  beforeEach(() => {
    tx = {};
    prisma = createTxPrisma(tx);
    repository = createMockSpecsRepository();
    access = createMockAccess();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    epicRecalc = createMockEpicRecalculator();
    insights = { uncoveredAcKeys: jest.fn(async () => ['AC-01']) };
    specs = new SpecsService(prisma, repository as any, access as any, recorder as any, publisher as any, epicRecalc as any, insights as any);
    service = new SpecTransitionsService(prisma, repository as any, access as any, recorder as any, publisher as any, epicRecalc as any, specs);
  });

  describe('submit', () => {
    it('moves draft → in_review, locks epic → spec and returns previous_status and warnings', async () => {
      arrange({ status: 'draft' });
      const result = await service.submit(projectsCtx(), 'ALY-2');

      expect(repository.lockSpecChain).toHaveBeenCalledWith(tx, TEST_SPEC_ID);
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, expect.objectContaining({ status: 'in_review', submitted_at: expect.any(Date) }));
      expect(changes().map((c) => c.event_type)).toEqual(['submitted_for_review', 'status_changed']);
      expect(changes()[1]).toMatchObject({ old_value: 'draft', new_value: 'in_review', metadata: { action: 'submit' } });
      expect(epicRecalc.recalc).toHaveBeenCalledWith(tx, TEST_EPIC_ID, expect.anything());
      expect(result).toMatchObject({
        transition: { action: 'submit', from: 'draft', to: 'in_review' },
        previous_status: 'draft',
        warnings: { uncovered_acs: ['AC-01'] },
      });
      expect(sseTypes()).toEqual(['spec.status_changed']);
    });

    it('submit blocked by open Q anchors', async () => {
      arrange({ status: 'draft', content: '- [AC-01] a\n- [Q-02] which?' });
      await expect(service.submit(projectsCtx(), 'ALY-2')).rejects.toMatchObject({
        status: 422,
        response: { code: 'SPEC_HAS_OPEN_ITEMS', message: 'spec ALY-2 has open items: Q-02', details: { open_items: [{ type: 'question', anchor: 'Q-02', line: 2 }] } },
      });
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('submit blocked by NEEDS CLARIFICATION', async () => {
      arrange({ status: 'draft', content: 'x\n[NEEDS CLARIFICATION] owner' });
      await expect(service.submit(projectsCtx(), 'ALY-2')).rejects.toMatchObject({
        response: { code: 'SPEC_HAS_OPEN_ITEMS', message: 'spec ALY-2 has open items: [NEEDS CLARIFICATION] at line 2' },
      });
    });

    it('submit with empty content fails', async () => {
      arrange({ status: 'draft', content: '' });
      await expect(service.submit(projectsCtx(), 'ALY-2')).rejects.toMatchObject({ response: { code: 'SPEC_EMPTY_CONTENT' } });
    });

    it('rejects invalid transitions with API action names', async () => {
      arrange({ status: 'approved' });
      await expect(service.submit(projectsCtx(), 'ALY-2')).rejects.toMatchObject({
        status: 409,
        response: { code: 'SPEC_INVALID_TRANSITION', details: { from: 'approved', action: 'submit', allowed_actions: ['remove-approval', 'cancel'] } },
      });
    });
  });

  it('back-to-draft records the reason', async () => {
    arrange({ status: 'in_review' });
    const result = await service.backToDraft(projectsCtx(), 'ALY-2', { reason: 'needs work' });
    expect(changes()[0]).toMatchObject({ event_type: 'status_changed', metadata: { action: 'back-to-draft', reason: 'needs work' } });
    expect(result.transition).toEqual({ action: 'back-to-draft', from: 'in_review', to: 'draft' });
  });

  describe('approve', () => {
    beforeEach(() => {
      repository.addApproval.mockImplementation(async (_tx: unknown, data: any) => approvalRecord({ ...data, id: 'ap-1', user: { id: data.user_id, name: 'X' } }));
    });

    it('approve by owner records self_approval and source mcp', async () => {
      arrange({ status: 'in_review', current_version: 3, owner_id: TEST_USER_ID });
      const result = await service.approve(projectsCtx({ source: 'mcp' }), 'ALY-2', { comment: 'LGTM' });

      expect(repository.addApproval).toHaveBeenCalledWith(tx, { spec_id: TEST_SPEC_ID, version: 3, user_id: TEST_USER_ID, comment: 'LGTM', source: 'mcp' });
      expect(changes()[0]).toEqual({ event_type: 'approval_added', metadata: { version: 3, self_approval: true, comment: 'LGTM' } });
      expect(recorder.recordInTx.mock.calls[0][1]).toMatchObject({ source: 'mcp', entityType: 'spec' });
      expect(result.approval).toMatchObject({ id: 'ap-1', version: 3, is_current_version: true, source: 'mcp', self_approval: true });
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'spec.approval_changed', expect.objectContaining({ action: 'approved', version: 3, self_approval: true }));
    });

    it('approve moves to approved at first approval', async () => {
      arrange({ status: 'in_review' });
      const result = await service.approve(projectsCtx(), 'ALY-2');
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'approved', approved_at: expect.any(Date) });
      expect(changes().map((c) => c.event_type)).toEqual(['approval_added', 'status_changed']);
      expect(changes()[1].metadata).toEqual({ action: 'approve', automatic: true });
      expect(result).toMatchObject({ transition: { action: 'approve', from: 'in_review', to: 'approved' }, previous_status: 'in_review' });
      expect(sseTypes()).toEqual(['spec.approval_changed', 'spec.status_changed']);
    });

    it('approve rejects stale version', async () => {
      arrange({ status: 'in_review', current_version: 4 });
      await expect(service.approve(projectsCtx(), 'ALY-2', { version: 3 })).rejects.toMatchObject({
        status: 409,
        response: { code: 'SPEC_VERSION_CONFLICT', details: { current_version: 4 } },
      });
      expect(repository.addApproval).not.toHaveBeenCalled();
    });

    it('double approve returns SPEC_ALREADY_APPROVED', async () => {
      arrange({ status: 'in_review' });
      repository.findApproval.mockResolvedValue(approvalRecord());
      await expect(service.approve(projectsCtx(), 'ALY-2')).rejects.toMatchObject({ status: 409, response: { code: 'SPEC_ALREADY_APPROVED' } });

      repository.findApproval.mockResolvedValue(null);
      repository.addApproval.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
      await expect(service.approve(projectsCtx(), 'ALY-2')).rejects.toMatchObject({ response: { code: 'SPEC_ALREADY_APPROVED' } });

      repository.addApproval.mockRejectedValue(new Error('db down'));
      await expect(service.approve(projectsCtx(), 'ALY-2')).rejects.toThrow('db down');
    });

    it('approve is only possible in in_review', async () => {
      arrange({ status: 'approved' });
      await expect(service.approve(projectsCtx(), 'ALY-2')).rejects.toMatchObject({ response: { code: 'SPEC_INVALID_TRANSITION' } });
    });

    it('submit and approve succeed with uncovered ACs and return warning (D-29)', async () => {
      arrange({ status: 'in_review' });
      const result = await service.approve(projectsCtx(), 'ALY-2');
      expect(result.warnings).toEqual({ uncovered_acs: ['AC-01'] });
      expect(result.spec.warnings).toEqual({ uncovered_acs: ['AC-01'] });
    });
  });

  describe('remove-approval', () => {
    it('remove last approval returns approved spec to in_review', async () => {
      arrange({ status: 'approved', current_version: 2 });
      repository.findApproval.mockResolvedValue(approvalRecord({ id: 'mine', version: 2 }));
      repository.countApprovals.mockResolvedValue(1);
      const result = await service.removeApproval(projectsCtx(), 'ALY-2');
      expect(repository.findApproval).toHaveBeenCalledWith(tx, TEST_SPEC_ID, 2, TEST_USER_ID);
      expect(repository.deleteApproval).toHaveBeenCalledWith(tx, 'mine');
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'in_review', approved_at: null });
      expect(changes().map((c) => c.event_type)).toEqual(['approval_removed', 'status_changed']);
      expect(result).toMatchObject({ transition: { from: 'approved', to: 'in_review' }, previous_status: 'approved' });
    });

    it('keeps approved while other approvals remain and keeps in_progress', async () => {
      arrange({ status: 'approved' });
      repository.findApproval.mockResolvedValue(approvalRecord());
      repository.countApprovals.mockResolvedValue(2);
      const result = await service.removeApproval(projectsCtx(), 'ALY-2');
      expect(repository.update).not.toHaveBeenCalled();
      expect(result.transition).toEqual({ action: 'remove-approval', from: 'approved', to: 'approved' });
      expect(epicRecalc.recalc).not.toHaveBeenCalled();
      expect(sseTypes()).toEqual(['spec.approval_changed']);
    });

    it('remove-approval only removes caller approval', async () => {
      arrange({ status: 'approved' });
      repository.findApproval.mockResolvedValue(null);
      repository.countApprovals.mockResolvedValue(1);
      await expect(service.removeApproval(projectsCtx({ userId: OTHER_USER_ID }), 'ALY-2')).rejects.toMatchObject({
        status: 409,
        response: { code: 'SPEC_APPROVAL_NOT_FOUND' },
      });
      expect(repository.findApproval).toHaveBeenCalledWith(tx, TEST_SPEC_ID, 1, OTHER_USER_ID);
      expect(repository.deleteApproval).not.toHaveBeenCalled();
    });
  });

  describe('cancel / reopen', () => {
    it('cancel rejects done', async () => {
      arrange({ status: 'done' });
      await expect(service.cancel(projectsCtx(), 'ALY-2')).rejects.toMatchObject({ response: { code: 'SPEC_INVALID_TRANSITION' } });
    });

    it('cancel sets cancelled_at and recalculates the epic', async () => {
      arrange({ status: 'in_progress' });
      epicRecalc.recalc.mockResolvedValue({ changed: true, epicId: TEST_EPIC_ID, key: 'ALY-1', projectId: 'p', teamId: TEST_TEAM_ID, from: 'in_progress', to: 'planned', batch: { batchId: 'b' } });
      await service.cancel(projectsCtx(), 'ALY-2', { reason: 'dropped' });
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'cancelled', cancelled_at: expect.any(Date) });
      expect(sseTypes()).toEqual(['spec.status_changed', 'epic.status_changed']);
    });

    it('cancel response carries no uncovered_acs warning (cancelled spec)', async () => {
      arrange({ status: 'approved' });
      repository.findDetail.mockResolvedValue(specDetailRecord({ status: 'cancelled' }));
      const result = await service.cancel(projectsCtx(), 'ALY-2');
      expect(result.transition).toMatchObject({ action: 'cancel', from: 'approved', to: 'cancelled' });
      expect(result.warnings).toEqual({});
      expect(result.spec.warnings).toEqual({});
    });

    it('reopen done → in_progress', async () => {
      arrange({ status: 'done' });
      const result = await service.reopen(projectsCtx(), 'ALY-2');
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'in_progress', done_at: null });
      expect(result.transition.to).toBe('in_progress');
    });

    it('reopen cancelled → draft without approvals keeps the version', async () => {
      arrange({ status: 'cancelled' });
      await service.reopen(projectsCtx(), 'ALY-2');
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'draft', cancelled_at: null, submitted_at: null, approved_at: null });
      expect(repository.createVersion).not.toHaveBeenCalled();
    });

    it('reopen cancelled → draft starts a new version when the current one has approvals', async () => {
      arrange({ status: 'cancelled', current_version: 3, title: 'T', content: '- [AC-01] a' });
      repository.countApprovals.mockResolvedValue(1);
      repository.listAnchors.mockResolvedValue([{ anchor: 'AC-01', kind: 'AC', text: 'a', deprecated: false, version: 3 }]);
      await service.reopen(projectsCtx(), 'ALY-2');
      expect(repository.createVersion).toHaveBeenCalledWith(tx, expect.objectContaining({ version: 4, title: 'T', content: '- [AC-01] a' }));
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, expect.objectContaining({ status: 'draft', current_version: 4 }));
      expect(changes().map((c) => c.event_type)).toEqual(['version_created', 'status_changed']);
      expect(sseTypes()).toEqual(['spec.version_created', 'spec.status_changed']);
    });

    it('reopen rejects other statuses', async () => {
      for (const status of ['draft', 'in_review', 'approved', 'in_progress']) {
        arrange({ status });
        await expect(service.reopen(projectsCtx(), 'ALY-2')).rejects.toMatchObject({ response: { code: 'SPEC_INVALID_TRANSITION' } });
      }
    });
  });

  describe('authorization (D-14)', () => {
    it('any team member with projects:update can transition (no owner rule)', async () => {
      arrange({ status: 'draft', owner_id: OTHER_USER_ID });
      await service.submit(projectsCtx(), 'ALY-2');
      expect(access.assertCanWrite).toHaveBeenCalledWith(expect.objectContaining({ userId: TEST_USER_ID }), expect.objectContaining({ team_id: TEST_TEAM_ID }), { entity: 'spec', idOrKey: 'ALY-2' });
    });

    it('other team without manage gets 403', async () => {
      arrange({ status: 'draft' });
      access.assertCanWrite.mockRejectedValue(new ForbiddenException());
      await expect(service.submit(projectsCtx({ teamId: 'other-team' }), 'ALY-2')).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('archived projects are read-only', async () => {
      arrange({ status: 'draft' });
      access.assertNotArchived.mockImplementation(() => {
        throw new Error('PROJECT_ARCHIVED');
      });
      await expect(service.cancel(projectsCtx(), 'ALY-2')).rejects.toThrow('PROJECT_ARCHIVED');
    });
  });

  it('skips the epic recalculation for loose specs', async () => {
    arrange({ status: 'draft', epic_id: null });
    await service.cancel(projectsCtx(), 'ALY-2');
    expect(epicRecalc.recalc).not.toHaveBeenCalled();
  });
});
