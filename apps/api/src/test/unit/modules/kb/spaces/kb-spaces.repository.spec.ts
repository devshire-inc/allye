import { KbSpacesRepository } from "../../../../../modules/kb/spaces/kb-spaces.repository.js";
import { canRead, canWrite } from "../../../../../modules/kb/policy/kb-policy.js";
import { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";

const editor: KbPrincipal = {
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(["documentation_items:select", "documentation_items:insert", "documentation_items:update", "projects:update"]),
  active: true,
};

const projectRow = (over: Record<string, unknown> = {}) => ({
  id: "s-proj",
  kind: "project",
  tenant_id: "t1",
  project_id: "p1",
  owner_user_id: null,
  orphaned_at: null,
  deleted_at: null,
  project_key: "ALY",
  project_name: "Allye",
  project_team_id: "team-1",
  project_status: "active",
  project_deleted: false,
  team_deleted: false,
  ...over,
});

describe("KbSpacesRepository descriptors", () => {
  const make = (row: unknown) => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue(row ? [row] : []) };
    return { prisma, repo: new KbSpacesRepository(prisma as any) };
  };

  it("AC-04: the project status is read live, so archive refuses writes and unarchive restores them", async () => {
    const archived = await make(projectRow({ project_status: "archived" })).repo.findById("t1", "s-proj");
    expect(canRead(editor, archived!.descriptor)).toBe(true);
    expect(canWrite(editor, archived!.descriptor)).toBe(false);

    const active = await make(projectRow({ project_status: "active" })).repo.findById("t1", "s-proj");
    expect(canWrite(editor, active!.descriptor)).toBe(true);
  });

  it("AC-04: a soft-deleted project, a soft-deleted team or a vanished project row makes the space unreadable", async () => {
    for (const over of [
      { project_deleted: true },
      { team_deleted: true },
      { project_deleted: true, team_deleted: true, project_key: null, project_team_id: null, project_status: null },
    ]) {
      const record = await make(projectRow(over)).repo.findById("t1", "s-proj");
      expect(canRead({ ...editor, permissions: new Set([...editor.permissions, "projects:manage"]) }, record!.descriptor)).toBe(false);
    }
  });

  it("looks the space up scoped by tenant", async () => {
    const { prisma, repo } = make(null);
    expect(await repo.findById("t1", "s-x")).toBeNull();
    const sql = prisma.$queryRaw.mock.calls[0][0] as any;
    expect(sql.text.replace(/\s+/g, " ")).toContain("s.tenant_id = $1 AND s.id = $2");
    expect(sql.values).toEqual(["t1", "s-x"]);
  });

  it("findPersonal takes the oldest row deterministically, tenant scoped", async () => {
    const { prisma, repo } = make(null);
    await repo.findPersonal("t1", "u1");
    const sql = prisma.$queryRaw.mock.calls[0][0] as any;
    expect(sql.text.replace(/\s+/g, " ")).toContain("ORDER BY s.created_at, s.id LIMIT 1");
    expect(sql.values).toEqual(["t1", "u1"]);
  });

  it("listReadable returns one row per (kind, project or owner): the oldest wins", async () => {
    const dup = [
      projectRow({ id: "s-old" }),
      projectRow({ id: "s-dup" }),
      { ...projectRow({ id: "p-1", kind: "personal", project_id: null, owner_user_id: "u1" }) },
      { ...projectRow({ id: "p-2", kind: "personal", project_id: null, owner_user_id: "u1" }) },
    ];
    const prisma = { $queryRaw: jest.fn().mockResolvedValue(dup) };
    const records = await new KbSpacesRepository(prisma as any).listReadable(editor);
    expect(records.map((r) => r.id)).toEqual(["s-old", "p-1"]);
  });
});

