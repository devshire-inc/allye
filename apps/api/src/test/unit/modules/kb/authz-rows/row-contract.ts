import type { KbRouteName } from "../../../../../modules/kb/kb.contract.js";
import type { AuthzRequest, DocsetKey, PrincipalDef, Scenario } from "../authz-harness.js";
import { docsetActions, isActive, TEAM } from "../authz-harness.js";

/**
 * ROW CONTRACT of the kb route x role matrix (ALY-42 AC-02, AC-52; owned by ALY-42.15).
 *
 * `authz-matrix.spec.ts` loads every `authz-rows/*.ts` file (this file excepted) and expects each to
 * export `AUTHZ_ROWS: AuthzRow[]`. It FAILS when a route of `KB_ROUTES` has no row in any file, and
 * when a row names a route that is not in the table. `core.ts` holds the rows of every route that
 * exists today; a later spec that adds routes to `KB_ROUTES` adds ONE row file for them
 * (`authz-rows/<feature>.ts`) and nothing else: the driver runs rows x principals x scenarios.
 *
 * A row describes how to call one route and WHO may do what:
 *  - `route`: the `KB_ROUTES` key;
 *  - `capability`: the class of the route (read, write, delete, or a named special class). It is the
 *    single source for the default outcome of a case and is asserted against the capability class
 *    each route is documented to need (permission-actions.spec.ts);
 *  - `cases`: one or more requests. A case has a `target` (what the route addresses: a live page, a
 *    trashed page, a space, an attachment of a page, a spec, or nothing), a `build` function that
 *    receives the references of the scenario under test and returns the HTTP request, and an optional
 *    `expected` override for the routes whose outcome is not the plain capability answer.
 *
 * The driver supplies principals (tenant admin, project admin, editor, member without edit, tenant
 * member not in the project, outsider, other tenant user, personal owner, orphaned owner, and the
 * MCP-delegated user) and scenarios (company page, project page, own personal page, orphaned
 * personal page, other tenant page), each with and without the documentation_items permissions. The
 * outcome oracle below is written from the spec's tables (BR-02, BR-03, D-18, D-22), independent of
 * `kb-policy.ts`.
 */

export type Outcome = "ALLOWED" | "NOT_FOUND" | "FORBIDDEN";

export type CapabilityClass =
  | "read" // read on the addressed space: unreadable is KB_NOT_FOUND
  | "write" // read, then write: a reader gets KB_FORBIDDEN
  | "delete" // read, then delete: a writer without delete gets KB_FORBIDDEN
  | "list" // GET /kb/spaces: never an error, returns the readable subset
  | "admin" // tenant administrators only, everyone else KB_FORBIDDEN (usage)
  | "ownPersonal"; // writes into the caller's own personal space (capture)

export type CaseTarget = "page" | "trashedPage" | "space" | "attachment" | "spec" | "none";

/** Capabilities the oracle derives for a principal on the space of a scenario. */
export interface Caps {
  read: boolean;
  write: boolean;
  delete: boolean;
}

/** References of the entity a request addresses, already in the form under test (UUID or short id). */
export interface TargetRefs {
  /** Page UUID or short id, per the addressing style of the run. */
  page: string;
  pageUuid: string;
  pageShort: string;
  /** `/kb/<space-key>/<slug>-<short_id>` of the page. */
  pageUrl: string;
  space: string;
  attachment: string;
  spec: string;
}

export interface ExpectInput {
  principal: PrincipalDef;
  docset: DocsetKey;
  scenario: Scenario;
  caps: Caps;
  /** Active member of the tenant of the scenario (membership verified). */
  active: boolean;
}

export interface AuthzCase {
  label: string;
  target: CaseTarget;
  /** Defaults to the row's capability class. */
  expected?: (input: ExpectInput) => Outcome;
  build(refs: TargetRefs): AuthzRequest;
  /** Accepted statuses of an ALLOWED outcome (default: 200 or 201). */
  allowedStatus?: number[];
  /** The case addresses a page: it is also run by short id (AC-52) and by the malformed/unknown id set. */
  pageAddressed?: boolean;
}

export interface AuthzRow {
  route: KbRouteName;
  capability: CapabilityClass;
  cases: AuthzCase[];
}

// ---------------------------------------------------------------------------------------------
// Oracle (BR-02, BR-03, D-18, D-22): written from the tables, not from the policy code.
// ---------------------------------------------------------------------------------------------

export function oracleCaps(principal: PrincipalDef, docset: DocsetKey, scenario: Scenario): Caps {
  const none: Caps = { read: false, write: false, delete: false };
  // Inactive standing (not a member, suspended, invited, deactivated user) and other tenants get nothing anywhere.
  if (!isActive(principal) || principal.tenantId !== scenario.tenantId) return none;
  // AC-04, D-20: a deleted project, a deleted team or a deleted space is unreadable at once, for everyone.
  if (scenario.spaceDeleted || scenario.projectDeleted || scenario.teamDeleted) return none;
  if (scenario.kind === "personal") {
    // The owner keeps full access whatever the module permissions are; nobody else gets anything (tenant admin included).
    const open = scenario.ownerUserId === principal.userId && !scenario.orphaned;
    return open ? { read: true, write: true, delete: true } : none;
  }
  const docs = docsetActions(docset);
  const hasDoc = (action: string) => docs.includes("manage") || docs.includes(action);
  if (!hasDoc("select")) return none;
  const manager = principal.perms.includes("projects:manage") || docs.includes("manage");
  if (scenario.kind === "company") {
    return { read: true, write: manager && (hasDoc("insert") || hasDoc("update")), delete: manager && hasDoc("delete") };
  }
  const member = principal.teamIds.includes(TEAM);
  const admin = (member && principal.perms.includes("projects:delete")) || principal.perms.includes("projects:manage");
  const editor = (member && principal.perms.includes("projects:update")) || admin;
  if (!(member || principal.perms.includes("projects:manage"))) return none;
  // AC-04: an archived project keeps reads, refuses every write and delete (admins and tenant managers included).
  const writable = !scenario.archived;
  return {
    read: true,
    write: writable && editor && (hasDoc("insert") || hasDoc("update")),
    delete: writable && admin && hasDoc("delete"),
  };
}

/** Outcome of a plain capability class given the oracle capabilities. */
export function outcomeOf(capability: "read" | "write" | "delete", caps: Caps): Outcome {
  if (!caps.read) return "NOT_FOUND";
  if (capability === "read") return "ALLOWED";
  if (capability === "write") return caps.write ? "ALLOWED" : "FORBIDDEN";
  return caps.delete ? "ALLOWED" : "FORBIDDEN";
}
