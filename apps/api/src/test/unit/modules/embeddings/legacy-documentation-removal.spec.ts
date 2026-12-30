import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SearchSimilarDto, SearchableTable } from '../../../../modules/embeddings/dto/search-similar.dto.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsController } from '../../../../modules/embeddings/embeddings.controller.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import * as repositoryModule from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { BACKFILL_TABLES } from '../../../../modules/embeddings/backfill.service.js';
import {
  EMBEDDING_THRESHOLDS,
  defaultThresholdForTables,
} from '../../../../modules/embeddings/embedding-thresholds.js';
import * as routeScopes from '../../../../modules/memories/memory-route-scopes.js';
import { MEMORY_ROUTE_SCOPES } from '../../../../modules/memories/memory-route-scopes.js';
import { EMBEDDING_PORT } from '../../../../modules/llm/ports/embedding.port.js';
import { createFakeEmbeddingPort } from '../../../mocks.js';

/**
 * ALY-62.3 / AC-07, D-15: the legacy documentation branches of the embeddings
 * module are gone; memories and api_catalog stay.
 */
const ROOT = join(__dirname, '..', '..', '..', '..', '..');

describe('embeddings without the legacy documentation table (ALY-62 AC-07)', () => {
  it('SearchableTable only offers memories', () => {
    expect(Object.values(SearchableTable)).toEqual(['memories']);
  });

  it('the search DTO rejects documentation_items with a validation error naming the allowed tables', async () => {
    const dto = plainToInstance(SearchSimilarDto, { query: 'q', tables: ['documentation_items'] });
    const errors = await validate(dto);
    const tableErrors = errors.filter((e) => e.property === 'tables');
    expect(tableErrors).toHaveLength(1);
    const messages = Object.values(tableErrors[0].constraints ?? {}).join(' ');
    expect(messages).toMatch(/must be one of the following values: memories/);
  });

  it('the search DTO still accepts memories', async () => {
    const dto = plainToInstance(SearchSimilarDto, { query: 'q', tables: ['memories'] });
    expect(await validate(dto)).toEqual([]);
  });

  describe('EmbeddingsService.searchSimilar table mapping', () => {
    let service: EmbeddingsService;
    let repository: { searchSimilar: jest.Mock };
    let port: ReturnType<typeof createFakeEmbeddingPort>;

    beforeEach(async () => {
      repository = { searchSimilar: jest.fn().mockResolvedValue([]) };
      port = createFakeEmbeddingPort();
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          EmbeddingsService,
          { provide: EmbeddingsRepository, useValue: repository },
          { provide: EMBEDDING_PORT, useValue: port },
        ],
      }).compile();
      service = module.get(EmbeddingsService);
    });

    it.each(['documentation_items', 'work_items', 'unknown_table'])(
      'throws on table %s instead of falling back to memories, before embedding the query',
      async (table) => {
        await expect(
          service.searchSimilar('user-1', 'tenant-1', { query: 'q', tables: ['memories', table] }),
        ).rejects.toThrow(BadRequestException);
        const err = await service.searchSimilar('user-1', 'tenant-1', { query: 'q', tables: [table] }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect((err as BadRequestException).message).toBe('Unknown embeddings search table. Allowed tables: memories');
        expect(JSON.stringify((err as BadRequestException).getResponse())).not.toContain(table);
        expect(repository.searchSimilar).not.toHaveBeenCalled();
        expect(port.embedQuery).not.toHaveBeenCalled();
      },
    );

    it('maps memories and forwards it to the repository', async () => {
      await service.searchSimilar('user-1', 'tenant-1', { query: 'q', tables: ['memories'], threshold: 0.5, limit: 2 });
      expect(repository.searchSimilar).toHaveBeenCalledWith(
        'user-1',
        'tenant-1',
        expect.any(String),
        [SearchableTable.MEMORIES],
        2,
        0.5,
        'v1',
        [],
      );
    });
  });

  it.each(['v1', 'v2'] as const)(
    'defaultThresholdForTables returns the memory threshold for [] and [memories] in %s',
    (v) => {
      expect(defaultThresholdForTables(v, [])).toBe(EMBEDDING_THRESHOLDS[v].memorySimilar);
      expect(defaultThresholdForTables(v, ['memories'])).toBe(EMBEDDING_THRESHOLDS[v].memorySimilar);
    },
  );

  it('the controller has no index/documentation handler', () => {
    const proto = EmbeddingsController.prototype as unknown as Record<string, unknown>;
    expect(proto.indexDocumentation).toBeUndefined();
    const paths = Object.getOwnPropertyNames(EmbeddingsController.prototype)
      .map((name) => Reflect.getMetadata('path', proto[name] as object))
      .filter(Boolean);
    expect(paths).not.toContain('index/documentation');
    expect(paths).toContain('index/memories');
  });

  it('the route-scope table and its limit have no documentation entry', () => {
    expect(Object.keys(MEMORY_ROUTE_SCOPES).filter((k) => /documentation/.test(k))).toEqual([]);
    expect((routeScopes as Record<string, unknown>).INDEX_DOCUMENTATION_LIMIT).toBeUndefined();
    expect(MEMORY_ROUTE_SCOPES['POST /api/embeddings/index/memories']).toBeDefined();
  });

  it('the repository has no documentation search, write, clear or read path', () => {
    const proto = EmbeddingsRepository.prototype as unknown as Record<string, unknown>;
    for (const name of [
      'searchSimilarDocumentation',
      'updateDocumentationEmbedding',
      'clearDocumentationEmbedding',
      'getDocumentationWithoutEmbedding',
    ]) {
      expect(proto[name]).toBeUndefined();
    }
    expect((repositoryModule as Record<string, unknown>).buildDocumentationEmbeddingText).toBeUndefined();
    expect(typeof proto.searchSimilarMemories).toBe('function');
  });

  it('the backfill offers memories and api_endpoint_embeddings only', () => {
    expect([...BACKFILL_TABLES]).toEqual(['memories', 'api_endpoint_embeddings']);
  });

  it('V2NullRowsTable no longer names documentation_items', () => {
    const src = readFileSync(
      join(ROOT, 'src/modules/embeddings/infrastructure/embeddings.repository.ts'),
      'utf8',
    );
    expect(src).toMatch(/export type V2NullRowsTable = "memories" \| "api_endpoint_embeddings";/);
  });

  it('no embeddings source or embedding script mentions documentation_items', () => {
    for (const file of [
      'src/modules/embeddings/embeddings.service.ts',
      'src/modules/embeddings/embeddings.controller.ts',
      'src/modules/embeddings/backfill.service.ts',
      'src/modules/embeddings/embedding-thresholds.ts',
      'src/modules/embeddings/dto/search-similar.dto.ts',
      'src/modules/embeddings/infrastructure/embeddings.repository.ts',
      'scripts/backfill-embeddings-v2.ts',
      'scripts/flip-embedding-version.ts',
    ]) {
      expect({ file, hit: readFileSync(join(ROOT, file), 'utf8').includes('documentation_items') }).toEqual({
        file,
        hit: false,
      });
    }
  });
});
