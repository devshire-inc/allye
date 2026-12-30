import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Request,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
} from "@nestjs/swagger";
import { AuditService } from "./audit.service.js";
import { UpdateAuditConfigDto } from "./dto/audit-config.dto.js";
import { AuditLogFilterDto } from "./dto/audit-filter.dto.js";
import { SkillAuditFilterDto } from "./dto/skill-audit-filter.dto.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { RequireSudo } from "../../access/permissions/decorators/sudo.decorator.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import {
  RequireRead,
  RequireManage,
} from "../../access/permissions/decorators/permissions.decorator.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";

@ApiTags("audit")
@Controller("audit")
@ApiBearerAuth()
@UseGuards(AuthGuard, PermissionsGuard)
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  /**
   * 🔍 CONSULTAR EVENTOS DE SKILL
   * Bounded, tenant-scoped and restricted to API-authorized internal scopes.
   */
  @Get("skills")
  @RequireRead(ClientModule.AUDIT)
  @SecureByTenantId()
  @ApiOperation({ summary: "Query internal Skill audit events" })
  @ApiResponse({ status: 200, description: "Skill audit events retrieved" })
  @ApiResponse({
    status: 403,
    description: "Insufficient permissions or scope",
  })
  async getSkillAuditEvents(
    @Query() filter: SkillAuditFilterDto,
    @Request() req: any,
  ) {
    const authorizedTeamIds = Array.isArray(req.user.teamIds)
      ? req.user.teamIds
      : req.user.teamId
        ? [req.user.teamId]
        : [];
    return this.auditService.getSkillAuditEvents(filter, {
      tenantId: req.user.tenantId,
      userId: req.user.userId,
      authorizedTeamIds,
    });
  }

  /**
   * 🔍 CONSULTAR LOGS DE AUDITORIA
   * Only the tenant of the caller
   */
  @Get("logs")
  @RequireRead(ClientModule.AUDIT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Get audit logs",
    description:
      "Retrieve audit logs for the current tenant with optional filters",
  })
  @ApiQuery({
    name: "user_id",
    required: false,
    description: "Filter by user ID",
  })
  @ApiQuery({
    name: "entity",
    required: false,
    description: "Filter by entity type",
  })
  @ApiQuery({
    name: "action",
    required: false,
    description: "Filter by action type",
  })
  @ApiQuery({
    name: "date_from",
    required: false,
    description: "Filter from date (ISO 8601)",
  })
  @ApiQuery({
    name: "date_to",
    required: false,
    description: "Filter to date (ISO 8601)",
  })
  @ApiQuery({
    name: "limit",
    required: false,
    description: "Number of records per page (max 100)",
  })
  @ApiQuery({
    name: "offset",
    required: false,
    description: "Offset for pagination",
  })
  @ApiResponse({
    status: 200,
    description: "Audit logs retrieved successfully",
  })
  @ApiResponse({
    status: 403,
    description: "Insufficient permissions",
  })
  async getAuditLogs(@Query() filter: AuditLogFilterDto, @Request() req: any) {
    // Only the tenant of the caller
    filter.tenant_id = req.user.tenantId;

    return this.auditService.getAuditLogs(filter);
  }

  /**
   * Audit settings
   */
  @Get("config")
  @RequireRead(ClientModule.AUDIT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Get audit configuration",
    description: "Get audit configuration for the current tenant",
  })
  @ApiResponse({
    status: 200,
    description: "Audit configuration retrieved successfully",
  })
  @ApiResponse({
    status: 403,
    description: "Insufficient permissions",
  })
  async getAuditConfig(@Request() req: any) {
    return this.auditService.getAuditConfig(req.user.tenantId, "individual");
  }

  /**
   * Change of the audit settings
   */
  @Put("config")
  @RequireSudo()
  @RequireManage(ClientModule.AUDIT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Update audit configuration",
    description: "Update audit configuration for the current tenant",
  })
  @ApiResponse({
    status: 200,
    description: "Audit configuration updated successfully",
  })
  @ApiResponse({
    status: 403,
    description: "Insufficient permissions",
  })
  @ApiResponse({
    status: 404,
    description: "Audit configuration not found",
  })
  async updateAuditConfig(
    @Body() updateAuditConfigDto: UpdateAuditConfigDto,
    @Request() req: any,
  ) {
    return this.auditService.updateAuditConfig(
      req.user.tenantId,
      "individual",
      updateAuditConfigDto,
      req.user.userId,
    );
  }

  /**
   * 🧹 LIMPEZA MANUAL DE LOGS ANTIGOS
   */
  @Post("cleanup")
  @RequireSudo()
  @HttpCode(HttpStatus.OK)
  @RequireManage(ClientModule.AUDIT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Cleanup old audit logs",
    description:
      "Manually trigger cleanup of old audit logs based on retention policy",
  })
  @ApiResponse({
    status: 200,
    description: "Cleanup completed successfully",
    schema: {
      type: "object",
      properties: {
        deletedCount: { type: "number", description: "Number of logs deleted" },
      },
    },
  })
  @ApiResponse({
    status: 403,
    description: "Insufficient permissions",
  })
  async cleanupOldLogs(@Request() req: any) {
    const deletedCount = await this.auditService.cleanupOldLogs(
      req.user.tenantId,
      "individual",
      req.user.userId,
    );

    return {
      message: "Cleanup completed successfully",
      deletedCount,
      tenant_id: req.user.tenantId,
    };
  }

  /**
   * Statistics: not available yet
   */
  @Get("stats")
  @RequireRead(ClientModule.AUDIT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Get audit statistics",
    description: "Get basic audit statistics for the current tenant",
  })
  @ApiResponse({
    status: 200,
    description: "Statistics retrieved successfully",
  })
  @ApiResponse({
    status: 403,
    description: "Insufficient permissions",
  })
  async getAuditStats(@Request() req: any) {
    return {
      message: "Statistics endpoint - Coming soon",
      tenant_id: req.user.tenantId,
      available_endpoints: [
        "Total logs count",
        "Logs by action type",
        "Most active users",
        "Activity timeline",
      ],
    };
  }
}
