import { ClientModule, ModuleAction } from '@prisma/client';
import { ProjectAppsResolveService } from '../../../../modules/projects/project-apps-resolve.service.js';
import { normalizeRepositoryUrl } from '../../../../modules/projects/shared/repository-url.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { TEST_TEAM_ID, TEST_TENANT_ID, TEST_USER_ID } from '../../../factories.js';
import { projectsCtx } from './projects-test-helpers.js';

const TEAM_A = TEST_TEAM_ID;
const TEAM_B = '22222222-2222-4222-8222-222222222222';
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333';

interface StoredApp {
  id: string;
  tenant_id: string;
  name: string;
  repository_url: string | null;
  repository_url_normalized: string | null;
  default_branch: string | null;
  archived_at: Date | null;
  project: {
    id: string;
    key: string;
    name: string;
    tenant_id: string;
    status: 'active' | 'archived';
    deleted_at: Date | null;
    team: { id: string; name: string; prefix: string };
  };
}

const teamA = { id: TEAM_A, name: 'Core', prefix: 'CORE' };
const teamB = { id: TEAM_B, name: 'Shop', prefix: 'SHOP' };

const project = (id: string, key: string, team = teamA, overrides: Partial<StoredApp['project']> = {}) => ({
  id,
  key,
  name: `Project ${key}`,
  tenant_id: TEST_TENANT_ID,
  status: 'active' as const,
  deleted_at: null,
  team,
  ...overrides,
});

const app = (id: string, url: string | null, proj: StoredApp['project'], overrides: Partial<StoredApp> = {}): StoredApp => ({
  id,
  tenant_id: proj.tenant_id,
  name: `app-${id}`,
  repository_url: url,
  repository_url_normalized: normalizeRepositoryUrl(url),
  default_branch: 'main',
  archived_at: null,
  project: proj,
  ...overrides,
});

/**
 * Stand-in for ProjectsRepository.findAppsByNormalizedUrl that applies the same filters as its Prisma
 * where clause (asserted separately in projects.repository.spec.ts).
 */
const fakeRepository = (apps: StoredApp[]) => ({
  findAppsByNormalizedUrl: jest.fn(async (tenantId: string, normalized: string, teamIds: string[] | null) =>
    apps
      .filter((a) =>
        a.tenant_id === tenantId
        && a.repository_url_normalized === normalized
        && a.archived_at === null
        && a.project.tenant_id === tenantId
        && a.project.deleted_at === null
        && a.project.status === 'active'
        && (teamIds === null || teamIds.includes(a.project.team.id)))
      .map(({ id, name, repository_url, default_branch, project: p }) => ({
        id,
        name,
        repository_url,
        default_branch,
        project: { id: p.id, key: p.key, name: p.name, team: p.team },
      })),
  ),
});

