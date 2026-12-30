import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { OrganizationController } from '../../../../modules/organization/organization.controller.js';
import { OrganizationService } from '../../../../modules/organization/organization.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';

describe('OrganizationController', () => {
  let controller: OrganizationController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1' },
  };

  beforeEach(async () => {
    service = {
      getSettings: jest.fn(),
      updateSettings: jest.fn(),
      getTenant: jest.fn(),
      updateTenant: jest.fn(),
      updateMfa: jest.fn(),
      getUsage: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrganizationController],
      providers: [
        { provide: OrganizationService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<OrganizationController>(OrganizationController);
  });

  it('applies AuthGuard then PermissionsGuard on the controller', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, OrganizationController)).toEqual([AuthGuard, PermissionsGuard]);
  });

  describe('getSettings', () => {
    it('should return organization settings', async () => {
      const settings = { theme: 'dark', language: 'pt' };
      service.getSettings.mockResolvedValue(settings);

      const result = await controller.getSettings(mockReq);

      expect(service.getSettings).toHaveBeenCalledWith('tenant-1');
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Organization settings retrieved successfully',
        data: settings,
      });
    });
  });

  describe('getUsage', () => {
    it('answers the usage of the organization and the person of the session (ALY-342)', async () => {
      const usage = { plan: { name: 'Free', type: 'free' }, limits: [] };
      service.getUsage.mockResolvedValue(usage);

      const result = await controller.getUsage({ ...mockReq, query: { tenantId: 'other' } });

      expect(service.getUsage).toHaveBeenCalledWith('tenant-1', 'user-1');
      expect(result).toEqual({ statusCode: HttpStatus.OK, message: 'Organization usage retrieved successfully', data: usage });
    });
  });

  describe('updateSettings', () => {
    it('should update and return organization settings', async () => {
      const dto = { language: 'en' };
      const updated = { theme: 'dark', language: 'en' };
      service.updateSettings.mockResolvedValue(updated);

      const result = await controller.updateSettings(mockReq, dto as any);

      expect(service.updateSettings).toHaveBeenCalledWith('tenant-1', dto);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Organization settings updated successfully',
        data: updated,
      });
    });
  });

  describe('getTenant', () => {
    it('should return tenant details', async () => {
      const tenant = { id: 'tenant-1', name: 'Acme Corp' };
      service.getTenant.mockResolvedValue(tenant);

      const result = await controller.getTenant(mockReq);

      expect(service.getTenant).toHaveBeenCalledWith('tenant-1');
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Organization details retrieved successfully',
        data: tenant,
      });
    });
  });

  describe('updateTenant', () => {
    it('should update and return tenant details', async () => {
      const dto = { name: 'Acme Inc' };
      const updated = { id: 'tenant-1', name: 'Acme Inc' };
      service.updateTenant.mockResolvedValue(updated);

      const result = await controller.updateTenant(mockReq, dto as any);

      expect(service.updateTenant).toHaveBeenCalledWith('tenant-1', dto);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Organization details updated successfully',
        data: updated,
      });
    });
  });

  describe('updateMfa', () => {
    it('should update and return MFA settings', async () => {
      const dto = { mfaRequired: true };
      const updated = { id: 'tenant-1', mfaRequired: true };
      service.updateMfa.mockResolvedValue(updated);

      const result = await controller.updateMfa(mockReq, dto as any);

      expect(service.updateMfa).toHaveBeenCalledWith('tenant-1', dto);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'MFA settings updated successfully',
        data: updated,
      });
    });
  });
});
