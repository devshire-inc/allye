import { SetMetadata } from '@nestjs/common';
import { AuditAction, AuditEntity } from '../types/audit.types.js';

export const AUDITABLE_KEY = 'auditable';

export interface AuditableMetadata {
  action: AuditAction;
  entity: AuditEntity;
  description?: string;
  includeOldValues?: boolean; // Para UPDATEs
  includeNewValues?: boolean; // Para CREATEs/UPDATEs
}

/**
 * 📋 Decorator para marcar endpoints que devem ser auditados automaticamente
 * 
 * @example
 * ```typescript
 * @Post()
 * @Auditable({
 *   action: AuditAction.CREATE_USER,
 *   entity: AuditEntity.USER,
 *   description: 'New user created in tenant',
 *   includeNewValues: true
 * })
 * async create(@Body() dto: CreateUserDto) {
 *   // ...
 * }
 * ```
 */
export const Auditable = (metadata: AuditableMetadata) => SetMetadata(AUDITABLE_KEY, metadata);
