import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { GraphViewport, forceGraphAdapter, type ForceGraphData, type ForceGraphHover } from "@v2/patterns";
import { Button, EmptyState, ErrorState, IconButton, Skeleton, type UserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { PILL_TONE_BG } from "@v2/ui/pill-tone";

import { RelationGlyph } from "./MemoryReader";
import { LENS_LIMIT, useMemoryLens } from "./use-memory-lens";

// Lens panel of the desktop reader (ALY-128.2; BR-01..BR-03, BR-06, BR-07, AC-01, AC-03, AC-05..AC-08, D-32, D-35,
// D-38, NFR-02, concept A "reader_" lens_panel). Loaded with React.lazy by MemoriesReader (its own chunk, NFR-01);
// the small graph is GraphViewport with forceGraphAdapter() (the engine loads only when the viewport mounts).
//  - Data: useMemoryLens (bounded neighbourhood, depth 1, at most 40 nodes). While another memory loads, the
//    previous graph stays and is dimmed (`isPlaceholderData`).
//  - Selection: a node click or a NEIGHBOURS row calls `onSelect(id)`; the screen replaces `memory` and keeps the lens.
//  - Untrusted titles: React text only (rows, tooltip); the engine gets them as `label`, painted on the canvas as
//    text. force-graph's own HTML tooltip (`nodeLabel`, accessor `name`) is never fed: the adapter's node copies have
//    no `name` (MemoryLens.test.tsx pins it).
//  - Esc closes the lens unless the key is typed in a field or a dialog, menu or popover is open (they close first:
//    Radix layers prevent the key in the capture phase). Focus return is the screen's (it owns the lens button).
//  - Deviation (D-33): concept A's depth 1 | 2 toggle is dropped; this cut offers depth 1 only.

const ICON = 12 as const;
const HEADER_ICON = 14 as const;

const TIMEOUT_ERROR: UserError = {
  title: "The lens timed out",
  message: "Loading the relations of this memory took too long.",
  isUnexpected: false,
};

// An open overlay owns Esc (priority: dialog, then lens, then popover; D-38).
const OVERLAY = "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox'], [data-radix-popper-content-wrapper]";

/** True when the key is typed into a field (input, textarea, select, contenteditable, an editor). */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest("[contenteditable]:not([contenteditable='false'])")) return true;
  return target.closest("input, textarea, select, [role='textbox'], [role='combobox'], .ProseMirror") !== null;
}

export interface MemoryLensProps {
  /** The memory the lens is centred on (the reader's selection). */
  memoryId: string;
  /** Requested depth (clamped to 1 | 2 by the hook; only 1 is offered). */
  depth?: number;
  /** A node or a NEIGHBOURS row was activated. */
  onSelect: (id: string) => void;
  /** The close control or Esc. */
  onClose: () => void;
  /** "Open full graph" (ALY-128.3 wires it); nothing renders without it. */
  onOpenFullGraph?: () => void;
}

