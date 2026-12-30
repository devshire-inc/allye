/**
 * ALY-40.1 — controller seam: ProjectsRequestContext first argument (AC-01) and the in-memory
 * signing rate limit at the handler level, 30/min/user and 300/min/tenant -> 429 (AC-07).
 */
import { Test } from '@nestjs/testing';
import { StorageController } from '../../../../modules/storage/storage.controller.js';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';

describe('StorageController entity authorization (ALY-40)', () => {
  let controller: StorageController;
  let service: Record<string, jest.Mock>;

  const req = (userId: string, tenantId: string) => ({
    user: { userId, tenantId, teamId: 'team-1', teamIds: ['team-1', 'team-2'] },
  });
  const expectedCtx = (userId: string, tenantId: string) => ({
    tenantId,
    userId,
    teamId: 'team-1',
    teamIds: ['team-1', 'team-2'],
    source: 'web',
  });
  const dto = { mimeType: 'image/png', sizeBytes: 1, entityType: 'task', entityId: 'e' };

  beforeEach(async () => {
    service = {
      createSignedUploadUrl: jest.fn().mockResolvedValue({ signedUrl: 'u', token: 't', path: 'p' }),
      createAttachment: jest.fn().mockResolvedValue({ id: 'a' }),
      listAttachments: jest.fn().mockResolvedValue([]),
      deleteAttachment: jest.fn().mockResolvedValue(undefined),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [StorageController],
      providers: [{ provide: StorageService, useValue: service }],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(TenantSecurityGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();
    controller = moduleRef.get(StorageController);
  });

  describe('request context (AC-01)', () => {
    it('passes the request context first to createSignedUploadUrl', async () => {
      await controller.createSignedUploadUrl(dto as any, req('u-ctx', 't-ctx'));
      expect(service.createSignedUploadUrl).toHaveBeenCalledWith(expectedCtx('u-ctx', 't-ctx'), dto);
    });

    it('passes the request context first to createAttachment', async () => {
      const body = { entityType: 'task', entityId: 'e' };
      await controller.createAttachment(body as any, req('u-ctx', 't-ctx'));
      expect(service.createAttachment).toHaveBeenCalledWith(expectedCtx('u-ctx', 't-ctx'), body);
    });

    it('passes the request context first to listAttachments', async () => {
      await controller.listAttachments('task', 'e', req('u-ctx', 't-ctx'));
      expect(service.listAttachments).toHaveBeenCalledWith(expectedCtx('u-ctx', 't-ctx'), 'task', 'e');
    });

    it('passes the request context first to deleteAttachment', async () => {
      await controller.deleteAttachment('att-1', req('u-ctx', 't-ctx'));
      expect(service.deleteAttachment).toHaveBeenCalledWith(expectedCtx('u-ctx', 't-ctx'), 'att-1');
    });
  });

  describe('signing rate limit (AC-07)', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    const sign = (userId: string, tenantId: string) =>
      controller.createSignedUploadUrl(dto as any, req(userId, tenantId));

    it('429 on the 31st signing of one user, raised before the service is called', async () => {
      for (let i = 0; i < 30; i++) await sign('u1', 't1');
      await expect(sign('u1', 't1')).rejects.toMatchObject({ status: 429 });
      expect(service.createSignedUploadUrl).toHaveBeenCalledTimes(30);
    });

    it('the window resets after 60 seconds', async () => {
      for (let i = 0; i < 30; i++) await sign('u1', 't1');
      await expect(sign('u1', 't1')).rejects.toMatchObject({ status: 429 });
      jest.advanceTimersByTime(61_000);
      await expect(sign('u1', 't1')).resolves.toBeDefined();
    });

    it('another user of the same tenant is not limited by the first user', async () => {
      for (let i = 0; i < 31; i++) await sign('u-a', 't-iso').catch(() => undefined);
      await expect(sign('u-b', 't-iso')).resolves.toBeDefined();
      await expect(sign('u-a', 't-iso')).rejects.toMatchObject({ status: 429 });
    });

    it('429 once a tenant exceeds 300 signings per minute, and another tenant is unaffected', async () => {
      for (let u = 0; u < 10; u++) for (let i = 0; i < 30; i++) await sign(`u-${u}`, 't-cap');
      expect(service.createSignedUploadUrl).toHaveBeenCalledTimes(300);
      await expect(sign('u-extra', 't-cap')).rejects.toMatchObject({ status: 429 });
      expect(service.createSignedUploadUrl).toHaveBeenCalledTimes(300);
      await expect(sign('u-extra', 't-other')).resolves.toBeDefined();
    });

    it('the limit applies to signing only: attachments, list and delete are not limited', async () => {
      for (let i = 0; i < 31; i++) await sign('u1', 't1').catch(() => undefined);
      await expect(sign('u1', 't1')).rejects.toMatchObject({ status: 429 });
      const r = req('u1', 't1');
      for (let i = 0; i < 35; i++) {
        await controller.createAttachment({} as any, r);
        await controller.listAttachments('task', 'e', r);
        await controller.deleteAttachment('att-1', r);
      }
      expect(service.createAttachment).toHaveBeenCalledTimes(35);
    });
  });
});
