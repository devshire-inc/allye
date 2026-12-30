import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
} from "@nestjs/common";
import { AccessGroupsRepository } from "./infrastructure/access-groups.repository.js";
import { LAST_PERMISSION_HOLDER, LastPermissionHolderException } from "./infrastructure/last-permission-holder.js";
import {
  ACCESS_MANAGER_PROTECTED,
  AccessManagerProtectedException,
  callerManagesAccess,
} from "./infrastructure/access-manager-protection.js";
import type { Prisma } from "@prisma/client";
import { CreateAccessGroupDto } from "./dto/create-access-group.dto.js";
import { UpdateAccessGroupDto } from "./dto/update-access-group.dto.js";
import { AddPermissionDto } from "./dto/add-permission.dto.js";
import { UpdatePermissionDto } from "./dto/update-permission.dto.js";
import { AddUserDto } from "./dto/add-user.dto.js";
import { ChangeUserGroupDto } from "./dto/change-user-group.dto.js";
import { I18nService } from "nestjs-i18n";
import { apiError } from "../../../common/http/api-error.js";
import { unexpectedErrorDetails } from "../../../common/http/exceptions.filter.js";
import { ClientModule, ModuleAction } from "./dto/create-access-group-permission.dto.js";
import { newGroupMemoryGrants } from "../memory-permissions.js";

/**
 * Metadata for each module displayed in the permissions UI.
 * Modules present in ClientModule but absent here still appear
 * with an auto-generated name (so we never "forget" a new module).
 */
interface ModuleMetadata {
  name: string;
  description: string;
  allowed_actions?: string[];
}

const MODULE_METADATA: Partial<Record<ClientModule, ModuleMetadata>> = {
  [ClientModule.SKILLS]: {
    name: "Skills",
    description: "Team skills and knowledge management",
  },
  [ClientModule.DOCUMENTATION_ITEMS]: {
    name: "Knowledge base",
    description: "Company and project knowledge base spaces",
  },
  [ClientModule.ACCESS_MANAGEMENT]: {
    name: "Access Management",
    description: "Users, teams and access groups management",
  },
  [ClientModule.API_CATALOG]: {
    name: "API Catalog",
    description: "API specifications and documentation management",
  },
  [ClientModule.AUDIT]: {
    name: "Audit",
    description: "Audit logs and configuration viewing",
  },
  [ClientModule.ORGANIZATION]: {
    name: "Organization",
    description: "Organization-wide settings and configurations",
    allowed_actions: ["manage"],
  },
  [ClientModule.PROJECTS]: {
    name: "Projects",
    description: "Projects, epics, specs and tasks",
  },
  [ClientModule.MEMORIES]: {
    name: "Memories",
    description: "Team memories and their embeddings index",
  },
};

const MANAGE_ACCESS = `${ClientModule.ACCESS_MANAGEMENT}:${ModuleAction.MANAGE}`;

interface PermissionRow {
  module: string;
  action: string;
  is_granted: boolean;
}

/** An internal error in a log line: its kind and code, never its text (ALY-337 AC-11). */
function kindAndCode(error: unknown): string {
  const { name, code } = unexpectedErrorDetails(error);
  return code ? `${name} ${code}` : name;
}

@Injectable()
export class AccessGroupsService {
  private readonly logger = new Logger(AccessGroupsService.name);

  constructor(
    private readonly accessGroupsRepository: AccessGroupsRepository,
    private readonly i18n: I18nService,
  ) {}

  async create(
    createAccessGroupDto: CreateAccessGroupDto,
    tenantId: string,
    lang: string,
  ) {
    try {
      // AC-22: every group created after the memories permission migration carries
      // memories:select (least privilege; write access is granted explicitly by an admin).
      const accessGroup = await this.accessGroupsRepository.create(
        createAccessGroupDto,
        tenantId,
        newGroupMemoryGrants(),
      );
      const message = await this.i18n.translate("access_groups.created", {
        lang,
      });
      return { message, accessGroup };
    } catch (error) {
      throw new BadRequestException(
        await this.i18n.translate("access_groups.create_error", { lang }),
      );
    }
  }

  async listByTenant(tenantId: string) {
    const groups = await this.accessGroupsRepository.listByTenant(tenantId);
    return groups.map((group: any) => {
      const { _count, ...rest } = group;
      return { ...rest, usersCount: _count?.tenant_users ?? 0 };
    });
  }

  async getById(id: string, tenantId: string, lang: string) {
    const accessGroup = await this.accessGroupsRepository.getById(id, tenantId);
    if (!accessGroup) {
      throw new NotFoundException(
        await this.i18n.translate("access_groups.not_found", { lang }),
      );
    }
    return accessGroup;
  }

