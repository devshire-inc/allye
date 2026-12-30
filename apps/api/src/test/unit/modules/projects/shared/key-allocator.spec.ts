import { allocateProjectKeys } from '../../../../../modules/projects/shared/key-allocator.js';

describe('allocateProjectKeys', () => {
  const tx = { project: { update: jest.fn() } };

  it('returns consecutive keys for count>1', async () => {
    tx.project.update.mockResolvedValue({ key: 'ALY', next_key_number: 8 });

    await expect(allocateProjectKeys(tx as any, 'p1', 3)).resolves.toEqual(['ALY-5', 'ALY-6', 'ALY-7']);
    expect(tx.project.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { next_key_number: { increment: 3 } },
      select: { key: true, next_key_number: true },
    });
  });

  it('defaults to a single key', async () => {
    tx.project.update.mockResolvedValue({ key: 'ALY', next_key_number: 2 });
    await expect(allocateProjectKeys(tx as any, 'p1')).resolves.toEqual(['ALY-1']);
  });

  it('rejects a non-positive count', async () => {
    await expect(allocateProjectKeys(tx as any, 'p1', 0)).rejects.toThrow('count');
  });
});
