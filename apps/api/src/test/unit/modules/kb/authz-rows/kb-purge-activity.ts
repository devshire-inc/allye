import { KB_AUTHZ_TRASH_BATCH_ID } from "../authz-harness.js";
import { AuthzRow, ExpectInput, Outcome, TargetRefs } from "./row-contract.js";

/**
 * Rows of "Delete forever" and the space activity read (ALY-158 AC-03, AC-08, AC-09, AC-14). See
 * `row-contract.ts`; the driver and the other row files are not edited.
 *
 * purgePage follows the fixed order of BR-02: no read or no write is KB_NOT_FOUND (a trashed page exists
 * only for a caller who can write, so delete without write is NOT_FOUND too), no delete is KB_FORBIDDEN,
 * then the state: the trashed batch root with the batch the trash listed is purged, a live page is the
 * same KB_NOT_FOUND. A personal access token is KB_FORBIDDEN before any lookup, whoever the user is
 * (BR-04). spaceActivity is a plain read of the space (BR-08). Neither is delegated: the MCP channel
 * answers MCP_FORBIDDEN (driven by the delegation section of the matrix).
 */

const purge = (r: TargetRefs) => ({ method: "POST" as const, path: `/kb/pages/${r.page}/purge`, body: { delete_batch_id: KB_AUTHZ_TRASH_BATCH_ID } });

/** BR-02 up to the state check; `state` is the answer to a caller who can read, write and delete. */
const purgeOrder =
  (state: Outcome) =>
  (i: ExpectInput): Outcome =>
    !i.caps.read || !i.caps.write ? "NOT_FOUND" : !i.caps.delete ? "FORBIDDEN" : state;

export const AUTHZ_ROWS: AuthzRow[] = [
  {
    route: "purgePage",
    capability: "delete",
    cases: [
      { label: "purge a trashed batch root", target: "trashedPage", pageAddressed: true, expected: purgeOrder("ALLOWED"), build: purge },
      // The same order; a caller who passes it then meets "not in the trash" (KB_NOT_FOUND, like an unknown page).
      { label: "purge a page that is not in the trash", target: "page", pageAddressed: true, expected: purgeOrder("NOT_FOUND"), build: purge },
      {
        label: "purge with a personal access token (browser session only)",
        target: "trashedPage",
        expected: () => "FORBIDDEN",
        build: (r) => ({ ...purge(r), headers: { "x-test-pat": "1" } }),
      },
    ],
  },
  {
    route: "spaceActivity",
    capability: "read",
    cases: [{ label: "recent activity of the space", target: "space", build: (r) => ({ method: "GET", path: `/kb/spaces/${r.space}/activity` }) }],
  },
];
