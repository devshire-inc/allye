import { toSpecSummaryResponse } from '../../../../modules/specs/specs.mappers.js';

const record = (over: Record<string, unknown> = {}): any => ({
  id: 's1',
  key: 'ALY-1',
  project_id: 'p1',
  project: { team: { id: 't1', name: 'Team', prefix: 'TM' } },
  epic: null,
  title: 'Spec',
  type: 'technical',
  status: 'draft',
  priority: 'medium',
  owner: { id: 'u1', name: 'Owner' },
  tags: [],
  apps: [],
  current_version: 1,
  updated_at: new Date('2026-01-05T00:00:00Z'),
  submitted_at: null,
  approved_at: null,
  done_at: null,
  ...over,
});

describe('toSpecSummaryResponse lifecycle timestamps (ALY-183)', () => {
  it('returns null for every timestamp of a draft spec', () => {
    const out = toSpecSummaryResponse(record());
    expect(out).toMatchObject({ submitted_at: null, approved_at: null, done_at: null });
  });

  it('returns the record values untouched', () => {
    const submitted = new Date('2026-01-01T10:00:00Z');
    const approved = new Date('2026-01-02T10:00:00Z');
    const done = new Date('2026-01-03T10:00:00Z');
    const out = toSpecSummaryResponse(record({ status: 'done', submitted_at: submitted, approved_at: approved, done_at: done }));
    expect(out.submitted_at).toBe(submitted);
    expect(out.approved_at).toBe(approved);
    expect(out.done_at).toBe(done);
  });

  it('keeps every existing field and only adds the three new ones', () => {
    const out = toSpecSummaryResponse(record());
    expect(Object.keys(out).sort()).toEqual(
      [
        'id', 'key', 'project_id', 'team', 'epic', 'title', 'type', 'status', 'priority', 'owner', 'tags', 'apps',
        'current_version', 'approvals_on_current', 'task_stats', 'stats', 'updated_at',
        'submitted_at', 'approved_at', 'done_at',
      ].sort(),
    );
  });
});
