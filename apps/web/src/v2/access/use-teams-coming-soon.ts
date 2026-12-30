/**
 * ALY-239 (BR-01, D-75): teams are "coming soon" only when the tenant plan is explicitly `free`.
 * Presentation only: the API applies the limits of the plan.
 */
import { useAuth } from "@/contexts/auth.context";

export function useTeamsComingSoon(): boolean {
  const { tenant } = useAuth();
  return tenant?.plan?.type === "free";
}
