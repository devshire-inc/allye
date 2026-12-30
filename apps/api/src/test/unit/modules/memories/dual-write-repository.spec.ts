import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { embeddedTextHash } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { TEST_USER_ID } from '../../../factories.js';

const VEC_A = Array.from({ length: 768 }, (_, i) => (i + 1) / 1000);
const VEC_B = Array.from({ length: 768 }, (_, i) => (768 - i) / 1000);
const TEXT_A = `[${VEC_A.join(',')}]`;
const TEXT_B = `[${VEC_B.join(',')}]`;
const ID = 'mem-1';
const V2_NULL = /embedding_v2 = NULL, embedding_model_v2 = NULL, embedded_at_v2 = NULL/;

const parts = (q: { strings?: string[]; values?: unknown[] }) => ({
  text: (q.strings ?? []).join('?').replace(/\s+/g, ' '),
  values: q.values ?? [],
});

describe('MemoriesRepository dual write (ALY-38.9)', () => {
  let repo: MemoriesRepository;
  let prisma: { $transaction: jest.Mock; $queryRaw: jest.Mock; $executeRaw: jest.Mock; memory: { update: jest.Mock } };

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn(),
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
      memory: { update: jest.fn() },
    };
    const module = await Test.createTestingModule({
      providers: [MemoriesRepository, { provide: PrismaService, useValue: prisma }],
    }).compile();
    repo = module.get(MemoriesRepository);
  });

  describe('insert (createUnlessExactDuplicate)', () => {
    const run = async (vector?: any) => {
      const tx = {
        tenantUser: { findFirst: jest.fn() },
        $executeRaw: jest.fn().mockResolvedValue(1),
        $queryRaw: jest.fn(async (q: any) => (/INSERT INTO memories/.test((q.strings ?? []).join('?')) ? [{ id: ID }] : [])),
      };
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
      await repo.createUnlessExactDuplicate(TEST_USER_ID, { title: 'T', content: 'C', tenant_id: 'ten' } as any, vector);
      const call = tx.$queryRaw.mock.calls.map((c: any[]) => parts(c[0])).find((p) => /INSERT INTO memories/.test(p.text))!;
      return call;
    };

    it('writes v1 and v2 columns (vector bound and cast, model bound) in the same INSERT', async () => {
      const { text, values } = await run({
        embedding: VEC_A,
        model: 'm1',
        v2: { embedding: VEC_B, model: 'm2' },
      });
      expect(text).toMatch(/embedding, embedding_model, embedded_at, embedding_v2, embedding_model_v2, embedded_at_v2\)/);
      expect(values).toEqual(expect.arrayContaining([TEXT_A, 'm1', TEXT_B, 'm2']));
      expect(text).not.toContain('0.001');
    });

    it('without v2 the INSERT has no v2 column (byte-for-byte v1 only)', async () => {
      const { text } = await run({ embedding: VEC_A, model: 'm1' });
      expect(text).not.toMatch(/_v2/);
    });

    it('rejects a v2 vector of the wrong dimension before SQL', async () => {
      await expect(run({ embedding: VEC_A, model: 'm1', v2: { embedding: [1, 2], model: 'm2' } })).rejects.toThrow(
        /768 dimensions/,
      );
    });
  });

  describe('updateAggregatedLocked (merge): both vectorSet branches', () => {
    const row = { id: ID, title: 'Old', content: 'base', tags: [], sector: 'k', scope: 'personal', created_at: new Date(), updated_at: new Date() };
    const write = async (opts: any) => {
      const tx = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        $queryRaw: jest.fn().mockResolvedValue([row]),
      };
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
      const r = await repo.updateAggregatedLocked(
        TEST_USER_ID, 'ten-1',
        ID,
        () => ({ kind: 'write', content: 'base+x', tags: [] }),
        opts,
      );
      const q = tx.$executeRaw.mock.calls[1][0] as any;
      return { r, ...parts(q) };
    };
    const hash = embeddedTextHash('Old', 'base+x');

    it('hash match + v2: v1 and v2 are written together, v2 label bound', async () => {
      const { text, values, r } = await write({
        vector: { embedding: VEC_A, model: 'm1', textHash: hash, v2: { embedding: VEC_B, model: 'm2' } },
      });
      expect(text).toMatch(/embedding_v2 = \?::vector, embedding_model_v2 = \?, embedded_at_v2 = NOW\(\)/);
      expect(text).not.toMatch(V2_NULL);
      expect(values).toEqual(expect.arrayContaining([TEXT_A, 'm1', TEXT_B, 'm2']));
      expect((r as any).updated.vectorWritten).toBe(true);
    });

    it('hash match but no v2: v1 written, v2 columns NULLed in the same statement', async () => {
      const { text, r } = await write({ vector: { embedding: VEC_A, model: 'm1', textHash: hash } });
      expect(text).toMatch(/embedding = \?::vector/);
      expect(text).toMatch(V2_NULL);
      expect((r as any).updated.vectorWritten).toBe(true);
    });

    it('hash mismatch: a v2 vector for other text is never stored, all six columns NULL', async () => {
      const { text, values } = await write({
        vector: {
          embedding: VEC_A,
          model: 'm1',
          textHash: embeddedTextHash('Old', 'other'),
          v2: { embedding: VEC_B, model: 'm2' },
        },
      });
      expect(text).toMatch(/embedding = NULL, embedding_model = NULL, embedded_at = NULL/);
      expect(text).toMatch(V2_NULL);
      expect(values).not.toContain(TEXT_B);
    });

    it('no vector at all (relocation): v2 NULLed with v1', async () => {
      const { text } = await write({});
      expect(text).toMatch(/embedding = NULL, embedding_model = NULL, embedded_at = NULL/);
      expect(text).toMatch(V2_NULL);
    });

    it('v1 and v2 are in ONE UPDATE statement', async () => {
      const { text } = await write({});
      expect((text.match(/UPDATE memories/g) ?? []).length).toBe(1);
    });
  });

  describe('updateWithEmbedding (PATCH)', () => {
    const observed = { title: 'Old', content: 'old body' };
    const stmt = () => parts(prisma.$queryRaw.mock.calls[0][0]);
    beforeEach(() => prisma.$queryRaw.mockResolvedValue([{ id: ID }]));

    it('writes v2 under the same stillValid CASE as v1, label bound', async () => {
      await repo.updateWithEmbedding(
        TEST_USER_ID, 'ten-1',
        ID,
        { title: 'New' },
        { embedding: VEC_A, model: 'm1', v2: { embedding: VEC_B, model: 'm2' } },
        observed,
      );
      const { text, values } = stmt();
      expect(text).toMatch(/embedding_v2 = CASE WHEN content = \? THEN \?::vector ELSE NULL END/);
      expect(text).toMatch(/embedding_model_v2 = CASE WHEN content = \? THEN \? ELSE NULL END/);
      expect(text).toMatch(/embedded_at_v2 = CASE WHEN content = \? THEN NOW\(\) ELSE NULL END/);
      expect(values).toEqual(expect.arrayContaining([TEXT_B, 'm2']));
      expect((text.match(/UPDATE memories/g) ?? []).length).toBe(1);
    });

    it('without v2 the same statement NULLs the three v2 columns', async () => {
      await repo.updateWithEmbedding(TEST_USER_ID, 'ten-1', ID, { content: 'new' }, { embedding: VEC_A, model: 'm1' }, observed);
      const { text } = stmt();
      expect(text).toMatch(V2_NULL);
      expect(text).toMatch(/embedding = CASE WHEN/);
    });
  });

  describe('update(): any text change nulls v2 in the same statement', () => {
    it('non-text fields keep the Prisma update (v2 untouched)', async () => {
      prisma.memory.update.mockResolvedValue({ id: ID });
      await repo.update(TEST_USER_ID, 'ten-1', ID, { tags: ['a'], priority_score: 0.7 });
      expect(prisma.memory.update).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('title/content go through ONE raw UPDATE that NULLs v2 when the text differs from the row', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: ID }]);
      await repo.update(TEST_USER_ID, 'ten-1', ID, { title: 'N', content: 'C', tags: ['a'] });
      expect(prisma.memory.update).not.toHaveBeenCalled();
      const { text, values } = parts(prisma.$queryRaw.mock.calls[0][0]);
      expect((text.match(/UPDATE memories/g) ?? []).length).toBe(1);
      expect(text).toMatch(/WHERE id = \? AND user_id = \?/);
      expect(text).toMatch(/embedding_v2 = CASE WHEN .*IS DISTINCT FROM.* THEN NULL ELSE embedding_v2 END/);
      expect(text).toMatch(/embedding_model_v2 = CASE WHEN/);
      expect(text).toMatch(/embedded_at_v2 = CASE WHEN/);
      expect(values).toEqual(expect.arrayContaining(['N', 'C', ID, TEST_USER_ID]));
    });

    it('throws not_found when the owned row is gone', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await expect(repo.update(TEST_USER_ID, 'ten-1', ID, { content: 'C' })).rejects.toThrow('memories.not_found');
    });
    it('returns the row the statement returned, RETURNING every scalar column Prisma returned (incl. v2 label and time)', async () => {
      const row = { id: ID, title: 'N', embedding_model_v2: null, embedded_at_v2: null };
      prisma.$queryRaw.mockResolvedValue([row]);
      const out = await repo.update(TEST_USER_ID, 'ten-1', ID, { title: 'N' });
      expect(out).toBe(row);
      const { text } = parts(prisma.$queryRaw.mock.calls[0][0]);
      const returning = text.split('RETURNING ')[1];
      for (const col of [
        'id', 'user_id', 'title', 'content', 'created_at', 'updated_at', 'access_count', 'last_accessed',
        'priority_score', 'tags', 'archived_at', 'embedding_model', 'embedded_at', 'embedding_model_v2',
        'embedded_at_v2', 'invalidated_at', 'invalidated_by', 'cluster_id', 'sector', 'scope', 'team_id',
        'tenant_id', 'pinned',
      ]) {
        expect(returning).toMatch(new RegExp(`\\b${col}\\b`));
      }
    });

    it('a generic database error propagates unchanged (not swallowed, not mapped to not_found)', async () => {
      const dbError = new Error('connection reset');
      prisma.$queryRaw.mockRejectedValue(dbError);
      await expect(repo.update(TEST_USER_ID, 'ten-1', ID, { content: 'C' })).rejects.toBe(dbError);
    });
  });

});
