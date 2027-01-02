import 'reflect-metadata';
import { AppModule } from '../../../app.module.js';
import { ALLOWED_WHEN_READ_ONLY, DECIDED_ELSEWHERE, REFUSED_WHEN_READ_ONLY } from '../../../access/permissions/read-only-routes.js';
import { buildInventory, collectControllers } from '../../support/route-census.js';

/** ALY-380 AC-11: every write route is on exactly one of the three lists of D-54. */
interface Lists {
  allowed: Iterable<string>;
  refused: Iterable<string>;
  elsewhere: Record<string, string>;
}

/** What is wrong, by the name of the route. */
function problems(routes: string[], { allowed, refused, elsewhere }: Lists): string[] {
  const listed = [...allowed, ...refused, ...Object.keys(elsewhere)];
  return [
    ...routes.filter((key) => !listed.includes(key)).map((key) => `${key}: on no list`),
    ...listed.filter((key, i) => listed.indexOf(key) !== i).map((key) => `${key}: listed twice`),
    ...listed.filter((key) => !routes.includes(key)).map((key) => `${key}: no such write route`),
    ...Object.entries(elsewhere).filter(([, reason]) => reason.trim().length < 20).map(([key]) => `${key}: no reason`),
  ];
}

describe('the write routes of a read-only organization', () => {
  const writes = buildInventory(collectControllers(AppModule)).filter(({ key }) => !key.startsWith('GET '));
  const keys = [...new Set(writes.map(({ key }) => key))];

  it('are each on exactly one list, and each entry has a route', () => {
    expect(keys.length).toBeGreaterThan(200);
    expect(problems(keys, { allowed: ALLOWED_WHEN_READ_ONLY, refused: REFUSED_WHEN_READ_ONLY, elsewhere: DECIDED_ELSEWHERE })).toEqual([]);
  });

  it('run AuthGuard, unless they are decided elsewhere', () => {
    expect(writes.filter(({ key, guards }) => !guards.includes('AuthGuard') && !Object.hasOwn(DECIDED_ELSEWHERE, key)).map(({ key }) => key)).toEqual([]);
    // the one that runs it all the same: it writes the organization of the link
    expect(writes.filter(({ key, guards }) => guards.includes('AuthGuard') && Object.hasOwn(DECIDED_ELSEWHERE, key)).map(({ key }) => key)).toEqual(['POST /api/auth/accept-invite/join']);
  });

  it('let only these change something: signing in and safety, leaving, paying, finishing, and reading by POST', () => {
    expect([...ALLOWED_WHEN_READ_ONLY].filter((key) => !/^\S+ \/api\/(auth|billing)\//.test(key)).sort()).toEqual([
      'DELETE /api/account', 'DELETE /api/hook-credentials/:id', 'DELETE /api/live/push/subscriptions', 'DELETE /api/teams/:teamId/members/:userId', 'DELETE /api/users/:id',
      'PATCH /api/users/:id/status',
      'POST /api/account/export', 'POST /api/embeddings/search', 'POST /api/kb/pages/:page/attachments/sign', 'POST /api/memories/search', 'POST /api/project-apps/resolve',
      'POST /api/skills/:id/distributions/:distributionId/complete', 'POST /api/skills/:id/distributions/:distributionId/execution-context', 'POST /api/skills/:id/distributions/:distributionId/fail',
      'POST /api/skills/:id/distributions/results', 'POST /api/skills/:id/releases/:releaseId/artifact/compatibility', 'POST /api/skills/:id/releases/:releaseId/compatibility',
      'POST /api/skills/import/list', 'POST /api/skills/validate', 'POST /api/specs/validate', 'POST /api/storage/sign',
    ]);
    const signIn = keys.filter((key) => key.split(' ')[1].startsWith('/api/auth/'));
    expect(signIn.filter((key) => REFUSED_WHEN_READ_ONLY.has(key)).sort()).toEqual(['PATCH /api/auth/language', 'PATCH /api/auth/profile', 'PATCH /api/auth/tenant-settings', 'POST /api/auth/pat']);
    expect(keys.filter((key) => key.includes(' /api/billing') && !ALLOWED_WHEN_READ_ONLY.has(key))).toEqual([]);
  });

  it('names a route on no list or on two, an entry without a route, and one without a reason', () => {
    const lists = { allowed: ['POST /a', 'POST /b'], refused: ['POST /b', 'POST /gone'], elsewhere: { 'POST /c': '' } };
    expect(problems(['POST /a', 'POST /b', 'POST /c', 'POST /new'], lists)).toEqual(['POST /new: on no list', 'POST /b: listed twice', 'POST /gone: no such write route', 'POST /c: no reason']);
  });
});
