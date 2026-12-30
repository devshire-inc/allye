import {
  Controller,
  Get,
  Patch,
  Body,
  Request,
  HttpStatus,
  UseGuards,
} from "@nestjs/common";
import { ApiTags, ApiBearerAuth, ApiOperation } from "@nestjs/swagger";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired, RequireManage } from "../../access/permissions/decorators/permissions.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { RequireSudo } from "../../access/permissions/decorators/sudo.decorator.js";
import { OrganizationService } from "./organization.service.js";
import { UpdateTenantSettingsDto } from "./dto/update-tenant-settings.dto.js";
import { UpdateTenantDto } from "./dto/update-tenant.dto.js";
import { UpdateMfaDto } from "./dto/update-mfa.dto.js";

@ApiTags("organization")
@ApiBearerAuth()
@Controller("organization")
@UseGuards(AuthGuard, PermissionsGuard)
export class OrganizationController {
  constructor(private readonly service: OrganizationService) {}

  @Get("settings")
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "Get tenant organization settings" })
  async getSettings(@Request() req: any) {
    const settings = await this.service.getSettings(req.user.tenantId);
    return {
      statusCode: HttpStatus.OK,
      message: "Organization settings retrieved successfully",
      data: settings,
    };
  }

  @Patch("settings")
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "Update tenant organization settings" })
  async updateSettings(
    @Request() req: any,
    @Body() dto: UpdateTenantSettingsDto,
  ) {
    const settings = await this.service.updateSettings(
      req.user.tenantId,
      dto,
    );
    return {
      statusCode: HttpStatus.OK,
      message: "Organization settings updated successfully",
      data: settings,
    };
  }

  @Get("usage")
  @NoPermissionRequired(
    "every active member may see the plan, its limits and the amounts used: numbers only, for the organization of the session",
  )
  @ApiOperation({ summary: "Get the plan, its limits and what is used" })
  async getUsage(@Request() req: any) {
    const usage = await this.service.getUsage(req.user.tenantId, req.user.userId);
    return {
      statusCode: HttpStatus.OK,
      message: "Organization usage retrieved successfully",
      data: usage,
    };
  }

  @Get("tenant")
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "Get tenant organization details" })
  async getTenant(@Request() req: any) {
    const tenant = await this.service.getTenant(req.user.tenantId);
    return {
      statusCode: HttpStatus.OK,
      message: "Organization details retrieved successfully",
      data: tenant,
    };
  }

  @Patch("tenant")
  @RequireManage(ClientModule.ORGANIZATION)
  @ApiOperation({ summary: "Update tenant organization details" })
  async updateTenant(@Request() req: any, @Body() dto: UpdateTenantDto) {
    const tenant = await this.service.updateTenant(req.user.tenantId, dto);
    return {
      statusCode: HttpStatus.OK,
      message: "Organization details updated successfully",
      data: tenant,
    };
  }

  @Patch("mfa")
  @RequireManage(ClientModule.ORGANIZATION)
  @RequireSudo()
  @ApiOperation({ summary: "Update tenant MFA requirement" })
  async updateMfa(@Request() req: any, @Body() dto: UpdateMfaDto) {
    const tenant = await this.service.updateMfa(req.user.tenantId, dto);
    return {
      statusCode: HttpStatus.OK,
      message: "MFA settings updated successfully",
      data: tenant,
    };
  }
}
