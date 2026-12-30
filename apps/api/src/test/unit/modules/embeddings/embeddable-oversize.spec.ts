import {
  BACKFILL_TABLES,
  EMBEDDABLE_ROWS,
  MAX_TEXT_CHARS,
  buildCountSql,
  buildSelectBatchSql,
  exceedsMaxTextChars,
} from '../../../../modules/embeddings/backfill.service';
import { coverageCountSql } from '../../../../modules/embeddings/embedding-coverage.service';
import {
  buildMemoryEmbeddingText,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository';
import { buildApiEndpointEmbeddingText } from '../../../../modules/api-catalog/infrastructure/api-catalog.repository';

/** `<= N` bound of the length rule inside a predicate (the only numeric comparison). */
function sqlBound(predicate: string): number {
  const m = /<=\s*(\d+)/.exec(predicate);
  if (!m) throw new Error('no length bound in predicate');
  return Number(m[1]);
}

describe('A1: the oversize rule is part of the shared embeddable predicate', () => {
  it.each(BACKFILL_TABLES)('%s predicate bounds the composed text length with char_length', (table) => {
    const p = EMBEDDABLE_ROWS[table];
    expect(p).toContain('char_length(');
    expect(sqlBound(p)).toBe(MAX_TEXT_CHARS);
  });

  it('memories: char_length(title) + 2 + char_length(content), the builder composition', () => {
    expect(EMBEDDABLE_ROWS.memories).toContain(
      "char_length(coalesce(t.title, '')) + 2 + char_length(t.content)",
    );
    expect(buildMemoryEmbeddingText('abc', 'defg').length).toBe(3 + 2 + 4);
  });

  it('api_endpoint_embeddings: mirrors the builder parts and separators', () => {
    const p = EMBEDDABLE_ROWS.api_endpoint_embeddings;
    expect(p).toContain('char_length(t.method) + 1 + char_length(t.path)');
    expect(p).toContain("coalesce(t.summary, '') <> ''");
    expect(p).toContain("coalesce(t.description, '') <> ''");
    expect(p).toContain("array_to_string(t.tags, ', ')");
    expect(p).toContain("coalesce(t.operation_id, '') <> ''");
    // The literal prefixes counted in SQL are the builder's: "Tags: " (6) and "Operation: " (11).
    const text = buildApiEndpointEmbeddingText({
      path: '/p',
      method: 'get',
      summary: 'ss',
      description: 'dd',
      operationId: 'oo',
      tags: ['a', 'b'],
      deprecated: false,
    });
    const expected = 'GET /p'.length + 1 + 2 + 1 + 2 + 1 + 6 + 'a, b'.length + 1 + 11 + 2;
    expect(text.length).toBe(expected);
    expect(p).toContain('1 + 6 + char_length(array_to_string');
    expect(p).toContain('1 + 11 + char_length(t.operation_id)');
  });

  it('JS rule and SQL bound agree at MAX_TEXT_CHARS and MAX_TEXT_CHARS + 1', () => {
    const bound = sqlBound(EMBEDDABLE_ROWS.memories);
    const title = 'T'.repeat(10);
    const atBound = buildMemoryEmbeddingText(title, 'c'.repeat(bound - 10 - 2));
    const over = buildMemoryEmbeddingText(title, 'c'.repeat(bound - 10 - 2 + 1));
    expect(atBound.length).toBe(MAX_TEXT_CHARS);
    expect(exceedsMaxTextChars(atBound)).toBe(false);
    expect(over.length).toBe(MAX_TEXT_CHARS + 1);
    expect(exceedsMaxTextChars(over)).toBe(true);
  });

  it('counts code points like char_length, not UTF-16 units', () => {
    // 16001 astral characters = 32002 UTF-16 units but 16001 code points: not oversize.
    const astral = '😀'.repeat(16_001);
    expect(astral.length).toBeGreaterThan(MAX_TEXT_CHARS);
    expect(exceedsMaxTextChars(astral)).toBe(false);
    expect(exceedsMaxTextChars('😀'.repeat(MAX_TEXT_CHARS + 1))).toBe(true);
  });

  it.each(BACKFILL_TABLES)('%s: selection, missing count and coverage total share the bound', (table) => {
    const bound = `<= ${MAX_TEXT_CHARS}`;
    expect(buildSelectBatchSql(table)).toContain(bound);
    expect(buildCountSql(table)).toContain(bound);
    expect(coverageCountSql(table, 'missing')).toContain(bound);
    expect(coverageCountSql(table, 'total')).toContain(bound);
  });
});
