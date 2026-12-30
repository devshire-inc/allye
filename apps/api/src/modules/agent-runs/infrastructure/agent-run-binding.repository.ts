import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_PROJECT } from "../../../access/identity/open-team.js";

/**
 * Reads of the binding resolver (ALY-201.5). Every query carries tenant_id; the membership read also carries
 * user_id. Rows of any team are returned on purpose: readability is decided afterwards, in memory, by
 * ProjectAccessService (D-12), so a missing and an unreadable key take exactly the same queries.
 */

export interface BindingSpecRow {
  id: string;
  tenant_id: string;
  deleted_at: Date | null;
  project_id: string;
  project: { team_id: string; deleted_at: Date | null; team: { deleted_at: Date | null } };
}

export interface BindingTaskRow {
  id: string;
  spec_id: string;
  spec: BindingSpecRow;
}

const SPEC_SELECT = {
  id: true,
  tenant_id: true,
  deleted_at: true,
  project_id: true,
  project: { select: { team_id: true, deleted_at: true, team: { select: { deleted_at: true } } } },
} as const;

@Injectable()
export class AgentRunBindingRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Team ids of the user in the credential's tenant only (the hook principal carries no teams). */
  async findTeamIds(tenantId: string, userId: string): Promise<string[]> {
    const rows = await this.prisma.teamMember.findMany({
      where: { user_id: userId, team: { tenant_id: tenantId, deleted_at: null } },
      select: { team_id: true },
    });
    return rows.map((r) => r.team_id);
  }

  /** A live spec of the tenant by key (spec not deleted, open project), or null. */
  findSpecByKey(tenantId: string, userId: string, key: string): Promise<BindingSpecRow | null> {
    void userId;
    return this.prisma.spec.findFirst({
      where: { tenant_id: tenantId, key, deleted_at: null, project: OPEN_PROJECT },
      select: SPEC_SELECT,
    });
  }

  /** A task of the tenant by key whose spec and project are live, with that spec; or null. */
  findTaskByKey(tenantId: string, userId: string, key: string): Promise<BindingTaskRow | null> {
    void userId;
    return this.prisma.task.findFirst({
      where: { tenant_id: tenantId, key, spec: { deleted_at: null }, project: OPEN_PROJECT },
      select: { id: true, spec_id: true, spec: { select: SPEC_SELECT } },
    });
  }
}
