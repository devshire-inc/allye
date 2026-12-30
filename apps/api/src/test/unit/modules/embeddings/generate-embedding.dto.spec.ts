import { createValidationPipe } from '../../../../common/http/api-error.js';
import { BatchGenerateEmbeddingDto } from '../../../../modules/embeddings/dto/generate-embedding.dto.js';

describe('POST /embeddings/generate/batch body', () => {
  const parse = (body: unknown) => createValidationPipe().transform(body, { type: 'body', metatype: BatchGenerateEmbeddingDto });

  it('accepts 50 texts of 10,000 characters', async () => {
    await expect(parse({ texts: Array(50).fill('a'.repeat(10_000)) })).resolves.toMatchObject({ texts: expect.any(Array) });
  });

  it.each([
    ['51 texts', Array(51).fill('a')],
    ['a text of 10,001 characters', ['a'.repeat(10_001)]],
    ['an empty list', []],
    ['an empty text', ['a', '']],
    ['a single text instead of a list', 'a'],
  ])('refuses %s with 400', async (_name, texts) => {
    await expect(parse({ texts })).rejects.toMatchObject({ status: 400 });
  });
});
