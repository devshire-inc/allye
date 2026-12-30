// Zoom and pan numbers of GraphViewport (ALY-70.5, AC-07, D-06). Internal, shared by the viewport and the engine
// adapters. Source: P-Tasks.dc.html's graph (script `zoomAt`, `zoomIn`, `panStart`): clamp 0.35..2.5, button
// step x1.2, wheel factor exp(-deltaY * 0.0015) around the pointer, 3px (Manhattan) before a press becomes a
// pan. Normalized (D-06 deviation 1): the copies drift (Memories.dc.html 0.4..3 and x1.25, M-Memories pinch
// 0.6..3); the task graph's values serve both graphs and both layouts.
// Engineering additions, not visual: wheel deltas in lines or pages are converted to pixels, and a ctrl+wheel
// (the browser's trackpad pinch) is 10x stronger, as d3-zoom (xyflow's zoom) does; fit never zooms past 100%
// (v1 TaskDependencyGraph: nodes keep the UI text size) and keeps 24px around the graph.

export const ZOOM_MIN = 0.35;
export const ZOOM_MAX = 2.5;
/** Zoom in / out buttons and the `+` / `-` keys. */
export const ZOOM_STEP = 1.2;
/** Reset view (and the `0` key): 100%, centred. */
export const RESET_ZOOM = 1;
/** Fit never zooms past 100%. */
export const FIT_MAX_ZOOM = 1;
/** Pixels kept around the graph by fit. */
export const FIT_PADDING = 24;
/** Movement (|dx| + |dy|, px) before a mouse press becomes a pan (P-Tasks). */
export const PAN_THRESHOLD = 3;
/** The same for touch and pen, whose taps wobble (d3-zoom's tapDistance is 10 too). */
export const TOUCH_PAN_THRESHOLD = 10;

const WHEEL_RATE = 0.0015;
/** ctrl+wheel is the trackpad pinch: its deltas are small, so it is boosted (d3-zoom uses 10 too). */
const PINCH_WHEEL_BOOST = 10;
/** Pixels per line for WheelEvent.DOM_DELTA_LINE (Firefox mouse wheels). */
const LINE_HEIGHT = 16;

/** `k` clamped to the zoom range and rounded to 3 decimals (stable labels, as the prototype's toFixed(3)). */
export function clampZoom(k: number): number {
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, k)) * 1000) / 1000;
}

/** A zoom an engine may report: a finite positive number. */
export function isZoom(k: unknown): k is number {
  return typeof k === "number" && Number.isFinite(k) && k > 0;
}

/** The zoom factor of one wheel event; `pageHeight` converts DOM_DELTA_PAGE deltas. */
export function wheelFactor(event: Pick<WheelEvent, "deltaY" | "deltaMode" | "ctrlKey">, pageHeight: number): number {
  const unit = event.deltaMode === 1 ? LINE_HEIGHT : event.deltaMode === 2 ? pageHeight : 1;
  return Math.exp(-event.deltaY * unit * WHEEL_RATE * (event.ctrlKey ? PINCH_WHEEL_BOOST : 1));
}

/**
 * The zoom that fits a `width` x `height` graph box in a `viewWidth` x `viewHeight` surface with FIT_PADDING
 * around it, within ZOOM_MIN..FIT_MAX_ZOOM; undefined when the surface has no size (hidden, jsdom).
 */
export function fitZoom(width: number, height: number, viewWidth: number, viewHeight: number): number | undefined {
  // Only finite sizes (a NaN or Infinity from a bad layout or a hidden surface fits nothing).
  if (![width, height, viewWidth, viewHeight].every(Number.isFinite)) return undefined;
  const roomX = viewWidth - 2 * FIT_PADDING;
  const roomY = viewHeight - 2 * FIT_PADDING;
  if (!(roomX > 0 && roomY > 0)) return undefined;
  const k = Math.min(width > 0 ? roomX / width : FIT_MAX_ZOOM, height > 0 ? roomY / height : FIT_MAX_ZOOM);
  return Number.isFinite(k) ? clampZoom(Math.min(FIT_MAX_ZOOM, k)) : undefined;
}
