import { cva } from "class-variance-authority";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ForwardedRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type Ref,
} from "react";

import { useMediaQuery } from "@/hooks/use-media-query";
import { PixelIcon, type GlyphName } from "@v2/assets";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { DotGrid } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";

import { attempt, callerText } from "../shared/caller";
import { ChunkFailure } from "../shared/ChunkFailure";
import type { GraphAdapter, GraphEngine, GraphPoint, GraphZoomOptions } from "./types";
import { useGraphGestures } from "./use-graph-gestures";
import { RESET_ZOOM, ZOOM_STEP, clampZoom, isZoom } from "./zoom";

// GraphViewport (ALY-70.5, AC-07, BR-05, BR-07, D-04, D-05, D-06, D-07, NFR-01): the zoom/pan chrome shared by the
// task DAG and the memory graph; the engine plugs in through an adapter (types.ts) and is imported only when the
// viewport mounts (adapter.ts: xyflowAdapter, forceGraphAdapter).
// Layout (D-06): desktop = P-Tasks.dc.html's graph block; mobile = M-Memories.dc.html's graph (PM-Tasks has no
// graph). Root: radius 18 -> 16, p background, b border, the b dot grid (DotGrid 24: the prototype's 20 / 16 tiles
// fold to the DotGrid steps), focusable with the shared focus ring. Desktop: info pill top-left at 12 (mono 11,
// m text, r background, b border, radius 9 -> 8, padding 6 10: "<count> · <hint> · NN%") and a column of 32 controls
// bottom-left at 14 (gap 4, radius 9 -> 8, r background, b border; + − ⤢ -> PixelIcon plus / minus / maximize, as
// FilterMenu maps its text glyphs). Mobile: hint pill bottom-left at 10 (sans 11, radius 10 -> 8, padding 7 -> 6)
// without the count, as the prototype, and one 36 (`control`) Fit button bottom-right at 10.
// Spec additions absent from the prototype: the Reset view control (desktop, PixelIcon target) and the `+` `-` `0`
// keys. No minimap (D-05). Every string comes from the caller (`count`, `labels`) with neutral defaults.

/** Accessible names and hints; each falls back to its default when absent or not a string. */
export interface GraphViewportLabels {
  /** The viewport region (default "Graph"). */
  region: string;
  zoomIn: string;
  zoomOut: string;
  fit: string;
  /** Default "Reset view": 100%, centred. */
  reset: string;
  /** Desktop hint of the info pill (default "scroll to zoom · drag to pan"). */
  hint: string;
  /** Mobile hint (default "pinch to zoom · drag to pan"). */
  mobileHint: string;
}

const DEFAULT_LABELS: GraphViewportLabels = {
  region: "Graph",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  fit: "Fit",
  reset: "Reset view",
  hint: "scroll to zoom · drag to pan",
  mobileHint: "pinch to zoom · drag to pan",
};

export interface GraphViewportProps<Data>
  extends Omit<
    HTMLAttributes<HTMLDivElement>,
    "children" | "dangerouslySetInnerHTML" | "role" | "tabIndex" | "onKeyDown" | "onPointerDown"
  > {
  /** The engine adapter, read once at mount (remount with a `key` to switch engines). */
  adapter: GraphAdapter<Data>;
  /** The engine's input (FlowGraphData for xyflowAdapter, ForceGraphData for forceGraphAdapter). */
  data: Data;
  /** First part of the desktop info pill, e.g. "20 tasks" (omitted when absent). */
  count?: string;
  labels?: Partial<GraphViewportLabels>;
}

type Layout = "desktop" | "mobile";

/** DotGrid step of the viewport (prototype 20 desktop / 16 mobile tiles, folded to the DotGrid steps). */
const DOT_GRID = 24 as const;

type LoadState<Data> =
  | { status: "loading" }
  | { status: "ready"; engine: GraphEngine<Data> }
  | { status: "failed"; error: unknown; failures: number };

const root = cva(
  ["relative isolate h-full w-full touch-none select-none overflow-hidden rounded-ay-16 border border-ay-b bg-ay-p", FOCUS_RING],
  { variants: { pointer: { idle: "", grab: "cursor-grab", grabbing: "cursor-grabbing" } } },
);