describe("KbSpacesRepository.listReadable team filter (ALY-155 BR-01, BR-09, D-04, NFR-02)", () => {
  /** SQL text of `listReadable(editor)` captured at base 722d5c7, before the team filter existed. */
  const GOLDEN_TEXT = [
    "",
    "      ",
    "  SELECT s.id, s.kind::text AS kind, s.tenant_id, s.project_id, s.owner_user_id, s.orphaned_at, s.deleted_at,",
    "         p.key AS project_key, p.name AS project_name, p.team_id AS project_team_id,",
    "         p.status::text AS project_status,",
    "         (s.kind = 'project' AND (p.id IS NULL OR p.deleted_at IS NOT NULL)) AS project_deleted,",
    "         (s.kind = 'project' AND (t.id IS NULL OR t.deleted_at IS NOT NULL)) AS team_deleted",
    "    FROM kb_spaces s",
    "    LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id",
    "    LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id",
    "       WHERE s.tenant_id = $1 -- rule:tenant",
    "    AND s.deleted_at IS NULL -- rule:space-not-deleted",
    "    AND (",
    "      (",
    "        s.kind = 'personal' -- rule:personal",
    "        AND s.owner_user_id = $2 -- rule:owner",
    "        AND s.orphaned_at IS NULL -- rule:not-orphaned",
    "      )",
    "      OR (",
    "        $3::boolean -- rule:doc-select-or-manage",
    "        AND (",
    "          s.kind = 'company' -- rule:company",
    "          OR (",
    "            s.kind = 'project' -- rule:project",
    "            AND p.id IS NOT NULL AND p.deleted_at IS NULL -- rule:project-live",
    "            AND t.id IS NOT NULL AND t.deleted_at IS NULL -- rule:team-live",
    "            AND (",
    "              $4::boolean -- rule:projects-manage",
    "              OR p.team_id = ANY($5::text[]) -- rule:member",
    "            )",
    "          )",
    "        )",
    "      )",
    "    )",
    "       ORDER BY s.kind::text, p.key NULLS FIRST, s.created_at, s.id",
  ].join("\n");
  const GOLDEN_VALUES = ["t1", "u1", true, false, ["team-1"]];
  const ORDER_BY = "\n       ORDER BY s.kind::text, p.key NULLS FIRST, s.created_at, s.id";
  const FRAGMENT = " AND (s.kind <> 'project' OR p.team_id = ANY($6::text[]))";

  const capture = async (...args: unknown[]) => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([]) };
    const repo = new KbSpacesRepository(prisma as any);
    await (repo.listReadable as (...a: unknown[]) => Promise<unknown>)(...args);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw.mock.calls[0]).toHaveLength(1);
    return prisma.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
  };

  it("without a filter the SQL text and values are byte-identical to the base release", async () => {
    for (const args of [[editor], [editor, {}], [editor, { projectTeamIds: undefined }]]) {
      const sql = await capture(...args);
      expect(sql.text).toBe(GOLDEN_TEXT);
      expect(sql.values).toStrictEqual(GOLDEN_VALUES);
      expect(sql.text).not.toContain("s.kind <> 'project'");
    }
  });

  it("with a filter appends one predicate on project spaces, bound as a text array, after the ACL", async () => {
    const sql = await capture(editor, { projectTeamIds: ["team-a"] });
    expect(sql.text).toBe(GOLDEN_TEXT.replace(ORDER_BY, `${FRAGMENT}${ORDER_BY}`));
    expect(sql.values).toStrictEqual([...GOLDEN_VALUES, ["team-a"]]);
  });

  it("an empty team list keeps the predicate (no project space), never drops it", async () => {
    const sql = await capture(editor, { projectTeamIds: [] });
    expect(sql.text).toContain(FRAGMENT);
    expect(sql.values).toStrictEqual([...GOLDEN_VALUES, []]);
  });

  it("the filtered listing still dedupes and maps rows like the unfiltered one", async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([projectRow({ id: "s-old" }), projectRow({ id: "s-dup" })]) };
    const records = await new KbSpacesRepository(prisma as any).listReadable(editor, { projectTeamIds: ["team-1"] });
    expect(records.map((r) => r.id)).toEqual(["s-old"]);
    expect(records[0]!.descriptor.projectTeamId).toBe("team-1");
  });
});
