import { ActivityEventType } from '@prisma/client';
import { ProjectAppsService } from '../../../../modules/projects/project-apps.service.js';
import { createMockProject, createMockProjectApp, TEST_PROJECT_APP_ID, TEST_PROJECT_ID, TEST_TEAM_ID } from '../../../factories.js';
import {
  createMockAccess,
  createMockPublisher,
  createMockRecorder,
  createTxPrisma,
  projectsCtx,
} from './projects-test-helpers.js';

describe('ProjectAppsService', () => {
  let tx: any;
  let prisma: any;
  let repository: any;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let service: ProjectAppsService;
  const project = createMockProject();
  const team = { id: TEST_TEAM_ID, name: 'Development', prefix: 'TEMA' };

  beforeEach(() => {
    tx = {};
    prisma = createTxPrisma(tx);
    repository = {
      listApps: jest.fn().mockResolvedValue([]),
      findApp: jest.fn().mockResolvedValue(createMockProjectApp()),
      findAppByName: jest.fn().mockResolvedValue(null),
      createApp: jest.fn().mockResolvedValue(createMockProjectApp()),
      updateApp: jest.fn(async (_c: unknown, _id: string, data: any) => createMockProjectApp(data)),
      findTeamLabel: jest.fn().mockResolvedValue(team),
    };
    access = createMockAccess();
    access.loadProjectOrFail.mockResolvedValue(project);
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    service = new ProjectAppsService(prisma, repository, access as any, recorder as any, publisher as any);
  });

  it('creates app', async () => {
    const app = await service.create(projectsCtx(), 'ALY', {
      name: ' allye-api ',
      repository_url: 'https://github.com/acme/allye-api',
    });

    expect(access.assertCanCreate).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, { entity: 'project', idOrKey: 'ALY' });
    expect(access.assertNotArchived).toHaveBeenCalledWith(project);
    expect(repository.createApp).toHaveBeenCalledWith(tx, expect.objectContaining({
      project_id: TEST_PROJECT_ID,
      name: 'allye-api',
      repository_url: 'https://github.com/acme/allye-api',
      default_branch: null,
    }));
    expect(recorder.recordInTx.mock.calls[0][2]).toEqual([
      expect.objectContaining({ event_type: ActivityEventType.app_linked, metadata: expect.objectContaining({ action: 'app_created' }) }),
    ]);
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project_app.changed', expect.objectContaining({
      id: TEST_PROJECT_APP_ID,
      project_id: TEST_PROJECT_ID,
      action: 'created',
    }));
    expect(app).toMatchObject({ id: TEST_PROJECT_APP_ID, archived_at: null });
    expect(app).not.toHaveProperty('tenant_id');
  });

  it('rejects duplicate name', async () => {
    repository.findAppByName.mockResolvedValue({ id: 'other' });
    await expect(service.create(projectsCtx(), 'ALY', { name: 'allye-api' })).rejects.toMatchObject({
      status: 409,
      response: { code: 'PROJECT_APP_NAME_TAKEN' },
    });
  });

  it('resolves appId by name', async () => {
    await service.update(projectsCtx(), 'ALY', 'allye-api', { default_branch: 'develop' });
    expect(repository.findApp).toHaveBeenCalledWith(TEST_PROJECT_ID, 'allye-api');
    expect(repository.updateApp).toHaveBeenCalledWith(prisma, TEST_PROJECT_APP_ID, { default_branch: 'develop' });
    expect(access.assertCanWrite).toHaveBeenCalledWith(expect.anything(), project, { entity: 'project', idOrKey: 'ALY' });
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project_app.changed', expect.objectContaining({
      action: 'updated',
    }));
  });

  it('returns PROJECT_APP_NOT_FOUND for an unknown app', async () => {
    repository.findApp.mockResolvedValue(null);
    await expect(service.update(projectsCtx(), 'ALY', 'nope', { name: 'x' })).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_APP_NOT_FOUND' },
    });
  });

  it('rejects renaming onto an existing app name', async () => {
    repository.findAppByName.mockResolvedValue({ id: 'other' });
    await expect(service.update(projectsCtx(), 'ALY', 'allye-api', { name: 'web' })).rejects.toMatchObject({
      response: { code: 'PROJECT_APP_NAME_TAKEN' },
    });
  });

  it('allows PATCH of an archived app (metadata only)', async () => {
    repository.findApp.mockResolvedValue(createMockProjectApp({ archived_at: new Date() }));
    await service.update(projectsCtx(), 'ALY', TEST_PROJECT_APP_ID, { description: 'legacy' });
    expect(repository.updateApp).toHaveBeenCalled();
  });

  it('archive sets archived_at and emits project_app.changed', async () => {
    const result = await service.archive(projectsCtx({ source: 'mcp' }), 'ALY', 'allye-api');

    expect(repository.updateApp).toHaveBeenCalledWith(tx, TEST_PROJECT_APP_ID, { archived_at: expect.any(Date) });
    expect(recorder.recordInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ entityType: 'project', source: 'mcp' }), [
      expect.objectContaining({
        event_type: ActivityEventType.status_changed,
        metadata: { app_id: TEST_PROJECT_APP_ID, app_name: 'allye-api', action: 'app_archived' },
      }),
    ]);
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project_app.changed', expect.objectContaining({
      action: 'archived',
    }));
    expect(result.archived_at).toBeInstanceOf(Date);
  });

  it('archive is idempotent', async () => {
    repository.findApp.mockResolvedValue(createMockProjectApp({ archived_at: new Date() }));
    await service.archive(projectsCtx(), 'ALY', 'allye-api');
    expect(repository.updateApp).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(recorder.recordInTx).not.toHaveBeenCalled();
  });

  it('unarchive clears archived_at', async () => {
    repository.findApp.mockResolvedValue(createMockProjectApp({ archived_at: new Date() }));
    const result = await service.unarchive(projectsCtx(), 'ALY', 'allye-api');
    expect(repository.updateApp).toHaveBeenCalledWith(tx, TEST_PROJECT_APP_ID, { archived_at: null });
    expect(result.archived_at).toBeNull();
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project_app.changed', expect.objectContaining({
      action: 'unarchived',
    }));
  });

  it('list excludes archived unless include_archived', async () => {
    await service.list(projectsCtx(), 'ALY');
    expect(repository.listApps).toHaveBeenLastCalledWith(TEST_PROJECT_ID, false);
    await service.list(projectsCtx(), 'ALY', true);
    expect(repository.listApps).toHaveBeenLastCalledWith(TEST_PROJECT_ID, true);
  });

  describe('repository_url_normalized (ALY-15 AC-26)', () => {
    it('create stores the normalized value of a scheme-less URL', async () => {
      await service.create(projectsCtx(), 'ALY', { name: 'api', repository_url: 'github.com/org/repo' });
      expect(repository.createApp).toHaveBeenCalledWith(tx, expect.objectContaining({
        repository_url: 'github.com/org/repo',
        repository_url_normalized: 'github.com/org/repo',
      }));
    });

    it('create stores both addresses without credentials', async () => {
      await service.create(projectsCtx(), 'ALY', { name: 'api', repository_url: 'https://u:tok@GitHub.com/Org/Repo.git' });
      expect(repository.createApp).toHaveBeenCalledWith(tx, expect.objectContaining({
        repository_url: 'https://github.com/Org/Repo.git',
        repository_url_normalized: 'github.com/org/repo',
      }));
    });

    it('create saves a non-normalizable URL with a null normalized value', async () => {
      await service.create(projectsCtx(), 'ALY', { name: 'api', repository_url: 'ftp://files.example.com/repo' });
      expect(repository.createApp).toHaveBeenCalledWith(tx, expect.objectContaining({
        repository_url: 'ftp://files.example.com/repo',
        repository_url_normalized: null,
      }));
    });

    it('create without a URL stores null', async () => {
      await service.create(projectsCtx(), 'ALY', { name: 'api' });
      expect(repository.createApp).toHaveBeenCalledWith(tx, expect.objectContaining({
        repository_url: null,
        repository_url_normalized: null,
      }));
    });

    it('update recomputes the normalized value when repository_url changes', async () => {
      await service.update(projectsCtx(), 'ALY', 'allye-api', { repository_url: 'git@github.com:Org/Other.git' });
      expect(repository.updateApp).toHaveBeenCalledWith(prisma, TEST_PROJECT_APP_ID, {
        repository_url: 'git@github.com:Org/Other.git',
        repository_url_normalized: 'github.com/org/other',
      });
    });

    it('update sets null for a non-normalizable URL', async () => {
      await service.update(projectsCtx(), 'ALY', 'allye-api', { repository_url: 'mailto:dev@example.com' });
      expect(repository.updateApp).toHaveBeenCalledWith(prisma, TEST_PROJECT_APP_ID, {
        repository_url: 'mailto:dev@example.com',
        repository_url_normalized: null,
      });
    });

    it('update clears the normalized value when the URL is cleared', async () => {
      await service.update(projectsCtx(), 'ALY', 'allye-api', { repository_url: null });
      expect(repository.updateApp).toHaveBeenCalledWith(prisma, TEST_PROJECT_APP_ID, {
        repository_url: null,
        repository_url_normalized: null,
      });
    });

    it('update leaves the normalized value alone when repository_url is not sent', async () => {
      await service.update(projectsCtx(), 'ALY', 'allye-api', { default_branch: 'develop' });
      expect(repository.updateApp.mock.calls[0][2]).not.toHaveProperty('repository_url_normalized');
    });
  });

  it('archive keeps spec links', async () => {
    await service.archive(projectsCtx(), 'ALY', 'allye-api');
    // Only archived_at changes: spec_apps rows are never touched.
    expect(repository.updateApp).toHaveBeenCalledTimes(1);
    expect(Object.keys(repository.updateApp.mock.calls[0][2])).toEqual(['archived_at']);
    expect(tx.specApp).toBeUndefined();
  });

  describe('team label (ALY-24 AC-12, BR-05)', () => {
    const label = { id: TEST_TEAM_ID, name: 'Development', prefix: 'TEMA' };

    it('list carries the project team on every app, loaded once per request', async () => {
      repository.listApps.mockResolvedValue([
        createMockProjectApp(),
        createMockProjectApp({ id: 'app-2', name: 'web' }),
      ]);
      const apps = await service.list(projectsCtx(), 'ALY', true);
      expect(apps).toHaveLength(2);
      for (const app of apps) expect(app.team).toEqual(label);
      expect(repository.findTeamLabel).toHaveBeenCalledTimes(1);
      expect(repository.findTeamLabel).toHaveBeenCalledWith(projectsCtx().tenantId, TEST_TEAM_ID);
    });

    it('list of no apps does not load the team', async () => {
      await expect(service.list(projectsCtx(), 'ALY')).resolves.toEqual([]);
      expect(repository.findTeamLabel).not.toHaveBeenCalled();
    });

    it('create carries the team', async () => {
      const app = await service.create(projectsCtx(), 'ALY', { name: 'api' });
      expect(app.team).toEqual(label);
      expect(repository.findTeamLabel).toHaveBeenCalledTimes(1);
    });

    it('update carries the team, including the no-op early return', async () => {
      const updated = await service.update(projectsCtx(), 'ALY', 'allye-api', { default_branch: 'develop' });
      expect(updated.team).toEqual(label);
      const noop = await service.update(projectsCtx(), 'ALY', 'allye-api', {});
      expect(repository.updateApp).toHaveBeenCalledTimes(1);
      expect(noop.team).toEqual(label);
    });

    it('archive/unarchive carry the team, including the idempotent return', async () => {
      expect((await service.archive(projectsCtx(), 'ALY', 'allye-api')).team).toEqual(label);
      repository.findApp.mockResolvedValue(createMockProjectApp({ archived_at: new Date() }));
      const idempotent = await service.archive(projectsCtx(), 'ALY', 'allye-api');
      expect(idempotent.team).toEqual(label);
      expect((await service.unarchive(projectsCtx(), 'ALY', 'allye-api')).team).toEqual(label);
      expect(repository.updateApp).toHaveBeenCalledTimes(2);
      expect(repository.findTeamLabel).toHaveBeenCalledTimes(3);
    });

    it('team label carries only id, name and prefix', async () => {
      repository.findTeamLabel.mockResolvedValue({ ...label, tenant_id: 'x' });
      const app = await service.create(projectsCtx(), 'ALY', { name: 'api' });
      expect(app.team).toEqual(label);
    });
  });

  const LOGIN = 'user:pw';
  it.each([`ftp://${LOGIN}@files.example.com/repo`, 'https://github.com/a/b;token=x', `https://${LOGIN}@github.com/a@b`])(
    'refuses %s with 400 on create and update, and saves nothing (ALY-368)',
    async (repository_url) => {
      for (const write of [service.create(projectsCtx(), 'ALY', { name: 'x', repository_url }), service.update(projectsCtx(), 'ALY', 'allye-api', { repository_url })]) {
        const error = await write.catch((e: any) => e);
        expect(error.getStatus()).toBe(400);
        expect(error.getResponse().code).toBe('INVALID_REPOSITORY_URL');
        expect(JSON.stringify(error.getResponse())).not.toContain(repository_url);
      }
      expect(repository.createApp).not.toHaveBeenCalled();
      expect(repository.updateApp).not.toHaveBeenCalled();
    },
  );

  it('stores an address without its credentials, and null still clears it', async () => {
    await service.update(projectsCtx(), 'ALY', 'allye-api', { repository_url: `https://${LOGIN}@github.com/a/b` });
    await service.update(projectsCtx(), 'ALY', 'allye-api', { repository_url: null });
    expect(repository.updateApp.mock.calls.map(([, , data]: any[]) => data)).toEqual([
      { repository_url: 'https://github.com/a/b', repository_url_normalized: 'github.com/a/b' },
      { repository_url: null, repository_url_normalized: null },
    ]);
  });
});
