import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ClientModule, ModuleAction } from "@prisma/client";
import {
  MEMORY_BACKFILL_MIRRORED_ACTIONS,
  MEMORY_SCOPES,
  NEW_GROUP_MEMORY_ACTIONS,
  newGroupMemoryGrants,
} from "../../../../access/permissions/memory-permissions.js";
import { ClientModule as DtoClientModule } from "../../../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";

describe("memory permissions (ALY-36 AC-22)", () => {
  describe("MEMORY_SCOPES", () => {
    it("maps read to memories:select and write to memories:update", () => {
      expect(MEMORY_SCOPES).toEqual({
        read: { module: ClientModule.memories, action: ModuleAction.select },
        write: { module: ClientModule.memories, action: ModuleAction.update },
      });
      expect(ClientModule.memories).toBe("memories");
    });
  });

  describe("grant model (least privilege)", () => {
    it("mirrors select, insert, update and delete from documentation_items in the backfill", () => {
      expect([...MEMORY_BACKFILL_MIRRORED_ACTIONS]).toEqual([
        ModuleAction.select,
        ModuleAction.insert,
        ModuleAction.update,
        ModuleAction.delete,
      ]);
    });

    it("gives a new group memories:select only", () => {
      expect([...NEW_GROUP_MEMORY_ACTIONS]).toEqual([ModuleAction.select]);
      expect(newGroupMemoryGrants()).toEqual([
        { module: ClientModule.memories, action: ModuleAction.select, is_granted: true },
      ]);
    });
  });

  describe("enums", () => {
    it("exposes memories in the DTO ClientModule enum", () => {
      expect(DtoClientModule.MEMORIES).toBe("memories");
    });

    it("appends memories as the last ClientModule label of the Prisma schema", () => {
      const schema = readFileSync(resolve(process.cwd(), "prisma/schema.prisma"), "utf8");
      const block = /enum ClientModule \{([^}]*)\}/.exec(schema);
      expect(block).not.toBeNull();
      const labels = block![1]
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      expect(labels).toEqual([
        "documentation_items",
        "access_management",
        "api_catalog",
        "audit",
        "organization",
        "skills",
        "analytics",
        "projects",
        "memories",
      ]);
    });
  });

  describe("migration 202610070001_memories_permission", () => {
    const dir = resolve(process.cwd(), "db/migrations/202610070001_memories_permission");
    const read = (name: string) => readFileSync(resolve(dir, name), "utf8");

    it("adds the label in the pre file, guarded on the current label set, without using it", () => {
      const pre = read("00_enums.sql");
      expect(pre).toContain(`ALTER TYPE public."ClientModule" ADD VALUE IF NOT EXISTS 'memories'`);
      expect(pre).toContain("RAISE EXCEPTION");
      for (const label of [
        "documentation_items",
        "access_management",
        "api_catalog",
        "audit",
        "organization",
        "skills",
        "analytics",
        "projects",
      ]) {
        expect(pre).toContain(`'${label}'`);
      }
      const statements = pre
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n");
      expect(statements).not.toMatch(/INSERT INTO/i);
      // Fails early while 202610031200_drop_legacy_work_items has not removed the legacy labels.
      expect(statements).toMatch(/ARRAY\['work_items',\s*'boards'\]/);
      expect(statements).toContain("legacy labels");
    });

    it("backfills memories:<action> only where the group holds documentation_items:<action> granted", () => {
      const post = read("01_backfill_memories_permission.post.sql");
      const precondition = post.indexOf("enumlabel = 'memories'");
      const insert = post.indexOf("INSERT INTO public.access_group_permissions");
      expect(precondition).toBeGreaterThan(-1);
      expect(insert).toBeGreaterThan(precondition);
      const body = post.slice(insert);
      expect(body).toContain("'memories'::public.\"ClientModule\"");
      expect(body).toContain("FROM public.access_group_permissions d");
      expect(body).toContain("d.module = 'documentation_items'::public.\"ClientModule\"");
      expect(body).toContain("d.is_granted = true");
      expect(body).toMatch(/d\.action IN \('select'(::public\."ModuleAction")?, 'insert'(::public\."ModuleAction")?, 'update'(::public\."ModuleAction")?, 'delete'(::public\."ModuleAction")?\)/);
      expect(body).toContain("d.action");
      expect(body).not.toContain("FROM public.access_groups");
      expect(body).not.toMatch(/CROSS JOIN/i);
      expect(body).toContain("ON CONFLICT (group_id, module, action) DO NOTHING");
    });

    it("verify.sql keeps the label check and raises on a docs grant without its memories mirror", () => {
      const verify = read("verify.sql");
      expect(verify).toContain("enumlabel = 'memories'");
      expect(verify).toContain("RAISE EXCEPTION 'memories_permission verify: ClientModule label memories is missing'");
      expect(verify).toContain("IF EXISTS (SELECT 1 FROM public.access_group_permissions WHERE module::text = 'memories')");
      expect(verify).toContain("d.module::text = 'documentation_items'");
      expect(verify).toContain("d.is_granted = true");
      expect(verify).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM public\.access_group_permissions m/);
      expect(verify).toContain("groups without mirrored memories grants");
      expect(verify).not.toMatch(/CROSS JOIN/i);
    });

    it("down.sql states the rollback hazards and the operational preconditions", () => {
      const down = read("down.sql");
      expect(down).toMatch(/DELETE FROM public\.access_group_permissions\s+WHERE module::text = 'memories'/);
      expect(down).toMatch(/cannot deserialize/i);
      expect(down).toMatch(/re-grant/i);
      expect(down).toMatch(/is_granted = false/);
    });
  });
});
