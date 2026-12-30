import { canDelete, canRead, canWrite, capabilitiesOf } from "../../../../../modules/kb/policy/kb-policy.js";
import { KbPrincipal, KbSpaceDescriptor } from "../../../../../modules/kb/policy/kb-policy.types.js";

// Truth table of the knowledge base policy (ALY-42.2: BR-02, BR-03, BR-15, AC-03, AC-04, AC-57, D-18, D-22).

const TENANT = "tenant-a";
const TEAM = "team-1";
const ME = "user-me";

const principal = (perms: string[], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: ME,
  tenantId: TENANT,
  teamIds: [TEAM],
  permissions: new Set(perms),
  active: true,
  ...over,
});

const company = (over: Partial<KbSpaceDescriptor> = {}): KbSpaceDescriptor => ({
  kind: "company",
  tenantId: TENANT,
  projectArchived: false,
  projectDeleted: false,
  teamDeleted: false,
  ...over,
});

const project = (over: Partial<KbSpaceDescriptor> = {}): KbSpaceDescriptor => ({
  kind: "project",
  tenantId: TENANT,
  projectId: "proj-1",
  projectTeamId: TEAM,
  projectArchived: false,
  projectDeleted: false,
  teamDeleted: false,
  ...over,
});

const personal = (over: Partial<KbSpaceDescriptor> = {}): KbSpaceDescriptor => ({
  kind: "personal",
  tenantId: TENANT,
  ownerUserId: ME,
  projectArchived: false,
  projectDeleted: false,
  teamDeleted: false,
  ...over,
});

const caps = (p: KbPrincipal, s: KbSpaceDescriptor) => ({
  read: canRead(p, s),
  write: canWrite(p, s),
  delete: canDelete(p, s),
});
const R = { read: true, write: false, delete: false };
const RW = { read: true, write: true, delete: false };
const RWD = { read: true, write: true, delete: true };
const NONE = { read: false, write: false, delete: false };

const DOC_SELECT = "documentation_items:select";
const DOC_WRITE = ["documentation_items:select", "documentation_items:insert", "documentation_items:update"];
const DOC_ALL = [...DOC_WRITE, "documentation_items:delete"];

describe("kb policy: company space", () => {
  it("tenant admin (documentation_items:manage) reads, writes and deletes", () => {
    expect(caps(principal(["documentation_items:manage"]), company())).toEqual(RWD);
  });

  it("tenant admin through the projects:manage fallback needs the module action table too (intersection)", () => {
    expect(caps(principal(["projects:manage", ...DOC_ALL]), company())).toEqual(RWD);
    expect(caps(principal(["projects:manage"]), company())).toEqual(NONE);
  });

  it("a documentation_items:manage holder without select still gets everything (manage covers the table)", () => {
    expect(caps(principal(["documentation_items:manage"]), company())).toEqual(RWD);
  });

  it("another tenant member reads with documentation_items:select and nothing else", () => {
    expect(caps(principal([DOC_SELECT]), company())).toEqual(R);
    expect(caps(principal(DOC_ALL), company())).toEqual(R);
  });

  it("a role without documentation_items:select gets nothing, even with other write actions", () => {
    expect(caps(principal([]), company())).toEqual(NONE);
    expect(
      caps(principal(["documentation_items:insert", "documentation_items:update", "documentation_items:delete"]), company()),
    ).toEqual(NONE);
  });

  it("the admin intersection: projects:manage + select only reads, but cannot write without insert/update", () => {
    expect(caps(principal(["projects:manage", DOC_SELECT]), company())).toEqual(R);
  });

  it("another tenant gets nothing", () => {
    expect(caps(principal(["documentation_items:manage"], { tenantId: "tenant-b" }), company())).toEqual(NONE);
  });

  it("a removed member (no teams, no permissions) gets nothing", () => {
    expect(caps(principal([], { teamIds: [] }), company())).toEqual(NONE);
  });

  it("a soft-deleted space is unreadable", () => {
    expect(caps(principal(["documentation_items:manage"]), company({ deletedAt: new Date() }))).toEqual(NONE);
  });
});

