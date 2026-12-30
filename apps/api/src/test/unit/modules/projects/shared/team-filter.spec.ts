import { resolveTeamFilter } from '../../../../../modules/projects/shared/team-filter.js';
import { projectsCtx } from '../projects-test-helpers.js';

describe('resolveTeamFilter (ALY-154)', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const ctx = projectsCtx({ teamId: A, teamIds: [A, B] });

  it('returns undefined without team_id, whatever the active team', () => {
    expect(resolveTeamFilter(ctx, undefined)).toBeUndefined();
  });
  it('returns [team_id] for a member team', () => {
    expect(resolveTeamFilter(ctx, B)).toEqual([B]);
  });
  it('normalizes the case of the id', () => {
    expect(resolveTeamFilter(ctx, B.toUpperCase())).toEqual([B]);
  });
  it('returns "empty" for a team the caller is not in', () => {
    expect(resolveTeamFilter(ctx, '33333333-3333-4333-8333-333333333333')).toBe('empty');
  });
  it('returns "empty" for a caller with no teams', () => {
    expect(resolveTeamFilter(projectsCtx({ teamId: null, teamIds: [] }), A)).toBe('empty');
  });
});