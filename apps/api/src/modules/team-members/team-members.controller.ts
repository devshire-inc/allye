import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Request,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { AuthGuard } from '../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../access/permissions/guards/tenant-security.guard.js';
import { SecureByTenantId } from '../../access/permissions/decorators/security.decorator.js';
import { PermissionsGuard } from '../../access/permissions/guards/permissions.guard.js';
import { RequirePermissions } from '../../access/permissions/decorators/permissions.decorator.js';
import { RequireSudo } from '../../access/permissions/decorators/sudo.decorator.js';
import { TeamMembersService } from './team-members.service.js';
import { CreateTeamMemberDto } from './dto/create-team-member.dto.js';
import { UpdateTeamMemberDto } from './dto/update-team-member.dto.js';

@ApiTags('team-members')
@Controller('teams/:teamId/members')
@UseGuards(AuthGuard, TenantSecurityGuard)
@ApiBearerAuth()
export class TeamMembersController {
  constructor(private readonly service: TeamMembersService) {}

  @Get()
  @SecureByTenantId()
  @ApiOperation({ summary: 'List members of a team' })
  async findByTeam(@Request() req: any, @Param('teamId') teamId: string) {
    return this.service.findByTeam(req.user.tenantId, req.user.userId, teamId);
  }

  @Post()
  @RequireSudo()
  @SecureByTenantId()
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'access_management', action: 'insert' })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a user to a team' })
  async addMember(
    @Request() req: any,
    @Param('teamId') teamId: string,
    @Body() dto: CreateTeamMemberDto,
  ) {
    return this.service.addMember(req.user.tenantId, req.user.userId, teamId, dto.user_id, dto.role, req.user.permissions);
  }

  @Patch(':userId')
  @RequireSudo()
  @SecureByTenantId()
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'access_management', action: 'update' })
  @ApiOperation({ summary: 'Update member role' })
  async updateRole(
    @Request() req: any,
    @Param('teamId') teamId: string,
    @Param('userId') userId: string,
    @Body() dto: UpdateTeamMemberDto,
  ) {
    return this.service.updateRole(req.user.tenantId, req.user.userId, teamId, userId, dto.role);
  }

  @Delete(':userId')
  @RequireSudo()
  @SecureByTenantId()
  @UseGuards(PermissionsGuard)
  @RequirePermissions({ module: 'access_management', action: 'delete' })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a user from a team' })
  async removeMember(
    @Request() req: any,
    @Param('teamId') teamId: string,
    @Param('userId') userId: string,
  ) {
    await this.service.removeMember(req.user.tenantId, req.user.userId, teamId, userId);
  }
}