  async update(
    id: string,
    updateAccessGroupDto: UpdateAccessGroupDto,
    tenantId: string,
    lang: string,
    callerPermissions: readonly string[] | undefined,
  ) {
    // Before the try and before any write: name and default flag are saved first (ALY-300 BR-03).
    const requested = updateAccessGroupDto.permissions;
    if (requested !== undefined) {
      this.assertCallerCanManage(callerPermissions);
      // Same parsing as syncPermissions, which skips strings without a module and an action.
      const given = (requested ?? []).flatMap((permission) => {
        const [module, action] = permission.split(":");
        return module && action ? [`${module}:${action}`] : [];
      });
      const group = await this.accessGroupsRepository.getById(id, tenantId);
      await this.assertCallerMayAdd(group?.group_permissions, given, callerPermissions, lang);
    }
    try {
      // Separar as permissões do resto dos dados do DTO
      const { permissions, ...groupData } = updateAccessGroupDto;

      const save = async (tx?: Prisma.TransactionClient) => {
        const joined: [] | [Prisma.TransactionClient] = tx ? [tx] : [];

        // 1. Se marcando como default, desmarcar os outros grupos do tenant
        if (groupData.is_default === true) {
          await this.accessGroupsRepository.clearDefaultFlags(tenantId, id, ...joined);
        }

        // 2. Atualizar os dados básicos do grupo (name, description, is_default)
        await this.accessGroupsRepository.update(id, groupData, tenantId, ...joined);

        // 2. Se as permissões foram enviadas, processe-as
        if (permissions !== undefined) {
          await this.accessGroupsRepository.syncPermissions(id, permissions, tenantId, ...joined);
        }
      };
      // Always one transaction, so a failure or a refusal also leaves the default flags (ALY-300 AC-07, AC-14).
      if (permissions === undefined) await this.accessGroupsRepository.transaction(save);
      else await this.accessGroupsRepository.keepingPermissionHolders(tenantId, save);

      // 3. Buscar o grupo atualizado com as novas permissões
      const updatedAccessGroup = await this.accessGroupsRepository.getById(
        id,
        tenantId,
      );

      const message = await this.i18n.translate("access_groups.updated", {
        lang,
      });
      return { message, accessGroup: updatedAccessGroup };
    } catch (error: any) {
      await this.rethrowRefusal(error, lang);
      this.logger.error(`Error updating access group: ${kindAndCode(error)}`);
      throw new BadRequestException(
        await this.i18n.translate("access_groups.update_error", { lang }),
      );
    }
  }

  async delete(id: string, tenantId: string, lang: string) {
    try {
      // Primeiro, verificar se o grupo a ser deletado é um grupo padrão
      const group = await this.accessGroupsRepository.getById(id, tenantId);
      if (group?.is_default) {
        throw new BadRequestException(
          await this.i18n.translate("access_groups.delete_default_error", {
            lang,
          }),
        );
      }

      await this.accessGroupsRepository.delete(id, tenantId);
      const message = await this.i18n.translate("access_groups.deleted", {
        lang,
      });
      return { message };
    } catch (error: any) {
      if (error instanceof ConflictException) {
        throw new ConflictException(
          await this.i18n.translate(
            "access_groups.delete_conflict_users_error",
            { lang },
          ),
        );
      }
      // Repassar a mensagem de erro específica, se já for uma BadRequestException
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new BadRequestException(
        await this.i18n.translate("access_groups.delete_error", { lang }),
      );
    }
  }

  async addPermission(
    groupId: string,
    addPermissionDto: AddPermissionDto,
    tenantId: string,
    lang: string,
    callerPermissions: readonly string[] | undefined,
  ) {
    if (addPermissionDto.isGranted !== false) {
      const group = await this.accessGroupsRepository.getById(groupId, tenantId);
      const given = [`${addPermissionDto.module}:${addPermissionDto.action}`];
      await this.assertCallerMayAdd(group?.group_permissions, given, callerPermissions, lang);
    }
    try {
      const permission = await this.accessGroupsRepository.addPermission(
        groupId,
        addPermissionDto,
        tenantId,
      );
      const message = await this.i18n.translate(
        "access_groups.permission_added",
        { lang },
      );
      return { message, permission };
    } catch (error) {
      throw new BadRequestException(
        await this.i18n.translate("access_groups.permission_add_error", {
          lang,
        }),
      );
    }
  }

