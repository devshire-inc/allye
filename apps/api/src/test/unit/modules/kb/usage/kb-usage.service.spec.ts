import { KbUsageService } from "../../../../../modules/kb/usage/kb-usage.service.js";
import type { KbPrincipal } from "../../../../../modules/kb/policy/kb-policy.types.js";

const principal = (perms: string[], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u-1",
  tenantId: "t-1",
  teamIds: [],
  permissions: new Set(perms),
  active: true,
  ...over,
});

const ROWS = [
  { space_id: "s-c", space_kind: "company", project_key: null, owner_user_id: null, orphaned: false, page_count: 3, trashed_page_count: 1, attachment_count: 2, attachment_bytes: 300 },
  { space_id: "s-p", space_kind: "project", project_key: "ALY", owner_user_id: null, orphaned: false, page_count: 5, trashed_page_count: 0, attachment_count: 0, attachment_bytes: 0 },
  { space_id: "s-u1", space_kind: "personal", project_key: null, owner_user_id: "u-9", orphaned: true, page_count: 2, trashed_page_count: 0, attachment_count: 1, attachment_bytes: 50 },
] as const;

describe("KbUsageService (AC-61, D-128)", () => {
  let repo: { aggregate: jest.Mock };
  let service: KbUsageService;

  beforeEach(() => {
    repo = { aggregate: jest.fn(async () => ROWS.map((r) => ({ ...r }))) };
    service = new KbUsageService(repo as never);
  });

  it.each([["documentation_items:manage"], ["projects:manage"]])("a tenant admin (%s) gets the aggregate for the token tenant", async (perm) => {
    const out = await service.usage(principal([perm]));
    expect(repo.aggregate).toHaveBeenCalledWith("t-1");
    expect(out.total_pages).toBe(10);
    expect(out.total_attachment_bytes).toBe(350);
    expect(out.spaces).toHaveLength(3);
  });

  it.each([
    [[]],
    [["documentation_items:select", "documentation_items:update", "projects:select"]],
  ])("a non-admin (%j) gets KB_FORBIDDEN and nothing is queried", async (perms) => {
    await expect(service.usage(principal(perms))).rejects.toMatchObject({ code: "KB_FORBIDDEN" });
    expect(repo.aggregate).not.toHaveBeenCalled();
  });

  it("an inactive principal holding manage permissions still gets KB_FORBIDDEN", async () => {
    await expect(service.usage(principal(["documentation_items:manage"], { active: false }))).rejects.toMatchObject({
      code: "KB_FORBIDDEN",
    });
    expect(repo.aggregate).not.toHaveBeenCalled();
  });

  it("is content free: only counters, ids, kind, key and the orphaned flag are exposed", async () => {
    const out = await service.usage(principal(["projects:manage"]));
    expect(Object.keys(out).sort()).toEqual(["spaces", "total_attachment_bytes", "total_pages"]);
    for (const s of out.spaces) {
      expect(Object.keys(s).sort()).toEqual([
        "attachment_bytes",
        "attachment_count",
        "key",
        "orphaned",
        "owner_user_id",
        "page_count",
        "space_id",
        "space_kind",
        "trashed_page_count",
      ]);
    }
    const [company, project, personal] = out.spaces;
    expect([company.key, project.key, personal.key]).toEqual(["_company", "ALY", "~me"]);
    expect(personal).toMatchObject({ owner_user_id: "u-9", orphaned: true, attachment_bytes: 50 });
    expect(company.owner_user_id).toBeNull();
    expect(project.trashed_page_count).toBe(0);
  });
});
