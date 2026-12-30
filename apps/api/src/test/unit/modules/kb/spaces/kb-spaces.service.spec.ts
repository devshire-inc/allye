import { KbSpacesRepository } from "../../../../../modules/kb/spaces/kb-spaces.repository.js";
import { KbSpacesService } from "../../../../../modules/kb/spaces/kb-spaces.service.js";
import { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";
import { KbDomainError } from "../../../../../modules/kb/kb.errors.js";

const principal = (perms: string[], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: ["team-1"],
  permissions: new Set(perms),
  active: true,
  ...over,
});

const row = (over: Record<string, unknown> = {}) => ({
  id: "s-company",
  kind: "company",
  tenant_id: "t1",
  project_id: null,
  owner_user_id: null,
  orphaned_at: null,
  deleted_at: null,
  project_key: null,
  project_name: null,
  project_team_id: null,
  project_status: null,
  project_deleted: false,
  team_deleted: false,
  ...over,
});

describe("KbSpacesService", () => {
  let prisma: { $executeRaw: jest.Mock; $queryRaw: jest.Mock };
  let service: KbSpacesService;
  let selects: string[];

  const rowsOf = (rows: unknown[]) => {
    prisma.$queryRaw.mockImplementation(async (sql: any) => {
      const text = sql.text.replace(/\s+/g, " ");
      selects.push(text);
      if (text.includes("SELECT id, orphaned_at")) return [{ id: "s-company", orphaned_at: null }];
      return rows;
    });
  };

  beforeEach(() => {
    selects = [];
    prisma = { $executeRaw: jest.fn().mockResolvedValue(1), $queryRaw: jest.fn() };
    service = new KbSpacesService(prisma as any, new KbSpacesRepository(prisma as any));
  });

  it("AC-01: listing ensures the company space and the readable projects' spaces, then lists tenant-scoped", async () => {
    prisma.$queryRaw.mockImplementation(async (sql: any) => {
      const text = sql.text.replace(/\s+/g, " ");
      selects.push(text);
      if (text.includes("SELECT id, orphaned_at")) return []; // company space missing, then created
      return [row()];
    });
    const items = await service.list(principal(["documentation_items:select"]));
    // one insert for the company space, one set-based insert for missing project spaces
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    const listing = selects.find((s) => s.includes("FROM kb_spaces s"))!;
    expect(listing).toContain("s.tenant_id = $");
    expect(items).toEqual([
      {
        id: "s-company",
        space_kind: "company",
        key: "_company",
        name: null,
        project_id: null,
        project_key: null,
        archived: false,
        capabilities: { read: true, write: false, delete: false },
      },
    ]);
  });

  it("an existing company space is not written again on listing", async () => {
    rowsOf([row()]);
    await service.list(principal(["documentation_items:select"]));
    const inserts = prisma.$executeRaw.mock.calls.map((c) => c[0].text.replace(/\s+/g, " "));
    expect(inserts.filter((t) => t.includes("'company'"))).toHaveLength(0);
  });

  it("an inactive principal lists nothing and creates nothing", async () => {
    rowsOf([row()]);
    const inactive = principal(["documentation_items:manage", "projects:manage"], { active: false });
    await expect(service.list(inactive)).resolves.toEqual([]);
    await expect(service.findPersonal(inactive)).resolves.toBeNull();
    await expect(service.ensurePersonal(inactive)).resolves.toBeNull();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("D-29 space keys and capabilities per kind, from the policy", async () => {
    rowsOf([
      row(),
      row({
        id: "s-proj",
        kind: "project",
        project_id: "p1",
        project_key: "ALY",
        project_name: "Allye",
        project_team_id: "team-1",
        project_status: "active",
      }),
      row({ id: "s-me", kind: "personal", owner_user_id: "u1" }),
    ]);
    const items = await service.list(principal(["documentation_items:manage", "projects:update"]));
    expect(items.map((i) => [i.space_kind, i.key])).toEqual([
      ["company", "_company"],
      ["project", "ALY"],
      ["personal", "~me"],
    ]);
    expect(items[0].capabilities).toEqual({ read: true, write: true, delete: true });
    expect(items[1].capabilities).toEqual({ read: true, write: true, delete: false });
    expect(items[1].name).toBe("Allye");
    expect(items[2].capabilities).toEqual({ read: true, write: true, delete: true });
  });

  it("an archived project is listed read-only", async () => {
    rowsOf([
      row({ id: "s-proj", kind: "project", project_id: "p1", project_key: "ALY", project_name: "A", project_team_id: "team-1", project_status: "archived" }),
    ]);
    const [item] = await service.list(principal(["documentation_items:manage", "projects:manage"]));
    expect(item).toMatchObject({ archived: true, capabilities: { read: true, write: false, delete: false } });
  });

  it("never returns a space the policy refuses, even if the query returned it", async () => {
    rowsOf([row({ id: "s-other", kind: "personal", owner_user_id: "someone-else" }), row({ id: "s-orph", kind: "personal", owner_user_id: "u1", orphaned_at: new Date() })]);
    expect(await service.list(principal(["documentation_items:manage"]))).toEqual([]);
  });

  it("reads of a personal space that does not exist yet yield null, never an error and no insert", async () => {
    rowsOf([]);
    await expect(service.findPersonal(principal([]))).resolves.toBeNull();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("writes ensure the personal space and return it with capabilities", async () => {
    prisma.$queryRaw.mockImplementation(async (sql: any) => {
      const text = sql.text.replace(/\s+/g, " ");
      if (text.includes("SELECT id, orphaned_at")) return [{ id: "s-me", orphaned_at: null }];
      return [row({ id: "s-me", kind: "personal", owner_user_id: "u1" })];
    });
    const item = await service.ensurePersonal(principal([]));
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(item).toMatchObject({ id: "s-me", key: "~me", capabilities: { read: true, write: true, delete: true } });
  });

  describe("team_id filter (ALY-155 BR-01, BR-02, BR-04, BR-09)", () => {
    const TEAM_A = "aaaaaaaa-0000-4000-8000-00000000000a";
    const TEAM_B = "bbbbbbbb-0000-4000-8000-00000000000b";
    const FOREIGN = "cccccccc-0000-4000-8000-00000000000c";
    const reader = (perms: string[] = ["documentation_items:select"], over: Partial<KbPrincipal> = {}) =>
      principal(perms, { teamIds: [TEAM_A, TEAM_B], ...over });
    const projectRow = (id: string, team: string) =>
      row({ id, kind: "project", project_id: `p-${id}`, project_key: id.toUpperCase(), project_name: id, project_team_id: team, project_status: "active" });

    let repository: KbSpacesRepository;
    let listReadable: jest.SpyInstance;

    beforeEach(() => {
      repository = new KbSpacesRepository(prisma as any);
      listReadable = jest.spyOn(repository, "listReadable");
      service = new KbSpacesService(prisma as any, repository);
      rowsOf([row(), projectRow("s-a", TEAM_A), row({ id: "s-me", kind: "personal", owner_user_id: "u1" })]);
    });

    const listingSql = () => {
      const call = prisma.$queryRaw.mock.calls.find((c) => (c[0] as any).text.includes("FROM kb_spaces s") && (c[0] as any).text.includes("ORDER BY s.kind"));
      return call![0] as { text: string; values: unknown[] };
    };

    it.each([
      ["no options", []],
      ["empty options", [{}]],
      ["an undefined team_id", [{ teamId: undefined }]],
      ["a null team_id", [{ teamId: null }]],
      ["an empty team_id", [{ teamId: "" }]],
    ])("%s calls the repository with the principal only, as today (BR-09)", async (_name, args) => {
      const p = reader();
      await (service.list as (...a: unknown[]) => Promise<unknown>)(p, ...args);
      expect(listReadable).toHaveBeenCalledTimes(1);
      expect(listReadable.mock.calls[0]).toStrictEqual([p]);
      expect(listingSql().text).not.toContain("s.kind <> 'project'");
    });

    it("a member's team_id narrows project spaces to that team, any case, with the stored id", async () => {
      const p = reader();
      const items = await service.list(p, { teamId: TEAM_A.toUpperCase() });
      expect(listReadable.mock.calls[0]).toStrictEqual([p, { projectTeamIds: [TEAM_A] }]);
      expect(listingSql().text).toContain("AND (s.kind <> 'project' OR p.team_id = ANY(");
      expect(listingSql().values.at(-1)).toStrictEqual([TEAM_A]);
      expect(items.map((i) => i.id)).toEqual(["s-company", "s-a", "s-me"]);
    });

    it.each([
      ["a member", ["documentation_items:select"]],
      ["a projects:manage reader", ["documentation_items:manage", "projects:manage"]],
    ])("a foreign team_id leaves %s with no project space, company and personal kept, never an error (BR-02)", async (_name, perms) => {
      const p = reader(perms);
      rowsOf([row(), row({ id: "s-me", kind: "personal", owner_user_id: "u1" })]);
      const items = await service.list(p, { teamId: FOREIGN });
      expect(listReadable.mock.calls[0]).toStrictEqual([p, { projectTeamIds: [] }]);
      expect(listingSql().values.at(-1)).toStrictEqual([]);
      expect(items.map((i) => i.space_kind)).toEqual(["company", "personal"]);
    });

    it.each([
      ["not a UUID", "nope"],
      ["a repeated parameter", [TEAM_A, TEAM_B]],
      ["an object", { id: TEAM_A }],
    ])("a malformed team_id (%s) is 422 KB_INVALID_CONTENT before any query or write (BR-04, AC-06)", async (_name, teamId) => {
      for (const p of [reader(), reader(["documentation_items:manage"], { active: false })]) {
        const error = await service.list(p, { teamId }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(KbDomainError);
        expect((error as KbDomainError).getStatus()).toBe(422);
        expect((error as KbDomainError).getResponse()).toStrictEqual({
          code: "KB_INVALID_CONTENT",
          message: 'The content was rejected by the rule "spaces.invalid_input". Check the team_id parameter and try again.',
          details: { rule: "spaces.invalid_input" },
        });
      }
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(listReadable).not.toHaveBeenCalled();
    });

    it("an inactive principal with a valid team_id still lists nothing and creates nothing", async () => {
      await expect(service.list(reader(["documentation_items:manage"], { active: false }), { teamId: TEAM_A })).resolves.toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  });

  it("an orphaned personal space is not handed out on write either", async () => {
    prisma.$queryRaw.mockImplementation(async (sql: any) => {
      const text = sql.text.replace(/\s+/g, " ");
      if (text.includes("SELECT id, orphaned_at")) return [{ id: "s-me", orphaned_at: new Date() }];
      return [row({ id: "s-me", kind: "personal", owner_user_id: "u1", orphaned_at: new Date() })];
    });
    await expect(service.ensurePersonal(principal([]))).resolves.toBeNull();
  });
});
