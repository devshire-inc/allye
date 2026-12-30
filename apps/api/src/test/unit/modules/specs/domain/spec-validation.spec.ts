// Pass-through spy: a regression test counts the anchors handed to classifyRefs.
jest.mock('../../../../../modules/tasks/domain/task-refs.js', () => {
  const actual = jest.requireActual<typeof import('../../../../../modules/tasks/domain/task-refs.js')>(
    '../../../../../modules/tasks/domain/task-refs.js',
  );
  return { ...actual, classifyRefs: jest.fn(actual.classifyRefs) };
});

import {
  buildSpecValidationReport,
  SpecValidationError,
} from '../../../../../modules/specs/domain/spec-validation.js';
import { classifyRefs } from '../../../../../modules/tasks/domain/task-refs.js';
import { measureScaling, recordMetric, recordScaling, timeMs } from '../../../../test-metrics.js';
import { describeOpenItems, parseSpecAnchors } from '../../../../../modules/specs/domain/spec-anchor-parser.js';
import { assertSpecTransition } from '../../../../../modules/specs/domain/spec-state-machine.js';
import { ProjectsDomainError } from '../../../../../modules/projects/shared/projects-errors.js';

const VALID = ['# Spec', '', '- [BR-01] rule', '- [AC-01] WHEN x THE SYSTEM SHALL y', '- [Q-01] (resolved) Which? → this'].join('\n');
const DUPLICATED = ['- [AC-01] one', '- [AC-01] again', '- [BR-01] rule', '- [BR-01] again', '- [AC-01] third'].join('\n');
const OPEN_QUESTION = ['- [AC-01] criterion', '- [Q-02] Which SLA?'].join('\n');
const NEEDS_CLARIFICATION = ['- [AC-01] criterion', '', 'Timeout is [NEEDS CLARIFICATION].'].join('\n');
const MALFORMED = ['- [AC-01] criterion', '- [AC-1] near miss', '- [ac-02] lower'].join('\n');

