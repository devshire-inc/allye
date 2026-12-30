import { Test, TestingModule } from '@nestjs/testing';
import { UserSettingsService } from '../../../../modules/user-settings/user-settings.service.js';
import { UserSettingsRepository } from '../../../../modules/user-settings/infrastructure/user-settings.repository.js';
import { TEST_USER_ID } from '../../../factories.js';

describe('UserSettingsService', () => {
  let service: UserSettingsService;
  let mockRepo: Record<string, jest.Mock>;

  const mockSettings = { id: 'settings-1', user_id: TEST_USER_ID, theme: 'dark' };

  beforeEach(async () => {
    mockRepo = { upsert: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserSettingsService,
        { provide: UserSettingsRepository, useValue: mockRepo },
      ],
    }).compile();

    service = module.get<UserSettingsService>(UserSettingsService);
  });

  describe('getOrCreate', () => {
    it('should upsert with empty data to ensure settings exist', async () => {
      mockRepo.upsert.mockResolvedValue(mockSettings);

      const result = await service.getOrCreate(TEST_USER_ID);

      expect(result).toEqual(mockSettings);
      expect(mockRepo.upsert).toHaveBeenCalledWith(TEST_USER_ID, {});
    });
  });

  describe('update', () => {
    it('should upsert with provided dto', async () => {
      const dto = { theme: 'light' } as any;
      const updated = { ...mockSettings, theme: 'light' };
      mockRepo.upsert.mockResolvedValue(updated);

      const result = await service.update(TEST_USER_ID, dto);

      expect(result).toEqual(updated);
      expect(mockRepo.upsert).toHaveBeenCalledWith(TEST_USER_ID, dto);
    });
  });
});