  async updatePermission(
    groupId: string,
    permissionId: string,
    updatePermissionDto: UpdatePermissionDto,
    tenantId: string,
    lang: string,
    callerPermissions: readonly string[] | undefined,
  ) {
    if (updatePermissionDto.isGranted !== false) {
      const group = await this.accessGroupsRepository.getById(groupId, tenantId);
      // An unknown row gives nothing here; the write below refuses it as before.
      const given = (group?.group_permissions ?? [])
        .filter((row) => row.id === permissionId)
        .map((row) => `${row.module}:${row.action}`);
      await this.assertCallerMayAdd(group?.group_permissions, given, callerPermissions, lang);
    }
    try {
      const permission = await this.accessGroupsRepository.updatePermission(
        groupId,
        permissionId,
        updatePermissionDto,
        tenantId,
      );
      const message = await this.i18n.translate(
        "access_groups.permission_updated",
        { lang },
      );
      return { message, permission };
    } catch (error) {
      await this.rethrowRefusal(error, lang);
      throw new BadRequestException(
        await this.i18n.translate("access_groups.permission_update_error", {
          lang,
        }),
      );
    }
  }

  async getPermissions(groupId: string, tenantId: string) {
    return this.accessGroupsRepository.getPermissions(groupId, tenantId);
  }

  async addUserToGroup(
    groupId: string,
    addUserDto: AddUserDto,
    tenantId: string,
    lang: string,
    callerId: string,
    callerPermissions: readonly string[] | undefined,
  ) {
    // Outside the try: its catch would turn the 403 into the generic 400 (ALY-299 D-01).
    this.assertNotOwnAccessGroup(addUserDto.userId, callerId);
    await this.assertCallerMayPlaceIn(groupId, tenantId, callerPermissions, lang, async () =>
      new BadRequestException(await this.i18n.translate("access_groups.user_add_error", { lang })),
    );
    try {
      const userGroup = await this.accessGroupsRepository.addUserToGroup(
        groupId,
        addUserDto.userId,
        tenantId,
        !callerManagesAccess(callerPermissions),
      );
      const message = await this.i18n.translate("access_groups.user_added", {
        lang,
      });
      return { message, userGroup };
    } catch (error) {
      await this.rethrowRefusal(error, lang);
      throw new BadRequestException(
        await this.i18n.translate("access_groups.user_add_error", { lang }),
      );
    }
  }

  async changeUserGroup(
    groupId: string,
    userId: string,
    changeUserGroupDto: ChangeUserGroupDto,
    tenantId: string,
    lang: string,
    callerId: string,
    callerPermissions: readonly string[] | undefined,
  ) {
    this.assertNotOwnAccessGroup(userId, callerId);
    // The group the person moves into, not the one in the URL (ALY-300 AC-05).
    await this.assertCallerMayPlaceIn(changeUserGroupDto.newGroupId, tenantId, callerPermissions, lang, async () =>
      new BadRequestException(await this.i18n.translate("access_groups.user_group_change_error", { lang })),
    );
    try {
      const userGroup = await this.accessGroupsRepository.changeUserGroup(
        groupId,
        userId,
        changeUserGroupDto.newGroupId,
        tenantId,
        !callerManagesAccess(callerPermissions),
      );
      const message = await this.i18n.translate(
        "access_groups.user_group_changed",
        { lang },
      );
      return { message, userGroup };
    } catch (error) {
      await this.rethrowRefusal(error, lang);
      throw new BadRequestException(
        await this.i18n.translate("access_groups.user_group_change_error", {
          lang,
        }),
      );
    }
  }

  /**
   * Turns a refusal of a group or status change into the caller's language and throws it: the last-holder 409
   * (ALY-300) or the access-manager 403 (ALY-302 D-05). Returns for any other error.
   * Call it first in a catch block that would turn the refusal into something else (ALY-300 D-08).
   */
  async rethrowRefusal(error: unknown, lang: string): Promise<void> {
    if (error instanceof AccessManagerProtectedException) {
      const code = ACCESS_MANAGER_PROTECTED;
      throw new ForbiddenException({ code, message: await this.i18n.translate(code, { lang }) });
    }
    if (!(error instanceof LastPermissionHolderException)) return;
    // Names appended here, never passed as args (same reason as below).
    const translated = await this.i18n.translate(LAST_PERMISSION_HOLDER, { lang });
    throw new ConflictException({
      code: LAST_PERMISSION_HOLDER,
      message: `${translated}: ${error.permissions.join(", ")}`,
      details: { permissions: error.permissions },
    });
  }

