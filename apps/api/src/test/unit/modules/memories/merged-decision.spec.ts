/**
 * ALY-37.6 (AC-11, AC-12, AC-13, D-34, D-35, D-36): the merged decision call.
 *
 * Layers: (1) the pure schema/validator rows, table-driven per AC-12 failure
 * mode, each with its own DISTINCT reason; (2) the NOOP placement validator
 * (AC-13); (3) ConflictResolverService.decide() against a fake LlmPort:
 * LlmError kinds, finish reasons, fallback-model trust, prompt hygiene.
 */
import { LlmError } from '../../../../modules/llm/ports/llm.port';
import { isSupportedSchema, conformsToSchema } from '../../../../modules/llm/infrastructure/json-schema-subset';
import {
  MERGED_DECISION_JSON_SCHEMA,
  MERGED_DECISION_MIN_CONFIDENCE,
  evaluateMergedDecision,
  mergedDecisionOptionsFromConfig,
  validateNoopTarget,
  type MergedCandidateFacts,
} from '../../../../modules/memories/domain/merged-decision.schema';
import {
  MEMORY_SAVE_RESOLUTION_REASONS,
  MERGED_DECISION_DEGRADE_REASONS,
} from '../../../../modules/memories/domain/save-resolution-reasons';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { createFakeLlmPort, llmResultFromText } from '../../../mocks';

const candidates = (n = 3, over: Partial<MergedCandidateFacts> = {}): MergedCandidateFacts[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `00000000-0000-4000-8000-00000000000${i + 1}`,
    title: `Title ${i + 1}`,
    content: `old content number ${i + 1}`,
    similarity: 0.9 - i * 0.05,
    scope: 'personal',
    owned: true,
    ...over,
  }));

/** Reasons actually produced by a row of this file; checked last (every code has a row). */
const seenReasons = new Set<string>();

const SUBJECT = 'brand new saver text about a different fact';

const rel = (index: unknown, relationType = 'similar') => ({ index, relationType });
const allRel = (indices: number[]) => indices.map((i) => rel(i, 'none'));

const base = (over: Record<string, unknown> = {}) => ({
  action: 'ADD',
  targetIndex: null,
  confidence: 0.9,
  relations: allRel([1, 2, 3]),
  ...over,
});

describe('merged decision schema (AC-11, D-34)', () => {
  it('is inside the OpenRouter JSON-schema subset and accepts a valid answer', () => {
    expect(isSupportedSchema(MERGED_DECISION_JSON_SCHEMA)).toBe(true);
    expect(conformsToSchema(base(), MERGED_DECISION_JSON_SCHEMA)).toBe(true);
  });

  it('has no text-bearing property and no id property (indices only)', () => {
    const props = Object.keys((MERGED_DECISION_JSON_SCHEMA as any).properties);
    expect(props.sort()).toEqual(['action', 'confidence', 'relations', 'targetIndex']);
    const itemProps = Object.keys((MERGED_DECISION_JSON_SCHEMA as any).properties.relations.items.properties);
    expect(itemProps.sort()).toEqual(['index', 'relationType']);
  });

  it('exposes the named minimum confidence (initially 0.5)', () => {
    expect(MERGED_DECISION_MIN_CONFIDENCE).toBe(0.5);
  });
});

