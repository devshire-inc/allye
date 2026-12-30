import type { ReactNode } from "react";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { gateRow, type RouteGateId, type RouteGateRow } from "./gates";
import { useCan } from "./useCan";

interface RequirePermissionProps {
  /** A route row of the inventory; KB routes are never guarded (BR-06), so there is none for them. */
  gate: RouteGateId;
  children: ReactNode;
}

/** The v1 state a denied route shows (pages/Projects.tsx:61-63, pages/Organization.tsx:92-103). */
function DeniedRoute({ row }: { row: RouteGateRow }) {
  if (row.v1Outcome === "no-access") {
    return (
      <div role="status" data-access-outcome="no-access">
        <h2>{PROJECTS_LABELS.noAccess}</h2>
      </div>
    );
  }
  return (
    <div role="status" data-access-outcome="access-denied">
      <h2>Access Denied</h2>
      <p>
        You need the <code>{row.expression.permissions.join(", ")}</code> permission to access this page.
      </p>
    </div>
  );
}

/**
 * Route-level guard (ALY-67: AC-07, D-06): renders the screen only when the route gate allows it, else
 * the v1 outcome recorded on the row, without mounting the screen.
 */
export function RequirePermission({ gate, children }: RequirePermissionProps) {
  const allowed = useCan(gate);
  if (allowed) return <>{children}</>;
  return <DeniedRoute row={gateRow(gate) as RouteGateRow} />;
}
