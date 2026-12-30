/** ALY-37.6: RelationClassifierService.linkDecided persists merged-call relations, no LLM. */
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service';
import { createFakeLlmPort } from '../../../mocks';

const cand = (id: string, similarity: number) => ({ id, title: id.toUpperCase(), content: 'c', similarity });

function build() {
  const llm = createFakeLlmPort();
  const prisma = { $transaction: jest.fn(async (cb: any) => cb({ __tx: true })) };
  const memoriesRepo = { invalidate: jest.fn().mockResolvedValue(1) };
  const relationsRepo = {
    createMany: jest.fn(async (_a: string, _t: string, inputs: unknown[]) => inputs.length),
    findOutgoing: jest.fn().mockResolvedValue([]),
  };
  const service = new RelationClassifierService(
    prisma as any,
    memoriesRepo as any,
    relationsRepo as any,
    llm as any,
  );
  return { service, llm, prisma, memoriesRepo, relationsRepo };
}

describe('RelationClassifierService.linkDecided', () => {
  it('makes no LLM call and writes system:llm edges with fixed reasons and similarity strength', async () => {
    const { service, llm, relationsRepo } = build();
    const out = await service.linkDecided({
      userId: 'u', tenantId: 'tenant-1',
      newMemoryId: 'new',
      relations: [
        { candidate: cand('a', 0.7), relationType: 'extends' },
        { candidate: cand('b', 0.9), relationType: 'similar' },
      ],
    });
    expect(llm.generateJson).not.toHaveBeenCalled();
    expect(relationsRepo.createMany).toHaveBeenCalledWith('u', 'tenant-1', [
      { source_id: 'new', target_id: 'b', relation_type: 'similar', strength: 0.9, created_by: 'system:llm' },
      { source_id: 'new', target_id: 'a', relation_type: 'extends', strength: 0.7, created_by: 'system:llm' },
    ]);
    expect(out.map((l) => [l.targetMemoryId, l.reason])).toEqual([
      ['b', 'Classified as similar'],
      ['a', 'Classified as extends'],
    ]);
  });

  it('applies the per-save cap (D-13) and maxRelations', async () => {
    const { service, relationsRepo } = build();
    const relations = Array.from({ length: 8 }, (_, i) => ({
      candidate: cand(`m${i}`, 0.9 - i * 0.01),
      relationType: 'similar' as const,
    }));
    await service.linkDecided({ userId: 'u', tenantId: 'tenant-1', newMemoryId: 'new', relations });
    expect((relationsRepo.createMany.mock.calls[0] as any)[2]).toHaveLength(5);
    relationsRepo.createMany.mockClear();
    await service.linkDecided({ userId: 'u', tenantId: 'tenant-1', newMemoryId: 'new', relations, maxRelations: 2 });
    expect((relationsRepo.createMany.mock.calls[0] as any)[2]).toHaveLength(2);
  });

  it('a supersedes handed to linkDecided is written as contradicts and invalidates nothing', async () => {
    const { service, memoriesRepo, relationsRepo, prisma } = build();
    const out = await service.linkDecided({
      userId: 'u', tenantId: 'tenant-1',
      newMemoryId: 'new',
      relations: [{ candidate: cand('a', 0.8), relationType: 'supersedes' }],
    });
    expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect((relationsRepo.createMany.mock.calls[0] as any)[2][0].relation_type).toBe('contradicts');
    expect(out[0]).toMatchObject({ relationType: 'contradicts', reason: 'Classified as contradicts' });
  });

  it('returns [] for no relations without any write', async () => {
    const { service, relationsRepo } = build();
    expect(await service.linkDecided({ userId: 'u', tenantId: 'tenant-1', newMemoryId: 'new', relations: [] })).toEqual([]);
    expect(relationsRepo.createMany).not.toHaveBeenCalled();
  });
});
