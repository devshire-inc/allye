/**
 * ALY-51.1 (AC-01, BR-01, D-01, D-04, D-05): a SUPERSEDE of a much longer
 * memory by a short one is never applied, on the merged path (decide) and on
 * the legacy path (resolve). Deterministic code around the resolver output.
 */
import {
  SUPERSEDE_MIN_LENGTH_RATIO,
  isSupersedeShrink,
} from '../../../../modules/memories/domain/supersede-guard';
import { evaluateMergedDecision } from '../../../../modules/memories/domain/merged-decision.schema';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { createFakeLlmPort } from '../../../mocks';

const NEW_243 = 'n'.repeat(243);
const SNIPPET = 's'.repeat(500);

const cand = (id: string, realLength: number, over: Record<string, unknown> = {}) => ({
  id,
  title: `T ${id}`,
  // the SQL hands a LEFT(content, 500) snippet plus the real length
  content: SNIPPET.slice(0, Math.min(500, realLength)),
  content_length: realLength,
  similarity: 0.9,
  scope: 'personal',
  owned: true,
  ...over,
});

const INCIDENT = [845, 3797, 7914];

const mergedAnswer = (action: string, targetIndex: number | null, n: number) => ({
  action,
  targetIndex,
  confidence: 0.95,
  relations: Array.from({ length: n }, (_, i) => i + 1)
    .filter((i) => i !== targetIndex)
    .map((index) => ({ index, relationType: 'none' })),
});

const input = (newContent: string, similar: ReturnType<typeof cand>[]) => ({
  newTitle: 'New',
  newContent,
  newTags: [],
  similar,
});

describe('isSupersedeShrink', () => {
  it('exposes the 0.5 ratio', () => {
    expect(SUPERSEDE_MIN_LENGTH_RATIO).toBe(0.5);
  });

  it('exactly 0.5 is allowed, just under is blocked (real length, not snippet)', () => {
    const old = cand('a', 1000);
    expect(isSupersedeShrink('x'.repeat(500), old)).toBe(false);
    expect(isSupersedeShrink('x'.repeat(499), old)).toBe(true);
  });

  it('judges the trimmed new content', () => {
    const old = cand('a', 1000);
    expect(isSupersedeShrink(`  ${'x'.repeat(499)}   `, old)).toBe(true);
    expect(isSupersedeShrink(`  ${'x'.repeat(500)}   `, old)).toBe(false);
  });

  it('falls back to the held content length when content_length is absent', () => {
    expect(isSupersedeShrink('x'.repeat(5), { id: 'a', title: 't', content: 'y'.repeat(20), similarity: 1 })).toBe(true);
  });
});

describe('merged path: evaluateMergedDecision', () => {
  it.each(INCIDENT)('243 chars vs %i chars: SUPERSEDE degrades with the guard reason', (len) => {
    const out = evaluateMergedDecision(mergedAnswer('SUPERSEDE', 1, 1), [cand('c1', len)], NEW_243);
    expect(out).toEqual({ ok: false, reason: 'merged_supersede_shrink_guard' });
  });

  it.each(['personal', 'team'])('guards %s scope', (scope) => {
    const out = evaluateMergedDecision(mergedAnswer('SUPERSEDE', 1, 1), [cand('c1', 1000, { scope })], 'x'.repeat(499));
    expect(out).toEqual({ ok: false, reason: 'merged_supersede_shrink_guard' });
  });

  it('exactly 0.5 still supersedes; similar length still supersedes', () => {
    const half = evaluateMergedDecision(mergedAnswer('SUPERSEDE', 1, 1), [cand('c1', 1000)], 'x'.repeat(500));
    expect(half).toMatchObject({ ok: true, decision: { action: 'SUPERSEDE', targetId: 'c1' } });
    const similar = evaluateMergedDecision(mergedAnswer('SUPERSEDE', 1, 1), [cand('c1', 260)], NEW_243);
    expect(similar).toMatchObject({ ok: true, decision: { action: 'SUPERSEDE' } });
  });

  it('leaves UPDATE and NOOP untouched', () => {
    const c = [cand('c1', 7914)];
    expect(evaluateMergedDecision(mergedAnswer('UPDATE', 1, 1), c, NEW_243)).toMatchObject({ ok: true });
    expect(evaluateMergedDecision(mergedAnswer('NOOP', 1, 1), c, NEW_243)).toMatchObject({ ok: true });
  });

  it('target_not_owned keeps precedence over the guard', () => {
    const out = evaluateMergedDecision(mergedAnswer('SUPERSEDE', 1, 1), [cand('c1', 7914, { owned: false })], NEW_243);
    expect(out).toEqual({ ok: false, reason: 'target_not_owned' });
  });
});

