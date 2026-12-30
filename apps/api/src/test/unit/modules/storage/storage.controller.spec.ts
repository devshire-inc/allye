import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { StorageController } from '../../../../modules/storage/storage.controller.js';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';

describe('StorageController', () => {
  let controller: StorageController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1' },
  };

  beforeEach(async () => {
    service = {
      createSignedUploadUrl: jest.fn(),
      createAttachment: jest.fn(),
      listAttachments: jest.fn(),
      deleteAttachment: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [StorageController],
      providers: [
        { provide: StorageService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(TenantSecurityGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<StorageController>(StorageController);
  });

  describe('createSignedUploadUrl', () => {
    it('should create a signed upload URL', async () => {
      const dto = { fileName: 'test.png', contentType: 'image/png' };
      const result = { url: 'https://storage.example.com/signed', key: 'uploads/test.png' };
      service.createSignedUploadUrl.mockResolvedValue(result);

      const response = await controller.createSignedUploadUrl(dto as any, mockReq);

      expect(service.createSignedUploadUrl).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', userId: 'user-1', teamId: 'team-1' }), dto);
      expect(response).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Signed upload URL created',
        data: result,
      });
    });
  });

  describe('createSignedUploadUrl without a tenant or user (fail closed)', () => {
    it.each([
      ['tenant', { user: { userId: 'user-1', teamId: 'team-1' } }],
      ['user', { user: { tenantId: 'tenant-1', teamId: 'team-1' } }],
    ])('403 when the %s id is missing, before the service is called', async (_n, req) => {
      await expect(controller.createSignedUploadUrl({} as any, req as any)).rejects.toMatchObject({ status: 403 });
      expect(service.createSignedUploadUrl).not.toHaveBeenCalled();
    });
  });

  describe('createAttachment', () => {
    it('should create an attachment', async () => {
      const dto = { entityType: 'task', entityId: 'wi-1', url: 'https://example.com/file.png' };
      const attachment = { id: 'att-1', ...dto };
      service.createAttachment.mockResolvedValue(attachment);

      const response = await controller.createAttachment(dto as any, mockReq);

      expect(service.createAttachment).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', userId: 'user-1', teamId: 'team-1' }), dto);
      expect(response).toEqual({
        statusCode: HttpStatus.CREATED,
        message: 'Attachment created',
        data: attachment,
      });
    });
  });

  describe('listAttachments', () => {
    it('should list attachments by entity', async () => {
      const attachments = [{ id: 'att-1' }, { id: 'att-2' }];
      service.listAttachments.mockResolvedValue(attachments);

      const response = await controller.listAttachments('task', 'wi-1', mockReq);

      expect(service.listAttachments).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', userId: 'user-1', teamId: 'team-1' }), 'task', 'wi-1');
      expect(response).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Attachments retrieved',
        data: attachments,
      });
    });
  });

  describe('deleteAttachment', () => {
    it('should delete an attachment', async () => {
      service.deleteAttachment.mockResolvedValue(undefined);

      const response = await controller.deleteAttachment('att-1', mockReq);

      expect(service.deleteAttachment).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', userId: 'user-1', teamId: 'team-1' }), 'att-1');
      expect(response).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Attachment deleted',
      });
    });
  });
});
