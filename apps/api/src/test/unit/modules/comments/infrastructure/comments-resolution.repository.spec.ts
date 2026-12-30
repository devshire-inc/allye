import { CommentsRepository } from '../../../../../modules/comments/infrastructure/comments.repository.js';

describe('CommentsRepository resolution (D-16)', () => {
  const db: any = {
    comment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue({ id: 'c1' }), updateMany: jest.fn() },
  };
  const repository = new CommentsRepository(db);

  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['open', { resolved_at: null }],
    ['resolved', { resolved_at: { not: null } }],
    ['all', {}],
  ] as const)('filters status=%s', async (status, extra) => {
    await repository.findByEntity('spec' as any, 's1', 't1', { limit: 30, offset: 0, status });
    expect(db.comment.findMany.mock.calls[0][0].where).toEqual({
      entity_type: 'spec',
      entity_id: 's1',
      tenant_id: 't1',
      ...extra,
    });
  });

  it('sets resolved_at/resolved_by scoped to the tenant', async () => {
    await repository.setResolution('c1', 't1', 'u1');
    expect(db.comment.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', tenant_id: 't1' },
      data: { resolved_at: expect.any(Date), resolved_by: 'u1' },
    });
    expect(db.comment.findFirst).toHaveBeenCalled();
  });

  it('clears both fields', async () => {
    await repository.setResolution('c1', 't1', null);
    expect(db.comment.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', tenant_id: 't1' },
      data: { resolved_at: null, resolved_by: null },
    });
  });
});
