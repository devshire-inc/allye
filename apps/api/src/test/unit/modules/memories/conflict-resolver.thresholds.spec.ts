import { Test } from '@nestjs/testing';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { LLM_PORT, LlmError } from '../../../../modules/llm/ports/llm.port';
import { EMBEDDING_THRESHOLDS } from '../../../../modules/embeddings/embedding-thresholds';
import { createFakeLlmPort } from '../../../mocks';

/** ALY-38.5 AC-07: the deterministic fallback floor/ceiling are read per embedding version. */
describe('ConflictResolverService fallback thresholds per version', () => {
  const build = async () => {
    const llm = createFakeLlmPort();
    llm.generateJson.mockRejectedValue(new LlmError('ConfigError', { reason: 'missing_api_key' }));
    const m = await Test.createTestingModule({
      providers: [ConflictResolverService, { provide: LLM_PORT, useValue: llm }],
    }).compile();
    return m.get(ConflictResolverService);
  };
  const input = (similarity: number, content = 'unrelated text') => ({
    newTitle: 'n',
    newContent: 'brand new words here',
    newTags: [],
    similar: [{ id: 'a', title: 'A', content, similarity }],
  });

  beforeEach(() => {
    jest.replaceProperty(EMBEDDING_THRESHOLDS, 'v2', {
      ...EMBEDDING_THRESHOLDS.v2,
      'conflictResolver.noopFloor': 0.5,
      'conflictResolver.noopCeiling': 0.8,
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('v1 (default and explicit): ceiling 0.97 and floor 0.9', async () => {
    const s = await build();
    expect((await s.resolve(input(0.85))).action).toBe('ADD');
    expect((await s.resolve(input(0.85), { embeddingVersion: 'v1' })).action).toBe('ADD');
    expect((await s.resolve(input(0.97))).action).toBe('NOOP');
    expect((await s.resolve(input(0.6, 'has brand new words here inside'))).action).toBe('ADD');
  });

  it('v2: the v2 ceiling and floor apply, never the v1 ones', async () => {
    const s = await build();
    expect((await s.resolve(input(0.85), { embeddingVersion: 'v2' })).action).toBe('NOOP');
    expect((await s.resolve(input(0.6, 'has brand new words here inside'), { embeddingVersion: 'v2' })).action).toBe('NOOP');
    expect((await s.resolve(input(0.4), { embeddingVersion: 'v2' })).action).toBe('ADD');
  });
});
