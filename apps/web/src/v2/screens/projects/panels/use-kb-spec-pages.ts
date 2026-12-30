import { useInfiniteQuery } from "@tanstack/react-query";

import { queryKeys } from "@/lib/query-keys";
import { kbService } from "@/services/kb.service";

// Pages of the knowledge base that mention a spec (ALY-44 AC-17), re-implemented v2-side (v1's hook lives in
// a component file the v2 boundary forbids). Same query key and shape as v1, so both share the cache.

/** A caller without KB access gets 403 / KB_FORBIDDEN: the panel is simply not there. */
export function isKbForbidden(error: unknown): boolean {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  return code === "KB_FORBIDDEN" || status === 403;
}

/** `specId` is the spec's UUID (not its key); without it nothing is requested. */
export function useKbSpecPages(specId: string | undefined) {
  const query = useInfiniteQuery({
    queryKey: [...queryKeys.kb.specPages(specId ?? ""), "list"],
    queryFn: ({ pageParam }) =>
      kbService.specPages(specId as string, { limit: 25, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: "" as string,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !!specId,
    retry: false,
  });
  return { query, forbidden: query.isError && isKbForbidden(query.error) };
}
