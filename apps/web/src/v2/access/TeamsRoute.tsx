import type { ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { useTeamsComingSoon } from "./use-teams-coming-soon";

/** Route guard of the Team area: on the Free plan it redirects to Home without mounting the screen. */
export function TeamsRoute({ children }: { children: ReactNode }) {
  if (useTeamsComingSoon()) return <Navigate to="/" replace />;
  return <>{children}</>;
}
