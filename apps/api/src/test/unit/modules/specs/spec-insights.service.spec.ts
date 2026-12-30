import { SpecInsightsService } from '../../../../modules/specs/spec-insights.service.js';
import { computeCoverage } from '../../../../modules/specs/domain/spec-coverage.js';
import { createMockProjectApp } from '../../../factories.js';
import { createMockAccess, projectsCtx } from '../projects/projects-test-helpers.js';
import {
  approvalRecord,
  createMockSpecsRepository,
  OTHER_USER_ID,
  specDetailRecord,
  specWithProject,
  TEST_SPEC_ID,
  TEST_USER_ID,
} from './specs-test-helpers.js';

const anchor = (a: string, extra: Record<string, unknown> = {}) => ({
  anchor: a,
  kind: a.split('-')[0],
  text: `text ${a}`,
  deprecated: false,
  version: 1,
  ...extra,
});

const task = (key: string, status: string, refs: string[], extra: Record<string, unknown> = {}) => ({
  id: `id-${key}`,
  key,
  title: `task ${key}`,
  status,
  position: 0,
  refs,
  files: [],
  verify: null,
  assignee: null,
  depends_on: [],
  ...extra,
});

describe('computeCoverage', () => {
  const anchors = [anchor('AC-01'), anchor('AC-02'), anchor('AC-03', { deprecated: true }), anchor('BR-01'), anchor('AC-10')] as any;

  it('coverage ignores cancelled tasks', () => {
    const coverage = computeCoverage(anchors, [task('ALY-2.1', 'cancelled', ['AC-02']), task('ALY-2.2', 'done', ['AC-01'])] as any);
    expect(coverage.covered).toEqual([{ anchor: 'AC-01', text: 'text AC-01', task_keys: ['ALY-2.2'] }]);
    expect(coverage.uncovered.map((u) => u.anchor)).toEqual(['AC-02', 'AC-10']);
  });

  it('coverage lists tasks without refs and deprecated refs', () => {
    const coverage = computeCoverage(anchors, [
      task('ALY-2.10', 'todo', []),
      task('ALY-2.2', 'todo', ['AC-03', 'AC-01', 'AC-01']),
      task('ALY-2.3', 'cancelled', []),
      task('ALY-2.1', 'in_progress', ['AC-01']),
    ] as any);
    expect(coverage.tasks_without_refs).toEqual([{ id: 'id-ALY-2.10', key: 'ALY-2.10', title: 'task ALY-2.10' }]);
    expect(coverage.deprecated_refs).toEqual([{ task_key: 'ALY-2.2', anchor: 'AC-03' }]);
    expect(coverage.covered[0].task_keys).toEqual(['ALY-2.1', 'ALY-2.2']);
  });

  it('an empty spec has no uncovered ACs', () => {
    expect(computeCoverage([], [])).toEqual({ covered: [], uncovered: [], tasks_without_refs: [], deprecated_refs: [] });
  });
});

