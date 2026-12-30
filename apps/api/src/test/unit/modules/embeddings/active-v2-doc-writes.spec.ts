import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { EmbeddingsController } from '../../../../modules/embeddings/embeddings.controller.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { EMBEDDING_THRESHOLDS } from '../../../../modules/embeddings/embedding-thresholds.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';

/**
 * ALY-38.5 / AC-07: the search default threshold follows the active version.
 * (The documentation writers this file covered were removed with the legacy
 * documentation module, ALY-62.)
 */
const TENANT = 't-1';
const USER = 'u-1';

describe('EmbeddingsController: search default', () => {
  const req = { user: { userId: USER, tenantId: TENANT } };
  const build = async (active: 'v1' | 'v2') => {
    const embeddings = {
      activeVersion: active,
      generateQueryEmbedding: jest.fn().mockResolvedValue([0.1]),
      formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
    };
    const repo = {
      searchSimilar: jest.fn().mockResolvedValue([]),
    };
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const m = await Test.createTestingModule({
      controllers: [EmbeddingsController],
      providers: [
        { provide: EmbeddingsService, useValue: embeddings },
        { provide: EmbeddingsRepository, useValue: repo },
      ],
    })
      .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();
    return { controller: m.get(EmbeddingsController), embeddings, repo };
  };

  afterEach(() => jest.restoreAllMocks());

  it('search default threshold is the active version value; a supplied one wins (D-03: v1 stays 0.7)', async () => {
    jest.replaceProperty(EMBEDDING_THRESHOLDS, 'v2', { ...EMBEDDING_THRESHOLDS.v2, memorySimilar: 0.81 });
    const v1 = await build('v1');
    await v1.controller.searchSimilar(req, { query: 'q' } as any);
    expect(v1.repo.searchSimilar.mock.calls[0][5]).toBe(0.7);
    const v2 = await build('v2');
    await v2.controller.searchSimilar(req, { query: 'q' } as any);
    expect(v2.repo.searchSimilar.mock.calls[0][5]).toBe(0.81);
    await v2.controller.searchSimilar(req, { query: 'q', threshold: 0.3 } as any);
    expect(v2.repo.searchSimilar.mock.calls[1][5]).toBe(0.3);
    // A3: the version of the query vector is passed explicitly; A5: same default helper for [].
    expect(v2.repo.searchSimilar.mock.calls[0][6]).toBe('v2');
    expect(v1.repo.searchSimilar.mock.calls[0][6]).toBe('v1');
    await v2.controller.searchSimilar(req, { query: 'q', tables: [] } as any);
    expect(v2.repo.searchSimilar.mock.calls[2][5]).toBe(0.81);
  });
});
