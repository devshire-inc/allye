import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Request,
  Query,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from "@nestjs/swagger";
import { AuthGuard } from "../guards/auth.guard.js";
import { PermissionsGuard } from "../guards/permissions.guard.js";
import {
  RequireRead,
  RequireWrite,
  RequireManage,
} from "../decorators/permissions.decorator.js";
import { SecureByTenantId } from "../decorators/security.decorator.js";
import { RequireSudo } from '../decorators/sudo.decorator.js';
import { AccessGroupsService } from "./access-groups.service.js";
import { CreateAccessGroupDto } from "./dto/create-access-group.dto.js";
import { UpdateAccessGroupDto } from "./dto/update-access-group.dto.js";
import { AddPermissionDto } from "./dto/add-permission.dto.js";
import { UpdatePermissionDto } from "./dto/update-permission.dto.js";
import { AddUserDto } from "./dto/add-user.dto.js";
import { ChangeUserGroupDto } from "./dto/change-user-group.dto.js";
import {
  AuditAction,
  AuditEntity,
} from "../../../modules/audit/types/audit.types.js";
import { I18nService } from "nestjs-i18n";
import { CurrentLanguage } from "../../../i18n/decorators/language.decorator.js";
import { ClientModule } from "./dto/create-access-group-permission.dto.js";

@ApiTags("access-groups")
@Controller("access-groups")
@UseGuards(AuthGuard, PermissionsGuard)
@ApiBearerAuth()
export class AccessGroupsController {
  constructor(
    private readonly accessGroupsService: AccessGroupsService,
    private readonly i18n: I18nService,
  ) {}

  @Post()
  @ApiOperation({ summary: "Create access group" })
  @ApiResponse({
    status: 201,
    description: "Access group created successfully",
  })
  @RequireWrite(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async create(
    @Body() createAccessGroupDto: CreateAccessGroupDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.create(
      createAccessGroupDto,
      tenantId,
      lang,
    );
  }

  @Get()
  @ApiOperation({ summary: "List access groups for the current tenant" })
  @ApiResponse({ status: 200, description: "List of access groups" })
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async list(@Request() req: any) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.listByTenant(tenantId);
  }

  @Get(":id")
  @ApiOperation({ summary: "Get access group by ID" })
  @ApiResponse({ status: 200, description: "Access group found" })
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async get(
    @Param("id") id: string,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.getById(id, tenantId, lang);
  }

  @Patch(":id")
  @ApiOperation({ summary: "Update access group" })
  @ApiResponse({
    status: 200,
    description: "Access group updated successfully",
  })
  // Stays on insert for name, description and default flag; the service asks for manage when permissions are sent.
  @RequireSudo()
  @RequireWrite(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async update(
    @Param("id") id: string,
    @Body() updateAccessGroupDto: UpdateAccessGroupDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.update(
      id,
      updateAccessGroupDto,
      tenantId,
      lang,
      req.user.permissions,
    );
  }

  @Delete(":id")
  @ApiOperation({ summary: "Delete access group" })
  @ApiResponse({
    status: 200,
    description: "Access group deleted successfully",
  })
  @RequireManage(ClientModule.ACCESS_MANAGEMENT)
  @RequireSudo()
  @SecureByTenantId()
  async delete(
    @Param("id") id: string,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.delete(id, tenantId, lang);
  }

  @Get(":id/permissions")
  @ApiOperation({ summary: "List permissions for an access group" })
  @ApiResponse({ status: 200, description: "List of permissions" })
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async getPermissions(@Param("id") id: string, @Request() req: any) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.getPermissions(id, tenantId);
  }

  @Post(":id/permissions")
  @RequireSudo()
  @ApiOperation({ summary: "Add permission to access group" })
  @ApiResponse({ status: 201, description: "Permission added successfully" })
  @RequireManage(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async addPermission(
    @Param("id") id: string,
    @Body() addPermissionDto: AddPermissionDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.addPermission(
      id,
      addPermissionDto,
      tenantId,
      lang,
      req.user.permissions,
    );
  }

  @Patch(":id/permissions/:permissionId")
  @RequireSudo()
  @ApiOperation({ summary: "Update permission status in access group" })
  @ApiResponse({ status: 200, description: "Permission updated successfully" })
  @RequireManage(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async updatePermission(
    @Param("id") id: string,
    @Param("permissionId") permissionId: string,
    @Body() updatePermissionDto: UpdatePermissionDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.updatePermission(
      id,
      permissionId,
      updatePermissionDto,
      tenantId,
      lang,
      req.user.permissions,
    );
  }

  @Get(":id/users")
  @ApiOperation({ summary: "List users in an access group" })
  @ApiResponse({ status: 200, description: "List of users" })
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async getUsersInGroup(@Param("id") id: string, @Request() req: any) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.getUsersInGroup(id, tenantId);
  }

  @Post(":id/users")
  @RequireSudo()
  @ApiOperation({ summary: "Add user to access group" })
  @ApiResponse({ status: 201, description: "User added to group successfully" })
  @RequireWrite(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async addUserToGroup(
    @Param("id") id: string,
    @Body() addUserDto: AddUserDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.addUserToGroup(
      id,
      addUserDto,
      tenantId,
      lang,
      req.user.userId,
      req.user.permissions,
    );
  }

  @Patch(":id/users/:userId")
  @RequireSudo()
  @ApiOperation({ summary: "Change user from one group to another" })
  @ApiResponse({ status: 200, description: "User group changed successfully" })
  @RequireWrite(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async changeUserGroup(
    @Param("id") id: string,
    @Param("userId") userId: string,
    @Body() changeUserGroupDto: ChangeUserGroupDto,
    @Request() req: any,
    @CurrentLanguage() lang: string,
  ) {
    const tenantId = req.user.tenantId;
    return this.accessGroupsService.changeUserGroup(
      id,
      userId,
      changeUserGroupDto,
      tenantId,
      lang,
      req.user.userId,
      req.user.permissions,
    );
  }

  @Get("available/modules")
  @ApiOperation({ summary: "List available modules for permissions" })
  @ApiResponse({ status: 200, description: "List of available modules" })
  @RequireRead(ClientModule.ACCESS_MANAGEMENT)
  @SecureByTenantId()
  async getAvailableModules(@CurrentLanguage() lang: string) {
    return this.accessGroupsService.getAvailableModules(lang);
  }
}
