import { RequirePermission } from "@v2/access";

import { OrganizationView } from "./OrganizationView";

/**
 * Organization (ALY-76.3, v1 `pages/Organization.tsx`). Gated by `route.organization`: when denied the v1
 * Access Denied outcome shows and `OrganizationView` (and so every tenant request) is never mounted.
 */
export default function OrganizationScreen() {
  return (
    <RequirePermission gate="route.organization">
      <OrganizationView />
    </RequirePermission>
  );
}
