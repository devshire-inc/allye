import { Injectable } from "@nestjs/common";
import { OrganizationRepository } from "./infrastructure/organization.repository.js";
import { UpdateTenantSettingsDto } from "./dto/update-tenant-settings.dto.js";
import { UpdateTenantDto } from "./dto/update-tenant.dto.js";
import { UpdateMfaDto } from "./dto/update-mfa.dto.js";
import { PlanType, Tenant, TenantSettings } from "@prisma/client";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { PlanLimitsService, type PlanUsageLine } from "../../common/plan-limits/plan-limits.service.js";

/** The usage answer (ALY-342 D-02): always the eight limits, in the order of PLAN_FEATURES. */
export interface OrganizationUsage {
  plan: { name: string; type: PlanType };
  limits: Array<PlanUsageLine & { scope: "organization" | "user"; unit: "count" | "mb" }>;
}

@Injectable()
export class OrganizationService {
  constructor(
    private readonly repository: OrganizationRepository,
    private readonly planLimits: PlanLimitsService,
  ) {}

  /** The tokens are those of `userId`; everything else is of the whole organization. */
  async getUsage(tenantId: string, userId: string): Promise<OrganizationUsage> {
    const plan = await this.planLimits.readPlan(tenantId);
    const lines = await this.planLimits.readUsage(tenantId, userId);
    return {
      plan,
      limits: lines.map(({ feature, used, limit }) => ({
        feature,
        scope: feature === PLAN_FEATURES.MAX_PATS ? "user" : "organization",
        unit: feature === PLAN_FEATURES.STORAGE_MB ? "mb" : "count",
        used,
        limit,
      })),
    };
  }

  async getSettings(tenantId: string): Promise<TenantSettings> {
    const settings = await this.repository.findByTenantId(tenantId);
    if (settings) return settings;

    // Create default settings if none exist
    return this.repository.upsert(tenantId, {});
  }

  async updateSettings(
    tenantId: string,
    dto: UpdateTenantSettingsDto,
  ): Promise<TenantSettings> {
    return this.repository.upsert(tenantId, dto);
  }

  async getTenant(tenantId: string): Promise<Partial<Tenant> | null> {
    return this.repository.findTenantById(tenantId);
  }

  async updateTenant(
    tenantId: string,
    dto: UpdateTenantDto,
  ): Promise<Partial<Tenant>> {
    return this.repository.updateTenant(tenantId, dto);
  }

  async updateMfa(
    tenantId: string,
    dto: UpdateMfaDto,
  ): Promise<Partial<Tenant>> {
    return this.repository.updateTenant(tenantId, {
      mfa_required: dto.mfa_required,
    });
  }
}
