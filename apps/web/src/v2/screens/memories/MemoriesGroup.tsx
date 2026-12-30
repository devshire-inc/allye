import { lazy, Suspense, useCallback, useMemo } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { Button, DotGrid, MonoTitle, Skeleton, toast, useConfirm } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useMemoryStats } from "@/hooks/use-memory-stats";

import { MemoriesV2Context, type MemoriesV2ContextValue, type MemoryRef } from "./contracts";
import { MemoriesReader } from "./MemoriesReader";
import { legacyRedirectTarget, memoriesHref, parseUuid } from "./memories-url";
import { MemoryFilters } from "./MemoryFilters";
import { MemoryListPane } from "./MemoryListPane";
import { MemoryReader } from "./MemoryReader";
import { useMemoryMutations } from "./use-memory-mutations";

// v2 Memories group (ALY-127.9). It resolves the child path itself (no child
// routes, no Outlet): `/memories` is the reader (top bar, list, memory; BR-01), `/memories/graph` is the
// full-library graph (D-18) and every other `/memories/*` path redirects (replace) to the reader through
// `legacyRedirectTarget` (AC-04), which keeps the router-relative path so HashRouter keeps its hash route.
// The graph screen opens the reader for a node, a list row or "new memory" (AC-22). The lens (ALY-128.2) is the
// reader's own: MemoriesReader offers it on desktop and loads MemoryLens lazily. The reader's More menu and the
// lens open `/memories/graph?root=<memory>` (ALY-128.3, AC-09, BR-05); its header gains only the "← memories"
// link back to the reader (on the root memory when valid); the graph and its controls are unchanged (D-36).

// The graph screen (graph model, community detection) loads on its own, off the reader.
const MemoryGraph = lazy(() => import("./MemoryGraph").then((module) => ({ default: module.MemoryGraph })));

const GRAPH_SEGMENT = "graph";
const ACTION_ICON = 12 as const;

/** The first path segment under `/memories` (basename already stripped), or undefined for the index. */
function childOf(pathname: string): string | undefined {
  return pathname.replace(/\/+$/, "").split("/")[2];
}

/** The full-library graph at `/memories/graph`: its intents open the reader (AC-22). */
function FullGraph() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const confirm = useConfirm();
  const mobile = !useMediaQuery(MD_MEDIA_QUERY);
  const stats = useMemoryStats();
  const { remove } = useMemoryMutations();
  const root = parseUuid(searchParams.get("root"));

  const openMemory = useCallback((id: string) => navigate(memoriesHref({ memory: id })), [navigate]);
  const openCreate = useCallback(() => navigate(memoriesHref({ creating: true })), [navigate]);
  const requestDelete = useCallback(
    async (memory: MemoryRef) => {
      const confirmed = await confirm({
        title: "Delete Memory?",
        description: `This will permanently delete ${memory.title}. This action cannot be undone.`,
        confirmLabel: "Delete",
        tone: "danger",
      });
      if (!confirmed) return;
      try {
        await remove(memory.id);
      } catch {
        return; // already toasted with the server message by the mutation wrapper
      }
      toast.success("Memory deleted");
    },
    [confirm, remove],
  );

  const context = useMemo<MemoriesV2ContextValue>(
    () => ({ openMemory, openCreate, requestDelete: (memory) => void requestDelete(memory) }),
    [openMemory, openCreate, requestDelete],
  );

  const counts =
    stats.data === undefined ? null : (
      <>
        <span className="font-mono text-ay-t2">{stats.data.total.toLocaleString()}</span> {stats.data.total === 1 ? "memory" : "memories"} ·{" "}
        <span className="font-mono text-ay-t2">{stats.data.relationsTotal.toLocaleString()}</span> relations
      </>
    );

  const newMemory = mobile ? (
    <Button
      aria-label="New memory"
      className="h-ay-control w-ay-control px-ay-0"
      leadingIcon={<PixelIcon name="plus" size={ACTION_ICON} />}
      onClick={openCreate}
    />
  ) : (
    <Button aria-label="New memory" className="h-ay-40 font-mono font-bold" onClick={openCreate}>
      + new memory
    </Button>
  );

  return (
    <MemoriesV2Context.Provider value={context}>
      <section
        data-layout={mobile ? "mobile" : "desktop"}
        aria-labelledby="memories-graph-title"
        className="relative isolate flex h-full min-h-0 flex-col"
      >
        <DotGrid className="-z-10" />
        <header className={cn("flex shrink-0 animate-ay-rise flex-col", mobile ? "gap-ay-14 px-ay-16 pt-ay-16" : "px-ay-40 pt-ay-28")}>
          <div className="flex items-end justify-between gap-ay-16">
            <div className="flex min-w-ay-0 flex-col gap-ay-8">
              {/* "← memories" (AC-09, BR-05): back to the reader, on the graph's root memory when there is one. */}
              <Link
                to={memoriesHref({ memory: root })}
                aria-label="Back to memories"
                className={cn(
                  "inline-flex items-center gap-ay-6 self-start rounded-ay-4 font-mono text-ay-sm text-ay-t2 hover:text-ay-t",
                  FOCUS_RING,
                )}
              >
                <PixelIcon name="arrowleft" size={ACTION_ICON} />
                memories
              </Link>
              <Link to={memoriesHref({})} className="font-mono text-ay-sm text-ay-a">
                $ knowledge / memories
              </Link>
              <MonoTitle id="memories-graph-title" size={mobile ? "4xl" : "5xl"} cursor aria-label="Memories graph">
                graph
              </MonoTitle>
              {counts ? <span className="text-ay-md text-ay-m">{counts}</span> : null}
            </div>
            {newMemory}
          </div>
        </header>
        <div className="flex min-h-0 flex-1 flex-col">
          <Suspense fallback={<Skeleton shape="block" role="status" aria-label="Loading memory graph" />}>
            <MemoryGraph rootId={root} openId={null} mobile={mobile} />
          </Suspense>
        </div>
      </section>
    </MemoriesV2Context.Provider>
  );
}

export default function MemoriesGroup() {
  const location = useLocation();
  const child = childOf(location.pathname);

  if (child === undefined) {
    return <MemoriesReader ListPane={MemoryListPane} ReaderPane={MemoryReader} Filters={MemoryFilters} />;
  }
  if (child === GRAPH_SEGMENT) return <FullGraph />;
  const target = legacyRedirectTarget(location.pathname, location.search) ?? memoriesHref({});
  return <Navigate replace to={target} />;
}