describe('ConflictResolverService.decide() (merged)', () => {
  it.each(INCIDENT)('243 chars vs %i chars resolves ADD with no relations', async (len) => {
    const port = createFakeLlmPort({ data: mergedAnswer('SUPERSEDE', 1, 1) });
    const res = await new ConflictResolverService(port).decide(input(NEW_243, [cand('c1', len)]));
    expect(res).toMatchObject({
      action: 'ADD',
      targetId: null,
      relations: [],
      degradeReason: 'merged_supersede_shrink_guard',
    });
  });

  it('the incident shape with all three candidates', async () => {
    const port = createFakeLlmPort({ data: mergedAnswer('SUPERSEDE', 3, 3) });
    const sim = INCIDENT.map((l, i) => cand(`c${i + 1}`, l));
    const res = await new ConflictResolverService(port).decide(input(NEW_243, sim));
    expect(res).toMatchObject({ action: 'ADD', degradeReason: 'merged_supersede_shrink_guard' });
  });

  it('a similar-length SUPERSEDE still works', async () => {
    const port = createFakeLlmPort({ data: mergedAnswer('SUPERSEDE', 1, 1) });
    const res = await new ConflictResolverService(port).decide(input(NEW_243, [cand('c1', 300)]));
    expect(res).toMatchObject({ action: 'SUPERSEDE', targetId: 'c1' });
    expect(res.degradeReason).toBeUndefined();
  });
});

describe('ConflictResolverService.resolve() (legacy)', () => {
  const legacy = (action: string, target: string) =>
    createFakeLlmPort({ data: { action, targetMemoryId: target, confidence: 0.95, reason: 'r' } });

  it.each(INCIDENT)('243 chars vs %i chars resolves ADD', async (len) => {
    const res = await new ConflictResolverService(legacy('SUPERSEDE', 'm1')).resolve(
      input(NEW_243, [cand('m1', len)]),
    );
    expect(res).toMatchObject({ action: 'ADD', degradeReason: 'supersede_shrink_guard' });
    expect(res.targetMemoryId).toBeUndefined();
  });

  it.each(['personal', 'team'])('guards %s scope; boundary 0.5 allowed', async (scope) => {
    const blocked = await new ConflictResolverService(legacy('SUPERSEDE', 'm1')).resolve(
      input('x'.repeat(499), [cand('m1', 1000, { scope })]),
    );
    expect(blocked.action).toBe('ADD');
    const allowed = await new ConflictResolverService(legacy('SUPERSEDE', 'm1')).resolve(
      input('x'.repeat(500), [cand('m1', 1000, { scope })]),
    );
    expect(allowed).toMatchObject({ action: 'SUPERSEDE', targetMemoryId: 'm1' });
  });

  it('UPDATE and NOOP are untouched', async () => {
    const u = await new ConflictResolverService(legacy('UPDATE', 'm1')).resolve(input(NEW_243, [cand('m1', 7914)]));
    expect(u.action).toBe('UPDATE');
    const n = await new ConflictResolverService(legacy('NOOP', 'm1')).resolve(input(NEW_243, [cand('m1', 7914)]));
    expect(n.action).toBe('NOOP');
  });
});

describe('isSupersedeShrink edge cases (ALY-51 correction)', () => {
  it('counts code points, not UTF-16 units', () => {
    // 250 astral chars are 500 UTF-16 units but 250 code points against 1000.
    const astral = '\u{1F600}'.repeat(250);
    expect(astral.length).toBe(500);
    expect(isSupersedeShrink(astral, cand('a', 1000))).toBe(true);
    expect(isSupersedeShrink('\u{1F600}'.repeat(500), cand('a', 1000))).toBe(false);
  });

  it('fails closed when content_length is absent and the content is snippet-sized', () => {
    const snippetOnly = { id: 'a', title: 't', content: 'y'.repeat(500), similarity: 1 };
    expect(isSupersedeShrink('x'.repeat(5000), snippetOnly)).toBe(true);
  });

  it('keeps the held-content fallback when it is shorter than the snippet cap', () => {
    const whole = { id: 'a', title: 't', content: 'y'.repeat(499), similarity: 1 };
    expect(isSupersedeShrink('x'.repeat(250), whole)).toBe(false);
    expect(isSupersedeShrink('x'.repeat(249), whole)).toBe(true);
  });

  it('guards empty and whitespace-only new content', () => {
    expect(isSupersedeShrink('', cand('a', 100))).toBe(true);
    expect(isSupersedeShrink(' \n\t ', cand('a', 100))).toBe(true);
  });
});
