import { Button, ErrorState } from "@v2/ui";

import { RELOAD_AFTER_FAILURES, RELOAD_LABEL, reloadPage } from "./reload";

// The failed-load state of a lazy pattern chunk (ALY-70.5, OPT-02; BR-08): the Document editor chunk
// (document/DocumentBody) and the GraphViewport engines (graph/GraphViewport). Internal to v2/patterns, not in
// the barrel. The raw rejection goes through toUserError inside ErrorState (no copy is built here); Retry imports
// again; once a re-import has failed too, the action is Reload (shared/reload.ts, ChunkErrorState wording).
// A fragment: the caller's flex column lays it out (the Reload button centres itself).

export interface ChunkFailureProps {
  /** The raw rejection of the import. */
  error: unknown;
  /** Failed loads so far; RELOAD_AFTER_FAILURES or more turns Retry into Reload. */
  failures: number;
  onRetry: () => void;
}

export function ChunkFailure({ error, failures, onRetry }: ChunkFailureProps) {
  const escalated = failures >= RELOAD_AFTER_FAILURES;
  return (
    <>
      <ErrorState variant="section" error={error} onRetry={escalated ? undefined : onRetry} />
      {escalated ? (
        <Button variant="primary" size="sm" className="self-center" onClick={reloadPage}>
          {RELOAD_LABEL}
        </Button>
      ) : null}
    </>
  );
}
