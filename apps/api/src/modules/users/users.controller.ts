import {
  BadRequestException,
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
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { I18nService } from "nestjs-i18n";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import {
  RequireRead,
  RequireWrite,
  RequireUpdate,
  RequireDelete,
  RequireManage,
} from "../../access/permissions/decorators/permissions.decorator.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { RequireSudo } from '../../access/permissions/decorators/sudo.decorator.js';
import { ClientModule } from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";
import { CurrentLanguage } from "../../i18n/decorators/language.decorator.js";
import { UsersService } from "./users.service.js";
import { CreateUserDto } from "./dto/create-user.dto.js";
import {
  UpdateUserDto,
  UpdateUserStatusDto,
  UpdateUserAccessGroupDto,
} from "./dto/update-user.dto.js";
import { AccessGroupsService } from "../../access/permissions/access-groups/access-groups.service.js";
import { AuditAction, AuditEntity } from "../audit/types/audit.types.js";

@ApiTags("users")
@ApiBearerAuth()
@UseGuards(AuthGuard, PermissionsGuard)
@Controller("users")
export class UsersController {
  constructor(
    private readonly service: UsersService,
    private readonly i18n: I18nService,
    private readonly accessGroupsService: AccessGroupsService,
  ) {}

  @Get()
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({
    summary:
      "List users from the same tenant - Metadata optional for token optimization",
  })
  @ApiQuery({
    name: "returnMetadata",
    required: false,
    description: "Return full metadata (default: false for token optimization)",
  })
  list(
    @Query("returnMetadata") returnMetadata: string | undefined,
    @Request() req: any,
  ) {
    const tenantId = req.user.tenantId as string;
    return this.service.listByTenant(tenantId, returnMetadata === "true");
  }

  @Get(":id")
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({
    summary:
      "Get user by ID from the same tenant - Metadata optional for token optimization",
  })
  @ApiQuery({
    name: "returnMetadata",
    required: false,
    description: "Return full metadata (default: false for token optimization)",
  })
  get(
    @Param("id") id: string,
    @Query("returnMetadata") returnMetadata: string | undefined,
    @Request() req: any,
  ) {
    const tenantId = req.user.tenantId as string;
    return this.service.getByTenant(tenantId, id, returnMetadata === "true");
  }

  @Post()
  @RequireSudo()
  @RequireWrite(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Invite a person to this organization: the answer is the same with or without an account",
  })
  @ApiBody({ type: CreateUserDto })
  @ApiResponse({ status: 403, description: "PLAN_LIMIT_REACHED: every seat is used, pending invites included" })
  @ApiResponse({ status: 409, description: "users.email_already_exists (member or invited here) or users.member_deactivated" })
  @ApiResponse({ status: 429, description: "MAIL_RATE_LIMITED" })
  @ApiResponse({ status: 503, description: "MAIL_UNAVAILABLE: nothing was created" })
  async create(
    @Body() dto: CreateUserDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    if (!dto.teamId) {
      throw new BadRequestException("teamId is required");
    }
    if (!dto.accessGroupId) {
      throw new BadRequestException("accessGroupId is required");
    }
    const tenantId = req.user.tenantId as string;
    const createdBy = req.user.userId as string; // ✅ ID do usuário que está criando
    // Before createUserInTenant: it has effects (rows, invite, mail) and turns a 403 into a 500 (ALY-300 AC-05).
    await this.accessGroupsService.assertCallerMayPlaceIn(
      dto.accessGroupId,
      tenantId,
      req.user.permissions,
      lang,
    );
    const user = await this.service.createUserInTenant(
      tenantId,
      dto,
      createdBy,
    );

    const message = await this.i18n.translate("users.invited", { lang });

    return { message, user };
  }

  @Patch(":id")
  @RequireSudo()
  @RequireUpdate(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({ summary: "Update user in the same tenant (while the invite is pending, only the name shown here)" })
  @ApiResponse({ status: 403, description: "USER_EDIT_NOT_ALLOWED: the person also belongs to another organization" })
  async update(
    @Param("id") id: string,
    @Body() dto: UpdateUserDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    const user = await this.service.updateInTenant(tenantId, id, dto, req.user.userId);
    const message = await this.i18n.translate("users.updated", { lang });
    return { message, user };
  }

  @Patch(":id/status")
  @RequireUpdate(ClientModule.ACCESS_MANAGEMENT)
  @RequireSudo()
  @SecureByTenantId()
  @ApiOperation({
    summary: "Update user status (admin only) - validates status transitions",
  })
  @ApiBody({ type: UpdateUserStatusDto })
  async updateStatus(
    @Param("id") id: string,
    @Body() dto: UpdateUserStatusDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    const operatorId = req.user.userId as string;
    let user;
    try {
      user = await this.service.updateStatusInTenant(
        tenantId,
        id,
        dto.status,
        operatorId,
        req.user.permissions,
      );
    } catch (error) {
      await this.accessGroupsService.rethrowRefusal(error, lang);
      throw error;
    }
    const message = await this.i18n.translate("users.updated", { lang });
    return { message, user };
  }

  @Patch(":id/access-group")
  @RequireManage(ClientModule.ACCESS_MANAGEMENT)
  @RequireSudo()
  @SecureByTenantId()
  @ApiOperation({
    summary: "Update user access group (admin only)",
  })
  @ApiBody({ type: UpdateUserAccessGroupDto })
  async updateAccessGroup(
    @Param("id") id: string,
    @Body() dto: UpdateUserAccessGroupDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    const operatorId = req.user.userId as string;
    // The own id is left to the service, which keeps its own answer (ALY-299).
    if (id !== operatorId) {
      await this.accessGroupsService.assertCallerMayPlaceIn(
        dto.accessGroupId,
        tenantId,
        req.user.permissions,
        lang,
      );
    }
    let user;
    try {
      user = await this.service.updateAccessGroupInTenant(
        tenantId,
        id,
        dto.accessGroupId,
        operatorId,
      );
    } catch (error) {
      await this.accessGroupsService.rethrowRefusal(error, lang);
      throw error;
    }
    const message = await this.i18n.translate("users.updated", { lang });
    return { message, user };
  }

  @Post(":id/resend-invite")
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 por minuto (ALY-225 D-08)
  @RequireUpdate(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "Resend invite email to a user with 'invited' status",
  })
  async resendInvite(
    @Param("id") id: string,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    await this.service.resendInvite(tenantId, id);
    const message = await this.i18n.translate("users.invite_resent", { lang });
    return { message };
  }

  @Delete(":id")
  @RequireDelete(ClientModule.ACCESS_MANAGEMENT)
  @RequireSudo()
  @SecureByTenantId()
  @ApiOperation({ summary: "Remove a person from the organization, or cancel their pending invite" })
  async delete(
    @Param("id") id: string,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId as string;
    try {
      await this.service.deleteInTenant(tenantId, id, req.user.permissions);
    } catch (error) {
      await this.accessGroupsService.rethrowRefusal(error, lang);
      throw error;
    }
    // one answer for every person: a different one would tell whether the account lives on (ALY-332 AC-07)
    const message = await this.i18n.translate("users.removed_from_organization", { lang });
    return { message };
  }

  @Get("access-groups/available")
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  @ApiOperation({
    summary: "List available access groups for the current tenant",
  })
  async getAvailableAccessGroups(@Request() req: any) {
    const tenantId = req.user.tenantId as string;
    return this.accessGroupsService.listByTenant(tenantId);
  }
}
