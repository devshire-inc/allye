import { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import { AuditInterceptor } from '../../../../../modules/audit/interceptors/audit.interceptor.js';
import { AuditService } from '../../../../../modules/audit/audit.service.js';
import { AUDITABLE_KEY } from '../../../../../modules/audit/decorators/auditable.decorator.js';
import { AuditAction, AuditEntity } from '../../../../../modules/audit/types/audit.types.js';
import { LoggerService } from '../../../../../common/logging/logger.service.js';

// Mock LoggerService static methods
jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

describe('AuditInterceptor', () => {
  let interceptor: AuditInterceptor;
  let reflector: { get: jest.Mock };
  let auditService: { createAuditLog: jest.Mock };

  beforeEach(async () => {
    reflector = { get: jest.fn() };
    auditService = { createAuditLog: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditInterceptor,
        { provide: Reflector, useValue: reflector },
        { provide: AuditService, useValue: auditService },
      ],
    }).compile();

    interceptor = module.get<AuditInterceptor>(AuditInterceptor);
  });

  function createMockContext(overrides: {
    user?: any;
    method?: string;
    url?: string;
    path?: string;
    body?: any;
    params?: any;
    ip?: string;
    headers?: Record<string, string>;
    auditEntityId?: string;
    route?: any;
  } = {}): ExecutionContext {
    const handler = jest.fn();
    return {
      switchToHttp: () => ({
        getRequest: () => ({
          user: overrides.user || { userId: 'user-1', tenantId: 'tenant-1' },
          method: overrides.method || 'GET',
          url: overrides.url || '/api/test',
          route: overrides.route || { path: '/api/test' },
          body: overrides.body || {},
          params: overrides.params || {},
          ip: overrides.ip || '192.168.1.1',
          headers: overrides.headers || { 'user-agent': 'Jest' },
          connection: { remoteAddress: '127.0.0.1' },
          auditEntityId: overrides.auditEntityId,
        }),
      }),
      getHandler: () => handler,
    } as unknown as ExecutionContext;
  }

  function createMockCallHandler(responseData: any = {}): CallHandler {
    return { handle: () => of(responseData) };
  }

  function createErrorCallHandler(error: Error): CallHandler {
    return { handle: () => throwError(() => error) };
  }

  describe('when @Auditable is not set', () => {
    it('should skip auditing and pass through', (done) => {
      reflector.get.mockReturnValue(undefined);
      const context = createMockContext();
      const next = createMockCallHandler({ data: 'test' });

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'test' });
          expect(auditService.createAuditLog).not.toHaveBeenCalled();
          done();
        },
      });
    });
  });

  describe('when @Auditable is set', () => {
    const auditMetadata = {
      action: AuditAction.CREATE_USER,
      entity: AuditEntity.USER,
      description: 'Create new user',
      includeNewValues: true,
    };

    beforeEach(() => {
      reflector.get.mockReturnValue(auditMetadata);
    });

    it('should log audit on successful response', (done) => {
      const context = createMockContext({
        user: { userId: 'user-1', tenantId: 'tenant-1' },
        method: 'POST',
        body: { name: 'New User', email: 'new@test.com' },
      });
      const next = createMockCallHandler({ data: { id: 'created-1' } });

      interceptor.intercept(context, next).subscribe({
        next: () => {
          // Give async createAuditLog time to be called
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                action: AuditAction.CREATE_USER,
                entity: AuditEntity.USER,
                user_id: 'user-1',
                tenant_id: 'tenant-1',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should extract entity_id from response data', (done) => {
      const context = createMockContext({ method: 'POST' });
      const next = createMockCallHandler({ data: { id: 'entity-created-1' } });

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                entity_id: 'entity-created-1',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should extract entity_id from params.id for updates', (done) => {
      const context = createMockContext({
        method: 'PATCH',
        params: { id: 'update-entity-1' },
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                entity_id: 'update-entity-1',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should extract entity_id from auditEntityId on request', (done) => {
      const context = createMockContext({
        method: 'PUT',
        auditEntityId: 'custom-entity-id',
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                entity_id: 'custom-entity-id',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should sanitize sensitive fields in new_values', (done) => {
      const context = createMockContext({
        method: 'POST',
        body: {
          name: 'User',
          password: 'secret123',
          apiKey: 'my-key',
        },
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            const call = auditService.createAuditLog.mock.calls[0][0];
            const newValues = JSON.parse(call.new_values);
            expect(newValues.name).toBe('User');
            expect(newValues.password).toBe('[REDACTED]');
            done();
          }, 10);
        },
      });
    });

    it('should not include new_values when includeNewValues is false', (done) => {
      reflector.get.mockReturnValue({
        action: AuditAction.DELETE_USER,
        entity: AuditEntity.USER,
        includeNewValues: false,
      });

      const context = createMockContext({
        method: 'DELETE',
        params: { id: 'del-1' },
        body: { shouldNotAppear: true },
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            const call = auditService.createAuditLog.mock.calls[0][0];
            expect(call.new_values).toBeUndefined();
            done();
          }, 10);
        },
      });
    });

    it('should include ip_address and user_agent', (done) => {
      const context = createMockContext({
        ip: '10.0.0.1',
        headers: { 'user-agent': 'Mozilla/5.0' },
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                ip_address: '10.0.0.1',
                user_agent: 'Mozilla/5.0',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should include resource as method + path', (done) => {
      const context = createMockContext({
        method: 'POST',
        route: { path: '/api/users' },
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                resource: 'POST /api/users',
              }),
            );
            done();
          }, 10);
        },
      });
    });
  });

  describe('error handling', () => {
    const auditMetadata = {
      action: AuditAction.CREATE_USER,
      entity: AuditEntity.USER,
      description: 'Create user',
    };

    beforeEach(() => {
      reflector.get.mockReturnValue(auditMetadata);
    });

    it('should log failed action on error and re-throw', (done) => {
      const context = createMockContext({ method: 'POST' });
      const error = new Error('Validation failed');
      const next = createErrorCallHandler(error);

      interceptor.intercept(context, next).subscribe({
        error: (err) => {
          expect(err).toBe(error);
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                action: AuditAction.CREATE_USER,
              }),
            );
            // Metadata should contain error message
            const call = auditService.createAuditLog.mock.calls[0][0];
            const metadata = JSON.parse(call.metadata);
            expect(metadata.success).toBe(false);
            expect(metadata.error).toBe('Validation failed');
            done();
          }, 10);
        },
      });
    });

    it('should map LOGIN to LOGIN_FAILED on error', (done) => {
      reflector.get.mockReturnValue({
        action: AuditAction.LOGIN,
        entity: AuditEntity.AUTH_SESSION,
      });

      const context = createMockContext({ method: 'POST' });
      const error = new Error('Invalid credentials');
      const next = createErrorCallHandler(error);

      interceptor.intercept(context, next).subscribe({
        error: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                action: AuditAction.LOGIN_FAILED,
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should keep original action for non-mapped failed actions', (done) => {
      reflector.get.mockReturnValue({
        action: AuditAction.DELETE_USER,
        entity: AuditEntity.USER,
      });

      const context = createMockContext({
        method: 'DELETE',
        params: { id: 'del-1' },
      });
      const error = new Error('Not found');
      const next = createErrorCallHandler(error);

      interceptor.intercept(context, next).subscribe({
        error: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                action: AuditAction.DELETE_USER,
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should not fail if createAuditLog throws on success path', (done) => {
      auditService.createAuditLog.mockRejectedValue(new Error('DB down'));

      const context = createMockContext({ method: 'POST' });
      const next = createMockCallHandler({ data: { id: '1' } });

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          // Should still return the response
          expect(val).toEqual({ data: { id: '1' } });
          setTimeout(() => {
            // LoggerService.logError should be called for the audit failure
            expect(LoggerService.logError).toHaveBeenCalledWith(
              'Failed to create audit log on success',
              expect.any(Object),
            );
            done();
          }, 10);
        },
      });
    });

    it('should not fail if createAuditLog throws on error path', (done) => {
      auditService.createAuditLog.mockRejectedValue(new Error('DB down'));

      const context = createMockContext({ method: 'POST' });
      const error = new Error('Original error');
      const next = createErrorCallHandler(error);

      interceptor.intercept(context, next).subscribe({
        error: (err) => {
          // Should re-throw the original error, not the audit error
          expect(err.message).toBe('Original error');
          setTimeout(() => {
            expect(LoggerService.logError).toHaveBeenCalledWith(
              'Failed to create audit log on error',
              expect.any(Object),
            );
            done();
          }, 10);
        },
      });
    });
  });

  describe('extractUserDataFromResponse', () => {
    const auditMetadata = {
      action: AuditAction.SIGNUP,
      entity: AuditEntity.USER,
    };

    beforeEach(() => {
      reflector.get.mockReturnValue(auditMetadata);
    });

    it('should prefer JWT user data over response data', (done) => {
      const context = createMockContext({
        user: { userId: 'jwt-user', tenantId: 'jwt-tenant' },
        method: 'POST',
      });
      const next = createMockCallHandler({
        data: {
          user: { id: 'response-user' },
          tenant: { id: 'response-tenant' },
        },
      });

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                user_id: 'jwt-user',
                tenant_id: 'jwt-tenant',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should extract user data from response for unauthenticated operations (signup)', (done) => {
      const context = createMockContext({
        user: {}, // no userId
        method: 'POST',
      });
      const next = createMockCallHandler({
        data: {
          user: { id: 'new-user-id' },
          tenant: { id: 'new-tenant-id', type: 'enterprise' },
        },
      });

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                user_id: 'new-user-id',
                tenant_id: 'new-tenant-id',
              }),
            );
            done();
          }, 10);
        },
      });
    });
  });

  describe('extractEntityId for specific entity types', () => {
    it('should use userId as entity_id for USER entity without other IDs', (done) => {
      reflector.get.mockReturnValue({
        action: AuditAction.LOGIN,
        entity: AuditEntity.USER,
      });

      const context = createMockContext({
        user: { userId: 'user-entity-id', tenantId: 'tenant-1' },
        method: 'POST',
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                entity_id: 'user-entity-id',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should use tenantId as entity_id for TENANT entity', (done) => {
      reflector.get.mockReturnValue({
        action: AuditAction.UPDATE_TENANT,
        entity: AuditEntity.TENANT,
      });

      const context = createMockContext({
        user: { userId: 'user-1', tenantId: 'tenant-entity-id' },
        method: 'PATCH',
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                entity_id: 'tenant-entity-id',
              }),
            );
            done();
          }, 10);
        },
      });
    });

    it('should use responseData.id as fallback entity_id', (done) => {
      reflector.get.mockReturnValue({
        action: AuditAction.CREATE_MEMORY,
        entity: AuditEntity.MEMORY,
      });

      const context = createMockContext({
        method: 'POST',
      });
      const next = createMockCallHandler({ id: 'direct-id' });

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            expect(auditService.createAuditLog).toHaveBeenCalledWith(
              expect.objectContaining({
                entity_id: 'direct-id',
              }),
            );
            done();
          }, 10);
        },
      });
    });
  });

  describe('data sanitization', () => {
    const auditMetadata = {
      action: AuditAction.CREATE_USER,
      entity: AuditEntity.USER,
      includeNewValues: true,
    };

    beforeEach(() => {
      reflector.get.mockReturnValue(auditMetadata);
    });

    it('should redact fields containing "password"', (done) => {
      const context = createMockContext({
        method: 'POST',
        body: { name: 'Test', password: 'secret', newPassword: 'newsecret' },
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            const call = auditService.createAuditLog.mock.calls[0][0];
            const newValues = JSON.parse(call.new_values);
            expect(newValues.password).toBe('[REDACTED]');
            expect(newValues.name).toBe('Test');
            done();
          }, 10);
        },
      });
    });

    it('should recursively sanitize nested objects', (done) => {
      const context = createMockContext({
        method: 'POST',
        body: {
          user: { name: 'Test', authToken: 'secret-token' },
        },
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            const call = auditService.createAuditLog.mock.calls[0][0];
            const newValues = JSON.parse(call.new_values);
            expect(newValues.user.name).toBe('Test');
            // authToken contains 'auth' which is in sensitiveFields
            expect(newValues.user.authToken).toBe('[REDACTED]');
            done();
          }, 10);
        },
      });
    });

    it('should handle non-object data in sanitization', (done) => {
      const context = createMockContext({
        method: 'POST',
        body: 'simple string body',
      });
      const next = createMockCallHandler({});

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            const call = auditService.createAuditLog.mock.calls[0][0];
            const newValues = JSON.parse(call.new_values);
            expect(newValues).toBe('simple string body');
            done();
          }, 10);
        },
      });
    });
  });

  describe('metadata', () => {
    beforeEach(() => {
      reflector.get.mockReturnValue({
        action: AuditAction.CREATE_USER,
        entity: AuditEntity.USER,
        description: 'Create user description',
      });
    });

    it('should include duration, success flag, and description in metadata', (done) => {
      const context = createMockContext({ method: 'POST' });
      const next = createMockCallHandler({ data: { id: '1' } });

      interceptor.intercept(context, next).subscribe({
        next: () => {
          setTimeout(() => {
            const call = auditService.createAuditLog.mock.calls[0][0];
            const metadata = JSON.parse(call.metadata);
            expect(metadata.success).toBe(true);
            expect(metadata.description).toBe('Create user description');
            expect(typeof metadata.duration_ms).toBe('number');
            expect(typeof metadata.request_size).toBe('number');
            expect(typeof metadata.response_size).toBe('number');
            done();
          }, 10);
        },
      });
    });
  });

  describe('audit write failure log (ALY-299 AC-05, BR-02)', () => {
    const user = { userId: 'user-1', tenantId: 'tenant-1' };

    beforeEach(() => {
      reflector.get.mockReturnValue({ action: AuditAction.CREATE_USER, entity: AuditEntity.USER, description: 'x' });
      auditService.createAuditLog.mockRejectedValue(new Error('write failed'));
      (LoggerService.logError as jest.Mock).mockClear();
    });

    const loggedUser = async (message: string) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const call = (LoggerService.logError as jest.Mock).mock.calls.find(([m]) => m === message);
      return call?.[1].user;
    };

    it('logs the real userId when the request succeeded', (done) => {
      interceptor.intercept(createMockContext({ user }), createMockCallHandler({})).subscribe({
        complete: () => {
          loggedUser('Failed to create audit log on success').then((logged) => {
            expect(logged).toEqual({ id: 'user-1', tenantId: 'tenant-1' });
            done();
          }).catch(done);
        },
      });
    });

    it('logs the real userId when the request failed', (done) => {
      interceptor.intercept(createMockContext({ user }), createErrorCallHandler(new Error('boom'))).subscribe({
        error: () => {
          loggedUser('Failed to create audit log on error').then((logged) => {
            expect(logged).toEqual({ id: 'user-1', tenantId: 'tenant-1' });
            done();
          }).catch(done);
        },
      });
    });
  });
});
