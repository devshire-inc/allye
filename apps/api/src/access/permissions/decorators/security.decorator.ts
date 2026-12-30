import { SetMetadata } from '@nestjs/common';

export const SECURITY_METADATA_KEY = 'hasSecurityFilter';

/**
 * Marks a handler that limits its data itself; TenantSecurityGuard refuses a handler without a mark.
 * 
 * @example
 * @SecureEndpoint()
 * @Get()
 * list(@Request() req: any) {
 *   const tenantId = req.user.tenantId;
 *   return this.service.listByTenant(tenantId);
 * }
 */
export const SecureEndpoint = () => SetMetadata(SECURITY_METADATA_KEY, true);

/**
 * Marks a handler that filters by the user of the request (memories).
 * 
 * @example
 * @SecureByUserId()
 * @Get()
 * list(@Request() req: any) {
 *   const userId = req.user.userId;
 *   return this.service.listByUserId(userId);
 * }
 */
export const SecureByUserId = () => SetMetadata(SECURITY_METADATA_KEY, true);

/**
 * Marks a handler that filters by the organization of the request (skills, projects, ...).
 * 
 * @example
 * @SecureByTenantId()
 * @Get()
 * list(@Request() req: any) {
 *   const tenantId = req.user.tenantId;
 *   return this.service.listByTenant(tenantId);
 * }
 */
export const SecureByTenantId = () => SetMetadata(SECURITY_METADATA_KEY, true);
