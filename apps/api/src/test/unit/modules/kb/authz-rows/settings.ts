import { isActive } from "../authz-harness.js";
import { AuthzRow, ExpectInput, Outcome } from "./row-contract.js";

/**
 * Rows of the tenant settings routes (ALY-48 AC-05, D-115). Same standing as `usage` (D-22):
 * documentation_items:manage or projects:manage on an active membership; everyone else, inactive
 * principals included, is FORBIDDEN, never NOT_FOUND. Not delegated: the MCP channel answers
 * MCP_FORBIDDEN (driven by the delegation section of the matrix).
 */
const tenantAdminOnly = (i: ExpectInput): Outcome =>
  isActive(i.principal) && (i.principal.perms.includes("projects:manage") || i.docset === "manage") ? "ALLOWED" : "FORBIDDEN";

export const AUTHZ_ROWS: AuthzRow[] = [
  {
    route: "embeddingsSetting",
    capability: "admin",
    cases: [
      {
        label: "read the tenant embeddings setting",
        target: "none",
        build: () => ({ method: "GET", path: "/kb/settings/embeddings" }),
        expected: tenantAdminOnly,
      },
    ],
  },
  {
    route: "updateEmbeddingsSetting",
    capability: "admin",
    cases: [
      {
        label: "disable embeddings for the tenant",
        target: "none",
        build: () => ({ method: "PUT", path: "/kb/settings/embeddings", body: { enabled: false } }),
        expected: tenantAdminOnly,
      },
    ],
  },
];