describe("kb policy: project space (D-22 mapping)", () => {
  it("a team member with documentation_items:select reads only", () => {
    expect(caps(principal([DOC_SELECT]), project())).toEqual(R);
  });

  it("an editor (membership AND projects:update, plus doc insert/update) reads and writes, never deletes", () => {
    expect(caps(principal([...DOC_ALL, "projects:update"]), project())).toEqual(RW);
  });

  it("an editor whose role lacks the documentation write actions only reads (D-18 on top)", () => {
    expect(caps(principal([DOC_SELECT, "projects:update"]), project())).toEqual(R);
  });

  it("projects:update without team membership does not write", () => {
    expect(caps(principal([...DOC_ALL, "projects:update"], { teamIds: ["other-team"] }), project())).toEqual(NONE);
  });

  it("an admin (membership AND projects:delete) reads, writes and deletes", () => {
    expect(caps(principal([...DOC_ALL, "projects:delete"]), project())).toEqual(RWD);
  });

  it("projects:manage grants admin without membership", () => {
    expect(caps(principal([...DOC_ALL, "projects:manage"], { teamIds: [] }), project())).toEqual(RWD);
  });

  it("a non-member without projects:manage gets nothing", () => {
    expect(caps(principal(DOC_ALL, { teamIds: ["other-team"] }), project())).toEqual(NONE);
  });

  it("the tenant admin (documentation_items:manage) gets only what the project mapping grants", () => {
    const admin = principal(["documentation_items:manage"], { teamIds: ["other-team"] });
    expect(caps(admin, project())).toEqual(NONE);
    expect(caps(principal(["documentation_items:manage"]), project())).toEqual(R);
  });

  it("a role without documentation_items:select gets nothing in a project space", () => {
    expect(caps(principal(["projects:manage", "projects:update", "projects:delete"]), project())).toEqual(NONE);
  });

  it("an archived project keeps reads but refuses writes and deletes (AC-04)", () => {
    const admin = principal([...DOC_ALL, "projects:delete", "projects:update"]);
    expect(caps(admin, project({ projectArchived: true }))).toEqual(R);
    expect(caps(admin, project({ projectArchived: false }))).toEqual(RWD);
  });

  it("a deleted project or a deleted team makes the space unreadable at once", () => {
    const admin = principal([...DOC_ALL, "projects:manage"]);
    expect(caps(admin, project({ projectDeleted: true }))).toEqual(NONE);
    expect(caps(admin, project({ teamDeleted: true }))).toEqual(NONE);
    expect(caps(admin, project({ deletedAt: new Date() }))).toEqual(NONE);
  });

  it("another tenant gets nothing", () => {
    expect(caps(principal([...DOC_ALL, "projects:manage"], { tenantId: "tenant-b" }), project())).toEqual(NONE);
  });

  it("a project descriptor without its project id or team fails closed", () => {
    expect(caps(principal([...DOC_ALL, "projects:manage"]), project({ projectId: undefined }))).toEqual(NONE);
    expect(caps(principal(DOC_ALL), project({ projectTeamId: undefined }))).toEqual(NONE);
  });

  it("access to a project space: membership or projects:manage always", () => {
    const stranger = principal([...DOC_ALL, "projects:update", "projects:delete"], { teamIds: ["other-team"] });
    expect(caps(stranger, project())).toEqual(NONE);
  });
});

describe("kb policy: personal space (D-07, BR-15, AC-57)", () => {
  it("the owner reads, writes and deletes without any module permission", () => {
    expect(caps(principal([], { teamIds: [] }), personal())).toEqual(RWD);
  });

  it("nobody else has anything, a tenant admin included", () => {
    const other = principal(["documentation_items:manage", "projects:manage"], { userId: "someone-else" });
    expect(caps(other, personal())).toEqual(NONE);
  });

  it("an orphaned space is closed to everyone, the returning owner included", () => {
    expect(caps(principal([]), personal({ orphanedAt: new Date() }))).toEqual(NONE);
  });

  it("another tenant gets nothing even for the same user id", () => {
    expect(caps(principal([], { tenantId: "tenant-b" }), personal())).toEqual(NONE);
  });

  it("a deleted space and a descriptor without owner fail closed", () => {
    expect(caps(principal([]), personal({ deletedAt: new Date() }))).toEqual(NONE);
    expect(caps(principal([]), personal({ ownerUserId: undefined }))).toEqual(NONE);
  });

  it("an archived or deleted project flag on a personal descriptor changes nothing", () => {
    expect(caps(principal([]), personal({ projectArchived: true }))).toEqual(RWD);
  });
});

describe("kb policy: inactive principal (removed or inactive member with a valid token)", () => {
  const inactive = principal(["documentation_items:manage", "projects:manage"], { active: false });

  it("gets nothing anywhere, personal space included", () => {
    expect(caps(inactive, company())).toEqual(NONE);
    expect(caps(inactive, project())).toEqual(NONE);
    expect(caps(inactive, personal())).toEqual(NONE);
  });
});

describe("kb policy: module action table rows (D-18)", () => {
  it("only documentation_items:update (no select) gets nothing", () => {
    // select is required for any capability: update alone gets nothing.
    expect(caps(principal(["documentation_items:update", "projects:manage"]), company())).toEqual(NONE);
  });

  it("select + only update writes; select + only insert writes (either action gives write)", () => {
    const admin = ["projects:manage", DOC_SELECT];
    expect(caps(principal([...admin, "documentation_items:update"]), company())).toEqual(RW);
    expect(caps(principal([...admin, "documentation_items:insert"]), company())).toEqual(RW);
  });

  it("delete without select gets nothing; select + delete (admin) deletes without write", () => {
    const admin = ["projects:manage"];
    expect(caps(principal([...admin, "documentation_items:delete"]), company())).toEqual(NONE);
    expect(caps(principal([...admin, DOC_SELECT, "documentation_items:delete"]), company())).toEqual({
      read: true,
      write: false,
      delete: true,
    });
  });

  it("documentation_items:manage alone covers the whole table in company and (with membership roles) project spaces", () => {
    expect(caps(principal(["documentation_items:manage"]), company())).toEqual(RWD);
    expect(caps(principal(["documentation_items:manage", "projects:delete"]), project())).toEqual(RWD);
  });
});

describe("kb policy: capabilitiesOf", () => {
  it("returns the three booleans of one space", () => {
    expect(capabilitiesOf(principal([DOC_SELECT]), company())).toEqual(R);
  });

  it("is pure: the same inputs give the same answers and never throw on malformed descriptors", () => {
    const p = principal(DOC_ALL);
    const weird = { kind: "nonsense" } as unknown as KbSpaceDescriptor;
    expect(() => capabilitiesOf(p, weird)).not.toThrow();
    expect(capabilitiesOf(p, weird)).toEqual(NONE);
  });
});
