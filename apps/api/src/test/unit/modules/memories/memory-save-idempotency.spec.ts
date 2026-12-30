import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service.js';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { normalizeMemoryText } from '../../../../modules/memories/domain/normalize.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service.js';

/**
 * TEMA-2138 — a repeated or concurrent `memory_save` with identical content
 * must resolve to `noop`, never a second row.
 *
 * The write path is check-then-insert with a wide window between the two:
 * findSimilarMemories() runs before an embedding call and an LLM conflict
 * resolution, so two identical saves in flight at the same time both observe
 * "no duplicate" and both insert. The first insert's embedding is written
 * *after* its row, so a later save cannot see the twin via vector search
 * either.
 *
 * The guard is a transaction-scoped Postgres advisory lock keyed on the
 * exact-duplicate identity, held across the existence check and the insert.
 *
 * Scope of these specs: they exercise the *service and repository ordering*
 * against an in-memory Prisma fake whose transactions are mutually exclusive.
 * That the lock is acquired before the read, and keyed on the right identity,
 * is asserted in memories.repository.spec.ts. Postgres' own
 * `pg_advisory_xact_lock` mutual-exclusion semantics are taken as given —
 * this suite has no real database.
 */

const DTO = {
  title: 'Same Title',
  content: 'Byte-identical content',
  tags: ['tag-1'],
};

const CTX = {
  userId: 'user-1',
  activeTeamId: null as string | null,
  tenantId: 'tenant-1',
  teamIds: [] as string[],
};

/**
 * Minimal in-memory `memories` table. `$transaction` bodies run under a
 * single queue — a deliberately stronger serialization than the real
 * per-key advisory lock, which is what lets these specs focus on the
 * check-then-insert ordering rather than on lock granularity.
 */
function createPrismaFake() {
  const rows: Array<Record<string, any>> = [];
  /** Ids in insert order — the direct evidence of how many writes happened. */
  const inserts: string[] = [];
  let seq = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const matches = (row: Record<string, any>, where: Record<string, any>): boolean =>
    Object.entries(where).every(([key, raw]) => {
      if (key === 'OR') return (raw as Array<Record<string, any>>).some((alternative) => matches(row, alternative));
      if (key === 'team') return matches(row.team ?? {}, raw); // no team on a row = an open one
      if (raw !== null && typeof raw === 'object' && 'not' in raw) return row[key] !== raw.not;
      // Prisma scalar-list equality arrives as `{ equals: [...] }`.
      const value =
        raw !== null && typeof raw === 'object' && 'equals' in raw
          ? (raw as { equals: unknown }).equals
          : raw;
      if (value === null) return row[key] === null || row[key] === undefined;
      if (Array.isArray(value)) {
        return (
          Array.isArray(row[key]) &&
          row[key].length === value.length &&
          row[key].every((v: unknown, i: number) => v === value[i])
        );
      }
      return row[key] === value;
    });

  const memory = {
    findFirst: jest.fn(async ({ where }: any) => {
      // A yield models real query latency, widening the race window so an
      // unguarded check-then-insert reliably loses.
      await new Promise((r) => setImmediate(r));
      return rows.find((row) => matches(row, where)) ?? null;
    }),
  };

  /**
   * ALY-36.11: the save inserts with ONE raw `INSERT INTO memories ... RETURNING`
   * (the vector rides in it) instead of `memory.create`. This fake parses the
   * column list / bound values, stores the row exactly as `create` did and
   * answers the twin's `embedding IS NULL` probe.
   */
  const queryRaw = jest.fn(async (q: { strings: string[]; values: unknown[] }) => {
    await new Promise((r) => setImmediate(r));
    const text = q.strings.join('?');
    if (!/INSERT INTO memories/.test(text)) {
      // ALY-36.12: the twin probe. Faithful to the real SELECT: tenant, saver,
      // active rows and the NORMALIZED title are filtered here; content and
      // tags are decided by the repository with the shared identity helper.
      // Values: visibility fragment (callerId, [teamIds], tenantId), saver, ws, title, limit.
      const v = q.values as unknown[];
      const teamIds = v.find(Array.isArray) as string[];
      const [userId, tenantId] = [v[0] as string, v[v.indexOf(teamIds) + 1] as string];
      const title = v[v.length - 2] as string;
      return rows
        .filter(
          (row) =>
            row.tenant_id === tenantId &&
            row.user_id === userId &&
            !row.archived_at &&
            !row.invalidated_at &&
            (row.scope === 'personal' || (row.scope === 'team' && row.team_id != null && teamIds.includes(row.team_id))) &&
            normalizeMemoryText(row.title ?? '') === title,
        )
        .map((row) => ({ ...row, twin_embedding_missing: row.embedding == null }));
    }
    const columns = /INSERT INTO memories \(([^)]*)\)/s.exec(text)![1].split(',').map((c) => c.trim());
    const entries = /VALUES \((.*)\)\s*RETURNING/s.exec(text)![1].split(/,\s*(?![^()]*\))/).map((e) => e.trim());
    let next = 0;
    const data: Record<string, any> = {};
    columns.forEach((column, i) => {
      data[column] = entries[i].startsWith('?') ? q.values[next++] : entries[i];
    });
    const row = {
      archived_at: null,
      invalidated_at: null,
      ...data,
      id: `mem-${++seq}`,
      created_at: new Date(data.created_at),
      updated_at: new Date(data.updated_at),
      last_accessed: new Date(data.last_accessed),
    };
    rows.push(row);
    inserts.push(row.id);
    return [row];
  });

  const tenantUser = {
    findFirst: jest.fn().mockResolvedValue({ tenant_id: 'tenant-1' }),
  };

  /** Records every advisory-lock key requested, in acquisition order. */
  const lockKeys: string[] = [];
  const executeRaw = jest.fn(async (strings: unknown, ...values: unknown[]) => {
    // ALY-37.7: the bounded wait adds a `set_config('lock_timeout', ...)`
    // statement before the lock; it is not a lock key.
    const text = Array.isArray(strings) ? strings.join('?') : '';
    if (/pg_advisory_xact_lock/.test(text)) lockKeys.push(String(values[0]));
    return 1;
  });

  const prisma = {
    memory,
    tenantUser,
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
    $transaction: jest.fn((cb: (t: unknown) => Promise<unknown>) => {
      const run = queue.then(() =>
        cb({ memory, tenantUser, $executeRaw: executeRaw, $queryRaw: queryRaw }),
      );
      // Keep the queue alive even if a body rejects.
      queue = run.catch(() => undefined);
      return run;
    }),
    __inserts: inserts,
    __rows: rows,
    __lockKeys: lockKeys,
  };

  return prisma;
}