export function MemoryLens({ memoryId, depth, onSelect, onClose, onOpenFullGraph }: MemoryLensProps) {
  const lens = useMemoryLens({ memoryId, depth, enabled: true });
  const [adapter] = useState(forceGraphAdapter);
  const [hoverId, setHoverId] = useState<string | null>(null);

  const close = useRef(onClose);
  close.current = onClose;
  const select = useRef(onSelect);
  select.current = onSelect;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (isTyping(event.target) || document.querySelector(OVERLAY)) return;
      event.preventDefault();
      close.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const onNodeClick = useCallback((id: string) => select.current(id), []);
  const onNodeHover = useCallback((hover: ForceGraphHover | null) => setHoverId(hover?.id ?? null), []);
  const data = useMemo<ForceGraphData | null>(
    () => (lens.graph ? { ...lens.graph, onNodeClick, onNodeHover } : null),
    [lens.graph, onNodeClick, onNodeHover],
  );
  const hovered = hoverId ? lens.graph?.nodes.find((node) => node.id === hoverId)?.label : undefined;

  const stale = lens.isPlaceholderData;
  const cut =
    lens.total !== undefined
      ? `Showing ${lens.counts.memories} of ${lens.total.toLocaleString()}`
      : lens.truncated
        ? `Showing first ${LENS_LIMIT}`
        : null;

  let body;
  if (lens.error) {
    body =
      lens.error.kind === "not-found" ? (
        <div role="status" className="flex flex-col gap-ay-6 px-ay-16 py-ay-16">
          <p className="m-ay-0 font-mono text-ay-md font-bold text-ay-t">Lens not available</p>
          <p className="m-ay-0 text-ay-md text-ay-m">
            The relations of this memory cannot be shown. It was deleted or you cannot see it.
          </p>
        </div>
      ) : (
        <div className="px-ay-16 py-ay-16">
          <ErrorState
            variant="inline"
            error={lens.error.kind === "timeout" ? TIMEOUT_ERROR : lens.error.cause}
            onRetry={lens.refetch}
          />
        </div>
      );
  } else if (!lens.graph || !data) {
    body = (
      <div role="status" aria-label="Loading lens" className="flex flex-col gap-ay-10 p-ay-8">
        <span className="sr-only">Loading lens</span>
        <Skeleton shape="block" className="h-ay-lens-graph" />
        <div className="flex flex-col gap-ay-10 px-ay-8 py-ay-8">
          <Skeleton className="w-ay-search" />
          <Skeleton />
          <Skeleton />
        </div>
      </div>
    );
  } else if (lens.neighbours.length === 0) {
    body = (
      <div className="px-ay-16 py-ay-16">
        <EmptyState title="No relations yet" description="This memory is not linked to other memories." />
      </div>
    );
  } else {
    body = (
      <div
        data-testid="lens-body"
        data-stale={stale || undefined}
        aria-busy={stale}
        className={cn("flex flex-col transition-opacity duration-ay-dim ease-ay motion-reduce:transition-none", stale && "opacity-50")}
      >
        <div className="border-b border-ay-b p-ay-8">
          <div className="relative h-ay-lens-graph">
            <GraphViewport adapter={adapter} data={data} count={lens.countsLabel} labels={{ region: "Lens graph" }} />
            {hovered ? (
              <div
                role="tooltip"
                className="pointer-events-none absolute bottom-ay-12 left-ay-52 right-ay-12 z-10 break-words rounded-ay-8 border border-ay-b2 bg-ay-r px-ay-10 py-ay-6 text-ay-sm text-ay-t shadow-ay-float"
              >
                {hovered}
              </div>
            ) : null}
          </div>
          {cut ? <p className="m-ay-0 px-ay-8 pt-ay-6 font-mono text-ay-xs text-ay-m">{cut}</p> : null}
        </div>
        <div className="flex flex-col gap-ay-10 px-ay-16 py-ay-16">
          <h3 className="m-ay-0 font-mono text-ay-xs font-normal text-ay-m">{"// NEIGHBOURS"}</h3>
          <ul aria-label="Neighbours" className="m-ay-0 flex list-none flex-col gap-ay-2 p-ay-0">
            {lens.neighbours.map((neighbour) => {
              const relation = neighbour.relationType;
              return (
                <li key={neighbour.id} data-sector={neighbour.sector}>
                  <button
                    type="button"
                    onClick={() => onSelect(neighbour.id)}
                    className={cn(
                      "flex w-full min-w-ay-0 items-center gap-ay-10 rounded-ay-8 px-ay-4 py-ay-4 text-left text-ay-md text-ay-t2 hover:bg-ay-r hover:text-ay-t",
                      FOCUS_RING,
                    )}
                  >
                    <span aria-hidden="true" className={cn("size-ay-8 shrink-0 rounded-ay-pill", PILL_TONE_BG[neighbour.tone])} />
                    <span className="sr-only">{neighbour.sector ?? "no sector"}</span>
                    <span className="min-w-ay-0 flex-1 truncate">{neighbour.title}</span>
                    {relation ? (
                      <span className="shrink-0 font-mono text-ay-xs text-ay-m">
                        <RelationGlyph type={relation} />
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    );
  }

  return (
    <section
      aria-label="Memory lens"
      className="relative z-10 flex min-h-ay-0 w-ay-reader-lens shrink-0 flex-col border-l border-ay-b2 bg-ay-p shadow-ay-drawer"
    >
      <div className="flex shrink-0 items-center gap-ay-10 border-b border-ay-b px-ay-16 py-ay-10">
        <span className="text-ay-a">
          <PixelIcon name="network" size={HEADER_ICON} />
        </span>
        <h2 className="m-ay-0 font-mono text-ay-md font-bold text-ay-t">lens</h2>
        <span className="font-mono text-ay-xs text-ay-m">this memory · depth 1</span>
        <div className="flex-1" />
        <IconButton size="sm" label="Close lens" icon={<PixelIcon name="close" size={ICON} />} onClick={onClose} />
      </div>
      <div className="min-h-ay-0 flex-1 overflow-y-auto">
        {body}
        <div className="flex flex-col items-start gap-ay-10 px-ay-16 pb-ay-16">
          <p className="m-ay-0 font-mono text-ay-xs text-ay-m">click a node to read it · esc to close</p>
          {onOpenFullGraph ? (
            <Button variant="ghost" size="sm" className="font-mono text-ay-a" onClick={onOpenFullGraph}>
              open full graph →
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