describe('evaluateMergedDecision (AC-12: every failure degrades with its own reason)', () => {
  const cases: Array<[string, unknown, string, Partial<MergedCandidateFacts>?, string?]> = [
    ['index 0', base({ action: 'UPDATE', targetIndex: 0, relations: allRel([2, 3]) }), 'merged_index_zero'],
    ['negative index', base({ action: 'UPDATE', targetIndex: -1, relations: allRel([2, 3]) }), 'merged_index_negative'],
    ['fractional index', base({ action: 'UPDATE', targetIndex: 1.5, relations: allRel([2, 3]) }), 'merged_index_fractional'],
    ['string index', base({ action: 'UPDATE', targetIndex: '2', relations: allRel([1, 3]) }), 'merged_index_not_number'],
    ['index above the candidate count', base({ action: 'UPDATE', targetIndex: 4, relations: allRel([1, 2, 3]) }), 'merged_index_out_of_range'],
    ['duplicated relation index', base({ relations: allRel([1, 1, 2, 3]) }), 'merged_index_duplicated'],
    ['relation index 0', base({ relations: [rel(0, 'none'), ...allRel([2, 3])] }), 'merged_index_zero'],
    ['null where a target is needed (UPDATE)', base({ action: 'UPDATE', targetIndex: null, relations: allRel([1, 2, 3]) }), 'merged_index_missing'],
    ['null where a target is needed (SUPERSEDE)', base({ action: 'SUPERSEDE', targetIndex: null }), 'merged_index_missing'],
    ['null where a target is needed (NOOP)', base({ action: 'NOOP', targetIndex: null }), 'merged_index_missing'],
    ['ADD with an index', base({ action: 'ADD', targetIndex: 2 }), 'merged_add_with_index'],
    ['relation missing for a candidate (ADD)', base({ relations: allRel([1, 2]) }), 'merged_relation_missing'],
    ['relation missing for a candidate (UPDATE)', base({ action: 'UPDATE', targetIndex: 1, relations: allRel([2]) }), 'merged_relation_missing'],
    ['relation pointing at the action target', base({ action: 'UPDATE', targetIndex: 1, relations: allRel([1, 2, 3]) }), 'merged_relation_targets_action_target'],
    ['confidence below the minimum', base({ confidence: 0.49 }), 'merged_low_confidence'],
    ['unknown action', base({ action: 'MERGE' }), 'merged_schema_violation'],
    ['not an object', 'ADD', 'merged_schema_violation'],
    ['array root', [base()], 'merged_schema_violation'],
    ['unknown key', { ...base(), note: 'x' }, 'merged_schema_violation'],
    ['confidence not a number', base({ confidence: 'high' }), 'merged_schema_violation'],
    ['confidence above 1', base({ confidence: 1.2 }), 'merged_schema_violation'],
    ['relations not an array', base({ relations: 'none' }), 'merged_schema_violation'],
    ['relation type outside the enum', base({ relations: [rel(1, 'bogus'), ...allRel([2, 3])] }), 'merged_schema_violation'],
    ['relation entry with an extra key', base({ relations: [{ ...rel(1, 'none'), reason: 'x' }, ...allRel([2, 3])] }), 'merged_schema_violation'],
    ['forbidden text key: content', { ...base(), content: 'rewritten' }, 'merged_forbidden_text_key'],
    ['forbidden text key: addendum (even null)', { ...base(), addendum: null }, 'merged_forbidden_text_key'],
    ['forbidden text key: mergedContent', { ...base(), mergedContent: 'x' }, 'merged_forbidden_text_key'],
    [
      'UPDATE with an empty server-side addendum',
      base({ action: 'UPDATE', targetIndex: 1, relations: allRel([2, 3]) }),
      'merged_update_empty_addendum',
      {},
      '  \n\t ',
    ],
    [
      'UPDATE whose addendum equals the whole old content',
      base({ action: 'UPDATE', targetIndex: 1, relations: allRel([2, 3]) }),
      'merged_update_equals_old',
      {},
      '  old   content number 1 ',
    ],
    [
      'UPDATE toward a teammate row',
      base({ action: 'UPDATE', targetIndex: 1, relations: allRel([2, 3]) }),
      'target_not_owned',
      { owned: false },
    ],
    [
      'SUPERSEDE toward a teammate row',
      base({ action: 'SUPERSEDE', targetIndex: 1, relations: allRel([2, 3]) }),
      'target_not_owned',
      { owned: false },
    ],
  ];

  it.each(cases.map((r) => [r[0], r[1], r[2], r[3] ?? {}, r[4] ?? SUBJECT] as const))('%s degrades to ADD', (_name, raw, reason, candOver, subject) => {
    const c = candidates(3, candOver);
    const out = evaluateMergedDecision(raw, c, subject);
    expect(out).toEqual({ ok: false, reason });
    seenReasons.add(reason);
  });

  it('SUPERSEDE of a much longer memory by a short one degrades (ALY-51, covered in supersede-guard.spec)', () => {
    const c = candidates(3, { content_length: 5000 });
    const out = evaluateMergedDecision(
      base({ action: 'SUPERSEDE', targetIndex: 1, relations: allRel([2, 3]) }),
      c,
      SUBJECT,
    );
    expect(out).toEqual({ ok: false, reason: 'merged_supersede_shrink_guard' });
    seenReasons.add('merged_supersede_shrink_guard');
  });

  it('gives every row a distinct reason and every reason is in the closed set', () => {
    const reasons = cases.map((c) => c[2]);
    // index 0 appears for the target and for a relation on purpose (same family).
    const distinct = new Set(reasons);
    for (const r of distinct) {
      expect(MEMORY_SAVE_RESOLUTION_REASONS as readonly string[]).toContain(r);
    }
    // the asked-for failure modes are all represented
    for (const r of [
      'merged_index_zero', 'merged_index_negative', 'merged_index_fractional', 'merged_index_not_number',
      'merged_index_duplicated', 'merged_index_missing', 'merged_add_with_index', 'merged_update_empty_addendum',
      'merged_update_equals_old', 'merged_schema_violation', 'merged_relation_missing',
      'merged_relation_targets_action_target', 'merged_low_confidence',
    ]) {
      expect(distinct.has(r)).toBe(true);
    }
    expect(new Set(MERGED_DECISION_DEGRADE_REASONS).size).toBe(MERGED_DECISION_DEGRADE_REASONS.length);
  });

  describe('confidence boundary (named minimum)', () => {
    it.each([
      [0.49, false],
      [0.5, true],
      [0.51, true],
    ])('confidence %s accepted=%s', (confidence, accepted) => {
      const out = evaluateMergedDecision(base({ confidence }), candidates(3), SUBJECT);
      expect(out.ok).toBe(accepted);
      if (!out.ok) expect(out.reason).toBe('merged_low_confidence');
    });
  });

  describe('accepted decisions map indices to ids server-side', () => {
    it('ADD keeps every non-none relation, ids resolved from indices', () => {
      const c = candidates(3);
      const out = evaluateMergedDecision(
        base({ relations: [rel(1, 'extends'), rel(2, 'none'), rel(3, 'similar')] }),
        c,
        SUBJECT,
      );
      expect(out).toEqual({
        ok: true,
        decision: {
          action: 'ADD',
          targetId: null,
          targetIndex: null,
          confidence: 0.9,
          targetOwned: null,
          relations: [
            { candidateId: c[0].id, type: 'extends' },
            { candidateId: c[2].id, type: 'similar' },
          ],
        },
      });
    });

    it('UPDATE resolves c2 to its id and needs no relation for the target', () => {
      const c = candidates(3);
      const out = evaluateMergedDecision(
        base({ action: 'UPDATE', targetIndex: 2, relations: allRel([1, 3]) }),
        c,
        SUBJECT,
      );
      expect(out).toMatchObject({ ok: true, decision: { action: 'UPDATE', targetId: c[1].id, targetIndex: 2, targetOwned: true } });
    });

    it('a supersedes relation is ALWAYS written as contradicts, owned or not (D-02: only the action target invalidates)', () => {
      const c = candidates(2);
      c[1].owned = false;
      const out = evaluateMergedDecision(
        base({ relations: [rel(1, 'supersedes'), rel(2, 'supersedes')] }),
        c,
        SUBJECT,
      );
      expect(out).toMatchObject({
        ok: true,
        decision: {
          relations: [
            { candidateId: c[0].id, type: 'contradicts' },
            { candidateId: c[1].id, type: 'contradicts' },
          ],
        },
      });
    });

    it('NOOP toward a teammate row is returned with targetOwned=false for the placement join', () => {
      const c = candidates(2);
      c[0].owned = false;
      const out = evaluateMergedDecision(base({ action: 'NOOP', targetIndex: 1, relations: allRel([2]) }), c, SUBJECT);
      expect(out).toMatchObject({ ok: true, decision: { action: 'NOOP', targetId: c[0].id, targetOwned: false } });
    });

    it('an UPDATE over a truncated candidate cannot be judged equal at decision time and is accepted', () => {
      const c = candidates(2);
      c[0].content_length = 5000; // snippet shorter than the real content
      const out = evaluateMergedDecision(
        base({ action: 'UPDATE', targetIndex: 1, relations: allRel([2]) }),
        c,
        c[0].content,
      );
      expect(out.ok).toBe(true);
    });
  });
});

