// v2 access layer (ALY-67: AC-07, AC-08, BR-06, D-06, D-13). The only v2 module that reads permissions.
// Test helpers live behind the test-only entry `@v2/access/testing`.
export { GATES } from "./gates";
export type { GateId, ProjectGateId, RouteGateId } from "./gates";
export { useCan } from "./useCan";
export type { GateContext, ProjectGateContext } from "./useCan";
export { useCanProject } from "./useCanProject";
export { Can } from "./Can";
export { RequirePermission } from "./RequirePermission";
export { NAV_PERMISSIONS, useNavItems } from "./nav-permissions";
export type { NavSection } from "./nav-permissions";
export { useTeamsComingSoon } from "./use-teams-coming-soon";
export { TeamsRoute } from "./TeamsRoute";
