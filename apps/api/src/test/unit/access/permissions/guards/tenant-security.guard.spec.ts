import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { TenantSecurityGuard } from '../../../../../access/permissions/guards/tenant-security.guard.js';

describe('TenantSecurityGuard', () => {
  let guard: TenantSecurityGuard;
  let reflector: Reflector;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TenantSecurityGuard,
        {
          provide: Reflector,
          useValue: { get: jest.fn() },
        },
      ],
    }).compile();

    guard = module.get<TenantSecurityGuard>(TenantSecurityGuard);
    reflector = module.get<Reflector>(Reflector);
  });

  function createMockContext(user: any): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => ({ user }),
      }),
      getHandler: () => jest.fn(),
      getClass: () => jest.fn(),
    } as unknown as ExecutionContext;
  }

  describe('canActivate', () => {
    it('should return true when user has tenantId', () => {
      const context = createMockContext({ tenantId: 'tenant-1' });
      (reflector.get as jest.Mock).mockReturnValue(true);

      expect(guard.canActivate(context)).toBe(true);
    });

    it('should throw ForbiddenException when user has no tenantId', () => {
      const context = createMockContext({ tenantId: undefined });

      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
      expect(() => guard.canActivate(context)).toThrow('Tenant ID is required for this operation');
    });

    it('should throw ForbiddenException when user is null', () => {
      const context = createMockContext(null);

      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    });

    it('should throw ForbiddenException when user is undefined', () => {
      const context = createMockContext(undefined);

      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    });

    it('should return true when hasSecurityFilter metadata is true', () => {
      const context = createMockContext({ tenantId: 'tenant-1' });
      (reflector.get as jest.Mock).mockReturnValue(true);

      expect(guard.canActivate(context)).toBe(true);
    });

    it('refuses a handler that does not declare its data scope', () => {
      const context = createMockContext({ tenantId: 'tenant-1' });
      for (const mark of [false, undefined]) {
        (reflector.get as jest.Mock).mockReturnValue(mark);
        expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
      }
    });

    it('should check hasSecurityFilter metadata from handler', () => {
      const handler = jest.fn();
      const context = {
        switchToHttp: () => ({
          getRequest: () => ({ user: { tenantId: 'tenant-1' } }),
        }),
        getHandler: () => handler,
        getClass: () => jest.fn(),
      } as unknown as ExecutionContext;

      (reflector.get as jest.Mock).mockReturnValue(true);
      guard.canActivate(context);

      expect(reflector.get).toHaveBeenCalledWith('hasSecurityFilter', handler);
    });

    it('should throw ForbiddenException when tenantId is empty string', () => {
      const context = createMockContext({ tenantId: '' });

      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    });
  });
});
