import type { ReactNode } from "react";
import type { GateId, ProjectGateId } from "./gates";
import { useGateResolution, type GateContext, type ProjectGateContext } from "./useCan";

type CanProps = {
  /** Rendered when the gate denies (e.g. the read-only viewer of a `read-only` row); nothing by default. */
  fallback?: ReactNode;
  children: ReactNode;
} & ({ gate: ProjectGateId; context: ProjectGateContext } | { gate: Exclude<GateId, ProjectGateId>; context?: GateContext });

/**
 * Renders `children` when the inventory gate allows it, `fallback` when v1 shows the row's own denied
 * outcome, and nothing when the control is absent (other surface or `within` parent denied) (ALY-67: AC-07, BR-06).
 */
export function Can({ gate, context, fallback = null, children }: CanProps) {
  const resolution = useGateResolution(gate, context);
  if (resolution === "allowed") return <>{children}</>;
  return resolution === "denied" ? <>{fallback}</> : null;
}
