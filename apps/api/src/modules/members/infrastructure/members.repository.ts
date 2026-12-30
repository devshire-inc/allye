import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { OPEN_TEAM } from '../../../access/identity/open-team.js';

export interface MemberListFilters {
  teamId?: string;
  query?: string;
  limit?: number;
  offset?: number;
}

@Injectable()
export class MembersRepository {
  constructor(private readonly prisma: PrismaService) {}

  async list(tenantId: string, filters: MemberListFilters = {}) {
    const { teamId, query, limit = 100, offset = 0 } = filters;

    const where: any = {
      tenant_id: tenantId,
      status: 'active',
    };

    if (teamId) {
      where.user = {
        team_members: {
          some: { team_id: teamId, team: OPEN_TEAM },
        },
      };
    }

    if (query) {
      where.OR = [
        { name: { contains: query, mode: 'insensitive' } },
        { email: { contains: query, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.tenantUser.findMany({
        where,
        select: {
          id: true,
          user_id: true,
          name: true,
          email: true,
        },
        orderBy: { name: 'asc' },
        take: limit,
        skip: offset,
      }),
      this.prisma.tenantUser.count({ where }),
    ]);

    const members = data.map((item) => ({
      id: item.user_id,
      name: item.name,
      email: item.email,
    }));

    return { data: members, total };
  }
}