// Embeddings are 768-dim (ALY-36.22): the repository rejects any other length.
const VEC768 = Array.from({ length: 768 }, (_, i) => (i + 1) / 1000);

describe('memory_save idempotency (TEMA-2138)', () => {
  let prisma: ReturnType<typeof createPrismaFake>;
  let service: SmartMemoryService;
  /** What the similarity search returns (the candidates the contained check sees). */
  let candidates: unknown[];

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    prisma = createPrismaFake();
    candidates = [];

    const embeddingsRepo = {
      // No vector hit: models the real race — the twin row's embedding is
      // written after the row, so similarity search cannot see it.
      searchSimilarMemories: jest.fn(async () => candidates),
      updateMemoryEmbedding: jest.fn().mockResolvedValue(undefined),
      searchMemoriesLight: jest.fn().mockResolvedValue([]),
      searchMemoriesFts: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn() } },
        {
          provide: MemoriesRepository,
          useValue: new MemoriesRepository(prisma as any),
        },
        {
          provide: MemoryRelationsRepository,
          useValue: {
            create: jest.fn(),
            createMany: jest.fn(),
            findNeighborsForMemories: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: RelationClassifierService,
          useValue: { classifyAndLink: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: ConflictResolverService,
          useValue: {
            resolve: jest.fn().mockResolvedValue({
              action: 'ADD',
              confidence: 1,
              source: 'fallback',
            }),
          },
        },
        { provide: PrismaService, useValue: prisma },
        {
          provide: SectorClassifierService,
          useValue: {
            classifySector: jest.fn().mockResolvedValue({
              sector: 'knowledge',
              confidence: 0,
              source: 'fallback',
            }),
          },
        },
        {
          provide: EmbeddingsService,
          useValue: {
            generateDocumentEmbedding: jest.fn(async () => {
              // Real embedding calls are slow — this is the window in which a
              // concurrent identical save slips past the similarity check.
              await new Promise((r) => setTimeout(r, 5));
              return VEC768;
            }),
            formatEmbeddingForPg: jest.fn().mockReturnValue(`[${VEC768.join(',')}]`),
          },
        },
        { provide: EmbeddingsRepository, useValue: embeddingsRepo },
        {
          provide: MemorySkillLinkService,
          useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue(undefined) },
        },
        {
          provide: RerankerService,
          useValue: {
            rerank: jest.fn().mockResolvedValue({ items: [], source: 'skipped' }),
          },
        },
      ],
    }).compile();

    service = module.get(SmartMemoryService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resolves two concurrent identical saves to one created and one noop', async () => {
    const results = await Promise.all([
      service.save(CTX, DTO as any),
      service.save(CTX, DTO as any),
    ]);

    expect(results.map((r) => r.action).sort()).toEqual(['created', 'noop']);
    expect(prisma.__inserts).toHaveLength(1);
  });

  it('points the deduplicated save at the memory that actually won', async () => {
    const results = await Promise.all([
      service.save(CTX, DTO as any),
      service.save(CTX, DTO as any),
    ]);

    const created = results.find((r) => r.action === 'created')!;
    const noop = results.find((r) => r.action === 'noop')!;
    expect(noop.memoryId).toBe(created.memoryId);
    expect(noop.memoryId).toBe(prisma.__inserts[0]);
  });

  it('resolves a repeated identical save to noop after the first has landed', async () => {
    const first = await service.save(CTX, DTO as any);
    const second = await service.save(CTX, DTO as any);

    expect(first.action).toBe('created');
    expect(second.action).toBe('noop');
    expect(second.memoryId).toBe(first.memoryId);
    expect(prisma.__inserts).toHaveLength(1);
  });

  it('still creates a second memory when the content differs', async () => {
    const first = await service.save(CTX, DTO as any);
    const second = await service.save(CTX, {
      ...DTO,
      content: 'Genuinely different content',
    } as any);

    expect(first.action).toBe('created');
    expect(second.action).toBe('created');
    expect(prisma.__inserts).toHaveLength(2);
  });

  it('still creates when only the tags differ, so new tags are not lost', async () => {
    const first = await service.save(CTX, DTO as any);
    const second = await service.save(CTX, {
      ...DTO,
      tags: ['tag-1', 'tag-2'],
    } as any);

    expect(first.action).toBe('created');
    expect(second.action).toBe('created');
    expect(prisma.__inserts).toHaveLength(2);
  });

  // ALY-36.12 (AC-17): the classified team is not identity.
  const IN_TEAM = { ...CTX, activeTeamId: 'team-T', teamIds: ['team-T'] };
  // Same member (still in team T) whose retry classifies personal: no active team.
  const PERSONAL_MEMBER = { ...CTX, activeTeamId: null as string | null, teamIds: ['team-T'] };

  it('AC-17: a first save that landed in team T and a retry classified personal are the same row (noop)', async () => {
    const first = await service.save(IN_TEAM, DTO as any);
    const retry = await service.save(PERSONAL_MEMBER, DTO as any);

    expect(first.action).toBe('created');
    expect(first.scope).toBe('team');
    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(first.memoryId);
    expect(prisma.__inserts).toHaveLength(1);
  });

  it('AC-17: and the reverse (personal first, retry classified to team T)', async () => {
    const first = await service.save(CTX, DTO as any);
    const retry = await service.save(IN_TEAM, DTO as any);

    expect(first.scope).toBe('personal');
    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(first.memoryId);
    expect(prisma.__inserts).toHaveLength(1);
  });

  it('AC-17: a concurrent identical pair with differing classified teams converges on ONE row', async () => {
    const results = await Promise.all([
      service.save(IN_TEAM, DTO as any),
      service.save(PERSONAL_MEMBER, DTO as any),
    ]);

    expect(results.map((r) => r.action).sort()).toEqual(['created', 'noop']);
    expect(prisma.__inserts).toHaveLength(1);
    expect(prisma.__lockKeys[0]).toBe(prisma.__lockKeys[1]);
  });

  it('AC-17: the same text with different tags in another team is still new information', async () => {
    await service.save(IN_TEAM, DTO as any);
    const second = await service.save(CTX, { ...DTO, tags: ['other'] } as any);

    expect(second.action).toBe('created');
    expect(prisma.__inserts).toHaveLength(2);
  });

  it('AC-17: tag order, case-free whitespace and duplicates are the same identity', async () => {
    const first = await service.save(CTX, { ...DTO, tags: ['b', 'a'] } as any);
    const retry = await service.save(CTX, { ...DTO, tags: [' a', 'b ', 'a'] } as any);

    expect(retry.action).toBe('noop');
    expect(retry.memoryId).toBe(first.memoryId);
  });

  it('AC-17: another user\'s identical text is never a twin (it gets its own row)', async () => {
    await service.save(CTX, DTO as any);
    const other = await service.save({ ...CTX, userId: 'user-2' }, DTO as any);

    expect(other.action).toBe('created');
    expect(prisma.__inserts).toHaveLength(2);
  });

  // The similarity search RETURNS the saver's row R, so the contained check really runs.
  describe('with the saved row among the similarity candidates', () => {
    const snippetOf = (row: Record<string, any>) => ({
      id: row.id, title: row.title, content: row.content.slice(0, 500), content_length: row.content.length,
      similarity: 0.95, scope: 'personal',
    });
    const withRow = (first: { id?: string }) => {
      const row = prisma.__rows.find((r) => r.id === first.id)!;
      candidates = [snippetOf(row)];
      return row;
    };

    it('(i) same text, tags [a] then [a, b]: the second is NEW information (created), never swallowed', async () => {
      const first = await service.save(CTX, { ...DTO, tags: ['a'] } as any);
      withRow({ id: first.memoryId });

      const second = await service.save(CTX, { ...DTO, tags: ['a', 'b'] } as any);

      expect(second.action).toBe('created');
      expect(prisma.__inserts).toHaveLength(2);
    });

    it('(ii) the same text re-saved with the same tags is noop through the twin', async () => {
      const first = await service.save(CTX, { ...DTO, tags: ['a'] } as any);
      withRow({ id: first.memoryId });

      const retry = await service.save(CTX, { ...DTO, tags: ['a'] } as any);

      expect(retry.action).toBe('noop');
      expect(retry.memoryId).toBe(first.memoryId);
      expect(prisma.__inserts).toHaveLength(1);
    });

    const base = Array.from({ length: 300 }, (_, i) => `w${i}`).join(' ');
    const addendum = 'the rollout moves to the second week of March';
    const seedUpdated = () => {
      prisma.__rows.push({
        id: 'updated-row', user_id: 'user-1', tenant_id: 'tenant-1', title: 'Update target',
        content: `${base}\n\n---\n**Update (2026-01-01)**: ${addendum}`,
        tags: ['a', 'z'], scope: 'personal', team_id: null, archived_at: null, invalidated_at: null, embedding: [1],
      });
      candidates = [snippetOf(prisma.__rows.at(-1)!)];
    };

    it('(iii) a retry after an UPDATE (addendum past the snippet) with the same tags is a contained noop; no row', async () => {
      seedUpdated();

      const retry = await service.save(CTX, { title: 'Other', content: addendum, tags: ['z'] } as any);

      expect(retry.action).toBe('noop');
      expect(retry.memoryId).toBe('updated-row');
      expect(prisma.__inserts).toHaveLength(0);
    });

    it('(iv) the same addendum with an extra tag is NOT swallowed', async () => {
      seedUpdated();

      const result = await service.save(CTX, { title: 'Other', content: addendum, tags: ['z', 'extra'] } as any);

      expect(result.action).toBe('created');
      expect(prisma.__inserts).toHaveLength(1);
    });
  });

  it('a twin in a team the saver LEFT is not a match: the save creates its own readable row', async () => {
    const first = await service.save(IN_TEAM, DTO as any);
    const afterLeaving = await service.save(CTX, DTO as any); // no teams any more

    expect(first.scope).toBe('team');
    expect(afterLeaving.action).toBe('created');
    expect(afterLeaving.memoryId).not.toBe(first.memoryId);
    expect(prisma.__inserts).toHaveLength(2);
  });

  it('a team-scope twin with a NULL team_id is not a match', async () => {
    prisma.__rows.push({
      id: 'legacy', user_id: 'user-1', tenant_id: 'tenant-1', title: DTO.title, content: DTO.content,
      tags: DTO.tags, scope: 'team', team_id: null, archived_at: null, invalidated_at: null, embedding: [1],
    });
    const result = await service.save(PERSONAL_MEMBER, DTO as any);

    expect(result.action).toBe('created');
  });

  it('a legacy NULL-title twin matches a save with an empty title (null counts as "")', async () => {
    prisma.__rows.push({
      id: 'legacy-null-title', user_id: 'user-1', tenant_id: 'tenant-1', title: null, content: DTO.content,
      tags: DTO.tags, scope: 'personal', team_id: null, archived_at: null, invalidated_at: null, embedding: [1],
    });
    const result = await service.save(CTX, { ...DTO, title: '' } as any);

    expect(result.action).toBe('noop');
    expect(result.memoryId).toBe('legacy-null-title');
  });

  it('serializes identical saves on the same advisory-lock key', async () => {
    await Promise.all([
      service.save(CTX, DTO as any),
      service.save(CTX, DTO as any),
    ]);

    expect(prisma.__lockKeys).toHaveLength(2);
    expect(prisma.__lockKeys[0]).toBe(prisma.__lockKeys[1]);
  });

  it('uses different advisory-lock keys for different content', async () => {
    await service.save(CTX, DTO as any);
    await service.save(CTX, { ...DTO, content: 'Something else' } as any);

    expect(prisma.__lockKeys[0]).not.toBe(prisma.__lockKeys[1]);
  });
});