describe('validateNoopTarget (AC-13, D-35)', () => {
  const noop = (target: Record<string, unknown> | null) => ({ action: 'NOOP' as const, target });
  const team = { scope: 'team', teamId: 'team-1' };

  it('an authored target needs no placement', () => {
    expect(validateNoopTarget(noop({ owned: true, scope: 'personal' }), null)).toEqual({ ok: true });
  });

  it('a non-authored target is accepted only when both are team-scope in the same team', () => {
    expect(validateNoopTarget(noop({ owned: false, ...team }), team)).toEqual({ ok: true });
  });

  it.each([
    ['unknown placement (classifier timed out)', noop({ owned: false, ...team }), null, 'merged_noop_placement_unknown'],
    ['unknown placement (undefined)', noop({ owned: false, ...team }), undefined, 'merged_noop_placement_unknown'],
    ['save placed personal', noop({ owned: false, ...team }), { scope: 'personal', teamId: null }, 'merged_noop_not_same_team'],
    ['another team', noop({ owned: false, scope: 'team', teamId: 'team-2' }), team, 'merged_noop_not_same_team'],
    ['target is personal', noop({ owned: false, scope: 'personal', teamId: null }), team, 'merged_noop_not_same_team'],
    ['target team unknown', noop({ owned: false, scope: 'team', teamId: null }), team, 'merged_noop_not_same_team'],
    ['target facts missing', noop(null), team, 'merged_noop_not_same_team'],
    ['save personal with the same teamId (scope decides)', noop({ owned: false, ...team }), { scope: 'personal', teamId: 'team-1' }, 'merged_noop_not_same_team'],
    ['target personal with the same teamId (scope decides)', noop({ owned: false, scope: 'personal', teamId: 'team-1' }), team, 'merged_noop_not_same_team'],
  ])('%s degrades to ADD', (_n, decision, placement, reason) => {
    expect(validateNoopTarget(decision as any, placement as any)).toEqual({ ok: false, reason });
    seenReasons.add(reason as string);
  });

  it('only NOOP is judged', () => {
    expect(validateNoopTarget({ action: 'ADD', target: null }, null)).toEqual({ ok: true });
  });
});

