import { Link } from "react-router-dom";

import { kbStrings } from "@/lib/kb-strings";
import { toCanonicalSuffix } from "@/lib/kb-url";
import { Button, ErrorState, Skeleton } from "@v2/ui";

import type { useKbSpecPages } from "./use-kb-spec-pages";

// KB pages panel body (SC-32, SC-54, SC-55): pages that mention the spec as in-app links, loading, empty,
// load more, and an inline failure with Retry. The caller hides the whole panel on 403 / KB_FORBIDDEN.

const s = kbStrings.rail.specPages;

export function KbSpecPages({ query }: { query: ReturnType<typeof useKbSpecPages>["query"] }) {
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];

  if (query.isLoading) {
    return (
      <div role="status" aria-label={s.loading} className="flex flex-col gap-ay-8">
        <Skeleton />
        <Skeleton className="w-2/3" />
      </div>
    );
  }
  if (query.isError) {
    return <ErrorState variant="inline" error={query.error} context={{ operation: "kb.spec-pages" }} onRetry={() => void query.refetch()} />;
  }
  if (items.length === 0) return <p className="m-ay-0 text-ay-sm text-ay-m">{s.empty}</p>;
  return (
    <div className="flex flex-col gap-ay-8">
      <ul aria-label={s.list} className="m-ay-0 flex list-none flex-col gap-ay-4 p-ay-0">
        {items.map((item) => {
          const target = toCanonicalSuffix(item.url_path);
          const title = item.title || kbStrings.shell.untitled;
          return (
            <li key={item.id} className="truncate text-ay-md text-ay-t">
              {target ? (
                <Link to={target} className="text-ay-t hover:underline">
                  {title}
                </Link>
              ) : (
                title
              )}
            </li>
          );
        })}
      </ul>
      {query.hasNextPage ? (
        <Button size="sm" variant="secondary" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {s.loadMore}
        </Button>
      ) : null}
    </div>
  );
}
