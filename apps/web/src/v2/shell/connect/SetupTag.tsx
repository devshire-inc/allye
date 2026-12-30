// SetupTag (ALY-254.4, AC-01, AC-04, AC-26, D-13): the small mono tag of the not-connected states, shared by the nav
// entry and the More card. Setup is dashed, waiting is solid; both use the canvas warn colors (CaA-Desk / CaA-Phone).
// A shell-local span, not a Badge variant: the connected count stays the standard Badge (D-02, BR-12).

export type SetupTagKind = "setup" | "waiting";

const BASE = "inline-flex h-ay-connect-tag shrink-0 items-center rounded-ay-pill border bg-ay-ws px-ay-6 font-mono text-ay-2xs text-ay-warn";

export function SetupTag({ kind }: { kind: SetupTagKind }) {
  return <span className={`${BASE} ${kind === "setup" ? "border-dashed" : ""} border-ay-warn`}>{kind}</span>;
}
