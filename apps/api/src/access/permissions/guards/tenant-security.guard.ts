import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SECURITY_METADATA_KEY } from '../decorators/security.decorator.js';

/**
 * Refuses a request without an organization, and a handler that does not declare how it limits its data
 * (@SecureByTenantId, @SecureByUserId or @SecureEndpoint).
 */
@Injectable()
export class TenantSecurityGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest();
    if (!user?.tenantId) {
      throw new ForbiddenException('Tenant ID is required for this operation');
    }
    if (this.reflector.get<boolean>(SECURITY_METADATA_KEY, context.getHandler()) !== true) {
      throw new ForbiddenException('This operation does not declare its data scope');
    }
    return true;
  }
}
