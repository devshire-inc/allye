import * as fs from "fs";
import * as path from "path";
import { readableSpaceIds, readableSpacesWhere } from "../../../../../modules/kb/policy/readable-space-ids.js";
import { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";

const principal = (perms: string[], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1", "team-2"],
  permissions: new Set(perms),
  active: true,
  ...over,
});
const squash = (s: string) => s.replace(/\s+/g, " ");

describe("readableSpacesWhere / readableSpaceIds", () => {
  it("is tenant scoped, excludes soft-deleted spaces, and parameterises every value", () => {
    const where = readableSpacesWhere(principal(["documentation_items:select"]));
    const text = squash(where.text);
    expect(text).toContain("s.tenant_id = $1");
    expect(text).toContain("s.deleted_at IS NULL");
    expect(where.values).toContain("t1");
    expect(where.values).toContain("u1");
    expect(where.values).toContainEqual(["team-1", "team-2"]);
    expect(text).not.toContain("team-1");
  });

  it("personal branch: own, non-orphaned space only, with no module permission and no admin branch", () => {
    const text = squash(readableSpacesWhere(principal([])).text);
    expect(text).toContain("s.kind = 'personal'");
    expect(text).toContain("s.owner_user_id =");
    expect(text).toContain("s.orphaned_at IS NULL");
  });

  it("project branch: live project and live team, membership or projects:manage, archived stays readable", () => {
    const text = squash(readableSpacesWhere(principal(["documentation_items:select"])).text);
    expect(text).toContain("p.deleted_at IS NULL");
    expect(text).toContain("t.deleted_at IS NULL");
    expect(text).toContain("p.team_id = ANY(");
    expect(text).not.toContain("status");
  });

  it("company and project branches are closed unless the role holds documentation_items:select or manage", () => {
    expect(readableSpacesWhere(principal(["projects:manage"])).values).toContain(false);
    expect(readableSpacesWhere(principal(["documentation_items:manage"])).values).toContain(true);
    expect(readableSpacesWhere(principal(["documentation_items:select"])).values).toContain(true);
  });

  it("projects:manage is passed as a boolean", () => {
    const base = readableSpacesWhere(principal(["documentation_items:select"]));
    const manager = readableSpacesWhere(principal(["documentation_items:select", "projects:manage"]));
    expect(manager.values).not.toEqual(base.values);
  });

  it("an inactive principal reads nothing and runs no query", async () => {
    const inactive = principal(["documentation_items:manage", "projects:manage"], { active: false });
    expect(squash(readableSpacesWhere(inactive).text)).toBe("FALSE");
    const db = { $queryRaw: jest.fn() };
    await expect(readableSpaceIds(db as any, inactive)).resolves.toEqual([]);
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("readableSpaceIds runs one query and returns the ids", async () => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([{ id: "s1" }, { id: "s2" }]) };
    const ids = await readableSpaceIds(db as any, principal(["documentation_items:select"]));
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(ids).toEqual(["s1", "s2"]);
    const sql = squash((db.$queryRaw.mock.calls[0][0] as any).text);
    expect(sql).toContain("FROM kb_spaces s");
    expect(sql).toContain("LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id");
  });
});

// Structural parity (ALY-42.2): every rule term of the pure policy and of the adapter has a tagged
// clause in the SQL. The real parity matrix against a database is ALY-42.16.
describe("readable-space-ids.ts rule coverage", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../../../../modules/kb/policy/readable-space-ids.ts"),
    "utf8",
  );

  it.each([
    ["tenant scope", "rule:tenant"],
    ["space not soft-deleted", "rule:space-not-deleted"],
    ["personal kind", "rule:personal"],
    ["personal owner only", "rule:owner"],
    ["orphaned closes it", "rule:not-orphaned"],
    ["documentation_items select or manage", "rule:doc-select-or-manage"],
    ["company space", "rule:company"],
    ["project space", "rule:project"],
    ["project deleted_at / missing", "rule:project-live"],
    ["team deleted_at / missing", "rule:team-live"],
    ["projects:manage", "rule:projects-manage"],
    ["team membership", "rule:member"],
  ])("has a clause for %s", (_label, tag) => {
    expect(source).toContain(`-- ${tag}`);
  });

  it("uses the same permission strings as the policy and adapter, and no archived filter", () => {
    expect(source).toContain('"documentation_items:select"');
    expect(source).toContain('"documentation_items:manage"');
    expect(source).toContain('"projects:manage"');
    expect(source).toContain("principal.active");
    expect(source).not.toMatch(/status\s*(=|<>)|archived\s*(=|IS)/);
  });
});
