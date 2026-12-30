import { KB_ROUTE_LIST } from "../../../../../modules/kb/kb.contract.js";
import { capabilitiesOf } from "../../../../../modules/kb/policy/kb-policy.js";
import { KbPrincipal, KbSpaceDescriptor } from "../../../../../modules/kb/policy/kb-policy.types.js";

// ALY-42.19 AC-45: documentation_items select/insert/update/delete mapped onto read/write/delete,
// exhaustively over every subset of the module actions, across space kinds. Complements kb-policy.spec.

const TENANT = "t1";
const TEAM = "team-1";
const ME = "me";
const ACTIONS = ["select", "insert", "update", "delete"] as const;

const base = { tenantId: TENANT, projectArchived: false, projectDeleted: false, teamDeleted: false };
const SPACES: Record<string, KbSpaceDescriptor> = {
  company: { ...base, kind: "company" },
  project: { ...base, kind: "project", projectId: "p1", projectTeamId: TEAM },
  personalOwn: { ...base, kind: "personal", ownerUserId: ME },
  personalOther: { ...base, kind: "personal", ownerUserId: "someone" },
  personalOrphaned: { ...base, kind: "personal", ownerUserId: ME, orphanedAt: new Date() },
};

// The project-level role and the tenant-admin standing are held at the maximum so only the module
// action table varies: admin of the project (membership + projects:delete) and documentation admin.
const principal = (doc: string[], over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: ME,
  tenantId: TENANT,
  teamIds: [TEAM],
  permissions: new Set([...doc.map((a) => `documentation_items:${a}`), "projects:manage", "projects:delete", "projects:update"]),
  active: true,
  ...over,
});

const subsets = (): string[][] => {
  const out: string[][] = [];
  for (let mask = 0; mask < 1 << ACTIONS.length; mask++) out.push(ACTIONS.filter((_, i) => mask & (1 << i)));
  return out;
};

describe("AC-45 role matrix over the kb policy", () => {
  describe.each(["company", "project"])("%s space", (kind) => {
    it.each(subsets().map((s) => [s.join("+") || "(none)", s] as const))("documentation_items %s", (_label, held) => {
      const has = (a: string) => held.includes(a as never);
      const caps = capabilitiesOf(principal([...held]), SPACES[kind]);
      // select -> read; insert or update -> write; delete -> delete; nothing without select
      expect(caps).toEqual({
        read: has("select"),
        write: has("select") && (has("insert") || has("update")),
        delete: has("select") && has("delete"),
      });
    });

    it("documentation_items:manage covers every action; a role without select receives nothing", () => {
      expect(capabilitiesOf(principal(["manage"]), SPACES[kind])).toEqual({ read: true, write: true, delete: true });
      expect(capabilitiesOf(principal(["insert", "update", "delete"]), SPACES[kind])).toEqual({ read: false, write: false, delete: false });
    });
  });

  describe("personal spaces ignore the module action table", () => {
    it.each(subsets().map((s) => [s.join("+") || "(none)", s] as const))("own, non-orphaned, holding %s: full access", (_label, held) => {
      expect(capabilitiesOf(principal([...held]), SPACES.personalOwn)).toEqual({ read: true, write: true, delete: true });
    });

    it.each(subsets().map((s) => [s.join("+") || "(none)", s] as const))("another member's or orphaned space, holding %s: nothing (manage included)", (_label, held) => {
      for (const kind of ["personalOther", "personalOrphaned"]) {
        for (const extra of [[], ["manage"]]) {
          expect(capabilitiesOf(principal([...held, ...extra]), SPACES[kind])).toEqual({ read: false, write: false, delete: false });
        }
      }
    });
  });

  it("every route of the table is governed by the three capabilities above (write for trash list and presence, delete for redact/purge)", () => {
    // Guards against a route added to the table without a conscious decision about this matrix:
    // each new row must be added here after choosing the capability it requires.
    const KNOWN = [
      "listSpaces", "tree", "resolvePage", "getPage", "listVersions", "getVersion", "diffVersions", "outline",
      "readSection", "backlinks", "specPages", "search", "attachmentUrl", "signAttachments", "spaceActivity", // read
      "createPage", "savePage", "movePage", "restorePage", "restoreVersion", "writeSection", "copyPage",
      "capture", "uploadUrl", "completeUpload", "closeSession", "presence", "listTrash", // write
      "deletePage", "redact", "deleteAttachment", "purgePage", // delete (purge also needs write)
      "usage", // caller's own spaces only
      "embeddingsSetting", "updateEmbeddingsSetting", // tenant administrators only (ALY-48 AC-05)
    ];
    expect([...KNOWN].sort()).toEqual(KB_ROUTE_LIST.map((r) => r.name).sort());
  });
});
