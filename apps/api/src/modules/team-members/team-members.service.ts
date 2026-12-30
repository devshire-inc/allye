import { Injectable, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { callerManagesAccess } from '../../access/permissions/access-groups/infrastructure/access-manager-protection.js';
import { TeamMembersRepository } from './infrastructure/team-members.repository.js';
import { TeamRole } from '@prisma/client';
import { invalidateUserContext } from '../../common/cache/user-context.cache.js';
import { LoggerService } from '../../common/logging/logger.service.js';

@Injectable()
export class TeamMembersService {
  constructor(private readonly repository: TeamMembersRepository) {}

  /**
   * Tenant boundary (ALY-152): the only branch before the 404, so a team of another tenant,
   * a deleted team and an unknown id fail through the same lookup, throw and body. Logs the
   * caller's ids only, never the requested team id.
   */
  private async assertTeamInTenant(
    route: string,
    tenantId: string,
    callerUserId: string,
    teamId: string,
  ): Promise<void> {
    const team = await this.repository.findTeamInTenant(tenantId, teamId);
    if (!team) {
      LoggerService.logWarn('team-members: team outside caller tenant', {
        data: { route },
        tenant: { id: tenantId },
        user: { id: callerUserId },
      });
      throw new NotFoundException('teams.not_found');
    }
  }

  private async assertMemberOrInvited(tenantId: string, userId: string): Promise<void> {
    if (!(await this.repository.isMemberOrInvited(tenantId, userId))) {
      throw new NotFoundException('users.not_found_in_tenant');
    }
  }

  async findByTeam(tenantId: string, callerUserId: string, teamId: string) {
    await this.assertTeamInTenant('GET /teams/:teamId/members', tenantId, callerUserId, teamId);
    const members = await this.repository.findByTeam(tenantId, teamId);
    return { members };
  }

  async findByUser(userId: string) {
    const teams = await this.repository.findByUser(userId);
    return { teams };
  }

  async addMember(
    tenantId: string,
    callerUserId: string,
    teamId: string,
    userId: string,
    role: string = 'member',
    callerPermissions?: readonly string[],
  ) {
    await this.assertTeamInTenant('POST /teams/:teamId/members', tenantId, callerUserId, teamId);
    // The right to add members is not a right to join any team oneself.
    if (callerUserId === userId && !callerManagesAccess(callerPermissions)) {
      throw new ForbiddenException({ code: 'SELF_TEAM_ADD_NOT_ALLOWED', message: 'Ask an administrator to add you to this team.' });
    }
    await this.assertMemberOrInvited(tenantId, userId);
    const existing = await this.repository.findOne(userId, teamId);
    if (existing) {
      throw new ConflictException('User is already a member of this team');
    }
    const member = await this.repository.create(tenantId, teamId, userId, role as TeamRole);
    invalidateUserContext(userId);
    return member;
  }

  async updateRole(
    tenantId: string,
    callerUserId: string,
    teamId: string,
    userId: string,
    role: string,
  ) {
    await this.assertTeamInTenant(
      'PATCH /teams/:teamId/members/:userId',
      tenantId,
      callerUserId,
      teamId,
    );
    await this.assertMemberOrInvited(tenantId, userId);
    const existing = await this.repository.findOne(userId, teamId);
    if (!existing) {
      throw new NotFoundException('User is not a member of this team');
    }
    const member = await this.repository.updateRole(userId, teamId, role as TeamRole);
    invalidateUserContext(userId);
    return member;
  }

  /** No target-tenant requirement: lets the team's admin remove a pre-existing cross-tenant row. */
  async removeMember(tenantId: string, callerUserId: string, teamId: string, userId: string) {
    await this.assertTeamInTenant(
      'DELETE /teams/:teamId/members/:userId',
      tenantId,
      callerUserId,
      teamId,
    );
    const existing = await this.repository.findOne(userId, teamId);
    if (!existing) {
      throw new NotFoundException('User is not a member of this team');
    }
    const removed = await this.repository.remove(userId, teamId);
    invalidateUserContext(userId);
    return removed;
  }
}
