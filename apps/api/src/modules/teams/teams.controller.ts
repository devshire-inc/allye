import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from "@nestjs/swagger";
import { I18nService } from "nestjs-i18n";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import {
  RequireRead,
  RequireWrite,
  RequireDelete,
  NoPermissionRequired,
} from "../../access/permissions/decorators/permissions.decorator.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { RequireSudo } from '../../access/permissions/decorators/sudo.decorator.js';
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { CurrentLanguage } from "../../i18n/decorators/language.decorator.js";
import { TeamsService } from "./teams.service.js";
import { CreateTeamDto } from "./dto/create-team.dto.js";
import { UpdateTeamDto } from "./dto/update-team.dto.js";
import { AuditAction, AuditEntity } from "../audit/types/audit.types.js";

@ApiTags("teams")
@ApiBearerAuth()
@UseGuards(AuthGuard, PermissionsGuard)
@Controller("teams")
export class TeamsController {
  constructor(
    private readonly service: TeamsService,
    private readonly i18n: I18nService,
  ) {}

  @Get()
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({ summary: "List teams for the current tenant" })
  list(
    @Request() req: any,
    @Query('include_deleted') includeDeleted?: string,
  ) {
    const tenantId = req.user.tenantId as string;
    if (includeDeleted === 'true') {
      return this.service.listAll(tenantId);
    }
    return this.service.list(tenantId);
  }

  @Get('summary')
  @NoPermissionRequired('tenant-scoped id, name and prefix of live teams for filter dropdowns; no member data')
  @SecureByTenantId()
  @ApiOperation({ summary: 'List teams summary for filters (no permission required)' })
  summary(@Request() req: any) {
    const tenantId = req.user.tenantId as string;
    return this.service.listSummary(tenantId);
  }

  @Get(":id")
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({ summary: "Get team by ID" })
  get(@Param("id") id: string, @Request() req: any) {
    const tenantId = req.user.tenantId as string;
    return this.service.getById(tenantId, id);
  }

  @Post()
  @RequireWrite(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({ summary: "Create a new team" })
  @ApiBody({ type: CreateTeamDto })
  async create(
    @Body() dto: CreateTeamDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    const team = await this.service.create(tenantId, dto, req.user.userId);
    const message = await this.i18n.translate("teams.created", { lang });
    return { message, team };
  }

  @Patch(":id")
  @RequireWrite(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({ summary: "Update team" })
  async update(
    @Param("id") id: string,
    @Body() dto: UpdateTeamDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    const team = await this.service.update(tenantId, id, dto);
    const message = await this.i18n.translate("teams.updated", { lang });
    return { message, team };
  }

  @Delete(":id")
  @RequireDelete(ClientModule.ACCESS_MANAGEMENT)
  @RequireSudo()
  @SecureByTenantId()
  @ApiOperation({ summary: "Delete team" })
  async delete(
    @Param("id") id: string,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    await this.service.delete(tenantId, id);
    const message = await this.i18n.translate("teams.deleted", { lang });
    return { message };
  }
}