describe('SpecInsightsService', () => {
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let prisma: any;
  let service: SpecInsightsService;
  let access: ReturnType<typeof createMockAccess>;

  beforeEach(() => {
    repository = createMockSpecsRepository();
    repository.findByIdOrKey.mockResolvedValue(specWithProject());
    prisma = {
      specAnchor: { findMany: jest.fn(async () => [anchor('AC-01'), anchor('AC-02')]) },
      task: { findMany: jest.fn(async () => [task('ALY-2.1', 'todo', ['AC-02'])]) },
    };
    access = createMockAccess();
    service = new SpecInsightsService(prisma, repository as any, access as any);
  });

  it('uncoveredAcKeys returns non-deprecated ACs without open tasks', async () => {
    await expect(service.uncoveredAcKeys(null, 'tenant', TEST_SPEC_ID)).resolves.toEqual(['AC-01']);
    expect(prisma.specAnchor.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { spec_id: TEST_SPEC_ID, kind: 'AC', deprecated: false } }));
    expect(prisma.task.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenant_id: 'tenant', spec_id: TEST_SPEC_ID, status: { not: 'cancelled' } } }));
  });

  it('anchors include referenced_by and respect include_deprecated', async () => {
    repository.listAnchors.mockResolvedValue([anchor('AC-10'), anchor('AC-02')]);
    repository.tasksOfSpec.mockResolvedValue([task('ALY-2.1', 'todo', ['AC-02']), task('ALY-2.2', 'cancelled', ['AC-10'])]);
    const result = await service.anchors(projectsCtx(), 'ALY-2', true);
    expect(repository.listAnchors).toHaveBeenCalledWith(prisma, TEST_SPEC_ID, true);
    expect(result).toEqual([
      expect.objectContaining({ anchor: 'AC-02', referenced_by: ['ALY-2.1'] }),
      expect.objectContaining({ anchor: 'AC-10', referenced_by: [] }),
    ]);
  });

  it.each(['anchors', 'coverage', 'context'] as const)('%s runs the BR-03 read check before loading anything else', async (method) => {
    const denied = new Error('SPEC_NOT_FOUND');
    access.assertCanRead.mockRejectedValueOnce(denied);
    await expect(service[method](projectsCtx(), 'ALY-2')).rejects.toBe(denied);
    expect(access.assertCanRead).toHaveBeenCalledWith(expect.anything(), specWithProject().project, { entity: 'spec', idOrKey: 'ALY-2' });
    expect(repository.listAnchors).not.toHaveBeenCalled();
    expect(repository.tasksOfSpec).not.toHaveBeenCalled();
  });

  it('coverage 404s unknown specs', async () => {
    repository.findByIdOrKey.mockResolvedValue(null);
    await expect(service.coverage(projectsCtx(), 'ALY-404')).rejects.toMatchObject({ response: { code: 'SPEC_NOT_FOUND' } });
  });

  it('context bundles project, epic, linked apps, deps, tasks, approvals summary and warnings', async () => {
    const app = createMockProjectApp({ name: 'allye-api' });
    repository.findDetail.mockResolvedValue(
      specDetailRecord({ content: '- [AC-01] a\n- [AC-02] b\n- [Q-01] q', current_version: 2, owner_id: TEST_USER_ID }, {
        apps: [{ app }],
        reviewers: [{ user: { id: OTHER_USER_ID, name: 'Rev' } }],
        approvals: [
          approvalRecord({ id: 'old', version: 1 }),
          approvalRecord({ id: 'self', version: 2 }),
          approvalRecord({ id: 'rev', version: 2, user_id: OTHER_USER_ID, user: { id: OTHER_USER_ID, name: 'Rev' } }),
        ],
        depends_on: [{ depends_on: { id: 'd1', key: 'ALY-1', title: 'Dep', status: 'done' } }],
        consumers: [{ spec: { id: 'c1', key: 'ALY-5', title: 'Consumer', status: 'draft' } }],
      }),
    );
    repository.listAnchors.mockResolvedValue([anchor('AC-01'), anchor('AC-02'), anchor('Q-01'), anchor('AC-03', { deprecated: true })]);
    repository.tasksOfSpec.mockResolvedValue([
      task('ALY-2.1', 'done', ['AC-01']),
      task('ALY-2.2', 'todo', ['AC-03'], { depends_on: [{ depends_on: { key: 'ALY-2.3', status: 'in_progress' } }, { depends_on: { key: 'ALY-2.1', status: 'done' } }] }),
      task('ALY-2.3', 'in_progress', []),
    ]);

    const context = await service.context(projectsCtx(), 'ALY-2');

    expect(context.project).toEqual({ id: expect.any(String), key: 'ALY', name: 'Allye' });
    expect(context.epic).toEqual(expect.objectContaining({ key: 'ALY-1', title: 'Checkout', description: 'Epic goal' }));
    expect(context.spec).not.toHaveProperty('approvals');
    expect(context.spec).not.toHaveProperty('reviewers');
    expect(context.spec.task_stats).toEqual({ total: 3, done: 1, cancelled: 0 });
    expect(context.anchors.map((a) => a.anchor)).toEqual(['AC-01', 'AC-02', 'Q-01']);
    expect(context.open_items).toEqual([{ type: 'question', anchor: 'Q-01', line: 3 }]);
    expect(context.apps).toEqual([expect.objectContaining({ name: 'allye-api', repository_url: app.repository_url, default_branch: 'main' })]);
    expect(context.dependencies).toEqual({
      depends_on: [{ id: 'd1', key: 'ALY-1', title: 'Dep', status: 'done' }],
      consumers: [{ id: 'c1', key: 'ALY-5', title: 'Consumer', status: 'draft' }],
    });
    expect(context.approvals).toEqual({
      count: 2,
      approvers: [
        { id: TEST_USER_ID, name: 'Owner', self_approval: true },
        { id: OTHER_USER_ID, name: 'Rev', self_approval: false },
      ],
    });
    expect(context.tasks[1]).toMatchObject({ key: 'ALY-2.2', blocked: true, blocked_by: [{ key: 'ALY-2.3', status: 'in_progress' }] });
    expect(context.tasks[0]).toMatchObject({ blocked: false, blocked_by: [] });
    expect(context.coverage.uncovered).toEqual([{ anchor: 'AC-02', text: 'text AC-02' }]);
    expect(context.coverage.deprecated_refs).toEqual([{ task_key: 'ALY-2.2', anchor: 'AC-03' }]);
    expect(context.warnings).toEqual({ uncovered_acs: ['AC-02'] });
    expect(context.spec.warnings).toEqual({ uncovered_acs: ['AC-02'] });
  });
});
