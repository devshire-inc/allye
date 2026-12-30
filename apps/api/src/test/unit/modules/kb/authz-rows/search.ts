import { AuthzRow } from "./row-contract.js";

/**
 * Rows of the search route (ALY-43.3, BR-01, AC-06). The scoped case addresses a space: an unreadable
 * or foreign space is KB_NOT_FOUND for every cause (D-04), a readable one answers 200. The unscoped
 * request is never an authorization error (it returns the readable subset) and is covered by
 * search.spec.ts and the database differential.
 */
export const AUTHZ_ROWS: AuthzRow[] = [
  {
    route: "search",
    capability: "read",
    cases: [
      {
        label: "search inside one space",
        target: "space",
        build: (r) => ({ method: "GET", path: "/kb/search", query: { q: "deploy", space: r.space } }),
      },
    ],
  },
];