describe('buildSpecValidationReport', () => {
  it('returns a valid, submit-ready report for a clean draft', () => {
    const report = buildSpecValidationReport({
      content: VALID,
      tasks: [{ temp_id: 't1', title: 'Do it', refs: ['AC-01', 'br-01'] }],
    });
    expect(report).toEqual({
      valid: true,
      submit_ready: true,
      errors: [],
      warnings: [],
      anchors: [
        { id: 'BR-01', kind: 'BR' },
        { id: 'AC-01', kind: 'AC' },
        { id: 'Q-01', kind: 'Q' },
      ],
      open_items: [],
      task_refs: [{ index: 0, temp_id: 't1', valid: ['AC-01', 'BR-01'], unknown: [] }],
    });
  });

  it('returns empty task_refs when no tasks are given', () => {
    expect(buildSpecValidationReport({ content: VALID }).task_refs).toEqual([]);
  });

  describe('AC-02 / BR-03 duplicate anchors', () => {
    it('reports one create-scope SPEC_DUPLICATE_ANCHOR with the parser duplicates and the create message', () => {
      const report = buildSpecValidationReport({ content: DUPLICATED });
      const dups = report.errors.filter((e) => e.code === 'SPEC_DUPLICATE_ANCHOR');
      expect(dups).toHaveLength(1);
      expect(dups[0]).toEqual({
        code: 'SPEC_DUPLICATE_ANCHOR',
        scope: 'create',
        message: 'duplicate anchors in spec content: AC-01, BR-01; each anchor must appear once',
        anchors: ['AC-01', 'BR-01'],
      });
      expect(dups[0].anchors).toEqual(parseSpecAnchors(DUPLICATED).duplicates);
      expect(report.valid).toBe(false);
      expect(report.submit_ready).toBe(false);
    });
  });

  describe('AC-03 / BR-04 task refs', () => {
    it('reports one TASK_INVALID_REFS with bulk-shaped items and one task_refs entry per task', () => {
      const report = buildSpecValidationReport({
        content: VALID,
        tasks: [
          { temp_id: 'a', title: 'ok', refs: ['AC-01'] },
          { temp_id: 'b', title: 'bad', refs: ['AC-01', 'AC-09'] },
          { title: 'no temp id', refs: ['ac-09', 'D-01', 'BR-01'] },
        ],
      });
      const errors = report.errors.filter((e) => e.code === 'TASK_INVALID_REFS');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toEqual({
        code: 'TASK_INVALID_REFS',
        scope: 'create',
        message: expect.stringContaining('unknown AC-09, D-01'),
        unknown: ['AC-09', 'D-01'],
        valid: ['AC-01', 'BR-01'],
        deprecated: [],
        items: [
          { index: 1, temp_id: 'b', unknown: ['AC-09'], deprecated: [] },
          { index: 2, unknown: ['AC-09', 'D-01'], deprecated: [] },
        ],
      });
      expect(errors[0].message).toMatch(/^invalid refs for spec draft: /);
      const items = errors[0].items as Array<Record<string, unknown>>;
      expect('temp_id' in items[1]).toBe(false);
      expect(report.task_refs).toEqual([
        { index: 0, temp_id: 'a', valid: ['AC-01'], unknown: [] },
        { index: 1, temp_id: 'b', valid: ['AC-01'], unknown: ['AC-09'] },
        { index: 2, valid: ['BR-01'], unknown: ['AC-09', 'D-01'] },
      ]);
      expect('temp_id' in report.task_refs[2]).toBe(false);
      expect(report.valid).toBe(false);
      expect(report.submit_ready).toBe(false);
    });

    it('pins the full TASK_INVALID_REFS message', () => {
      const report = buildSpecValidationReport({
        content: VALID,
        tasks: [{ title: 'x', refs: ['AC-09', 'D-01', 'AC-01'] }],
      });
      expect(report.errors[0].message).toBe(
        'invalid refs for spec draft: unknown AC-09, D-01 (use anchors defined in the draft)',
      );
    });

    it('lists at most 20 unknown refs in the message but keeps the arrays complete', () => {
      const refs = Array.from({ length: 25 }, (_, i) => `AC-${String(i + 10).padStart(2, '0')}`);
      const report = buildSpecValidationReport({ content: VALID, tasks: [{ temp_id: 't', title: 'x', refs }] });
      const error = report.errors[0];
      expect(error.message).toBe(
        `invalid refs for spec draft: unknown ${refs.slice(0, 20).join(', ')} and 5 more (use anchors defined in the draft)`,
      );
      expect(error.unknown).toEqual(refs);
      expect(error.items).toEqual([{ index: 0, temp_id: 't', unknown: refs, deprecated: [] }]);
      expect(report.task_refs[0].unknown).toEqual(refs);
    });

    it('treats a ref to an anchor defined twice as valid', () => {
      const report = buildSpecValidationReport({ content: DUPLICATED, tasks: [{ title: 'x', refs: ['AC-01'] }] });
      expect(report.errors.map((e) => e.code)).toEqual(['SPEC_DUPLICATE_ANCHOR']);
      expect(report.task_refs).toEqual([{ index: 0, valid: ['AC-01'], unknown: [] }]);
    });

    it('accepts a task with no refs', () => {
      const report = buildSpecValidationReport({ content: VALID, tasks: [{ temp_id: 'e', title: 'x', refs: [] }] });
      expect(report.errors).toEqual([]);
      expect(report.task_refs).toEqual([{ index: 0, temp_id: 'e', valid: [], unknown: [] }]);
    });

    it('stays linear in anchors + tasks x refs (operation count)', () => {
      const classify = jest.mocked(classifyRefs);
      const tasks = Array.from({ length: 500 }, (_, i) => ({
        temp_id: `t${i}`,
        title: `task ${i}`,
        refs: [`AC-${i + 10}`, 'BR-99'],
      }));
      const refCount = tasks.reduce((sum, task) => sum + task.refs.length, 0);
      /** Anchors handed to classifyRefs over the whole report: the per-task work. */
      const anchorsClassified = (anchorCount: number) => {
        const content = Array.from({ length: anchorCount }, (_, i) => `- [AC-${i + 10}] criterion ${i}`).join('\n');
        classify.mockClear();
        const { result: report, ms } = timeMs(() => buildSpecValidationReport({ content, tasks }));
        expect(report.anchors).toHaveLength(anchorCount);
        const work = classify.mock.calls.reduce((sum, [, anchors]) => sum + anchors.length, 0);
        recordMetric(`specs.validation.report.${anchorCount}-anchors`, ms, 'ms', {
          context: { anchors: anchorCount, tasks: tasks.length, anchorsClassified: work },
        });
        return { report, work };
      };

      const small = anchorsClassified(5_000);
      const { report, work } = anchorsClassified(50_000);
      // each task only sees the anchors it refs: the work is bounded by tasks x refs and does not
      // grow with the anchors (an earlier shape handed all 50,000 anchors to each of the 500 tasks)
      expect(classify).toHaveBeenCalledTimes(tasks.length);
      expect(work).toBeLessThanOrEqual(refCount);
      expect(work).toBe(small.work);
      expect(report.task_refs).toHaveLength(500);
      expect(report.task_refs[7]).toEqual({ index: 7, temp_id: 't7', valid: ['AC-17'], unknown: ['BR-99'] });
      const refsError = report.errors.find((e) => e.code === 'TASK_INVALID_REFS');
      expect(refsError?.unknown).toEqual(['BR-99']);
      expect(refsError?.valid).toHaveLength(500);
      expect(refsError?.items).toHaveLength(500);
    });

    it('stays linear in anchors through the public report (6,250 vs 50,000 anchors, same 500 tasks, ratio)', () => {
      const tasks = Array.from({ length: 500 }, (_, i) => ({ temp_id: `t${i}`, title: `task ${i}`, refs: [`AC-${i + 10}`, 'BR-99'] }));
      const contentOf = (anchorCount: number) =>
        Array.from({ length: anchorCount }, (_, i) => `- [AC-${i + 10}] criterion ${i}`).join('\n');
      const small = contentOf(6_250);
      const large = contentOf(50_000);
      const scaling = measureScaling(
        () => buildSpecValidationReport({ content: small, tasks }),
        () => buildSpecValidationReport({ content: large, tasks }),
        { samples: 5, warmup: 1, maxRatio: 32 },
      );
      recordScaling('specs.validation.report.50000-vs-6250-anchors', scaling, { tasks: tasks.length });
      // linear about 8x, quadratic in the anchors about 64x; the tasks x anchors shape is
      // linear in the anchors for a fixed task list, so the operation count above is what pins it
      expect(scaling.ratio).toBeLessThan(32);
    });

    it('reports no TASK_INVALID_REFS when every ref is defined', () => {
      const report = buildSpecValidationReport({ content: VALID, tasks: [{ title: 'x', refs: ['AC-01'] }] });
      expect(report.errors).toEqual([]);
      expect(report.task_refs).toEqual([{ index: 0, valid: ['AC-01'], unknown: [] }]);
    });
  });

  describe('AC-04 malformed anchors', () => {
    it('emits one SPEC_MALFORMED_ANCHOR warning per near miss without changing the flags', () => {
      const report = buildSpecValidationReport({ content: MALFORMED });
      expect(report.warnings).toEqual([
        { code: 'SPEC_MALFORMED_ANCHOR', message: expect.stringContaining('[AC-1]'), line: 2 },
        { code: 'SPEC_MALFORMED_ANCHOR', message: expect.stringContaining('[ac-02]'), line: 3 },
      ]);
      expect(report.warnings[0].message).toContain('KIND-NN');
      expect(report.valid).toBe(true);
      expect(report.submit_ready).toBe(true);
      expect(report.errors).toEqual([]);
    });

    it('truncates tokens longer than 32 characters in the message', () => {
      const longToken = `[AC-${'1'.repeat(60)}]`;
      const content = `- [AC-01] ok\n- ${longToken.replace('-', ' ')} x`;
      const parsed = parseSpecAnchors(content);
      expect(parsed.malformed).toHaveLength(1);
      const report = buildSpecValidationReport({ content });
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings[0].message).not.toContain(parsed.malformed[0].token);
      expect(report.warnings[0].message).toContain(parsed.malformed[0].token.slice(0, 32));
    });
  });

  describe('AC-05 / BR-06 submit readiness', () => {
    it('reports SPEC_EMPTY_CONTENT for whitespace-only content and keeps valid true', () => {
      const report = buildSpecValidationReport({ content: '   \n\t ' });
      expect(report.errors).toEqual([
        { code: 'SPEC_EMPTY_CONTENT', scope: 'submit', message: 'spec draft has no content; write it before submitting' },
      ]);
      expect(report.valid).toBe(true);
      expect(report.submit_ready).toBe(false);
    });

    it.each([
      ['open question', OPEN_QUESTION],
      ['needs clarification marker', NEEDS_CLARIFICATION],
    ])('reports SPEC_HAS_OPEN_ITEMS for an %s and keeps valid true', (_name, content) => {
      const parsed = parseSpecAnchors(content);
      const report = buildSpecValidationReport({ content });
      expect(report.errors).toEqual([
        {
          code: 'SPEC_HAS_OPEN_ITEMS',
          scope: 'submit',
          message: `spec draft has open items: ${describeOpenItems(parsed.openItems)}`,
          open_items: parsed.openItems,
        },
      ]);
      expect(report.open_items).toEqual(parsed.openItems);
      expect(report.valid).toBe(true);
      expect(report.submit_ready).toBe(false);
    });
  });

  describe('createErrors merging', () => {
    const archived: SpecValidationError = {
      code: 'PROJECT_ARCHIVED',
      scope: 'create',
      message: 'project ALY is archived',
      project_id: 'p1',
    };

    it('puts createErrors first, then duplicate, refs, empty and open-item errors', () => {
      const content = [...DUPLICATED.split('\n'), '- [Q-03] open?'].join('\n');
      const report = buildSpecValidationReport({
        content,
        tasks: [{ title: 'x', refs: ['AC-99'] }],
        createErrors: [archived],
      });
      expect(report.errors.map((e) => e.code)).toEqual([
        'PROJECT_ARCHIVED',
        'SPEC_DUPLICATE_ANCHOR',
        'TASK_INVALID_REFS',
        'SPEC_HAS_OPEN_ITEMS',
      ]);
      expect(report.errors[0]).toBe(archived);
      expect(report.valid).toBe(false);
      expect(report.submit_ready).toBe(false);
    });

    it('a create-scope createError alone makes the report invalid', () => {
      const report = buildSpecValidationReport({ content: VALID, createErrors: [archived] });
      expect(report.errors).toEqual([archived]);
      expect(report.valid).toBe(false);
      expect(report.submit_ready).toBe(false);
    });

    it('a submit-scope createError only clears submit_ready', () => {
      const submitOnly: SpecValidationError = { code: 'SPEC_EMPTY_CONTENT', scope: 'submit', message: 'x' };
      const report = buildSpecValidationReport({ content: VALID, createErrors: [submitOnly] });
      expect(report.valid).toBe(true);
      expect(report.submit_ready).toBe(false);
    });
  });

  describe('BR-06 parity with assertSpecTransition submit', () => {
    const fixtures: Array<[string, string]> = [
      ['valid', VALID],
      ['empty', ''],
      ['blank', '  \n '],
      ['open question', OPEN_QUESTION],
      ['needs clarification', NEEDS_CLARIFICATION],
      ['duplicated', DUPLICATED],
      ['malformed', MALFORMED],
    ];

    const transitionCode = (content: string): string | null => {
      try {
        assertSpecTransition({ key: 'X', status: 'draft' }, 'submit', {
          content,
          openItems: parseSpecAnchors(content).openItems,
        });
        return null;
      } catch (error) {
        if (error instanceof ProjectsDomainError) return error.code;
        throw error;
      }
    };

    it.each(fixtures)('%s: report submit error matches the transition guard', (_name, content) => {
      const submitCodes = buildSpecValidationReport({ content })
        .errors.filter((e) => e.scope === 'submit')
        .map((e) => e.code);
      const thrown = transitionCode(content);
      // The transition throws the first failing guard; the report lists the same one first.
      expect(submitCodes[0] ?? null).toBe(thrown);
      expect(submitCodes.includes('SPEC_EMPTY_CONTENT')).toBe(thrown === 'SPEC_EMPTY_CONTENT');
    });
  });
});