describe('ProjectAppsResolveService (ALY-15 BR-10, D-01)', () => {
  const STORED = 'https://github.com/org/repo';
  let permissions: { hasPermission: jest.Mock };

  const build = (apps: StoredApp[]) => {
    const repository = fakeRepository(apps);
    const service = new ProjectAppsResolveService(repository as any, permissions as any);
    return { service, repository };
  };

  beforeEach(() => {
    permissions = { hasPermission: jest.fn().mockResolvedValue(false) };
  });

  it.each([
    'git@github.com:Org/Repo.git',
    'https://user:tok@github.com/org/repo/',
    'ssh://git@github.com:22/org/repo.git',
    'https://github.com/org/repo?x=1#y',
  ])('AC-12: %s resolves to the app stored as https://github.com/org/repo', async (input) => {
    const p = project('p1', 'ALY');
    const { service } = build([app('a1', STORED, p)]);

    const result = await service.resolve(projectsCtx(), input);

    expect(result).toEqual({
      repository_url: 'github.com/org/repo',
      status: 'resolved',
      match: {
        project: { id: 'p1', key: 'ALY', name: 'Project ALY' },
        app: { id: 'a1', name: 'app-a1', repository_url: STORED, default_branch: 'main' },
        team: { id: TEAM_A, name: 'Core', prefix: 'CORE' },
      },
      candidates: [],
    });
  });

  it('AC-12: a GitLab subgroup URL matches only that exact path', async () => {
    const p1 = project('p1', 'SUB');
    const p2 = project('p2', 'TOP');
    const { service } = build([
      app('a1', 'https://gitlab.com/group/sub/repo', p1),
      app('a2', 'https://gitlab.com/group/repo', p2),
    ]);

    const sub = await service.resolve(projectsCtx(), 'git@gitlab.com:group/sub/repo.git');
    expect(sub.status).toBe('resolved');
    expect(sub.match?.project.key).toBe('SUB');

    const top = await service.resolve(projectsCtx(), 'https://gitlab.com/group/repo');
    expect(top.match?.project.key).toBe('TOP');

    const other = await service.resolve(projectsCtx(), 'https://gitlab.com/group/other/repo');
    expect(other).toEqual({ repository_url: 'gitlab.com/group/other/repo', status: 'not_found', match: null, candidates: [] });
  });

  it('AC-20: an app of another tenant is not found', async () => {
    const p = project('p1', 'ALY', teamA, { tenant_id: OTHER_TENANT });
    const { service, repository } = build([app('a1', STORED, p)]);

    const result = await service.resolve(projectsCtx(), STORED);

    expect(result).toEqual({ repository_url: 'github.com/org/repo', status: 'not_found', match: null, candidates: [] });
    expect(repository.findAppsByNormalizedUrl).toHaveBeenCalledWith(TEST_TENANT_ID, 'github.com/org/repo', [TEAM_A]);
  });

  it('AC-20: an app of a team the caller is not in is not found without manage', async () => {
    const p = project('p1', 'SHO', teamB);
    const { service } = build([app('a1', STORED, p)]);

    const result = await service.resolve(projectsCtx({ teamIds: [TEAM_A] }), STORED);

    expect(result.status).toBe('not_found');
    expect(result.match).toBeNull();
    expect(permissions.hasPermission).toHaveBeenCalledWith(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.manage);
  });

  it('AC-20: a manager gets the match of another team', async () => {
    permissions.hasPermission.mockResolvedValue(true);
    const p = project('p1', 'SHO', teamB);
    const { service, repository } = build([app('a1', STORED, p)]);

    const result = await service.resolve(projectsCtx({ teamIds: [TEAM_A] }), STORED);

    expect(result.status).toBe('resolved');
    expect(result.match?.team).toEqual({ id: TEAM_B, name: 'Shop', prefix: 'SHOP' });
    expect(repository.findAppsByNormalizedUrl).toHaveBeenCalledWith(TEST_TENANT_ID, 'github.com/org/repo', null);
  });

  it('AC-24 (e): another team is not found', async () => {
    const p = project('p1', 'SHO', teamB);
    const { service, repository } = build([app('a1', STORED, p)]);

    const result = await service.resolve(projectsCtx({ teamIds: [TEAM_A] }), STORED);

    expect(result.status).toBe('not_found');
    expect(repository.findAppsByNormalizedUrl).toHaveBeenCalledWith(TEST_TENANT_ID, 'github.com/org/repo', [TEAM_A]);
  });

  it('a caller with no team and no manage matches nothing (empty team list, never unfiltered)', async () => {
    const { service, repository } = build([app('a1', STORED, project('p1', 'ALY'))]);

    const result = await service.resolve(projectsCtx({ teamId: null, teamIds: [] }), STORED);

    expect(result.status).toBe('not_found');
    expect(repository.findAppsByNormalizedUrl).toHaveBeenCalledWith(TEST_TENANT_ID, 'github.com/org/repo', []);
  });

  it('AC-22: two apps of the same project sharing the URL resolve to the project with app null', async () => {
    const p = project('p1', 'ALY');
    const { service } = build([app('a1', STORED, p), app('a2', 'git@github.com:org/repo.git', p)]);

    const result = await service.resolve(projectsCtx(), STORED);

    expect(result).toEqual({
      repository_url: 'github.com/org/repo',
      status: 'resolved',
      match: { project: { id: 'p1', key: 'ALY', name: 'Project ALY' }, app: null, team: teamA },
      candidates: [],
    });
  });

  it('ambiguous: apps of several projects match; match is null and candidates list each project', async () => {
    const p1 = project('p1', 'ALY');
    const p2 = project('p2', 'SHO', teamB);
    const { service } = build([app('a1', STORED, p1), app('a2', STORED, p2), app('a3', STORED, p2)]);

    const result = await service.resolve(projectsCtx({ teamIds: [TEAM_A, TEAM_B] }), STORED);

    expect(result.status).toBe('ambiguous');
    expect(result.match).toBeNull();
    expect(result.candidates).toEqual([
      {
        project: { id: 'p1', key: 'ALY', name: 'Project ALY' },
        app: { id: 'a1', name: 'app-a1', repository_url: STORED, default_branch: 'main' },
        team: teamA,
      },
      { project: { id: 'p2', key: 'SHO', name: 'Project SHO' }, app: null, team: teamB },
    ]);
  });

  it('only non-archived apps of active, non-deleted projects are considered', async () => {
    const { service } = build([
      app('a1', STORED, project('p1', 'ARC'), { archived_at: new Date() }),
      app('a2', STORED, project('p2', 'OLD', teamA, { status: 'archived' })),
      app('a3', STORED, project('p3', 'DEL', teamA, { deleted_at: new Date() })),
    ]);

    expect((await service.resolve(projectsCtx(), STORED)).status).toBe('not_found');
  });

  it('AC-26: an app stored with a non-normalizable URL is never matched', async () => {
    const { service } = build([app('a1', 'ftp://github.com/org/repo', project('p1', 'ALY'))]);

    expect((await service.resolve(projectsCtx(), 'https://github.com/org/repo')).status).toBe('not_found');
  });

  it.each([
    'not a url',
    'ftp://github.com/org/repo',
    'https://github.com',
    'https://tok3n@github.com/org/my repo',
  ])('invalid input %j → 400 INVALID_REPOSITORY_URL without echoing it', async (input) => {
    const { service, repository } = build([]);

    const error: any = await service.resolve(projectsCtx(), input).catch((e: unknown) => e);

    expect(error.getStatus()).toBe(400);
    expect(error.getResponse()).toEqual({ code: 'INVALID_REPOSITORY_URL', message: expect.any(String) });
    expect(JSON.stringify(error.getResponse())).not.toContain(input);
    expect(error.getResponse().message).toContain('git@host:org/repo');
    expect(repository.findAppsByNormalizedUrl).not.toHaveBeenCalled();
  });

  it('the stored app URL is returned without userinfo, query or fragment', async () => {
    const p1 = project('p1', 'ALY');
    const p2 = project('p2', 'SHO', teamB);
    const stored = 'https://user:tok@github.com/org/repo?access_token=x#y';
    const { service } = build([app('a1', stored, p1)]);

    const result = await service.resolve(projectsCtx(), 'github.com/org/repo');

    expect(result.match?.app?.repository_url).toBe('https://github.com/org/repo');
    expect(JSON.stringify(result)).not.toContain('tok');
    expect(JSON.stringify(result)).not.toContain('access_token');

    const ambiguous = build([app('a1', stored, p1), app('a2', stored, p2)]);
    const many = await ambiguous.service.resolve(projectsCtx({ teamIds: [TEAM_A, TEAM_B] }), 'github.com/org/repo');
    expect(many.status).toBe('ambiguous');
    expect(many.candidates.map((c) => c.app?.repository_url)).toEqual(['https://github.com/org/repo', 'https://github.com/org/repo']);
    expect(JSON.stringify(many)).not.toContain('tok');
    expect(JSON.stringify(many)).not.toContain('access_token');
  });

  it('AC-21: credentials never reach the response or any log', async () => {
    const logSpies = (['logInfo', 'logWarn', 'logError', 'logDebug', 'logEvent', 'logOperationStart', 'logOperationEnd', 'logOperationFailed'] as const)
      .filter((name) => typeof (LoggerService as any)[name] === 'function')
      .map((name) => jest.spyOn(LoggerService as any, name).mockImplementation(() => undefined));
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((name) => jest.spyOn(console, name).mockImplementation(() => undefined));
    const { service } = build([app('a1', STORED, project('p1', 'ALY'))]);

    const raw = 'https://alice:ghp_SECRET123@github.com/org/repo.git?token=ghp_SECRET123';
    const result = await service.resolve(projectsCtx(), raw);
    await service.resolve(projectsCtx(), 'https://alice:ghp_SECRET123@github.com').catch(() => undefined);

    expect(result.repository_url).toBe('github.com/org/repo');
    expect(JSON.stringify(result)).not.toContain('ghp_SECRET123');
    for (const spy of [...logSpies, ...consoleSpies]) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain('ghp_SECRET123');
      spy.mockRestore();
    }
  });
});