describe('UserSettingsService Detailed Live (ALY-257 D-04, D-23, AC-06)', () => {
  let service: UserSettingsService;
  let repo: Record<string, jest.Mock>;

  beforeEach(async () => {
    repo = { upsert: jest.fn(), upsertWithDetailedLive: jest.fn(), findDetailedLive: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [UserSettingsService, { provide: UserSettingsRepository, useValue: repo }],
    }).compile();
    service = module.get(UserSettingsService);
  });

  it('a theme-only PATCH keeps the plain upsert (old app)', async () => {
    repo.upsert.mockResolvedValue({ theme: 'dark', detailed_live: true });
    await service.update('u1', { theme: 'dark' } as any);
    expect(repo.upsert).toHaveBeenCalledWith('u1', { theme: 'dark' });
    expect(repo.upsertWithDetailedLive).not.toHaveBeenCalled();
  });

  it('a PATCH with detailedLive goes through the atomic repository method', async () => {
    repo.upsertWithDetailedLive.mockResolvedValue({ theme: 'dark', detailed_live: false });
    const out = await service.update('u1', { detailedLive: false } as any);
    expect(repo.upsertWithDetailedLive).toHaveBeenCalledWith('u1', { theme: undefined, detailedLive: false });
    expect(out).toEqual({ theme: 'dark', detailed_live: false });
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('propagates a purge failure (the transaction rolled back, nothing is swallowed)', async () => {
    repo.upsertWithDetailedLive.mockRejectedValue(new Error('purge failed'));
    await expect(service.update('u1', { detailedLive: false } as any)).rejects.toThrow('purge failed');
  });

  describe('textsAllowed', () => {
    it('is false when the setting is off', async () => {
      repo.findDetailedLive.mockResolvedValue(false);
      await expect(service.textsAllowed('u1')).resolves.toBe(false);
    });
    it('is true when on', async () => {
      repo.findDetailedLive.mockResolvedValue(true);
      await expect(service.textsAllowed('u1')).resolves.toBe(true);
    });
    it('defaults to true when the user has no settings row', async () => {
      repo.findDetailedLive.mockResolvedValue(null);
      await expect(service.textsAllowed('u1')).resolves.toBe(true);
    });
    it('fails closed (false) when the lookup throws', async () => {
      repo.findDetailedLive.mockRejectedValue(new Error('db down'));
      await expect(service.textsAllowed('u1')).resolves.toBe(false);
    });
  });
});

describe('UserSettingsService default team (ALY-15 BR-08, D-02)', () => {
  let service: UserSettingsService;
  let repo: Record<string, jest.Mock>;

  const TEAM_A = { id: 'team-a', name: 'Team A', prefix: 'TEMA' };
  const ctx = { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-a', 'team-b'] };

  beforeEach(async () => {
    repo = {
      upsert: jest.fn(),
      findDefaultTeamId: jest.fn(),
      findMemberTeam: jest.fn(),
      upsertDefaultTeam: jest.fn(),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [UserSettingsService, { provide: UserSettingsRepository, useValue: repo }],
    }).compile();
    service = module.get<UserSettingsService>(UserSettingsService);
  });

  describe('getDefaultTeam', () => {
    it('AC-10: returns the stored team when the caller is still a member of it in this tenant', async () => {
      repo.findDefaultTeamId.mockResolvedValue('team-a');
      repo.findMemberTeam.mockResolvedValue(TEAM_A);

      await expect(service.getDefaultTeam(ctx)).resolves.toEqual({ team: TEAM_A });
      expect(repo.findDefaultTeamId).toHaveBeenCalledWith('user-1', 'tenant-1');
      expect(repo.findMemberTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-a');
    });

    it('AC-10: returns null when nothing is stored for this tenant (e.g. another tenant)', async () => {
      repo.findDefaultTeamId.mockResolvedValue(null);

      await expect(service.getDefaultTeam({ ...ctx, tenantId: 'tenant-2' })).resolves.toEqual({ team: null });
      expect(repo.findDefaultTeamId).toHaveBeenCalledWith('user-1', 'tenant-2');
      expect(repo.findMemberTeam).not.toHaveBeenCalled();
    });

    it('AC-11: reads null when the membership of the stored team ended', async () => {
      repo.findDefaultTeamId.mockResolvedValue('team-a');
      repo.findMemberTeam.mockResolvedValue(null);

      await expect(service.getDefaultTeam(ctx)).resolves.toEqual({ team: null });
    });

    it('AC-11: reads null when the stored team is no longer one of the caller\'s teams', async () => {
      repo.findDefaultTeamId.mockResolvedValue('team-c');

      await expect(service.getDefaultTeam(ctx)).resolves.toEqual({ team: null });
      expect(repo.findMemberTeam).not.toHaveBeenCalled();
    });

    it('returns null without querying when the caller has no tenant', async () => {
      await expect(service.getDefaultTeam({ ...ctx, tenantId: null })).resolves.toEqual({ team: null });
      expect(repo.findDefaultTeamId).not.toHaveBeenCalled();
    });
  });

  describe('setDefaultTeam', () => {
    it('AC-10: stores a team the caller belongs to (source user) and returns it', async () => {
      repo.findMemberTeam.mockResolvedValue(TEAM_A);
      repo.upsertDefaultTeam.mockResolvedValue({});

      await expect(service.setDefaultTeam(ctx, 'team-a')).resolves.toEqual({ team: TEAM_A });
      expect(repo.findMemberTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-a');
      expect(repo.upsertDefaultTeam).toHaveBeenCalledWith('user-1', 'tenant-1', 'team-a');
    });

    it('AC-10: a team that is not one of the caller\'s teams answers 403 TEAM_NOT_MEMBER and stores nothing', async () => {
      await expect(service.setDefaultTeam(ctx, 'team-c')).rejects.toMatchObject({
        status: 403,
        response: { code: 'TEAM_NOT_MEMBER', details: { team_id: 'team-c' } },
      });
      expect(repo.upsertDefaultTeam).not.toHaveBeenCalled();
    });

    it('AC-10: a team listed in the context but not a verified membership in this tenant answers 403', async () => {
      repo.findMemberTeam.mockResolvedValue(null);

      await expect(service.setDefaultTeam(ctx, 'team-b')).rejects.toMatchObject({
        status: 403,
        response: { code: 'TEAM_NOT_MEMBER' },
      });
      expect(repo.upsertDefaultTeam).not.toHaveBeenCalled();
    });

    it('AC-10: a caller without a tenant cannot set a team (403)', async () => {
      await expect(service.setDefaultTeam({ ...ctx, tenantId: null }, 'team-a')).rejects.toMatchObject({ status: 403 });
      expect(repo.upsertDefaultTeam).not.toHaveBeenCalled();
    });

    it('an uppercase id of a team the caller belongs to is normalized, accepted and stored lowercase', async () => {
      const id = '9b2f6a52-5c1e-4a63-9a3f-1c2d3e4f5a6b';
      const team = { id, name: 'Team U', prefix: 'TEMU' };
      repo.findMemberTeam.mockResolvedValue(team);
      repo.upsertDefaultTeam.mockResolvedValue({});

      await expect(service.setDefaultTeam({ ...ctx, teamIds: [id] }, id.toUpperCase())).resolves.toEqual({ team });
      expect(repo.findMemberTeam).toHaveBeenCalledWith('user-1', 'tenant-1', id);
      expect(repo.upsertDefaultTeam).toHaveBeenCalledWith('user-1', 'tenant-1', id);
    });

    it('AC-10: null clears the default', async () => {
      repo.upsertDefaultTeam.mockResolvedValue({});

      await expect(service.setDefaultTeam(ctx, null)).resolves.toEqual({ team: null });
      expect(repo.upsertDefaultTeam).toHaveBeenCalledWith('user-1', 'tenant-1', null);
      expect(repo.findMemberTeam).not.toHaveBeenCalled();
    });
  });
});
