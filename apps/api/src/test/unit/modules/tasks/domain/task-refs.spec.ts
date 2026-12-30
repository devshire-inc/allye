import { assertValidRefs, classifyRefs, normalizeRefs } from '../../../../../modules/tasks/domain/task-refs.js';

const anchors = [
  { anchor: 'AC-01', deprecated: false },
  { anchor: 'AC-02', deprecated: true },
  { anchor: 'BR-01', deprecated: false },
];

describe('task refs', () => {
  it('normalizes refs: trim, uppercase, unique, order kept', () => {
    expect(normalizeRefs([' ac-01', 'BR-01', 'AC-01', ''])).toEqual(['AC-01', 'BR-01']);
  });

  it('classifies valid, unknown and deprecated refs', () => {
    expect(classifyRefs(['AC-01', 'AC-02', 'AC-09', 'BR-01'], anchors)).toEqual({
      valid: ['AC-01', 'BR-01'],
      unknown: ['AC-09'],
      deprecated: ['AC-02'],
    });
  });

  it('passes when every ref is valid', () => {
    expect(() => assertValidRefs('ALY-7', classifyRefs(['AC-01'], anchors))).not.toThrow();
  });

  it('throws TASK_INVALID_REFS with unknown/deprecated/valid', () => {
    expect(() => assertValidRefs('ALY-7', classifyRefs(['AC-01', 'AC-02', 'AC-09'], anchors))).toThrow(
      expect.objectContaining({
        status: 422,
        response: {
          code: 'TASK_INVALID_REFS',
          message: 'invalid refs for spec ALY-7: unknown AC-09; deprecated AC-02 (use non-deprecated anchors of the spec)',
          details: { unknown: ['AC-09'], deprecated: ['AC-02'], valid: ['AC-01'] },
        },
      }),
    );
  });

  it('includes per-item details for bulk requests', () => {
    const items = [{ index: 1, temp_id: 'b', unknown: [], deprecated: ['AC-02'] }];
    expect(() => assertValidRefs('ALY-7', classifyRefs(['AC-02'], anchors), items)).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          message: 'invalid refs for spec ALY-7: deprecated AC-02 (use non-deprecated anchors of the spec)',
          details: { unknown: [], deprecated: ['AC-02'], valid: [], items },
        }),
      }),
    );
  });
});
