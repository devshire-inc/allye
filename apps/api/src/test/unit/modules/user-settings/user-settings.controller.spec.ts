import { Test, TestingModule } from '@nestjs/testing';
import { UserSettingsController } from '../../../../modules/user-settings/user-settings.controller.js';
import { UserSettingsService } from '../../../../modules/user-settings/user-settings.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { UpdateDefaultTeamDto } from '../../../../modules/user-settings/dto/update-default-team.dto.js';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

describe('UserSettingsController', () => {
  let controller: UserSettingsController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1' },
  };

  beforeEach(async () => {
    service = {
      getOrCreate: jest.fn(),
      update: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserSettingsController],
      providers: [
        { provide: UserSettingsService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<UserSettingsController>(UserSettingsController);
  });

  describe('get', () => {
    it('should return theme from user settings', async () => {
      service.getOrCreate.mockResolvedValue({ theme: 'dark', detailed_live: true, otherField: 'ignored' });

      const result = await controller.get(mockReq);

      expect(service.getOrCreate).toHaveBeenCalledWith('user-1');
      expect(result).toEqual({ theme: 'dark', detailedLive: true });
    });

    it('should return a stored v2 theme id verbatim', async () => {
      service.getOrCreate.mockResolvedValue({ theme: 'catppuccinlatte', detailed_live: true });

      await expect(controller.get(mockReq)).resolves.toEqual({ theme: 'catppuccinlatte', detailedLive: true });
    });

    it('should return the system default for a new settings row', async () => {
      service.getOrCreate.mockResolvedValue({ theme: 'system', detailed_live: true });

      await expect(controller.get(mockReq)).resolves.toEqual({ theme: 'system', detailedLive: true });
    });
  });

  describe('update', () => {
    it('should update user settings and return theme and detailedLive', async () => {
      const dto = { theme: 'light' };
      service.update.mockResolvedValue({ theme: 'light', detailed_live: true, otherField: 'ignored' });

      const result = await controller.update(dto as any, mockReq);

      expect(service.update).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual({ theme: 'light', detailedLive: true });
    });

    it('returns detailedLive:false after turning it off (AC-06)', async () => {
      service.update.mockResolvedValue({ theme: 'dark', detailed_live: false });
      await expect(controller.update({ detailedLive: false } as any, mockReq)).resolves.toEqual({
        theme: 'dark',
        detailedLive: false,
      });
    });

    it('should return a v2 theme id verbatim', async () => {
      const dto = { theme: 'allyelight' };
      service.update.mockResolvedValue({ theme: 'allyelight', detailed_live: true });

      await expect(controller.update(dto as any, mockReq)).resolves.toEqual({ theme: 'allyelight', detailedLive: true });
      expect(service.update).toHaveBeenCalledWith('user-1', dto);
    });
  });
});

describe('UserSettingsController default team (ALY-15 D-02)', () => {
  let controller: UserSettingsController;
  let service: Record<string, jest.Mock>;
  const req = { user: { userId: 'user-1', tenantId: 'tenant-1', teamId: undefined, teamIds: ['team-a'] } };
  const TEAM = { id: 'team-a', name: 'Team A', prefix: 'TEMA' };

  beforeEach(async () => {
    service = { getOrCreate: jest.fn(), update: jest.fn(), getDefaultTeam: jest.fn(), setDefaultTeam: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserSettingsController],
      providers: [{ provide: UserSettingsService, useValue: service }],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();
    controller = module.get<UserSettingsController>(UserSettingsController);
  });

  it('GET default-team passes the caller context and returns {team}', async () => {
    service.getDefaultTeam.mockResolvedValue({ team: TEAM });

    await expect(controller.getDefaultTeam(req)).resolves.toEqual({ team: TEAM });
    expect(service.getDefaultTeam).toHaveBeenCalledWith({ userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-a'] });
  });

  it('PUT default-team passes team_id (or null) and returns {team}', async () => {
    service.setDefaultTeam.mockResolvedValue({ team: null });

    await expect(controller.setDefaultTeam({ team_id: null }, req)).resolves.toEqual({ team: null });
    expect(service.setDefaultTeam).toHaveBeenCalledWith({ userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-a'] }, null);
  });

  it('defaults a missing tenant/teams context to null/[]', async () => {
    service.getDefaultTeam.mockResolvedValue({ team: null });

    await controller.getDefaultTeam({ user: { userId: 'user-1' } });
    expect(service.getDefaultTeam).toHaveBeenCalledWith({ userId: 'user-1', tenantId: null, teamIds: [] });
  });

  it('routes are GET and PUT /user-settings/default-team', () => {
    const route = (name: 'getDefaultTeam' | 'setDefaultTeam') => ({
      path: Reflect.getMetadata(PATH_METADATA, UserSettingsController.prototype[name]),
      method: Reflect.getMetadata(METHOD_METADATA, UserSettingsController.prototype[name]),
    });
    expect(route('getDefaultTeam')).toEqual({ path: 'default-team', method: RequestMethod.GET });
    expect(route('setDefaultTeam')).toEqual({ path: 'default-team', method: RequestMethod.PUT });
  });
});

describe('UpdateDefaultTeamDto (ALY-15 D-02: 400 on bad input)', () => {
  const errorsFor = async (body: Record<string, unknown>) =>
    validate(plainToInstance(UpdateDefaultTeamDto, body), { whitelist: true, forbidNonWhitelisted: true });

  it.each([
    [{ team_id: '9b2f6a52-5c1e-4a63-9a3f-1c2d3e4f5a6b' }],
    [{ team_id: null }],
  ])('accepts %p', async (body) => {
    expect(await errorsFor(body)).toHaveLength(0);
  });

  it.each([
    [{}],
    [{ team_id: 'not-a-uuid' }],
    [{ team_id: 42 }],
    [{ team_id: '' }],
    [{ team_id: null, extra: 1 }],
  ])('rejects %p', async (body) => {
    expect((await errorsFor(body)).length).toBeGreaterThan(0);
  });
});