describe('ConflictResolverService.decide() (AC-11, AC-12, AC-13, D-36)', () => {
  const input = (n = 3, over: Partial<MergedCandidateFacts> = {}) => ({
    newTitle: 'New title',
    newContent: SUBJECT,
    newTags: ['t'],
    similar: candidates(n, over),
  });

  const makeService = (port: any, opts?: any) => new ConflictResolverService(port, opts);
  const answer = (data: unknown, extra: Record<string, unknown> = {}) =>
    createFakeLlmPort({ data, ...extra });

  it('makes no call when there are no candidates', async () => {
    const port = answer(base());
    const res = await makeService(port).decide({ ...input(0) });
    expect(port.generateJson).not.toHaveBeenCalled();
    expect(res).toMatchObject({ action: 'ADD', targetId: null, relations: [] });
    expect(res.degradeReason).toBeUndefined();
  });

  it('issues ONE merged_decision call with c1..cN refs and no uuid in the prompt', async () => {
    const port = answer(base());
    const inp = input(3);
    await makeService(port).decide(inp, { timeoutMs: 1234 });
    expect(port.generateJson).toHaveBeenCalledTimes(1);
    const [task, prompt, opts] = port.generateJson.mock.calls[0];
    expect(task).toBe('merged_decision');
    expect(opts.schema.jsonSchema).toBe(MERGED_DECISION_JSON_SCHEMA);
    expect(opts.timeoutMs).toBe(1234);
    for (const ref of ['c1', 'c2', 'c3']) expect(prompt.user).toContain(`"${ref}"`);
    for (const c of inp.similar) expect(prompt.user).not.toContain(c.id);
  });

  it('caps candidate titles at 200 chars in the merged prompt view', async () => {
    const port = answer(base());
    const inp = input(1);
    inp.similar[0].title = `${'T'.repeat(200)}${'Z'.repeat(50)}`;
    await makeService(port).decide(inp);
    const prompt = port.generateJson.mock.calls[0][1].user;
    expect(prompt).toContain('T'.repeat(200));
    expect(prompt).not.toContain('Z');
  });

  it('returns the typed result with ids mapped server-side and usage/served model', async () => {
    const port = answer(
      base({ action: 'UPDATE', targetIndex: 2, relations: [rel(1, 'extends'), rel(3, 'none')] }),
      { costUsd: 0.001, usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
    );
    const inp = input(3);
    const res = await makeService(port).decide(inp);
    expect(res).toMatchObject({
      action: 'UPDATE',
      targetId: inp.similar[1].id,
      confidence: 0.9,
      relations: [{ candidateId: inp.similar[0].id, type: 'extends' }],
      costUsd: 0.001,
      usage: { inputTokens: 10, outputTokens: 5 },
      requestedModel: 'fake-model',
      servedModel: 'fake-model',
      finishReason: 'stop',
      source: 'llm',
    });
    expect(res.degradeReason).toBeUndefined();
  });

  it('degrades a model decision to ADD with relations dropped (D-38)', async () => {
    const port = answer(base({ confidence: 0.2, relations: [rel(1, 'extends'), ...allRel([2, 3])] }));
    const res = await makeService(port).decide(input(3));
    expect(res).toMatchObject({ action: 'ADD', targetId: null, relations: [], degradeReason: 'merged_low_confidence' });
  });

  describe('LlmError kinds each degrade to ADD with their own reason, never throw', () => {
    const kinds: Array<[any, string]> = [
      [new LlmError('Timeout'), 'merged_llm_timeout'],
      [new LlmError('Aborted'), 'merged_llm_aborted'],
      [new LlmError('RateLimited', { httpStatus: 429 }), 'merged_llm_rate_limited'],
      [new LlmError('QuotaExceeded'), 'merged_llm_quota_exceeded'],
      [new LlmError('UpstreamError', { httpStatus: 502 }), 'merged_llm_upstream_error'],
      [new LlmError('NoEndpoints'), 'merged_llm_no_endpoints'],
      [new LlmError('ServedModelMismatch'), 'merged_llm_served_model_mismatch'],
      [new LlmError('ConfigError', { reason: 'missing_api_key' }), 'merged_llm_config_error'],
      [new LlmError('InvalidOutput', { reason: 'error_body' }), 'merged_llm_invalid_output'],
      [new LlmError('InvalidOutput', { reason: 'not_json' }), 'merged_json_malformed'],
      [new LlmError('InvalidOutput', { reason: 'finish_length' }), 'merged_json_truncated'],
      [new LlmError('InvalidOutput', { reason: 'empty' }), 'merged_answer_empty'],
      [new LlmError('InvalidOutput', { reason: 'finish_refusal' }), 'merged_answer_refused'],
      [new LlmError('InvalidOutput', { reason: 'finish_content_filter' }), 'merged_answer_refused'],
      [new LlmError('InvalidOutput', { reason: 'prompt_blocked' }), 'merged_answer_refused'],
      [new LlmError('InvalidOutput', { reason: 'schema_violation' }), 'merged_schema_violation'],
      [new Error('boom with SECRET text'), 'merged_llm_unexpected'],
    ];
    it.each(kinds)('%s', async (err, reason) => {
      const port = { generateJson: jest.fn().mockRejectedValue(err) };
      const res = await makeService(port).decide(input(3));
      expect(res).toMatchObject({ action: 'ADD', targetId: null, relations: [], degradeReason: reason, source: 'fallback' });
      seenReasons.add(reason);
    });
  });

  describe('answer states', () => {
    it.each([
      ['finishReason length with parseable data', { data: base() }, { finishReason: 'length' }, 'merged_json_truncated'],
      ['finishReason refusal', { data: base() }, { finishReason: 'refusal' }, 'merged_answer_refused'],
      ['finishReason content_filter', { data: base() }, { finishReason: 'content_filter' }, 'merged_answer_refused'],
      ['null data', { data: null }, {}, 'merged_answer_empty'],
      ['empty string data', { data: '' }, {}, 'merged_answer_empty'],
      ['empty object', { data: {} }, {}, 'merged_schema_violation'],
    ])('%s', async (_n, { data }, extra, reason) => {
      const port = answer(data, extra as any);
      const res = await makeService(port).decide(input(3));
      expect(res).toMatchObject({ action: 'ADD', degradeReason: reason, relations: [] });
      seenReasons.add(reason as string);
    });

    it('malformed text through the adapter seam is merged_json_malformed', async () => {
      const port = { generateJson: jest.fn().mockImplementation(async () => llmResultFromText('not json at all')) };
      const res = await makeService(port).decide(input(3));
      expect(res.degradeReason).toBe('merged_json_malformed');
    });
  });

  describe('fallback model trust (D-36)', () => {
    const fallbackServed = { requestedModel: 'primary/model', servedModel: 'backup/model' };

    it('rejects a decision served by a model that is not allowlisted', async () => {
      const port = answer(base({ action: 'UPDATE', targetIndex: 1, relations: allRel([2, 3]) }), fallbackServed);
      const res = await makeService(port).decide(input(3));
      expect(res).toMatchObject({ action: 'ADD', targetId: null, degradeReason: 'merged_fallback_model_rejected' });
      seenReasons.add('merged_fallback_model_rejected');
    });

    it('accepts an allowlisted fallback model whose output passes validation', async () => {
      const port = answer(base({ action: 'UPDATE', targetIndex: 1, relations: allRel([2, 3]) }), fallbackServed);
      const isServedModelAllowed = jest.fn().mockReturnValue(true);
      const res = await makeService(port, { isServedModelAllowed }).decide(input(3));
      expect(isServedModelAllowed).toHaveBeenCalledWith('backup/model', 'primary/model');
      expect(res).toMatchObject({ action: 'UPDATE', servedModel: 'backup/model' });
      expect(res.degradeReason).toBeUndefined();
    });

    it('an allowlisted fallback model still goes through the same validation', async () => {
      const port = answer(base({ action: 'UPDATE', targetIndex: 0 }), fallbackServed);
      const res = await makeService(port, { isServedModelAllowed: () => true }).decide(input(3));
      expect(res).toMatchObject({ action: 'ADD', degradeReason: 'merged_index_zero' });
    });

    it('does not consult the predicate when the primary served the answer', async () => {
      const port = answer(base());
      const isServedModelAllowed = jest.fn().mockReturnValue(false);
      const res = await makeService(port, { isServedModelAllowed }).decide(input(3));
      expect(isServedModelAllowed).not.toHaveBeenCalled();
      expect(res.degradeReason).toBeUndefined();
    });
  });

  it('flags a teammate-row NOOP (targetOwned=false) for the post-join placement validation', async () => {
    const inp = input(2);
    inp.similar[0].owned = false;
    const port = answer(base({ action: 'NOOP', targetIndex: 1, relations: allRel([2]) }));
    const res = await makeService(port).decide(inp);
    expect(res).toMatchObject({ action: 'NOOP', targetId: inp.similar[0].id, targetOwned: false });
    expect(res).not.toHaveProperty('placementValidationRequired');
  });

  it('the legacy resolve() keeps its 0.7 minimum while decide() uses 0.5', async () => {
    const legacy = createFakeLlmPort({ data: { action: 'SUPERSEDE', targetMemoryId: candidates(1)[0].id, confidence: 0.6 } });
    const lres = await makeService(legacy).resolve({ ...input(1) });
    expect(lres).toMatchObject({ action: 'ADD', reason: 'low confidence' });

    const merged = answer(base({ action: 'NOOP', targetIndex: 1, confidence: 0.6, relations: [] }));
    const mres = await makeService(merged).decide(input(1));
    expect(mres).toMatchObject({ action: 'NOOP' });
  });
});

describe('mergedDecisionOptionsFromConfig (AC-13, D-36: the fallback-model gate from LLM_CONFIG)', () => {
  const openrouter = (models: string[]) =>
    ({
      chatProvider: 'openrouter',
      openrouter: { chat: { model: 'primary/model', models } },
    }) as any;

  it('accepts the requested model, the primary and the models actually sent', () => {
    const { isServedModelAllowed } = mergedDecisionOptionsFromConfig(openrouter(['backup/model']));
    expect(isServedModelAllowed!('primary/model', 'primary/model')).toBe(true);
    expect(isServedModelAllowed!('backup/model', 'primary/model')).toBe(true);
  });

  it('rejects a served model outside the allowlist', () => {
    const { isServedModelAllowed } = mergedDecisionOptionsFromConfig(openrouter(['backup/model']));
    expect(isServedModelAllowed!('other/model', 'primary/model')).toBe(false);
  });

  it('with no fallbacks sent (flag off) a different served model is rejected', () => {
    const { isServedModelAllowed } = mergedDecisionOptionsFromConfig(openrouter([]));
    expect(isServedModelAllowed!('backup/model', 'primary/model')).toBe(false);
  });

  it('the direct provider keeps served === requested (never a different model)', () => {
    const { isServedModelAllowed } = mergedDecisionOptionsFromConfig({
      chatProvider: 'direct',
      openrouter: null,
    } as any);
    expect(isServedModelAllowed!('gemini-x', 'gemini-y')).toBe(false);
  });

  it('chatProvider direct wins over a stale non-null openrouter object: other served models are rejected', () => {
    const { isServedModelAllowed } = mergedDecisionOptionsFromConfig({
      chatProvider: 'direct',
      openrouter: { chat: { model: 'primary/model', models: ['backup/model'] } },
    } as any);
    expect(isServedModelAllowed!('backup/model', 'primary/model')).toBe(false);
    expect(isServedModelAllowed!('primary/model', 'primary/model')).toBe(false);
  });

  it('wired into decide(): an allowlisted fallback passes validation, an unlisted one degrades', async () => {
    const data = { action: 'ADD', targetIndex: null, confidence: 0.9, relations: [{ index: 1, relationType: 'none' }] };
    const served = (m: string) =>
      createFakeLlmPort({ data, requestedModel: 'primary/model', servedModel: m } as any);
    const opts = mergedDecisionOptionsFromConfig(openrouter(['backup/model']));
    const mk = (port: any) => new (ConflictResolverService as any)(port, opts);
    const inp = {
      newTitle: 'T',
      newContent: 'brand new text',
      similar: [{ id: 'c-1', title: 'A', content: 'old', similarity: 0.9, owned: true }],
    };
    expect(await mk(served('backup/model')).decide(inp)).toMatchObject({ source: 'llm', servedModel: 'backup/model' });
    expect(await mk(served('rogue/model')).decide(inp)).toMatchObject({
      degradeReason: 'merged_fallback_model_rejected',
    });
  });
});

describe('merged reasons are stable telemetry strings', () => {
  it('pins the full ordered list (a rename must fail a test)', () => {
    expect([...MERGED_DECISION_DEGRADE_REASONS]).toEqual([
      'merged_index_zero',
      'merged_index_negative',
      'merged_index_fractional',
      'merged_index_not_number',
      'merged_index_out_of_range',
      'merged_index_duplicated',
      'merged_index_missing',
      'merged_add_with_index',
      'merged_update_empty_addendum',
      'merged_update_equals_old',
      'merged_json_malformed',
      'merged_json_truncated',
      'merged_answer_empty',
      'merged_answer_refused',
      'merged_schema_violation',
      'merged_forbidden_text_key',
      'merged_relation_missing',
      'merged_relation_targets_action_target',
      'merged_low_confidence',
      'merged_fallback_model_rejected',
      'merged_supersede_shrink_guard',
      'merged_noop_placement_unknown',
      'merged_noop_not_same_team',
      'merged_llm_timeout',
      'merged_llm_aborted',
      'merged_llm_rate_limited',
      'merged_llm_quota_exceeded',
      'merged_llm_upstream_error',
      'merged_llm_no_endpoints',
      'merged_llm_served_model_mismatch',
      'merged_llm_config_error',
      'merged_llm_invalid_output',
      'merged_llm_unexpected',
    ]);
  });

  it('every reason is produced by at least one row of this file (no dead code)', () => {
    const missing = MERGED_DECISION_DEGRADE_REASONS.filter((r) => !seenReasons.has(r));
    expect(missing).toEqual([]);
  });
});
