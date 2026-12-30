import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { LLM_PORT } from '../../../../modules/llm/ports/llm.port.js';
import { MemoriesModule } from '../../../../modules/memories/memories.module.js';
import { MERGED_DECISION_OPTIONS } from '../../../../modules/memories/domain/merged-decision.schema.js';
import { LLM_CONFIG } from '../../../../modules/llm/llm.config.js';

/** ALY-37.7 (AC-13, D-36): the fallback-model gate is provided from LLM_CONFIG. */
describe('MemoriesModule MERGED_DECISION_OPTIONS provider', () => {
  const providers: any[] = Reflect.getMetadata('providers', MemoriesModule);
  const provider = providers.find(
    (p) => p && typeof p === 'object' && p.provide === MERGED_DECISION_OPTIONS,
  );

  it('is registered and injects LLM_CONFIG', () => {
    expect(provider).toBeDefined();
    expect(provider.inject).toEqual([LLM_CONFIG]);
    expect(typeof provider.useFactory).toBe('function');
  });

  it('OpenRouter: accepts the requested model and the models actually sent, rejects others', () => {
    const opts = provider.useFactory({
      chatProvider: 'openrouter',
      openrouter: { chat: { model: 'primary/model', models: ['backup/model'] } },
    });
    expect(opts.isServedModelAllowed('primary/model', 'primary/model')).toBe(true);
    expect(opts.isServedModelAllowed('backup/model', 'primary/model')).toBe(true);
    expect(opts.isServedModelAllowed('rogue/model', 'primary/model')).toBe(false);
  });

  it('direct Gemini: a different served model is rejected', () => {
    const opts = provider.useFactory({ chatProvider: 'direct', openrouter: null });
    expect(opts.isServedModelAllowed('gemini-b', 'gemini-a')).toBe(false);
    expect(opts.isServedModelAllowed('gemini-a', 'gemini-a')).toBe(false);
  });

  it('Nest DI: the provider feeds ConflictResolverService (OpenRouter fallback accepted, rogue rejected)', async () => {
    const llm = {
      chatProvider: 'openrouter',
      openrouter: { chat: { model: 'primary/model', models: ['backup/model'] } },
    };
    const served = (m: string) => ({
      generateJson: jest.fn().mockResolvedValue({
        data: { action: 'ADD', targetIndex: null, confidence: 0.9, relations: [{ index: 1, relationType: 'none' }] },
        usage: { inputTokens: null, outputTokens: null },
        costUsd: null,
        requestedModel: 'primary/model',
        servedModel: m,
        finishReason: 'stop',
        durationMs: 0,
      }),
    });
    const input = {
      newTitle: 'T',
      newContent: 'brand new text',
      similar: [{ id: 'c-1', title: 'A', content: 'old', similarity: 0.9, owned: true }],
    };
    const resolverFor = async (model: string) => {
      const moduleRef = await Test.createTestingModule({
        providers: [
          ConflictResolverService,
          { provide: LLM_CONFIG, useValue: llm },
          { provide: LLM_PORT, useValue: served(model) },
          { provide: provider.provide, useFactory: provider.useFactory, inject: provider.inject },
        ],
      }).compile();
      return moduleRef.get(ConflictResolverService);
    };
    expect(await (await resolverFor('backup/model')).decide(input as any)).toMatchObject({ source: 'llm' });
    expect(await (await resolverFor('rogue/model')).decide(input as any)).toMatchObject({
      degradeReason: 'merged_fallback_model_rejected',
    });
  });
});
