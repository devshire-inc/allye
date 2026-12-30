import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";

export interface MissionRefLookup {
  tenantId: string;
  key: string;
  teamIds: readonly string[];
  /** `projects:manage` overrides the team rule, like the projects module. */
  canManageProjects: boolean;
}

/**
 * Prisma queries only. A key exists for the caller when the spec (or the task's spec) lives in a
 * live project of the tenant, whose team is live and either one of the caller's teams or the caller
 * holds `projects:manage` (same read predicate as the projects module and the kb policy).
 */
@Injectable()
export class MissionRefRepository {
  constructor(private readonly prisma: PrismaService) {}

  private projectFilter(lookup: MissionRefLookup) {
    return {
      tenant_id: lookup.tenantId,
      deleted_at: null,
      team: { deleted_at: null },
      ...(lookup.canManageProjects ? {} : { team_id: { in: [...lookup.teamIds] } }),
    };
  }

  async specExists(lookup: MissionRefLookup): Promise<boolean> {
    const row = await this.prisma.spec.findFirst({
      where: { tenant_id: lookup.tenantId, key: lookup.key, deleted_at: null, project: this.projectFilter(lookup) },
      select: { id: true },
    });
    return row !== null;
  }

  async taskExists(lookup: MissionRefLookup): Promise<boolean> {
    const row = await this.prisma.task.findFirst({
      where: {
        tenant_id: lookup.tenantId,
        key: lookup.key,
        spec: { deleted_at: null },
        project: this.projectFilter(lookup),
      },
      select: { id: true },
    });
    return row !== null;
  }
}
