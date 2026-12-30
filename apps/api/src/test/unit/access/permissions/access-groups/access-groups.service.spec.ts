import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException, Logger, ConflictException, NotFoundException } from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { AccessGroupsService } from "../../../../../access/permissions/access-groups/access-groups.service.js";
import { AccessGroupsRepository } from "../../../../../access/permissions/access-groups/infrastructure/access-groups.repository.js";
import { ClientModule, ModuleAction } from "../../../../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";

describe("AccessGroupsService", () => {
  // A caller who holds every permission (ALY-300 AC-06).
  const everyPermission = Object.values(ClientModule).flatMap((module) =>
    Object.values(ModuleAction).map((action) => `${module}:${action}`),
  );

  let service: AccessGroupsService;
  let repository: Record<string, jest.Mock>;
  let i18n: { translate: jest.Mock };

  const tenantId = "tenant-1";
  const lang = "en";
  const groupId = "group-1";

  beforeEach(async () => {
    repository = {
      create: jest.fn(),
      listByTenant: jest.fn(),
      getById: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      clearDefaultFlags: jest.fn(),
      transaction: jest.fn((write: () => Promise<unknown>) => write()),
      syncPermissions: jest.fn(),
      keepingPermissionHolders: jest.fn((_tenantId, write) => write()),
      addPermission: jest.fn(),
      updatePermission: jest.fn(),
      getPermissions: jest.fn(),
      addUserToGroup: jest.fn(),
      changeUserGroup: jest.fn(),
      getUsersInGroup: jest.fn(),
    };

    i18n = { translate: jest.fn().mockImplementation((key: string) => key) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccessGroupsService,
        { provide: AccessGroupsRepository, useValue: repository },
        { provide: I18nService, useValue: i18n },
      ],
    }).compile();

    service = module.get<AccessGroupsService>(AccessGroupsService);
  });

  // ─── create ──────────────────────────────────────────────────

  describe("create", () => {
    const dto = { name: "Admins", description: "Admin group" } as any;

    it("should create an access group and return translated message", async () => {
      const created = { id: groupId, ...dto };
      repository.create.mockResolvedValue(created);
      i18n.translate.mockResolvedValue("Group created");

      const result = await service.create(dto, tenantId, lang);

      expect(repository.create).toHaveBeenCalledWith(dto, tenantId, expect.any(Array));
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.created", { lang });
      expect(result).toEqual({ message: "Group created", accessGroup: created });
    });

    it("grants exactly memories:select to the new group (AC-22, least privilege)", async () => {
      repository.create.mockResolvedValue({ id: groupId, ...dto });

      await service.create(dto, tenantId, lang);

      const grants = repository.create.mock.calls[0][2];
      expect(grants).toEqual([{ module: "memories", action: "select", is_granted: true }]);
    });

    it("should throw BadRequestException when repository fails", async () => {
      repository.create.mockRejectedValue(new Error("DB error"));
      i18n.translate.mockResolvedValue("Create failed");

      await expect(service.create(dto, tenantId, lang)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.create_error", { lang });
    });
  });

  // ─── listByTenant ────────────────────────────────────────────

  describe("listByTenant", () => {
    it("should return groups with usersCount mapped from _count", async () => {
      repository.listByTenant.mockResolvedValue([
        { id: "g1", name: "Admins", _count: { tenant_users: 5 } },
        { id: "g2", name: "Viewers", _count: { tenant_users: 0 } },
      ]);

      const result = await service.listByTenant(tenantId);

      expect(repository.listByTenant).toHaveBeenCalledWith(tenantId);
      expect(result).toEqual([
        { id: "g1", name: "Admins", usersCount: 5 },
        { id: "g2", name: "Viewers", usersCount: 0 },
      ]);
    });

    it("should default usersCount to 0 when _count.tenant_users is undefined", async () => {
      repository.listByTenant.mockResolvedValue([
        { id: "g1", name: "Test", _count: {} },
      ]);

      const result = await service.listByTenant(tenantId);

      expect(result).toEqual([{ id: "g1", name: "Test", usersCount: 0 }]);
    });

    it("should default usersCount to 0 when _count is undefined", async () => {
      repository.listByTenant.mockResolvedValue([
        { id: "g1", name: "Test" },
      ]);

      const result = await service.listByTenant(tenantId);

      expect(result).toEqual([{ id: "g1", name: "Test", usersCount: 0 }]);
    });

    it("should return empty array when no groups exist", async () => {
      repository.listByTenant.mockResolvedValue([]);

      const result = await service.listByTenant(tenantId);

      expect(result).toEqual([]);
    });
  });

  // ─── getById ─────────────────────────────────────────────────

  describe("getById", () => {
    it("should return the access group when found", async () => {
      const group = { id: groupId, name: "Admins" };
      repository.getById.mockResolvedValue(group);

      const result = await service.getById(groupId, tenantId, lang);

      expect(repository.getById).toHaveBeenCalledWith(groupId, tenantId);
      expect(result).toEqual(group);
    });

    it("should throw NotFoundException when group is not found", async () => {
      repository.getById.mockResolvedValue(null);
      i18n.translate.mockResolvedValue("Not found");

      await expect(service.getById(groupId, tenantId, lang)).rejects.toThrow(NotFoundException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.not_found", { lang });
    });
  });

  // ─── update ──────────────────────────────────────────────────

  describe("update", () => {
    it("should update group data without permissions", async () => {
      const dto = { name: "Updated name" } as any;
      const updated = { id: groupId, name: "Updated name" };
      repository.update.mockResolvedValue(updated);
      repository.getById.mockResolvedValue(updated);
      i18n.translate.mockResolvedValue("Updated");

      const result = await service.update(groupId, dto, tenantId, lang, everyPermission);

      expect(repository.update).toHaveBeenCalledWith(groupId, { name: "Updated name" }, tenantId);
      expect(repository.syncPermissions).not.toHaveBeenCalled();
      expect(repository.getById).toHaveBeenCalledWith(groupId, tenantId);
      expect(result).toEqual({ message: "Updated", accessGroup: updated });
    });

    it("should sync permissions when provided in DTO", async () => {
      const permissions = ["skills:select"];
      const dto = { name: "Admins", permissions } as any;
      const updated = { id: groupId, name: "Admins" };
      repository.update.mockResolvedValue(updated);
      repository.getById.mockResolvedValue(updated);
      i18n.translate.mockResolvedValue("Updated");

      const result = await service.update(groupId, dto, tenantId, lang, everyPermission);

      expect(repository.syncPermissions).toHaveBeenCalledWith(groupId, permissions, tenantId);
      expect(result).toEqual({ message: "Updated", accessGroup: updated });
    });

    it("should clear default flags when setting is_default to true", async () => {
      const dto = { is_default: true } as any;
      repository.update.mockResolvedValue({ id: groupId });
      repository.getById.mockResolvedValue({ id: groupId, is_default: true });
      i18n.translate.mockResolvedValue("Updated");

      await service.update(groupId, dto, tenantId, lang, everyPermission);

      expect(repository.clearDefaultFlags).toHaveBeenCalledWith(tenantId, groupId);
    });

    it("should NOT clear default flags when is_default is not true", async () => {
      const dto = { name: "Foo" } as any;
      repository.update.mockResolvedValue({ id: groupId });
      repository.getById.mockResolvedValue({ id: groupId });
      i18n.translate.mockResolvedValue("Updated");

      await service.update(groupId, dto, tenantId, lang, everyPermission);

      expect(repository.clearDefaultFlags).not.toHaveBeenCalled();
    });

    it("should throw BadRequestException when repository fails", async () => {
      repository.update.mockRejectedValue(new Error("DB error"));
      i18n.translate.mockResolvedValue("Update failed");

      await expect(service.update(groupId, { name: "X" } as any, tenantId, lang, everyPermission)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.update_error", { lang });
    });

    it("logs only the kind of the error (ALY-337 AC-11)", async () => {
      const log = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
      repository.update.mockRejectedValue(new Error("secret row text"));

      await expect(service.update(groupId, { name: "X" } as any, tenantId, lang, everyPermission)).rejects.toThrow(BadRequestException);
      expect(log.mock.calls).toEqual([["Error updating access group: Error"]]);
      log.mockRestore();
    });
  });

  // ─── delete ──────────────────────────────────────────────────

  describe("delete", () => {
    it("should delete a non-default group and return message", async () => {
      repository.getById.mockResolvedValue({ id: groupId, is_default: false });
      repository.delete.mockResolvedValue(undefined);
      i18n.translate.mockResolvedValue("Deleted");

      const result = await service.delete(groupId, tenantId, lang);

      expect(repository.getById).toHaveBeenCalledWith(groupId, tenantId);
      expect(repository.delete).toHaveBeenCalledWith(groupId, tenantId);
      expect(result).toEqual({ message: "Deleted" });
    });

    it("should throw BadRequestException when trying to delete default group", async () => {
      repository.getById.mockResolvedValue({ id: groupId, is_default: true });
      i18n.translate.mockResolvedValue("Cannot delete default");

      await expect(service.delete(groupId, tenantId, lang)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.delete_default_error", { lang });
      expect(repository.delete).not.toHaveBeenCalled();
    });

    it("should throw ConflictException when repository throws ConflictException", async () => {
      repository.getById.mockResolvedValue({ id: groupId, is_default: false });
      repository.delete.mockRejectedValue(new ConflictException("has users"));
      i18n.translate.mockResolvedValue("Conflict");

      await expect(service.delete(groupId, tenantId, lang)).rejects.toThrow(ConflictException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.delete_conflict_users_error", { lang });
    });

    it("should re-throw BadRequestException from default group check", async () => {
      // Simulates the case where getById succeeds, is_default is true, and the inner
      // BadRequestException is re-thrown (not caught by generic handler)
      repository.getById.mockResolvedValue({ id: groupId, is_default: true });
      i18n.translate.mockResolvedValue("Cannot delete default");

      const error = await service.delete(groupId, tenantId, lang).catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe("Cannot delete default");
    });

    it("should throw BadRequestException for unknown errors", async () => {
      repository.getById.mockResolvedValue({ id: groupId, is_default: false });
      repository.delete.mockRejectedValue(new Error("Unknown DB error"));
      i18n.translate.mockResolvedValue("Delete failed");

      await expect(service.delete(groupId, tenantId, lang)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.delete_error", { lang });
    });
  });

  // ─── addPermission ──────────────────────────────────────────

  describe("addPermission", () => {
    const dto = { module: "skills", action: "select" } as any;

    it("should add permission and return translated message", async () => {
      const permission = { id: "perm-1", ...dto };
      repository.addPermission.mockResolvedValue(permission);
      i18n.translate.mockResolvedValue("Permission added");

      const result = await service.addPermission(groupId, dto, tenantId, lang, everyPermission);

      expect(repository.addPermission).toHaveBeenCalledWith(groupId, dto, tenantId);
      expect(result).toEqual({ message: "Permission added", permission });
    });

    it("should throw BadRequestException when repository fails", async () => {
      repository.addPermission.mockRejectedValue(new Error("fail"));
      i18n.translate.mockResolvedValue("Add perm failed");

      await expect(service.addPermission(groupId, dto, tenantId, lang, everyPermission)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.permission_add_error", { lang });
    });
  });

  // ─── updatePermission ───────────────────────────────────────

  describe("updatePermission", () => {
    const permId = "perm-1";
    const dto = { action: "update" } as any;

    it("should update permission and return translated message", async () => {
      const permission = { id: permId, action: "update" };
      repository.updatePermission.mockResolvedValue(permission);
      i18n.translate.mockResolvedValue("Permission updated");

      const result = await service.updatePermission(groupId, permId, dto, tenantId, lang, everyPermission);

      expect(repository.updatePermission).toHaveBeenCalledWith(groupId, permId, dto, tenantId);
      expect(result).toEqual({ message: "Permission updated", permission });
    });

    it("should throw BadRequestException when repository fails", async () => {
      repository.updatePermission.mockRejectedValue(new Error("fail"));
      i18n.translate.mockResolvedValue("Update perm failed");

      await expect(service.updatePermission(groupId, permId, dto, tenantId, lang, everyPermission)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.permission_update_error", { lang });
    });
  });

  // ─── getPermissions ─────────────────────────────────────────

  describe("getPermissions", () => {
    it("should delegate to repository and return result", async () => {
      const permissions = [{ id: "perm-1", module: "skills" }];
      repository.getPermissions.mockResolvedValue(permissions);

      const result = await service.getPermissions(groupId, tenantId);

      expect(repository.getPermissions).toHaveBeenCalledWith(groupId, tenantId);
      expect(result).toEqual(permissions);
    });
  });

  // ─── addUserToGroup ─────────────────────────────────────────

  describe("addUserToGroup", () => {
    const dto = { userId: "user-1" } as any;

    beforeEach(() => {
      repository.getById.mockResolvedValue({ group_permissions: [] });
    });

    it("should add user to group and return translated message", async () => {
      const userGroup = { groupId, userId: "user-1" };
      repository.addUserToGroup.mockResolvedValue(userGroup);
      i18n.translate.mockResolvedValue("User added");

      const result = await service.addUserToGroup(groupId, dto, tenantId, lang, "operator-1", everyPermission);

      expect(repository.addUserToGroup).toHaveBeenCalledWith(groupId, "user-1", tenantId, false); // everyPermission includes manage
      expect(result).toEqual({ message: "User added", userGroup });
    });

    it("should throw BadRequestException when repository fails", async () => {
      repository.addUserToGroup.mockRejectedValue(new Error("fail"));
      i18n.translate.mockResolvedValue("Add user failed");

      await expect(service.addUserToGroup(groupId, dto, tenantId, lang, "operator-1", everyPermission)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.user_add_error", { lang });
    });
  });

  describe("own access group (ALY-299 AC-02, BR-01, D-01)", () => {
    const forbidden = { status: 403, message: "users.cannot_change_own_access_group" };

    it("addUserToGroup answers 403, not the generic 400, and writes nothing", async () => {
      await expect(
        service.addUserToGroup(groupId, { userId: "user-1" } as any, tenantId, lang, "user-1", everyPermission),
      ).rejects.toMatchObject(forbidden);
      expect(repository.addUserToGroup).not.toHaveBeenCalled();
    });

    it("changeUserGroup answers 403, not the generic 400, and writes nothing", async () => {
      await expect(
        service.changeUserGroup(groupId, "user-1", { newGroupId: "group-2" } as any, tenantId, lang, "user-1", everyPermission),
      ).rejects.toMatchObject(forbidden);
      expect(repository.changeUserGroup).not.toHaveBeenCalled();
    });
  });

  // ─── changeUserGroup ────────────────────────────────────────

  describe("changeUserGroup", () => {
    const userId = "user-1";
    const dto = { newGroupId: "group-2" } as any;

    beforeEach(() => {
      repository.getById.mockResolvedValue({ group_permissions: [] });
    });

    it("should change user group and return translated message", async () => {
      const userGroup = { groupId: "group-2", userId };
      repository.changeUserGroup.mockResolvedValue(userGroup);
      i18n.translate.mockResolvedValue("Group changed");

      const result = await service.changeUserGroup(groupId, userId, dto, tenantId, lang, "operator-1", everyPermission);

      expect(repository.changeUserGroup).toHaveBeenCalledWith(groupId, userId, "group-2", tenantId, false);
      expect(result).toEqual({ message: "Group changed", userGroup });
    });

    it("should throw BadRequestException when repository fails", async () => {
      repository.changeUserGroup.mockRejectedValue(new Error("fail"));
      i18n.translate.mockResolvedValue("Change failed");

      await expect(service.changeUserGroup(groupId, userId, dto, tenantId, lang, "operator-1", everyPermission)).rejects.toThrow(BadRequestException);
      expect(i18n.translate).toHaveBeenCalledWith("access_groups.user_group_change_error", { lang });
    });
  });

  // ─── helpers shared with placing a person (ALY-300 D-02, D-03) ──

  describe("rights given", () => {
    it("grantedPermissionKeys leaves out rows that are not granted", () => {
      expect(
        service.grantedPermissionKeys([
          { module: "audit", action: "select", is_granted: true },
          { module: "audit", action: "delete", is_granted: false },
        ]),
      ).toEqual(["audit:select"]);
    });

    it("assertCallerHoldsPermissions names only the missing ones", async () => {
      await expect(
        service.assertCallerHoldsPermissions(["audit:select", "audit:delete"], ["audit:select"], lang),
      ).rejects.toMatchObject({
        status: 403,
        response: {
          code: "access_groups.cannot_grant_missing_permission",
          message: "access_groups.cannot_grant_missing_permission: audit:delete",
          details: { missing: ["audit:delete"] },
        },
      });
    });

    it("never gives the permission text to the translator", async () => {
      const odd = "$t(,".repeat(5);

      await expect(service.assertCallerHoldsPermissions([odd], [], lang)).rejects.toMatchObject({
        response: { message: `access_groups.cannot_grant_missing_permission: ${odd}`, details: { missing: [odd] } },
      });

      expect(i18n.translate.mock.calls).toEqual([["access_groups.cannot_grant_missing_permission", { lang }]]);
    });
  });

  // ─── getUsersInGroup ────────────────────────────────────────

  describe("getUsersInGroup", () => {
    it("should delegate to repository and return result", async () => {
      const users = [{ id: "user-1", name: "Alice" }];
      repository.getUsersInGroup.mockResolvedValue(users);

      const result = await service.getUsersInGroup(groupId, tenantId);

      expect(repository.getUsersInGroup).toHaveBeenCalledWith(groupId, tenantId);
      expect(result).toEqual(users);
    });
  });

  // ─── addUserToGroups ────────────────────────────────────────

  describe("addUserToGroups", () => {
    const userId = "user-1";

    it("should early-return when accessGroupIds is empty", async () => {
      const result = await service.addUserToGroups(userId, [], tenantId);

      expect(result).toBeUndefined();
      expect(repository.addUserToGroup).not.toHaveBeenCalled();
    });

    it("should early-return when accessGroupIds is null/undefined", async () => {
      const result = await service.addUserToGroups(userId, null as any, tenantId);

      expect(result).toBeUndefined();
      expect(repository.addUserToGroup).not.toHaveBeenCalled();
    });

    it("should add user to the first group in the list", async () => {
      repository.addUserToGroup.mockResolvedValue(undefined);

      await service.addUserToGroups(userId, ["group-a", "group-b"], tenantId);

      expect(repository.addUserToGroup).toHaveBeenCalledWith("group-a", userId, tenantId, false);
      expect(repository.addUserToGroup).toHaveBeenCalledTimes(1);
    });

    it("should throw BadRequestException when repository fails", async () => {
      repository.addUserToGroup.mockRejectedValue(new Error("DB fail"));

      await expect(
        service.addUserToGroups(userId, ["group-a"], tenantId),
      ).rejects.toThrow(BadRequestException);
    });

    it("answers a fixed text and logs only the kind and code of the error (ALY-337 AC-11)", async () => {
      const log = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
      repository.addUserToGroup.mockRejectedValue(Object.assign(new TypeError("unique constraint on ana@example.com"), { code: "P2002" }));

      const error = await service
        .addUserToGroups(userId, ["group-a"], tenantId)
        .catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe("access_groups.user_add_error");
      expect(log.mock.calls).toEqual([["Error adding user to access group: TypeError P2002"]]);
      log.mockRestore();
    });
  });

  // ─── getAvailableModules ────────────────────────────────────

  describe("getAvailableModules", () => {
    it("should return all ClientModule values with metadata", async () => {
      i18n.translate.mockResolvedValue("Modules retrieved");

      const result = await service.getAvailableModules(lang);

      expect(i18n.translate).toHaveBeenCalledWith("access_groups.modules_retrieved", { lang });
      expect(result.message).toBe("Modules retrieved");
      expect(result.modules).toHaveLength(Object.values(ClientModule).length);
    });

    it("should use MODULE_METADATA name/description for known modules", async () => {
      i18n.translate.mockResolvedValue("ok");

      const result = await service.getAvailableModules(lang);

      const skills = result.modules.find((m: any) => m.id === ClientModule.SKILLS);
      expect(skills).toEqual({
        id: "skills",
        name: "Skills",
        description: "Team skills and knowledge management",
      });
    });

    it("should label the documentation_items permission as the knowledge base", async () => {
      i18n.translate.mockResolvedValue("ok");

      const result = await service.getAvailableModules(lang);

      expect(ClientModule.DOCUMENTATION_ITEMS).toBe("documentation_items");
      const kb = result.modules.find((m) => m.id === ClientModule.DOCUMENTATION_ITEMS);
      // No allowed_actions: the module keeps its full action set.
      expect(kb).toEqual({
        id: "documentation_items",
        name: "Knowledge base",
        description: "Company and project knowledge base spaces",
      });
    });

    it("should include allowed_actions when defined in metadata", async () => {
      i18n.translate.mockResolvedValue("ok");

      const result = await service.getAvailableModules(lang);

      const org = result.modules.find((m: any) => m.id === ClientModule.ORGANIZATION);
      expect(org).toEqual({
        id: "organization",
        name: "Organization",
        description: "Organization-wide settings and configurations",
        allowed_actions: ["manage"],
      });
    });

    it("should generate fallback name for modules not in MODULE_METADATA", async () => {
      i18n.translate.mockResolvedValue("ok");

      const result = await service.getAvailableModules(lang);

      const analytics = result.modules.find((m: any) => m.id === ClientModule.ANALYTICS);
      expect(analytics).toEqual({
        id: "analytics",
        name: "Analytics",
        description: "",
      });
    });

    it("should describe the projects module", async () => {
      i18n.translate.mockResolvedValue("ok");

      const result = await service.getAvailableModules(lang);

      const projects = result.modules.find((m: any) => m.id === ClientModule.PROJECTS);
      expect(projects).toEqual({
        id: "projects",
        name: "Projects",
        description: "Projects, epics, specs and tasks",
      });
    });

    it("should describe the memories module", async () => {
      i18n.translate.mockResolvedValue("ok");

      const result = await service.getAvailableModules(lang);

      const memories = result.modules.find((m: any) => m.id === ClientModule.MEMORIES);
      expect(memories).toEqual({
        id: "memories",
        name: "Memories",
        description: "Team memories and their embeddings index",
      });
    });

    it("should NOT include allowed_actions for modules without it in metadata", async () => {
      i18n.translate.mockResolvedValue("ok");

      const result = await service.getAvailableModules(lang);

      const skills = result.modules.find((m: any) => m.id === ClientModule.SKILLS);
      expect(skills).not.toHaveProperty("allowed_actions");
    });
  });
});
