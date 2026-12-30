import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { TeamRole } from '@prisma/client';
import { findTeamInTenant, isMemberOrInvited } from '../domain/team-in-tenant.js';
import { MEMBERSHIP_HERE, personHere } from '../../users/infrastructure/users.repository.js';

/** A team member's user as the caller's organization sees them (ALY-305 AC-10, ALY-332 AC-10): same fields, seen from there. */
const memberUser = (tenantId: string) => ({
  select: {
    id: true,
    name: true,
    email: true,
    status: true,
    tenant_users: { where: { tenant_id: tenantId }, select: MEMBERSHIP_HERE },
  },
});

function asSeenHere<U extends { status: string; tenant_users: Array<{ status?: string | null }> }, M extends { user: U }>(member: M) {
  const { tenant_users, ...user } = member.user;
  return { ...member, user: personHere(user, tenant_users) };
}

@Injectable()
export class TeamMembersRepository {
  constructor(private readonly prisma: PrismaService) {}

  findTeamInTenant(tenantId: string, teamId: string) {
    return findTeamInTenant(this.prisma, tenantId, teamId);
  }

  isMemberOrInvited(tenantId: string, userId: string) {
    return isMemberOrInvited(this.prisma, tenantId, userId);
  }

  async findByTeam(tenantId: string, teamId: string) {
    const members = await this.prisma.teamMember.findMany({
      where: { team_id: teamId },
      include: { user: memberUser(tenantId) },
      orderBy: { created_at: 'asc' },
    });
    return members.map(asSeenHere);
  }

  async findByUser(userId: string) {
    return this.prisma.teamMember.findMany({
      where: { user_id: userId },
      include: {
        team: {
          select: { id: true, name: true, description: true, prefix: true },
        },
      },
      orderBy: { created_at: 'asc' },
    });
  }

  async findOne(userId: string, teamId: string) {
    return this.prisma.teamMember.findUnique({
      where: { user_id_team_id: { user_id: userId, team_id: teamId } },
    });
  }

  async create(tenantId: string, teamId: string, userId: string, role: TeamRole = TeamRole.member) {
    const member = await this.prisma.teamMember.create({
      data: { team_id: teamId, user_id: userId, role },
      include: {
        user: memberUser(tenantId),
        team: { select: { id: true, name: true, prefix: true } },
      },
    });
    return asSeenHere(member);
  }

  async updateRole(userId: string, teamId: string, role: TeamRole) {
    return this.prisma.teamMember.update({
      where: { user_id_team_id: { user_id: userId, team_id: teamId } },
      data: { role, updated_at: new Date() },
    });
  }

  async remove(userId: string, teamId: string) {
    return this.prisma.teamMember.delete({
      where: { user_id_team_id: { user_id: userId, team_id: teamId } },
    });
  }
}
