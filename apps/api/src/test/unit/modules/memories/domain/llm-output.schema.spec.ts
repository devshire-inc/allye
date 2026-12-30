import {
  validateRelationOutput,
  validateResolverOutput,
} from '../../../../../modules/memories/domain/llm-output.schema';

const A = '3f000000-0000-4000-8000-00000000000a';
const B = '3f000000-0000-4000-8000-00000000000b';
const CANDIDATES = [A, B];

const resolver = (raw: unknown) => validateResolverOutput(raw, CANDIDATES);
const relations = (raw: unknown, exclude?: string) =>
  validateRelationOutput(raw, CANDIDATES, exclude);

describe('validateResolverOutput (AC-08)', () => {
  it('accepts a minimal valid decision', () => {
    expect(
      resolver({ action: 'UPDATE', targetMemoryId: A, confidence: 0.9, reason: 'same fact' }),
    ).toEqual({
      ok: true,
      value: { action: 'UPDATE', targetMemoryId: A, confidence: 0.9, reason: 'same fact' },
    });
  });

  it('accepts ADD with a null target', () => {
    expect(resolver({ action: 'ADD', targetMemoryId: null, confidence: 0.8 })).toEqual({
      ok: true,
      value: { action: 'ADD', confidence: 0.8 },
    });
  });

  it.each([
    ['non-object', 'ADD'],
    ['array', []],
    ['null', null],
    ['unknown action', { action: 'DELETE', confidence: 0.9 }],
    ['lowercase action', { action: 'add', confidence: 0.9 }],
    ['confidence above one', { action: 'ADD', confidence: 1.5 }],
    ['negative confidence', { action: 'ADD', confidence: -0.1 }],
    ['string confidence', { action: 'ADD', confidence: '0.9' }],
    ['NaN confidence', { action: 'ADD', confidence: Number.NaN }],
    ['missing confidence', { action: 'ADD' }],
    ['unknown key', { action: 'ADD', confidence: 0.9, extra: 1 }],
    ['oversize reason', { action: 'ADD', confidence: 0.9, reason: 'x'.repeat(501) }],
    ['non-string target', { action: 'UPDATE', targetMemoryId: 7, confidence: 0.9 }],
    ['oversize target', { action: 'UPDATE', targetMemoryId: 'x'.repeat(200), confidence: 0.9 }],
  ])('rejects %s as invalid_output', (_n, raw) => {
    expect(resolver(raw)).toEqual({ ok: false, reason: 'invalid_output' });
  });

  it.each(['mergedTitle', 'mergedContent', 'title', 'content', 'addendum'])(
    'rejects the model-authored text key %s even when null (D-11)',
    (key) => {
      expect(
        resolver({ action: 'ADD', confidence: 0.9, [key]: null }),
      ).toEqual({ ok: false, reason: 'invalid_output' });
    },
  );

  it('rejects a target outside the candidates as not_in_candidates', () => {
    expect(
      resolver({ action: 'SUPERSEDE', targetMemoryId: 'zzz', confidence: 0.9 }),
    ).toEqual({ ok: false, reason: 'not_in_candidates' });
  });

  it('rejects UPDATE/SUPERSEDE/NOOP without a target as not_in_candidates', () => {
    expect(resolver({ action: 'NOOP', confidence: 0.9 })).toEqual({
      ok: false,
      reason: 'not_in_candidates',
    });
  });

  it('never echoes the raw output in the result', () => {
    const r = resolver({ action: 'ADD', confidence: 9, reason: 'SECRET-RAW' });
    expect(JSON.stringify(r)).not.toContain('SECRET-RAW');
  });
});

describe('validateRelationOutput (AC-08)', () => {
  const item = (over: Record<string, unknown> = {}) => ({
    targetMemoryId: A,
    relationType: 'similar',
    confidence: 0.8,
    reason: 'r',
    ...over,
  });

  it('accepts a valid array', () => {
    const r = relations([item(), item({ targetMemoryId: B, relationType: 'contradicts' })]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.map((v) => v.targetMemoryId)).toEqual([A, B]);
  });

  it('accepts an empty array', () => {
    expect(relations([])).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['not an array', { a: 1 }],
    ['unknown relation type', [item({ relationType: 'destroys' })]],
    ['unknown key', [item({ extra: true })]],
    ['confidence above one', [item({ confidence: 2 })]],
    ['confidence not a number', [item({ confidence: 'high' })]],
    ['oversize reason', [item({ reason: 'x'.repeat(501) })]],
    ['duplicate pair', [item(), item()]],
    ['too many items', Array.from({ length: 21 }, () => item())],
    ['content key', [item({ content: 'x' })]],
    ['addendum key', [item({ addendum: 'x' })]],
    ['negative index', [item({ index: -1 })]],
    ['fractional index', [item({ index: 0.5 })]],
    ['duplicate index', [item({ index: 0 }), item({ targetMemoryId: B, index: 0 })]],
  ])('rejects %s as invalid_output', (_n, raw) => {
    expect(relations(raw)).toEqual({ ok: false, reason: 'invalid_output' });
  });

  it('rejects an id outside the candidates, and the new memory itself, as not_in_candidates', () => {
    expect(relations([item({ targetMemoryId: 'nope' })])).toEqual({
      ok: false,
      reason: 'not_in_candidates',
    });
    expect(relations([item({ targetMemoryId: A })], A)).toEqual({
      ok: false,
      reason: 'not_in_candidates',
    });
  });
});