const info = cva(
  "pointer-events-none absolute z-10 rounded-ay-8 border border-ay-b bg-ay-r px-ay-10 py-ay-6 text-ay-xs text-ay-m",
  { variants: { layout: { desktop: "left-ay-12 top-ay-12 font-mono", mobile: "bottom-ay-10 left-ay-10" } } },
);

const controls = cva("absolute z-10 flex", {
  variants: { layout: { desktop: "bottom-ay-14 left-ay-14 flex-col gap-ay-4", mobile: "bottom-ay-10 right-ay-10" } },
});

const control = cva(
  [
    "flex items-center justify-center rounded-ay-8 border border-ay-b bg-ay-r text-ay-t",
    "transition-transform duration-ay-pop ease-ay hover:border-ay-b2 active:scale-95 motion-reduce:transition-none",
    FOCUS_RING,
  ],
  { variants: { layout: { desktop: "size-ay-32", mobile: "size-ay-control" } } },
);

/** A function component, or a memo / forwardRef / lazy object (the ones React renders). */
const isComponent = (value: unknown) =>
  typeof value === "function" || (typeof value === "object" && value !== null && "$$typeof" in value);

/** The adapter's engine, with a usable Surface; a throw, a non-function `load` or a bad engine rejects. */
function loadEngine<Data>(adapter: GraphAdapter<Data>): Promise<GraphEngine<Data>> {
  return new Promise<GraphEngine<Data>>((resolve) => resolve(adapter.load())).then((engine) => {
    const Surface = engine?.Surface;
    if (!isComponent(Surface)) throw new TypeError("GraphViewport: the adapter's engine has no Surface component");
    return { Surface, marker: typeof engine.marker === "string" ? engine.marker : undefined };
  });
}

/** Keys of the focused viewport (`=` is `+` without Shift on most layouts). */
const KEYS = new Map<string, "in" | "out" | "reset">([
  ["+", "in"],
  ["=", "in"],
  ["-", "out"],
  ["0", "reset"],
]);

