import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../../../database/prisma.service.js";
import { CreateAccessGroupDto } from "../dto/create-access-group.dto.js";
import { UpdateAccessGroupDto } from "../dto/update-access-group.dto.js";
import { AddPermissionDto } from "../dto/add-permission.dto.js";
import { UpdatePermissionDto } from "../dto/update-permission.dto.js";
import { ClientModule, ModuleAction, Prisma } from "@prisma/client";
import { keepingPermissionHolders } from "./last-permission-holder.js";
import { refuseAccessManager } from "./access-manager-protection.js";
import { ConflictException } from "@nestjs/common";

/** A permission row written together with a new access group. */
export interface InitialGroupGrant {
  module: ClientModule;
  action: ModuleAction;
  is_granted: boolean;
}

@Injectable()
export class AccessGroupsRepository {
  private readonly logger = new Logger(AccessGroupsRepository.name);

  constructor(private readonly prisma: PrismaService) {}

  /** One transaction, for writes that must land together and take no right away (ALY-300 AC-14). */
  transaction<T>(write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(write);
  }

  /** One transaction that is rolled back with 409 when a right is taken away for good (ALY-300 D-06). */
  keepingPermissionHolders<T>(tenantId: string, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => keepingPermissionHolders(tx, tenantId, () => write(tx)));
  }

  async create(
    data: CreateAccessGroupDto,
    tenantId: string,
    initialGrants: InitialGroupGrant[] = [],
  ) {
    return this.prisma.accessGroup.create({
      data: {
        ...data,
        tenant_id: tenantId, // ✅ Associar diretamente ao tenant
        ...(initialGrants.length > 0 && {
          group_permissions: { create: initialGrants },
        }),
      },
      include: {
        group_permissions: true,
      },
    });
  }

  async listByTenant(tenantId: string) {
    // ✅ Agora é simples: filtrar diretamente por tenant_id
    return this.prisma.accessGroup.findMany({
      where: {
        tenant_id: tenantId,
      },
      include: {
        group_permissions: true,
        _count: { select: { tenant_users: true } },
      },
      orderBy: {
        created_at: "desc",
      },
    });
  }

  async getById(id: string, tenantId: string) {
    // ✅ Agora é simples: filtrar por ID e tenant_id
    return this.prisma.accessGroup.findFirst({
      where: {
        id,
        tenant_id: tenantId,
      },
      include: {
        group_permissions: true,
        tenant_users: true,
      },
    });
  }

  async update(id: string, data: UpdateAccessGroupDto, tenantId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? this.prisma;
    // ✅ Verificar se o grupo pertence ao tenant
    const group = await db.accessGroup.findFirst({
      where: {
        id,
        tenant_id: tenantId,
      },
    });

    if (!group) {
      throw new Error("Access group not found or not accessible");
    }

    return db.accessGroup.update({
      where: {
        id,
      },
      data,
      include: {
        group_permissions: true,
        tenant_users: true,
      },
    });
  }

  async clearDefaultFlags(tenantId: string, excludeGroupId: string, tx?: Prisma.TransactionClient) {
    await (tx ?? this.prisma).accessGroup.updateMany({
      where: {
        tenant_id: tenantId,
        id: { not: excludeGroupId },
        is_default: true,
      },
      data: {
        is_default: false,
      },
    });
  }

  async delete(id: string, tenantId: string): Promise<void> {
    await this.prisma.$transaction(async (prisma) => {
      // 1. Verificar se existem usuários associados ao grupo
      const userCount = await prisma.tenantUserAccessGroup.count({
        where: {
          group_id: id,
        },
      });

      if (userCount > 0) {
        // Se existirem usuários, lançar um erro para impedir a exclusão
        throw new ConflictException(
          "This access group cannot be deleted because it has associated users.",
        );
      }

      // 2. Se não houver usuários, deletar todas as permissões do grupo
      await prisma.accessGroupPermission.deleteMany({
        where: {
          group_id: id,
        },
      });

      // 3. Finalmente, deletar o grupo de acesso
      await prisma.accessGroup.delete({
        where: {
          id: id,
          tenant_id: tenantId,
        },
      });
    });
  }

  async syncPermissions(
    groupId: string,
    permissions: string[],
    tenantId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const write = async (prisma: Prisma.TransactionClient) => {
      // 1. Deletar todas as permissões existentes para este grupo
      await prisma.accessGroupPermission.deleteMany({
        where: {
          group_id: groupId,
        },
      });

      // 2. Preparar os novos dados de permissão
      const newPermissionsData = permissions
        .map((permissionString) => {
          const [module, action] = permissionString.split(":");
          if (!module || !action) {
            // Lançar um erro ou pular a permissão inválida
            this.logger.warn(
              `Invalid permission string found: ${permissionString}`,
            );
            return null;
          }
          return {
            group_id: groupId,
            module: module as ClientModule,
            action: action as ModuleAction,
            is_granted: true, // Sempre concedido ao sincronizar
          };
        })
        .filter((p) => p !== null); // Filtrar quaisquer nulos de strings inválidas

      // 3. Inserir as novas permissões
      if (newPermissionsData.length > 0) {
        await prisma.accessGroupPermission.createMany({
          data: newPermissionsData,
        });
      }
    };
    await (tx ? write(tx) : this.prisma.$transaction(write));
  }

  async addPermission(
    groupId: string,
    permissionData: AddPermissionDto,
    tenantId: string,
  ) {
    // ✅ Verificar se o grupo pertence ao tenant
    const group = await this.prisma.accessGroup.findFirst({
      where: {
        id: groupId,
        tenant_id: tenantId,
      },
    });

    if (!group) {
      throw new Error("Access group not found or not accessible");
    }

    return this.prisma.accessGroupPermission.create({
      data: {
        group_id: groupId,
        module: permissionData.module,
        action: permissionData.action,
        is_granted: permissionData.isGranted,
      },
      include: {
        group: true,
      },
    });
  }

  async updatePermission(
    groupId: string,
    permissionId: string,
    data: UpdatePermissionDto,
    tenantId: string,
  ) {
    // ✅ Verificar se o grupo pertence ao tenant
    const group = await this.prisma.accessGroup.findFirst({
      where: {
        id: groupId,
        tenant_id: tenantId,
      },
    });

    if (!group) {
      throw new Error("Access group not found or not accessible");
    }

    const write = (db: Prisma.TransactionClient) =>
      db.accessGroupPermission.update({
        where: {
          id: permissionId,
          group_id: groupId,
        },
        data: {
          is_granted: data.isGranted,
        },
        include: {
          group: true,
        },
      });
    // Granting can only add rights; only taking one away needs the check.
    return data.isGranted === false ? this.keepingPermissionHolders(tenantId, write) : write(this.prisma);
  }

  async getPermissions(groupId: string, tenantId: string) {
    // ✅ Verificar se o grupo pertence ao tenant
    const group = await this.prisma.accessGroup.findFirst({
      where: {
        id: groupId,
        tenant_id: tenantId,
      },
    });

    if (!group) {
      throw new Error("Access group not found or not accessible");
    }

    return this.prisma.accessGroupPermission.findMany({
      where: {
        group_id: groupId,
      },
      include: {
        group: true,
      },
    });
  }

  /** `protectAccessManager`: the caller does not manage access, so a person who does keeps their group (ALY-302). */
  async addUserToGroup(groupId: string, userId: string, tenantId: string, protectAccessManager: boolean) {
    // ✅ Verificar se o grupo pertence ao tenant
    const group = await this.prisma.accessGroup.findFirst({
      where: {
        id: groupId,
        tenant_id: tenantId,
      },
    });

    if (!group) {
      throw new Error("Access group not found or not accessible");
    }

    // Verificar se o usuário pertence ao tenant
    const tenantUser = await this.prisma.tenantUser.findFirst({
      where: {
        user_id: userId,
        tenant_id: tenantId,
      },
    });

    if (!tenantUser) {
      throw new Error("User not found in tenant");
    }

    return this.prisma.$transaction(async (tx) => {
      const add = () =>
        tx.tenantUserAccessGroup.create({
          data: {
            user_id: tenantUser.id,
            group_id: groupId,
          },
          include: {
            group: true,
            user: true,
          },
        });

      // A first group only adds rights: no delete, lock or holder check (ALY-300 AC-13).
      const current = await tx.tenantUserAccessGroup.findFirst({ where: { user_id: tenantUser.id } });
      if (!current) return add();

      return keepingPermissionHolders(tx, tenantId, async () => {
        // under the tenant lock and before the delete, so this 403 wins over the 409
        if (protectAccessManager) await refuseAccessManager(tx, tenantId, userId);
        // Remover usuário de qualquer outro grupo primeiro (um usuário por grupo)
        await tx.tenantUserAccessGroup.deleteMany({
          where: {
            user_id: tenantUser.id,
          },
        });

        // Adicionar ao novo grupo
        return add();
      });
    });
  }

  async changeUserGroup(
    groupId: string,
    userId: string,
    newGroupId: string,
    tenantId: string,
    protectAccessManager: boolean,
  ) {
    // ✅ Verificar se ambos os grupos pertencem ao tenant
    const currentGroup = await this.prisma.accessGroup.findFirst({
      where: {
        id: groupId,
        tenant_id: tenantId,
      },
    });

    const newGroup = await this.prisma.accessGroup.findFirst({
      where: {
        id: newGroupId,
        tenant_id: tenantId,
      },
    });

    if (!currentGroup || !newGroup) {
      throw new Error("Access group not found or not accessible");
    }

    // Verificar se o usuário pertence ao tenant
    const tenantUser = await this.prisma.tenantUser.findFirst({
      where: {
        user_id: userId,
        tenant_id: tenantId,
      },
    });

    if (!tenantUser) {
      throw new Error("User not found in tenant");
    }

    return this.keepingPermissionHolders(tenantId, async (tx) => {
      if (protectAccessManager) await refuseAccessManager(tx, tenantId, userId);
      // Remover usuário do grupo atual
      await tx.tenantUserAccessGroup.deleteMany({
        where: {
          user_id: tenantUser.id,
        },
      });

      // Adicionar ao novo grupo
      return tx.tenantUserAccessGroup.create({
        data: {
          user_id: tenantUser.id,
          group_id: newGroupId,
        },
        include: {
          group: true,
          user: true,
        },
      });
    });
  }

  async getUsersInGroup(groupId: string, tenantId: string) {
    // ✅ Verificar se o grupo pertence ao tenant
    const group = await this.prisma.accessGroup.findFirst({
      where: {
        id: groupId,
        tenant_id: tenantId,
      },
    });

    if (!group) {
      throw new Error("Access group not found or not accessible");
    }

    // Buscar usuários do tenant que estão no grupo
    const tenantUsers = await this.prisma.tenantUser.findMany({
      where: {
        tenant_id: tenantId,
      },
      select: {
        id: true,
      },
    });

    const tenantUserIds = tenantUsers.map((u) => u.id);

    return this.prisma.tenantUserAccessGroup.findMany({
      where: {
        group_id: groupId,
        user_id: {
          in: tenantUserIds,
        },
      },
      include: {
        group: true,
        user: true,
      },
    });
  }
}
