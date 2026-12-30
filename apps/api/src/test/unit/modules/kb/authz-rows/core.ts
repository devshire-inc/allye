import { isActive, SCENARIOS } from "../authz-harness.js";
import { AuthzCase, AuthzRow, ExpectInput, Outcome } from "./row-contract.js";

/**
 * Rows of every route of `KB_ROUTES` that exists today (ALY-42.15). See `row-contract.ts` for the
 * contract; later specs add their own `authz-rows/<feature>.ts` file next to this one.
 */

const ORPHANED_OWNER = SCENARIOS.personalOrphaned.ownerUserId;

const readCase = (label: string, build: AuthzCase["build"], extra: Partial<AuthzCase> = {}): AuthzCase => ({
  label,
  target: "page",
  pageAddressed: true,
  build,
  ...extra,
});

const writeBody = {
  save: { title: "A new title", content_md: "# Intro\nChanged body\n", base_revision: 5 },
};

/** A trashed page is invisible to a caller who cannot write (AC-22): NOT_FOUND for readers, like an unreadable one. */
const trashedVisibleToWriters = (input: ExpectInput): Outcome => (input.caps.write ? "ALLOWED" : "NOT_FOUND");

export const AUTHZ_ROWS: AuthzRow[] = [
  // spaces and tree
  {
    route: "listSpaces",
    capability: "list",
    // Never an error: an inactive caller gets an empty list; the content is asserted per principal (AC-57).
    cases: [{ label: "list", target: "none", build: () => ({ method: "GET", path: "/kb/spaces" }), expected: () => "ALLOWED" }],
  },
  {
    route: "tree",
    capability: "read",
    cases: [
      { label: "tree of the space", target: "space", build: (r) => ({ method: "GET", path: `/kb/spaces/${r.space}/tree` }) },
    ],
  },
  // pages
  {
    route: "createPage",
    capability: "write",
    cases: [
      {
        label: "create a root page in the space",
        target: "space",
        build: (r) => ({ method: "POST", path: "/kb/pages", body: { space: r.space, title: "New page", content_md: "hello" } }),
      },
      {
        label: "create under a parent page (parent addressed by id or short id)",
        target: "page",
        pageAddressed: true,
        build: (r) => ({ method: "POST", path: "/kb/pages", body: { space: r.space, parent: r.page, title: "Child", content_md: "hello" } }),
      },
    ],
  },
  {
    route: "resolvePage",
    capability: "read",
    cases: [
      {
        label: "resolve by URL path",
        target: "page",
        build: (r) => ({ method: "GET", path: "/kb/pages/resolve", query: { path: r.pageUrl } }),
      },
    ],
  },
  {
    route: "getPage",
    capability: "read",
    cases: [
      readCase("read the page", (r) => ({ method: "GET", path: `/kb/pages/${r.page}` })),
      readCase("read a trashed page", (r) => ({ method: "GET", path: `/kb/pages/${r.page}` }), {
        target: "trashedPage",
        expected: trashedVisibleToWriters,
        pageAddressed: false,
      }),
    ],
  },
  {
    route: "savePage",
    capability: "write",
    cases: [readCase("save the page", (r) => ({ method: "PUT", path: `/kb/pages/${r.page}`, body: writeBody.save }))],
  },
  {
    route: "movePage",
    capability: "write",
    cases: [readCase("move the page to the root", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/move`, body: { parent: null } }))],
  },
  {
    route: "deletePage",
    capability: "delete",
    cases: [readCase("delete the page", (r) => ({ method: "DELETE", path: `/kb/pages/${r.page}` }))],
  },
  {
    route: "restorePage",
    capability: "write",
    cases: [
      readCase("restore a trashed page", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/restore` }), {
        target: "trashedPage",
        expected: trashedVisibleToWriters,
        pageAddressed: false,
      }),
      readCase("restore a page that is not in the trash", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/restore` }), {
        // write is checked first (KB_FORBIDDEN for a reader); a writer then meets "not in the trash" (KB_NOT_FOUND).
        expected: (i) => (!i.caps.read ? "NOT_FOUND" : !i.caps.write ? "FORBIDDEN" : "NOT_FOUND"),
      }),
    ],
  },
  {
    route: "listTrash",
    capability: "write",
    cases: [{ label: "list the trash of the space", target: "space", build: (r) => ({ method: "GET", path: `/kb/spaces/${r.space}/trash` }) }],
  },
  {
    route: "copyPage",
    capability: "write",
    cases: [
      readCase("copy to the caller's personal space (source needs read only)", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/copy`, body: { space: "~me" } }), {
        expected: (i) => (!i.caps.read ? "NOT_FOUND" : !i.active || i.principal.userId === ORPHANED_OWNER ? "NOT_FOUND" : "ALLOWED"),
      }),
      readCase("copy into the space of the page (target needs write)", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/copy`, body: { space: r.space } })),
    ],
  },
  // personal space, usage
  {
    route: "capture",
    capability: "ownPersonal",
    cases: [
      {
        label: "capture a note into the Inbox",
        target: "none",
        build: () => ({ method: "POST", path: "/kb/personal/capture", body: { title: "Idea", content_md: "a quick note" } }),
        // Personal access ignores the module permissions; an inactive member or an orphaned space is NOT_FOUND (BR-15).
        expected: (i) => (!isActive(i.principal) || i.principal.userId === ORPHANED_OWNER ? "NOT_FOUND" : "ALLOWED"),
      },
    ],
  },
  {
    route: "usage",
    capability: "admin",
    cases: [
      {
        label: "tenant usage",
        target: "none",
        build: () => ({ method: "GET", path: "/kb/usage" }),
        // D-22: documentation_items:manage or projects:manage; everyone else (inactive included) is FORBIDDEN, never NOT_FOUND.
        expected: (i) =>
          isActive(i.principal) && (i.principal.perms.includes("projects:manage") || i.docset === "manage") ? "ALLOWED" : "FORBIDDEN",
      },
    ],
  },
  // sessions and presence
  {
    route: "closeSession",
    capability: "read",
    cases: [readCase("close the open session", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/session/close` }))],
  },
  {
    route: "presence",
    capability: "write",
    cases: [readCase("heartbeat", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/presence` }))],
  },
  // versions
  {
    route: "listVersions",
    capability: "read",
    cases: [readCase("list versions", (r) => ({ method: "GET", path: `/kb/pages/${r.page}/versions` }))],
  },
  {
    route: "getVersion",
    capability: "read",
    cases: [readCase("read a version", (r) => ({ method: "GET", path: `/kb/pages/${r.page}/versions/1` }))],
  },
  {
    route: "diffVersions",
    capability: "read",
    cases: [readCase("diff two versions", (r) => ({ method: "GET", path: `/kb/pages/${r.page}/diff`, query: { from: "1", to: "2" } }))],
  },
  {
    route: "restoreVersion",
    capability: "write",
    cases: [readCase("restore a version", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/versions/1/restore`, body: {} }))],
  },
  // redaction
  {
    route: "redact",
    capability: "delete",
    cases: [readCase("redact a string", (r) => ({ method: "POST", path: `/kb/pages/${r.page}/redact`, body: { text: "needle-needle-8" } }))],
  },
  // sections
  {
    route: "outline",
    capability: "read",
    cases: [readCase("outline", (r) => ({ method: "GET", path: `/kb/pages/${r.page}/outline` }))],
  },
  {
    route: "readSection",
    capability: "read",
    cases: [readCase("read a section", (r) => ({ method: "GET", path: `/kb/pages/${r.page}/section`, query: { path: ["Intro"] } }))],
  },
  {
    route: "writeSection",
    capability: "write",
    cases: [
      readCase("append to a section", (r) => ({
        method: "PUT",
        path: `/kb/pages/${r.page}/section`,
        body: { path: ["Intro"], mode: "append", text: "more", base_revision: 5 },
      })),
    ],
  },
  // links
  {
    route: "backlinks",
    capability: "read",
    cases: [readCase("backlinks", (r) => ({ method: "GET", path: `/kb/pages/${r.page}/backlinks` }))],
  },
  {
    route: "specPages",
    capability: "read",
    cases: [
      {
        label: "pages that mention a spec",
        target: "spec",
        build: (r) => ({ method: "GET", path: `/kb/specs/${r.spec}/pages` }),
        // The spec must be one the caller can read: projects:select or projects:manage, and membership of
        // the project's team or projects:manage, inside the tenant (AC-29). Documentation permissions are not involved.
        expected: (i) => {
          const { principal } = i;
          const manager = principal.perms.includes("projects:manage");
          const selects = manager || principal.perms.includes("projects:select");
          return isActive(principal) && principal.tenantId === "tenant-1" && selects && (manager || principal.teamIds.includes("team-1"))
            ? "ALLOWED"
            : "NOT_FOUND";
        },
      },
    ],
  },
  // attachments
  {
    route: "uploadUrl",
    capability: "write",
    cases: [
      readCase("request an upload url", (r) => ({
        method: "POST",
        path: `/kb/pages/${r.page}/attachments/upload-url`,
        body: { filename: "diagram.png", mime_type: "image/png", size_bytes: 1024 },
      })),
    ],
  },
  {
    route: "completeUpload",
    capability: "write",
    cases: [
      {
        label: "complete an upload (authorized by the attachment's page)",
        target: "attachment",
        build: (r) => ({ method: "POST", path: `/kb/attachments/${r.attachment}/complete` }),
      },
    ],
  },
  {
    route: "attachmentUrl",
    capability: "read",
    cases: [
      {
        label: "signed url of an attachment",
        target: "attachment",
        build: (r) => ({ method: "GET", path: `/kb/attachments/${r.attachment}/url` }),
      },
    ],
  },
  {
    route: "signAttachments",
    capability: "read",
    cases: [
      readCase("sign a batch of attachment ids", (r) => ({
        method: "POST",
        path: `/kb/pages/${r.page}/attachments/sign`,
        body: { attachment_ids: [r.attachment] },
      })),
    ],
  },
  {
    route: "deleteAttachment",
    capability: "write",
    cases: [
      {
        label: "delete an attachment (write on its page)",
        target: "attachment",
        build: (r) => ({ method: "DELETE", path: `/kb/attachments/${r.attachment}` }),
      },
    ],
  },
];

