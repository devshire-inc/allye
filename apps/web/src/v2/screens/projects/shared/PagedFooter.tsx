// Footer of the first-page-first boards and lists (ALY-179, BR-01, BR-03, AC-02, AC-05): says how many rows are loaded
// out of the server total (a partial count, never a guess), loads the next page on demand, and shows a retry when a later
// page fails WITHOUT touching the rows already on screen. Renders nothing when everything is loaded.
import { Button, ErrorState } from "@v2/ui";

export interface PagedFooterProps {
  /** Plural noun of the rows: "tasks", "specs". */
  noun: string;
  loaded: number;
  /** Rows matching the filter on the server. */
  total: number;
  hasMore: boolean;
  fetching: boolean;
  /** The last "load more" failed. */
  failed: boolean;
  error?: unknown;
  onLoadMore: () => void;
}

export function PagedFooter({ noun, loaded, total, hasMore, fetching, failed, error, onLoadMore }: PagedFooterProps) {
  if (!hasMore && !failed) return null;
  if (failed) {
    return (
      <div className="shrink-0 px-ay-16 pb-ay-16 md:px-ay-24">
        <ErrorState variant="inline" error={error} context={{ operation: `${noun}.list` }} onRetry={onLoadMore} />
      </div>
    );
  }
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-ay-12 px-ay-16 pb-ay-16 md:px-ay-24" data-testid="paged-footer">
      <span className="font-mono text-ay-sm text-ay-m" role="status">
        {`Showing ${loaded} of ${total} ${noun}`}
      </span>
      <Button size="sm" variant="secondary" className="max-md:min-h-ay-40" disabled={fetching} aria-busy={fetching} onClick={onLoadMore}>
        {fetching ? "Loading…" : "Load more"}
      </Button>
    </div>
  );
}
