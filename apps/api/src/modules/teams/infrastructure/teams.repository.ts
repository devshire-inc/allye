import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { answerPlanBusy } from "../../../common/plan-limits/plan-limits.service.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { CreateTeamDto } from "../dto/create-team.dto.js";
import { UpdateTeamDto } from "../dto/update-team.dto.js";
import { MEMBERSHIP_HERE, personHere } from "../../users/infrastructure/users.repository.js";

@Injectable()
export class TeamsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** With `creatorId` the team and its first member are written together (ALY-310 AC-07). */
  async create(tenantId: string, dto: CreateTeamDto, creatorId?: string, db: Prisma.TransactionClient = this.prisma) {
    return db.team.create({
      data: {
        tenant_id: tenantId,
        name: dto.name,
        description: dto.description,
        prefix: dto.prefix,
        ...(creatorId ? { members: { create: { user_id: creatorId } } } : {}),
      },
    });
  }

  /** The same write after `assertRoom`, in one transaction; what `assertRoom` throws creates nothing. */
  async createWithRoom(
    tenantId: string,
    dto: CreateTeamDto,
    creatorId: string | undefined,
    assertRoom: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    return answerPlanBusy(() =>
      this.prisma.$transaction(async (tx) => {
        await assertRoom(tx);
        return this.create(tenantId, dto, creatorId, tx);
      }),
    );
  }

  async findByPrefix(tenantId: string, prefix: string) {
    return this.prisma.team.findFirst({
      where: { tenant_id: tenantId, prefix, deleted_at: null },
    });
  }

  async findByName(tenantId: string, name: string) {
    return this.prisma.team.findFirst({
      where: { tenant_id: tenantId, name, deleted_at: null },
    });
  }

  async incrementKeyNumber(teamId: string) {
    return this.prisma.team.update({
      where: { id: teamId },
      data: { next_key_number: { increment: 1 } },
    });
  }

  async getNextKeyNumber(teamId: string): Promise<number> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { next_key_number: true, prefix: true },
    });
    return team?.next_key_number ?? 1;
  }

  /** The members as this organization sees them: a pending person as typed in the invite (ALY-332 AC-10, BR-02). */
  async findById(tenantId: string, id: string) {
    const team = await this.prisma.team.findFirst({
      where: { id, tenant_id: tenantId, deleted_at: null },
      include: {
        members: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                status: true,
                tenant_users: { where: { tenant_id: tenantId }, select: MEMBERSHIP_HERE },
              },
            },
          },
        },
      },
    });
    if (!team) return null;
    const members = team.members.map(({ user: { tenant_users, ...account }, ...member }) => {
      const { id: userId, name, email } = personHere(account, tenant_users);
      return { ...member, user: { id: userId, name, email } };
    });
    return { ...team, members };
  }

  async listSummary(tenantId: string) {
    return this.prisma.team.findMany({
      where: { tenant_id: tenantId, deleted_at: null },
      select: { id: true, name: true, prefix: true },
      orderBy: { name: 'asc' },
    });
  }

  async list(tenantId: string) {
    return this.prisma.team.findMany({
      where: { tenant_id: tenantId, deleted_at: null },
      include: {
        _count: {
          select: {
            members: true,
          },
        },
      },
      orderBy: { name: "asc" },
    });
  }

  async listIncludingDeleted(tenantId: string) {
    return this.prisma.team.findMany({
      where: { tenant_id: tenantId },
      include: {
        _count: {
          select: {
            members: true,
          },
        },
      },
      orderBy: [{ deleted_at: "asc" }, { name: "asc" }],
    });
  }

  async update(tenantId: string, id: string, dto: UpdateTeamDto) {
    return this.prisma.team.update({
      where: { id, tenant_id: tenantId },
      data: {
        name: dto.name,
        description: dto.description,
        prefix: dto.prefix,
        updated_at: new Date(),
      },
    });
  }

  async delete(tenantId: string, id: string) {
    return this.prisma.team.update({
      where: { id, tenant_id: tenantId },
      data: { deleted_at: new Date() },
    });
  }
}
