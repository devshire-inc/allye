import { Injectable } from "@nestjs/common";
import { EpicStatus, Prisma, SpecStatus } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_PROJECT } from "../../../access/identity/open-team.js";
import { ProjectsDbClient } from "../../projects/shared/project-access.service.js";
import { parseIdOrKey } from "../../projects/shared/id-or-key.js";
import { findLegacyTarget } from "../../projects/shared/legacy-key.js";
import { PageRequest } from "../../projects/shared/pagination.dto.js";
import { projectTeamSelect } from "../../projects/infrastructure/projects.repository.js";

export const epicProjectSelect = { id: true, key: true, team_id: true, status: true, team: { select: projectTeamSelect } } as const;

/** Team label of the epic's project (ALY-15 BR-05). */
const epicTeamInclude = { project: { select: { team: { select: projectTeamSelect } } } } as const;

export const epicSpecSummarySelect = {
  id: true,
  key: true,
  title: true,
  status: true,
  type: true,
  priority: true,
  owner: { select: { id: true, name: true } },
} as const;

/** Prisma queries of epics. Every query is scoped by tenant. */
@Injectable()
export class EpicsRepository {
  constructor(private readonly db: PrismaService) {}

  async list(tenantId: string, projectId: string, statuses: EpicStatus[] | undefined, page: PageRequest) {
    const where: Prisma.EpicWhereInput = {
      tenant_id: tenantId,
      project_id: projectId,
      ...(statuses?.length ? { status: { in: statuses } } : {}),
    };
    const [items, total] = await Promise.all([
      this.db.epic.findMany({
        where,
        include: epicTeamInclude,
        orderBy: [{ position: "asc" }, { created_at: "asc" }],
        take: page.limit,
        skip: page.offset,
      }),
      this.db.epic.count({ where }),
    ]);
    return { items, total };
  }

  /** Epic by UUID or key; a missed key falls back to the legacy work-item map. */
  async findByIdOrKey(tenantId: string, idOrKey: string) {
    const include = { project: { select: epicProjectSelect } };
    const found = await this.db.epic.findFirst({
      where: { tenant_id: tenantId, ...parseIdOrKey(idOrKey), project: OPEN_PROJECT },
      include,
    });
    if (found) return found;
    const legacy = await findLegacyTarget(this.db, tenantId, idOrKey, ["epic"]);
    return legacy
      ? this.db.epic.findFirst({ where: { tenant_id: tenantId, id: legacy.target_id, project: OPEN_PROJECT }, include })
      : null;
  }

  async findById(client: ProjectsDbClient, tenantId: string, id: string) {
    return client.epic.findFirst({
      where: { id, tenant_id: tenantId },
      include: { project: { select: epicProjectSelect } },
    });
  }

  /** Row lock on the epic (lock order: project → epic → spec → task). */
  async lock(tx: Prisma.TransactionClient, epicId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM epics WHERE id = ${epicId} FOR UPDATE`;
  }

  /** Statuses of the non-deleted specs of each epic (one query). */
  async specStatusesByEpic(client: ProjectsDbClient, tenantId: string, epicIds: string[]) {
    const map = new Map<string, SpecStatus[]>();
    if (epicIds.length === 0) return map;
    const rows = await client.spec.findMany({
      where: { tenant_id: tenantId, epic_id: { in: epicIds }, deleted_at: null },
      select: { epic_id: true, status: true },
    });
    for (const row of rows) {
      if (!row.epic_id) continue;
      const list = map.get(row.epic_id) ?? [];
      list.push(row.status);
      map.set(row.epic_id, list);
    }
    return map;
  }

  async specsOfEpic(tenantId: string, epicId: string) {
    return this.db.spec.findMany({
      where: { tenant_id: tenantId, epic_id: epicId, deleted_at: null },
      select: epicSpecSummarySelect,
      orderBy: [{ created_at: "asc" }],
    });
  }

  async openSpecsOfEpic(client: ProjectsDbClient, tenantId: string, epicId: string) {
    return client.spec.findMany({
      where: {
        tenant_id: tenantId,
        epic_id: epicId,
        deleted_at: null,
        status: { notIn: [SpecStatus.done, SpecStatus.cancelled] },
      },
      select: { key: true, title: true, status: true },
      orderBy: [{ created_at: "asc" }],
    });
  }

  async create(tx: ProjectsDbClient, data: Prisma.EpicUncheckedCreateInput) {
    return tx.epic.create({ data, include: epicTeamInclude });
  }

  async update(tx: ProjectsDbClient, id: string, data: Prisma.EpicUncheckedUpdateInput) {
    return tx.epic.update({ where: { id }, data });
  }
}
