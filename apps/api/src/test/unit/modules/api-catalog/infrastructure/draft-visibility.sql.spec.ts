import { draftVisibilitySql } from '../../../../../modules/api-catalog/infrastructure/draft-visibility.sql.js';
import { DraftVisibility } from '../../../../../modules/api-catalog/domain/draft-visibility.js';

const vis = (o: Partial<DraftVisibility> = {}): DraftVisibility => ({
  userId: 'u-1',
  teamIds: ['t-1', 't-2'],
  hasManagePermission: false,
  ...o,
});

/** ALY-361 BR-05: for everybody, managers too. */
const NOT_CLOSED =
  "AND NOT (s.lifecycle_status = 'draft' AND EXISTS (SELECT 1 FROM teams closed WHERE closed.id = s.team_id AND closed.deleted_at IS NOT NULL))";

describe('draftVisibilitySql', () => {
  it('leaves out only the drafts of deleted teams for managers', () => {
    const q = draftVisibilitySql(vis({ hasManagePermission: true }));
    expect(q.text).toBe(NOT_CLOSED);
    expect(q.values).toEqual([]);
  });

  it('builds the lifecycle / creator / team predicate with bound values', () => {
    const q = draftVisibilitySql(vis());
    expect(q.text).toBe(
      `AND (s.lifecycle_status <> 'draft' OR s.created_by = $1 OR s.team_id = ANY($2::text[])) ${NOT_CLOSED}`,
    );
    expect(q.values).toEqual(['u-1', ['t-1', 't-2']]);
  });

  it('uses the given alias', () => {
    expect(draftVisibilitySql(vis(), 'x').sql).toContain('x.team_id = ANY(');
  });

  it('binds an empty array (never NULL) for empty or undefined teamIds', () => {
    for (const teamIds of [[], undefined as unknown as string[], null as unknown as string[]]) {
      const q = draftVisibilitySql(vis({ teamIds }));
      expect(q.values).toEqual(['u-1', []]);
    }
  });

  it('drops the creator branch when the user id is missing', () => {
    for (const userId of ['', undefined as unknown as string]) {
      const q = draftVisibilitySql(vis({ userId }));
      expect(q.sql).not.toContain('created_by');
      expect(q.values).toEqual([['t-1', 't-2']]);
    }
  });

  it('treats a non-true manage flag as non-manager', () => {
    const q = draftVisibilitySql(vis({ hasManagePermission: undefined as unknown as boolean }));
    expect(q.sql).toContain('lifecycle_status');
  });
});
