import {
  formatAppRepoNormalizedReport,
  planAppRepoNormalized,
} from '../../../../../modules/projects/shared/repository-url-backfill.js';

const CANARY_URL = 'https://alice:ghp_BACKFILL_CANARY@files.example.com/org/repo?access_token=ghp_BACKFILL_CANARY';

describe('planAppRepoNormalized (ALY-15 D-21, AC-26)', () => {
  it('skips a row whose stored value is already the normalized URL', () => {
    const plan = planAppRepoNormalized([
      { id: 'a1', repository_url: 'https://github.com/org/repo', repository_url_normalized: 'github.com/org/repo' },
    ]);
    expect(plan).toEqual({ processed: 1, updates: [], noUrlCount: 0, nonNormalizableIds: [] });
  });

  it('plans a compare-and-set update for a changed row', () => {
    const plan = planAppRepoNormalized([
      { id: 'a1', repository_url: 'git@github.com:Org/Repo.git', repository_url_normalized: null },
    ]);
    expect(plan.updates).toEqual([
      { id: 'a1', normalized: 'github.com/org/repo', expectedUrl: 'git@github.com:Org/Repo.git' },
    ]);
  });

  it('counts a row without URL and clears a stale normalized value', () => {
    const plan = planAppRepoNormalized([
      { id: 'a1', repository_url: null, repository_url_normalized: null },
      { id: 'a2', repository_url: null, repository_url_normalized: 'github.com/old/repo' },
    ]);
    expect(plan).toEqual({
      processed: 2,
      updates: [{ id: 'a2', normalized: null, expectedUrl: null }],
      noUrlCount: 2,
      nonNormalizableIds: [],
    });
  });

  it('counts an empty URL as no URL; updates only when a stale value exists', () => {
    const plan = planAppRepoNormalized([
      { id: 'a1', repository_url: '', repository_url_normalized: null },
      { id: 'a2', repository_url: '', repository_url_normalized: 'github.com/old/repo' },
    ]);
    expect(plan).toEqual({
      processed: 2,
      updates: [{ id: 'a2', normalized: null, expectedUrl: '' }],
      noUrlCount: 2,
      nonNormalizableIds: [],
    });
  });

  it('stores null for a non-normalizable URL and reports its id only', () => {
    const plan = planAppRepoNormalized([
      { id: 'a1', repository_url: 'ftp://files.example.com/repo', repository_url_normalized: null },
      { id: 'a2', repository_url: 'ftp://files.example.com/other', repository_url_normalized: 'stale/value' },
    ]);
    expect(plan.nonNormalizableIds).toEqual(['a1', 'a2']);
    expect(plan.updates).toEqual([{ id: 'a2', normalized: null, expectedUrl: 'ftp://files.example.com/other' }]);
    expect(plan.noUrlCount).toBe(0);
  });
});

describe('formatAppRepoNormalizedReport (AC-26: counts and ids only)', () => {
  it('prints counts and non-normalizable ids, never a URL', () => {
    const plan = planAppRepoNormalized([
      { id: 'app-ok', repository_url: 'https://github.com/org/repo', repository_url_normalized: null },
      { id: 'app-none', repository_url: null, repository_url_normalized: null },
      { id: 'app-bad', repository_url: CANARY_URL.replace('https', 'ftp'), repository_url_normalized: null },
      { id: 'app-cred', repository_url: CANARY_URL, repository_url_normalized: null },
    ]);

    const report = formatAppRepoNormalizedReport({
      processed: plan.processed,
      updated: plan.updates.length,
      noUrlCount: plan.noUrlCount,
      nonNormalizableIds: plan.nonNormalizableIds,
      dryRun: false,
    });

    expect(report).toContain('Processed: 4');
    expect(report).toContain('Updated: 2');
    expect(report).toContain('Without URL: 1');
    expect(report).toContain('Not normalizable: 1');
    expect(report).toContain('app-bad');
    expect(report).not.toContain('app-ok');
    expect(report).not.toContain('app-none');
    expect(report).not.toContain('ghp_BACKFILL_CANARY');
    expect(report).not.toContain('example.com');
    expect(report).not.toContain('github.com');
    expect(report).not.toContain('://');
  });

  it('labels a dry run', () => {
    const report = formatAppRepoNormalizedReport({ processed: 0, updated: 0, noUrlCount: 0, nonNormalizableIds: [], dryRun: true });
    expect(report).toContain('Would update: 0');
    expect(report).not.toContain('Not normalizable ids');
  });
});
