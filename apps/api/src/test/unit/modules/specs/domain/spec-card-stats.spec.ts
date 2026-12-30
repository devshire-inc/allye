import { computeSpecCardStats } from '../../../../../modules/specs/domain/spec-card-stats.js';

describe('computeSpecCardStats', () => {
  it('counts ACs, coverage by non-cancelled tasks, open items, comments and tasks', () => {
    const content = [
      '- [AC-01] a',
      '- [AC-02] b',
      '- [AC-03] c',
      '- [Q-01] open?',
      '- [Q-02] (resolved) closed',
      'Something [NEEDS CLARIFICATION]',
      '`[NEEDS CLARIFICATION]` in code is ignored',
      '```',
      '- [Q-03] inside a fence',
      '```',
    ].join('\n');
    const stats = computeSpecCardStats({
      content,
      acAnchors: ['AC-01', 'AC-02', 'AC-03'],
      tasks: [
        { status: 'done', refs: ['AC-01'] },
        { status: 'todo', refs: ['AC-01', 'BR-01'] },
        { status: 'cancelled', refs: ['AC-02'] },
        { status: 'in_review', refs: ['AC-09'] },
      ],
      commentsOpen: 2,
    });
    expect(stats).toEqual({ ac_total: 3, ac_covered: 1, open_items: 2, comments_open: 2, tasks_total: 3, tasks_done: 1, has_content: true });
  });

  it('is all zeros for an empty spec', () => {
    expect(computeSpecCardStats({ content: '', acAnchors: [], tasks: [], commentsOpen: 0 })).toEqual({
      ac_total: 0, ac_covered: 0, open_items: 0, comments_open: 0, tasks_total: 0, tasks_done: 0, has_content: false,
    });
  });
});
