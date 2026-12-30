import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import { Tenant, TenantSettings } from "@prisma/client";

@Injectable()
export class OrganizationRepository {
  constructor(private readonly db: PrismaService) {}

  async findByTenantId(tenantId: string): Promise<TenantSettings | null> {
    return this.db.tenantSettings.findUnique({
      where: { tenant_id: tenantId },
    });
  }

  async upsert(
    tenantId: string,
    data: Partial<Pick<TenantSettings, "cascade_status_move">>,
  ): Promise<TenantSettings> {
    return this.db.tenantSettings.upsert({
      where: { tenant_id: tenantId },
      create: {
        tenant_id: tenantId,
        ...data,
      },
      update: {
        ...data,
        updated_at: new Date(),
      },
    });
  }

  async findTenantById(tenantId: string): Promise<Partial<Tenant> | null> {
    return this.db.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        name: true,
        description: true,
        type: true,
        status: true,
        mfa_required: true,
        created_at: true,
        updated_at: true,
      },
    });
  }

  async updateTenant(
    tenantId: string,
    data: Partial<Pick<Tenant, "name" | "description" | "mfa_required">>,
  ): Promise<Partial<Tenant>> {
    return this.db.tenant.update({
      where: { id: tenantId },
      data: {
        ...data,
        updated_at: new Date(),
      },
      select: {
        id: true,
        name: true,
        description: true,
        type: true,
        status: true,
        mfa_required: true,
        created_at: true,
        updated_at: true,
      },
    });
  }
}