const isEditable = (target: EventTarget) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** Sets a forwarded ref (callback or object) next to the viewport's own. */
function assignRef<T>(ref: ForwardedRef<T>, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

interface ControlSpec {
  id: string;
  label: string;
  glyph: GlyphName;
  run: () => void;
}

function GraphViewportInner<Data>(
  { adapter: adapterProp, data, count, labels, className, ...rest }: GraphViewportProps<Data>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const layout: Layout = useMediaQuery(MD_MEDIA_QUERY) ? "desktop" : "mobile";
  const [adapter] = useState(() => adapterProp);
  const [state, setState] = useState<LoadState<Data>>({ status: "loading" });
  /** Bumped by Retry: loads the engine again. */
  const [attemptCount, setAttemptCount] = useState(0);
  /** Failed loads of this viewport: the second one escalates Retry to a page reload. */
  const failures = useRef(0);
  const [zoom, setZoomState] = useState(RESET_ZOOM);
  const zoomRef = useRef(RESET_ZOOM);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const infoId = useId();

  const text = (key: keyof GraphViewportLabels) => callerText(() => labels?.[key], DEFAULT_LABELS[key]);

  useEffect(() => {
    let current = true;
    loadEngine(adapter).then(
      (engine) => {
        if (current) setState({ status: "ready", engine });
      },
      (error: unknown) => {
        if (!current) return;
        failures.current += 1;
        setState({ status: "failed", error, failures: failures.current });
      },
    );
    return () => {
      current = false;
    };
  }, [adapter, attemptCount]);

  const retry = () => {
    setState({ status: "loading" });
    setAttemptCount((count) => count + 1);
  };

  const setZoom = useCallback((k: number) => {
    zoomRef.current = k;
    setZoomState(k);
  }, []);
  /** The engine's own zoom (initial view, fit); never an echo of the viewport's requests. */
  const onZoomChange = useCallback((k: number) => {
    if (isZoom(k)) setZoom(clampZoom(k));
  }, [setZoom]);

  /** Calls the adapter through the caller seam: a throwing or missing method never breaks the viewport. */
  const request = (run: (target: GraphAdapter<Data>) => void) => attempt(() => run(adapter), undefined);
  const zoomTo = (k: number, options: GraphZoomOptions) => {
    const next = clampZoom(k);
    if (next === zoomRef.current) return;
    setZoom(next);
    request((target) => target.zoomTo(next, options));
  };
  const zoomBy = (factor: number) => zoomTo(zoomRef.current * factor, { animate: true });
  const fit = () => request((target) => target.fit());
  const reset = () => {
    setZoom(RESET_ZOOM);
    request((target) => target.zoomTo(RESET_ZOOM, { animate: true }));
    request((target) => target.center());
  };

  const setRoot = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      assignRef(ref, node);
    },
    [ref],
  );

  const ready = state.status === "ready";
  const gestures = useGraphGestures({
    rootRef,
    surfaceRef,
    enabled: ready,
    handlers: {
      zoomAt: (k: number, anchor: GraphPoint) => zoomTo(k, { anchor }),
      panBy: (dx: number, dy: number) =>
        request((target) => {
          if (typeof target.panBy === "function") target.panBy(dx, dy);
        }),
      getZoom: () => zoomRef.current,
    },
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!ready || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isEditable(event.target)) return;
    const action = KEYS.get(event.key);
    if (!action) return;
    event.preventDefault();
    if (action === "reset") reset();
    else zoomBy(action === "in" ? ZOOM_STEP : 1 / ZOOM_STEP);
  };
  const percent = `${Math.round(zoom * 100)}%`;
  const countText = callerText(() => count, undefined);
  const infoText =
    layout === "desktop"
      ? [countText, text("hint"), percent].filter(Boolean).join(" · ")
      : [text("mobileHint"), percent].join(" · ");
  const buttons: ControlSpec[] =
    layout === "desktop"
      ? [
          { id: "zoom-in", label: text("zoomIn"), glyph: "plus", run: () => zoomBy(ZOOM_STEP) },
          { id: "zoom-out", label: text("zoomOut"), glyph: "minus", run: () => zoomBy(1 / ZOOM_STEP) },
          { id: "fit", label: text("fit"), glyph: "maximize", run: fit },
          { id: "reset", label: text("reset"), glyph: "target", run: reset },
        ]
      : [{ id: "fit", label: text("fit"), glyph: "maximize", run: fit }];

  return (
    <div
      {...rest}
      ref={setRoot}
      role="region"
      aria-label={text("region")}
      aria-describedby={ready ? infoId : undefined}
      aria-busy={state.status === "loading"}
      tabIndex={0}
      data-layout={layout}
      data-state={state.status}
      data-engine-chunk={ready ? state.engine.marker : undefined}
      aria-keyshortcuts={ready ? "+ - 0" : undefined}
      className={cn(root({ pointer: !ready ? "idle" : gestures.dragging ? "grabbing" : "grab" }), className)}
      onKeyDown={onKeyDown}
      onPointerDown={gestures.onPointerDown}
    >
      <DotGrid size={DOT_GRID} tone="b" />
      <div ref={surfaceRef} data-part="surface" className="absolute inset-0">
        {ready ? <state.engine.Surface data={data} onZoomChange={onZoomChange} /> : null}
      </div>
      {state.status === "failed" ? (
        // ErrorState with Retry; after a failed re-import, Reload (the chunk is gone after a deploy).
        <div data-part="failure" className="absolute inset-0 flex flex-col items-center justify-center gap-ay-12 p-ay-24">
          <ChunkFailure error={state.error} failures={state.failures} onRetry={retry} />
        </div>
      ) : null}
      {ready ? (
        <>
          <span id={infoId} data-part="info" className={info({ layout })}>
            {infoText}
          </span>
          <div data-part="controls" data-graph-chrome="" className={controls({ layout })}>
            {buttons.map((button) => (
              <button
                key={button.id}
                type="button"
                aria-label={button.label}
                onClick={button.run}
                className={control({ layout })}
              >
                <PixelIcon name={button.glyph} />
              </button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** The GraphViewport pattern, generic over the engine input (`<GraphViewport<FlowGraphData<Task>> … />`). */
export const GraphViewport = forwardRef(GraphViewportInner) as <Data>(
  props: GraphViewportProps<Data> & { ref?: Ref<HTMLDivElement> },
) => ReturnType<typeof GraphViewportInner>;