  /** The rights a set of permission rows gives; rows that are not granted give nothing (ALY-300 D-03). */
  grantedPermissionKeys(rows: readonly PermissionRow[]): string[] {
    return rows.filter((row) => row.is_granted).map((row) => `${row.module}:${row.action}`);
  }

  /**
   * Nobody gives a right they do not hold (ALY-300 BR-02). `given` and `callerPermissions` are "module:action"
   * strings; `callerPermissions` is req.user.permissions, and a missing list holds nothing.
   * Call it outside any try block that turns errors into a 400.
   */
  async assertCallerHoldsPermissions(
    given: readonly string[],
    callerPermissions: readonly string[] | undefined,
    lang: string,
  ): Promise<void> {
    const held = new Set(callerPermissions ?? []);
    const missing = [...new Set(given)].filter((permission) => !held.has(permission));
    if (missing.length === 0) return;

    const code = "access_groups.cannot_grant_missing_permission";
    // Text of a request is appended here and never passed as an argument of the translation.
    const translated = await this.i18n.translate(code, { lang });
    throw new ForbiddenException({ code, message: `${translated}: ${missing.join(", ")}`, details: { missing } });
  }

  /**
   * Refuses putting a person in a group that gives a right the caller lacks (ALY-300 AC-05). The WHOLE group is
   * compared. A group that is not in the tenant is refused too, never read as "gives nothing"; `whenMissing`
   * lets a route keep its own answer for that case. Call it before any effect and outside try blocks.
   */
  async assertCallerMayPlaceIn(
    groupId: string,
    tenantId: string,
    callerPermissions: readonly string[] | undefined,
    lang: string,
    whenMissing: () => Promise<HttpException> = async () => new NotFoundException("access_groups.not_found"),
  ): Promise<void> {
    // Without an id the lookup would match any group of the tenant.
    const group = groupId ? await this.accessGroupsRepository.getById(groupId, tenantId) : null;
    if (!group) throw await whenMissing();
    await this.assertCallerHoldsPermissions(
      this.grantedPermissionKeys(group.group_permissions),
      callerPermissions,
      lang,
    );
  }

  /** Permissions the group already grants stay allowed; only what is new has to be held. */
  private async assertCallerMayAdd(
    currentRows: readonly PermissionRow[] | undefined,
    given: readonly string[],
    callerPermissions: readonly string[] | undefined,
    lang: string,
  ) {
    const current = new Set(this.grantedPermissionKeys(currentRows ?? []));
    await this.assertCallerHoldsPermissions(
      given.filter((permission) => !current.has(permission)),
      callerPermissions,
      lang,
    );
  }

  private assertCallerCanManage(callerPermissions: readonly string[] | undefined) {
    if (callerPermissions?.includes(MANAGE_ACCESS)) return;
    throw apiError("MISSING_PERMISSION", `Insufficient permissions: requires ${MANAGE_ACCESS}`, {
      required: [MANAGE_ACCESS],
      mode: "any",
    });
  }

  private assertNotOwnAccessGroup(targetUserId: string, callerId: string) {
    if (targetUserId === callerId) {
      throw new ForbiddenException("users.cannot_change_own_access_group");
    }
  }

  async getUsersInGroup(groupId: string, tenantId: string) {
    return this.accessGroupsRepository.getUsersInGroup(groupId, tenantId);
  }

  async addUserToGroups(
    userId: string,
    accessGroupIds: string[],
    tenantId: string,
  ) {
    if (!accessGroupIds || accessGroupIds.length === 0) {
      return; // Nenhum grupo para associar
    }

    // Para o sistema atual, um usuário só pode pertencer a um grupo
    // Então pegamos o primeiro grupo da lista
    const groupId = accessGroupIds[0];

    try {
      // Only for people being created or brought back, who have no group to lose (ALY-302 AC-07).
      await this.accessGroupsRepository.addUserToGroup(
        groupId,
        userId,
        tenantId,
        false,
      );
    } catch (error) {
      this.logger.error(`Error adding user to access group: ${kindAndCode(error)}`);
      throw new BadRequestException(
        await this.i18n.translate("access_groups.user_add_error"),
      );
    }
  }

  async getAvailableModules(lang: string) {
    const modules = Object.values(ClientModule).map((moduleId) => {
      const metadata = MODULE_METADATA[moduleId];
      return {
        id: moduleId,
        name: metadata?.name ?? moduleId.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
        description: metadata?.description ?? "",
        ...(metadata?.allowed_actions && { allowed_actions: metadata.allowed_actions }),
      };
    });

    const message = await this.i18n.translate(
      "access_groups.modules_retrieved",
      { lang },
    );
    return { message, modules };
  }
}
