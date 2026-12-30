import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { forceX, forceY } from "d3-force-3d";
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from "react-force-graph-2d";

import { DURATIONS_MS } from "@v2/tokens/scales";
import type { PillTone } from "@v2/ui";

import { attempt, callerText } from "../../shared/caller";
import { TONE_VARS, toneVar } from "../tones";
import type { ForceGraphData, ForceGraphGroup, GraphEngineHandle, GraphEngineSurfaceProps, GraphZoomOptions } from "../types";
import { PAN_THRESHOLD, TOUCH_PAN_THRESHOLD, ZOOM_MAX, ZOOM_MIN, fitZoom } from "../zoom";

// The force-graph engine chunk of GraphViewport (ALY-70.5, AC-07, BR-05, D-04, NFR-01): the memory graph, on a
// canvas laid out by the engine's physics. Loaded ONLY through `import("./adapters/force-graph")` in ../adapter.ts
// (forceGraphAdapter): no other module imports it statically and no barrel re-exports it, so react-force-graph-2d
// stays out of the initial JS (check:bundle LAZY_V2_MODULES).
// - Data: force-graph gets copies of the caller's nodes (the simulation writes x/y/vx/vy on them), kept per id
//   across renders so the layout survives new data arrays; links to unknown ids are dropped (d3 would throw).
// - No double handling: the engine's zoom, pan and node drag are off; GraphViewport owns them and drives the
//   engine through zoom() / centerAt() (instant for wheel, pinch and pan; the sheet duration for buttons, keys,
//   fit and center, none under prefers-reduced-motion). After a drag the viewport keeps the release from the
//   canvas, so force-graph fires no node click.
// - Colours: a canvas cannot resolve var(--ay-*), so the palette is read from the computed --ay-* values of the
//   surface (getComputedStyle), and read again when the page theme changes (data-theme / class / style on
//   <html>). Nodes: the tone's colour (default accent), radius 4; the selected node gets an accent ring and its
//   label; labels of every node show from 150% (11px on screen). Links: the tone's colour (default b2), 1px,
//   dashes 4 3 when `dashed` (Memories.dc.html's "caused" stroke).
// - Initial view: fit, once, when the layout first ticks (after the 100 warm-up ticks) or stops.
// - Clicks: force-graph fires a node click from the pointerup on its canvas, and its own "pressed" flag stays set
//   after a drag whose release GraphViewport kept from it (force-graph has no pointercancel handler, and a no-op
//   onBackgroundClick would turn every later move into a "drag"). So a node click reaches the caller only for a
//   release paired with a press on this canvas that did not move past the viewport's pan threshold (3px mouse,
//   10px touch / pen): a stale flag can never produce a click. A press cancelled (pointercancel) or cut by the
//   window losing focus is forgotten, so a later release cannot pair with it.
// - Defensive input: repeated ids are dropped (the first wins), links need two drawn nodes; at
//   most MAX_NODES nodes and MAX_LINKS links are drawn and the cut is reported through `onTruncate`; labels are
//   cleaned as caller text and shortened to FORCE_GRAPH_LABEL_MAX characters. The palette is set again only
//   when a colour changed, so a theme change with the same colours repaints nothing.
// - Groups and memory (ALY-75.4, all optional; without them the engine behaves as above): `groups` with anchors
//   register d3 x / y forces (forceX / forceY, imported only here so they stay in this chunk) toward the anchor
//   (`anchorPull`), weaken links across groups (`crossGroupLinkFactor`) and seed new nodes near their anchor with the
//   v1 layout's FNV-1a hash; group halos (cached unit radial gradients, behind the nodes) and `LABEL · count` labels
//   (constant screen size) paint in the frame hooks; `highlightIds` and the hovered neighbourhood dim the rest
//   (nodes 0.15, links 0.1) through paint callbacks, never by rebuilding graphData; `positions` restores a layout
//   (no warm-up, gentle settle); `focus` pans; `fitExcludeIds` leaves nodes out of the fit box.

/** Unique marker of this chunk (check:bundle LAZY_V2_MODULES, NFR-01): read by ../adapter.ts at load. */
export const FORCE_GRAPH_CHUNK_MARKER = "__ALLYE_V2_GRAPH_FORCE_GRAPH_CHUNK__";
/** Most nodes drawn (defensive cap; callers cap their data). */
export const MAX_NODES = 2000;
/** Most links drawn (defensive cap). */
export const MAX_LINKS = 5000;
/** Longest label drawn, in characters (the ellipsis included). */
export const FORCE_GRAPH_LABEL_MAX = 60;

interface SimNode extends NodeObject {
  id: string;
  label?: string;
  tone?: PillTone;
  radius: number;
  group?: string;
  opacity: number;
  halo: boolean;
  hollow: boolean;
}

interface SimLink extends LinkObject<SimNode> {
  source: string | SimNode;
  target: string | SimNode;
  tone?: PillTone;
  dashed: boolean | "dotted";
}

/** A group the adapter can use: a clean id and, when the anchor is finite, its fixed point. */
interface Group extends Pick<ForceGraphGroup, "id" | "tone" | "halo"> {
  label?: string;
  anchor?: { x: number; y: number };
}

interface Point {
  x: number;
  y: number;
}

const NODE_RADIUS = 4;
/** Zoom from which every label shows (the selected node's always does). */
const LABEL_ZOOM = 1.5;
/** Label size on screen, in px (the prototype's 11px mono metadata). */
const LABEL_SIZE = 11;
const RING_GAP = 3;
const LINK_DASH = [4, 3];
const LINK_DOTS = [1, 3];
/** Defaults of the optional group props. */
const ANCHOR_PULL = 0.06;
const CROSS_GROUP_LINK_FACTOR = 0.3;
const SEED_SPREAD = 30;
/** Paint opacity of what a highlight or the hovered neighbourhood leaves out. */
const DIM_NODE = 0.15;
const DIM_HALO = 0.08;
const DIM_LINK = 0.1;
const HOT_HALO = 0.28;
const HOT_HALO_GAP = 5;
const GROUP_LABEL_SIZE = 12;
/** Halo radius over the node's radius, and its peak alpha (the v1 "area" zone). */
const GROUP_HALO_SCALE = 2.6;
const GROUP_HALO_ALPHA = 0x30 / 255;
/** A cache hit for at least this share of the nodes keeps the layout (no warm-up, gentle settle). */
const KEEP_LAYOUT_MIN_RATIO = 0.5;
const GENTLE_ALPHA_DECAY = 0.06;
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** Every variable the canvas paints with: the tones, links (b2), labels (t2) and the selection (a). */
const PALETTE_VARS: readonly `--ay-${string}`[] = [...new Set([...TONE_VARS, "--ay-b2", "--ay-t2", "--ay-a"] as const)];

/** The colours the canvas paints with, read from the computed --ay-* variables. */
interface Palette {
  /** Resolved colour of each PALETTE_VARS entry (the surface's text colour when unset). */
  colors: Readonly<Record<string, string>>;
  fallback: string;
  font: string;
}

function readPalette(element: Element | null): Palette {
  const style = element ? window.getComputedStyle(element) : undefined;
  const fallback = style?.color || "currentColor";
  const colors = Object.fromEntries(PALETTE_VARS.map((name) => [name, style?.getPropertyValue(name).trim() || fallback]));
  return { colors, fallback, font: style?.fontFamily || "sans-serif" };
}

const samePalette = (a: Palette, b: Palette) =>
  a.font === b.font && a.fallback === b.fallback && PALETTE_VARS.every((name) => a.colors[name] === b.colors[name]);

const colorOf = (palette: Palette, name: `--ay-${string}`) => palette.colors[name] ?? palette.fallback;

/** The palette of `element`, read again whenever the page theme changes; kept when no colour changed. */
function usePalette(element: { current: HTMLElement | null }): Palette {
  const [palette, setPalette] = useState<Palette>(() => readPalette(null));
  useLayoutEffect(() => {
    const read = () => {
      const next = readPalette(element.current);
      setPalette((current) => (samePalette(current, next) ? current : next));
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    return () => observer.disconnect();
  }, [element]);
  return palette;
}

/** `color` (hex, rgb() or rgba()) at `alpha`; anything else is mixed with transparent by the browser. */
const withAlphaCache = new Map<string, string>();
function withAlpha(color: string, alpha: number): string {
  const key = `${alpha}|${color}`;
  const known = withAlphaCache.get(key);
  if (known) return known;
  let rgb: number[] | undefined;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(color.trim());
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((digit) => digit + digit).join("") : hex[1];
    rgb = [0, 2, 4].map((at) => Number.parseInt(digits.slice(at, at + 2), 16));
  } else {
    const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(color.trim());
    if (fn) rgb = [Number(fn[1]), Number(fn[2]), Number(fn[3])];
  }
  const result = rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})` : `color-mix(in srgb, ${color} ${alpha * 100}%, transparent)`;
  if (withAlphaCache.size > 500) withAlphaCache.clear();
  withAlphaCache.set(key, result);
  return result;
}

// One unit radial gradient per colour and context (centred at 0, radius 1), created once and reused: each halo is
// drawn by translating and scaling the canvas to its node, so no gradient is created per frame.
const haloGradients = new WeakMap<CanvasRenderingContext2D, Map<string, CanvasGradient>>();
function haloGradient(ctx: CanvasRenderingContext2D, color: string): CanvasGradient {
  let byColor = haloGradients.get(ctx);
  if (!byColor) haloGradients.set(ctx, (byColor = new Map()));
  let gradient = byColor.get(color);
  if (!gradient) {
    gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    gradient.addColorStop(0, withAlpha(color, GROUP_HALO_ALPHA));
    gradient.addColorStop(1, withAlpha(color, 0));
    byColor.set(color, gradient);
  }
  return gradient;
}

/** FNV-1a 32-bit hash of a string (the memory graph's layout seed; same constants as v1's lib). */
function hashString(value: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** A deterministic start at most `spread` from `anchor` (offset from a hash of `id`, never Math.random). */
function seedPosition(id: string, anchor: Point, spread = SEED_SPREAD): Point {
  const angle = (2 * Math.PI * hashString(id)) / 0xffffffff;
  const distance = spread * Math.sqrt(hashString(id, 0x9e3779b9) / 0xffffffff);
  return { x: anchor.x + distance * Math.cos(angle), y: anchor.y + distance * Math.sin(angle) };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const unit = (value: unknown) => (finite(value) ? Math.min(1, Math.max(0, value)) : 1);
const endpointId = (end: string | SimNode) => (typeof end === "string" ? end : end.id);

/** A caller label as drawn: cleaned (control characters, 300 characters) and shortened with an ellipsis. */
function labelOf(label: unknown): string | undefined {
  const text = callerText(() => label, undefined);
  if (!text) return undefined;
  return text.length > FORCE_GRAPH_LABEL_MAX ? `${text.slice(0, FORCE_GRAPH_LABEL_MAX - 1)}…` : text;
}

const panThreshold = (pointerType: string) => (pointerType === "touch" || pointerType === "pen" ? TOUCH_PAN_THRESHOLD : PAN_THRESHOLD);

const motionMs = (animate: boolean | undefined) =>
  animate === true && !window.matchMedia?.(REDUCED_MOTION).matches ? DURATIONS_MS.sheet : 0;

const validRadius = (radius: unknown) => (typeof radius === "number" && Number.isFinite(radius) && radius > 0 ? radius : NODE_RADIUS);

/** The engine's surface; ../adapter.ts binds `connect` and hands it to GraphViewport. */
export function ForceGraphSurface({ data, onZoomChange, connect }: GraphEngineSurfaceProps<ForceGraphData>) {
  const container = useRef<HTMLDivElement>(null);
  const graph = useRef<ForceGraphMethods<SimNode, SimLink> | undefined>(undefined);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const sizeRef = useRef(size);
  const palette = usePalette(container);
  const latest = useRef({ data, onZoomChange });
  useLayoutEffect(() => {
    latest.current = { data, onZoomChange };
  });

  // The usable groups, and a key of their anchors: a caller that rebuilds `groups` every render changes neither
  // the layout nor the forces, only a moved, added or removed anchor does.
  const groups = useMemo<Group[]>(() => {
    const seen = new Set<string>();
    const list: Group[] = [];
    for (const group of data.groups ?? []) {
      if (typeof group?.id !== "string" || seen.has(group.id)) continue;
      seen.add(group.id);
      const anchor = group.anchor && finite(group.anchor.x) && finite(group.anchor.y) ? { x: group.anchor.x, y: group.anchor.y } : undefined;
      list.push({ id: group.id, label: labelOf(group.label), tone: group.tone, anchor, halo: group.halo === true });
    }
    return list;
  }, [data.groups]);
  const anchorKey = groups.map((group) => (group.anchor ? `${group.id}:${group.anchor.x}:${group.anchor.y}` : "")).join("|");
  const anchors = useMemo(
    () => new Map(groups.flatMap((group) => (group.anchor ? [[group.id, group.anchor] as const] : []))),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the anchors' values, not the array identity
    [anchorKey],
  );

  // Releases that end a click on this canvas: paired with a press here, not moved past the pan threshold.
  const clicks = useRef(new WeakSet<Event>());
  useEffect(() => {
    const element = container.current;
    if (!element) return undefined;
    let press: { id: number; x: number; y: number; type: string } | null = null;
    const onPress = (event: PointerEvent) => {
      press = { id: event.pointerId, x: event.clientX, y: event.clientY, type: event.pointerType };
    };
    // On window, capture phase: it sees every release, also those GraphViewport keeps from the canvas.
    const onRelease = (event: PointerEvent) => {
      if (!press || press.id !== event.pointerId) return;
      const moved = Math.abs(event.clientX - press.x) + Math.abs(event.clientY - press.y);
      if (moved < panThreshold(press.type)) clicks.current.add(event);
      press = null;
    };
    // A press whose release never comes (cancelled, or released while the window was not focused) is
    // forgotten, as the viewport's gesture session ends: a later release of the same pointer id (a mouse
    // is always 1) must not pair with it. pointercancel in the capture phase, the window's own blur in
    // the bubble phase (an element's blur does not bubble, so only the window's reaches it).
    const onCancel = (event: PointerEvent) => {
      if (press?.id === event.pointerId) press = null;
    };
    const onBlur = () => {
      press = null;
    };
    element.addEventListener("pointerdown", onPress);
    window.addEventListener("pointerup", onRelease, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("blur", onBlur, false);
    return () => {
      element.removeEventListener("pointerdown", onPress);
      window.removeEventListener("pointerup", onRelease, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("blur", onBlur, false);
    };
  }, []);

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return undefined;
    const measure = (width: number, height: number) => {
      sizeRef.current = { width, height };
      setSize({ width, height });
    };
    const rect = element.getBoundingClientRect();
    measure(rect.width, rect.height);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width, entry.contentRect.height));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Copies of the caller's nodes, one per id, kept across renders (the simulation writes on them).
  const copies = useRef(new Map<string, SimNode>());
  const positions = data.positions;
  const { graphData, totals, keepsLayout, degree, adjacency, members } = useMemo(() => {
    const next = new Map<string, SimNode>();
    let kept = 0;
    const usable = new Set<string>();
    for (const node of data.nodes) {
      if (typeof node.id !== "string" || usable.has(node.id)) continue;
      usable.add(node.id);
      if (next.size >= MAX_NODES) continue;
      let copy = copies.current.get(node.id);
      if (copy && finite(copy.x) && finite(copy.y)) kept += 1;
      if (!copy) {
        copy = { id: node.id } as SimNode;
        // A node never laid out starts where the cache left it, else near its group's anchor.
        const cached = attempt(() => positions?.get(node.id), undefined);
        const anchor = typeof node.group === "string" ? anchors.get(node.group) : undefined;
        if (cached && finite(cached.x) && finite(cached.y)) {
          Object.assign(copy, { x: cached.x, y: cached.y, vx: 0, vy: 0 });
          kept += 1;
        } else if (anchor) Object.assign(copy, seedPosition(node.id, anchor));
      }
      copy.label = labelOf(node.label);
      copy.tone = node.tone;
      copy.radius = validRadius(node.radius);
      copy.group = typeof node.group === "string" ? node.group : undefined;
      copy.opacity = unit(node.opacity);
      copy.halo = node.halo === true;
      copy.hollow = node.hollow === true;
      next.set(node.id, copy);
    }
    copies.current = next;
    const usableLinks = data.links.filter((link) => next.has(link.source) && next.has(link.target));
    const links: SimLink[] = usableLinks
      .slice(0, MAX_LINKS)
      .map((link) => ({ source: link.source, target: link.target, tone: link.tone, dashed: link.dashed === "dotted" ? ("dotted" as const) : link.dashed === true }));
    const degree = new Map<string, number>();
    const adjacency = new Map<string, Set<string>>();
    const touch = (from: string, to: string) => {
      degree.set(from, (degree.get(from) ?? 0) + 1);
      (adjacency.get(from) ?? adjacency.set(from, new Set()).get(from)!).add(to);
    };
    for (const link of links) {
      touch(link.source as string, link.target as string);
      touch(link.target as string, link.source as string);
    }
    const members = new Map<string, SimNode[]>();
    for (const copy of next.values()) if (copy.group !== undefined) (members.get(copy.group) ?? members.set(copy.group, []).get(copy.group)!).push(copy);
    return {
      graphData: { nodes: [...next.values()], links },
      totals: { nodes: usable.size, links: usableLinks.length },
      // Memory only: most nodes already have a position (a cache hit or a kept copy), so no warm-up and a gentle settle.
      keepsLayout: positions !== undefined && next.size > 0 && kept >= next.size * KEEP_LAYOUT_MIN_RATIO,
      degree,
      adjacency,
      members,
    };
  }, [data.nodes, data.links, anchors, positions]);
  const graphNodes = useRef(graphData.nodes);
  const layout = useRef({ degree });
  useLayoutEffect(() => {
    graphNodes.current = graphData.nodes;
    layout.current = { degree };
  });

  // A cut by the caps is reported once per change of the counts (through the caller seam).
  const nodesShown = graphData.nodes.length;
  const linksShown = graphData.links.length;
  useEffect(() => {
    const report = latest.current.data.onTruncate;
    if (nodesShown < totals.nodes) attempt(() => report?.(nodesShown, totals.nodes, "nodes"), undefined);
    if (linksShown < totals.links) attempt(() => report?.(linksShown, totals.links, "links"), undefined);
  }, [nodesShown, linksShown, totals.nodes, totals.links]);

  const handle = useMemo(() => {
    /** The layout's box, in graph units; undefined before the layout exists. */
    const box = () => {
      const exclude = latest.current.data.fitExcludeIds;
      const bbox = exclude && exclude.size > 0 ? graph.current?.getGraphBbox((node) => !exclude.has(node.id)) : graph.current?.getGraphBbox();
      const [left, right] = bbox?.x ?? [];
      const [top, bottom] = bbox?.y ?? [];
      if (![left, right, top, bottom].every((value) => typeof value === "number" && Number.isFinite(value))) return undefined;
      return { left, right, top, bottom } as { left: number; right: number; top: number; bottom: number };
    };
    const fitTo = (animate: boolean) => {
      const engine = graph.current;
      const bounds = box();
      const { width, height } = sizeRef.current;
      const k = bounds && fitZoom(bounds.right - bounds.left, bounds.bottom - bounds.top, width, height);
      if (!engine || !bounds || k === undefined) return false;
      const ms = motionMs(animate);
      engine.zoom(k, ms);
      engine.centerAt((bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2, ms);
      latest.current.onZoomChange(k);
      return true;
    };
    const engine: GraphEngineHandle & { fitTo: typeof fitTo } = {
      fitTo,
      fit: () => {
        fitTo(true);
      },
      zoomTo: (k: number, options?: GraphZoomOptions) => {
        const fg = graph.current;
        if (!fg) return;
        const ms = motionMs(options?.animate);
        const anchor = options?.anchor;
        if (!anchor) {
          fg.zoom(k, ms);
          return;
        }
        // The graph point under the anchor stays under it.
        const { width, height } = sizeRef.current;
        const point = fg.screen2GraphCoords(anchor.x, anchor.y);
        fg.zoom(k, ms);
        fg.centerAt(point.x - (anchor.x - width / 2) / k, point.y - (anchor.y - height / 2) / k, ms);
      },
      center: () => {
        const bounds = box();
        if (!bounds) return;
        graph.current?.centerAt((bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2, motionMs(true));
      },
      panBy: (dx: number, dy: number) => {
        const fg = graph.current;
        if (!fg) return;
        const k = fg.zoom();
        const centre = fg.centerAt();
        fg.centerAt(centre.x - dx / k, centre.y - dy / k, 0);
      },
    };
    return engine;
  }, []);

  useEffect(() => connect(handle), [connect, handle]);

  // Pans (never refits, never zooms) to the focused node when it is drawn and placed.
  const panToFocus = useCallback((animate: boolean) => {
    const id = latest.current.data.focus?.id;
    const node = id === undefined ? undefined : copies.current.get(id);
    if (!graph.current || !node || !finite(node.x) || !finite(node.y)) return;
    graph.current.centerAt(node.x, node.y, motionMs(animate));
  }, []);
  const fitted = useRef(false);
  const fitOnce = useCallback(() => {
    if (fitted.current) return;
    fitted.current = handle.fitTo(false);
    // The first fit recentres on the whole graph: a focus set before it (?root=, first search match) pans after it.
    if (fitted.current) panToFocus(false);
  }, [handle, panToFocus]);

  // d3 forces (groups only; without `groups` the engine's own forces are left alone). The x / y forces pull each
  // node to its group's anchor (nodes of no anchored group to the origin); the link force keeps d3's default
  // strength (1 / the smaller degree) times `crossGroupLinkFactor` for links between different groups. A change
  // after the first run reheats the simulation; the first run needs none (the engine is still settling).
  const pull = finite(data.anchorPull) && data.anchorPull >= 0 ? data.anchorPull : ANCHOR_PULL;
  const crossFactor = finite(data.crossGroupLinkFactor) && data.crossGroupLinkFactor >= 0 ? data.crossGroupLinkFactor : CROSS_GROUP_LINK_FACTOR;
  const grouped = data.groups !== undefined;
  const forces = useRef({ xy: false, link: false, ran: false });
  useEffect(() => {
    const fg = graph.current;
    if (!fg?.d3Force) return;
    const state = forces.current;
    let touched = false;
    if (anchors.size > 0) {
      const at = (node: SimNode) => (node.group !== undefined ? anchors.get(node.group) : undefined) ?? { x: 0, y: 0 };
      fg.d3Force("x", forceX((node: SimNode) => at(node).x).strength(pull));
      fg.d3Force("y", forceY((node: SimNode) => at(node).y).strength(pull));
      state.xy = touched = true;
    } else if (state.xy) {
      fg.d3Force("x", null);
      fg.d3Force("y", null);
      state.xy = false;
      touched = true;
    }
    if (grouped || state.link) {
      const byId = copies;
      fg.d3Force("link")?.strength?.((link: SimLink) => {
        const source = endpointId(link.source);
        const target = endpointId(link.target);
        const counts = layout.current.degree;
        const base = 1 / Math.max(1, Math.min(counts.get(source) ?? 1, counts.get(target) ?? 1));
        const from = byId.current.get(source)?.group;
        const to = byId.current.get(target)?.group;
        return grouped && from !== to ? base * crossFactor : base;
      });
      state.link = grouped;
      touched = true;
    }
    if (touched && state.ran) fg.d3ReheatSimulation?.();
    state.ran = true;
  }, [anchors, pull, crossFactor, grouped]);

  // Hover: the engine reports the node; the pointer comes from the surface's own pointermove (capture phase, so it
  // is current when the engine's handler runs). The caller hears it once per animation frame, null at once.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const pointerAt = useRef<Point>({ x: 0, y: 0 });
  const hover = useMemo(() => {
    const state = { id: null as string | null, frame: 0 };
    const emit = () => {
      state.frame = 0;
      const id = state.id;
      if (id) attempt(() => latest.current.data.onNodeHover?.({ id, x: pointerAt.current.x, y: pointerAt.current.y }), undefined);
    };
    const schedule = () => {
      if (!state.frame) state.frame = window.requestAnimationFrame(emit);
    };
    const cancel = () => {
      if (state.frame) window.cancelAnimationFrame(state.frame);
      state.frame = 0;
    };
    return { state, schedule, cancel };
  }, []);
  const onNodeHover = useCallback(
    (node: SimNode | null) => {
      const id = node ? node.id : null;
      if (hover.state.id === id) return;
      hover.state.id = id;
      setHoveredId(id);
      if (id) {
        hover.schedule();
      } else {
        hover.cancel();
        attempt(() => latest.current.data.onNodeHover?.(null), undefined);
      }
    },
    [hover],
  );
  useEffect(() => {
    const element = container.current;
    if (!element) return undefined;
    const onMove = (event: PointerEvent) => {
      pointerAt.current = { x: event.clientX, y: event.clientY };
      if (hover.state.id) hover.schedule();
    };
    const onLeave = () => onNodeHover(null);
    element.addEventListener("pointermove", onMove, true);
    element.addEventListener("pointerleave", onLeave);
    return () => {
      element.removeEventListener("pointermove", onMove, true);
      element.removeEventListener("pointerleave", onLeave);
      hover.cancel();
    };
  }, [hover, onNodeHover]);

  // Pans (never refits, never zooms) to the focused node whenever the focus id or seq changes.
  const focusId = data.focus?.id;
  const focusSeq = data.focus?.seq;
  useEffect(() => {
    if (focusId === undefined) return;
    panToFocus(true);
  }, [focusId, focusSeq, panToFocus]);

  // The set that keeps full opacity: the hovered node's neighbourhood, else the caller's highlight.
  const dimOnHover = data.dimOnHover !== false;
  const highlightIds = data.highlightIds;
  const lit = useMemo<ReadonlySet<string> | null>(() => {
    if (hoveredId && dimOnHover) return new Set([hoveredId, ...(adjacency.get(hoveredId) ?? [])]);
    return highlightIds && highlightIds.size > 0 ? highlightIds : null;
  }, [hoveredId, dimOnHover, adjacency, highlightIds]);

  const selectedId = data.selectedId;
  const paintNode = useCallback(
    (node: SimNode, ctx: CanvasRenderingContext2D, scale: number) => {
      const x = node.x ?? 0;
      const y = node.y ?? 0;
      const dim = lit ? !lit.has(node.id) : false;
      const alpha = node.opacity * (dim ? DIM_NODE : 1);
      if (node.halo) {
        ctx.beginPath();
        ctx.arc(x, y, node.radius + HOT_HALO_GAP, 0, 2 * Math.PI);
        ctx.fillStyle = colorOf(palette, "--ay-warn");
        ctx.globalAlpha = node.opacity * (dim ? DIM_HALO : HOT_HALO);
        ctx.fill();
      }
      if (alpha !== 1 || node.halo) ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(x, y, node.radius, 0, 2 * Math.PI);
      if (node.hollow) {
        ctx.lineWidth = 1.5 / scale;
        ctx.strokeStyle = colorOf(palette, toneVar(node.tone, "--ay-a"));
        ctx.stroke();
      } else {
        ctx.fillStyle = colorOf(palette, toneVar(node.tone, "--ay-a"));
        ctx.fill();
      }
      const selected = node.id === selectedId;
      if (selected) {
        ctx.beginPath();
        ctx.arc(x, y, node.radius + RING_GAP / scale, 0, 2 * Math.PI);
        ctx.lineWidth = 2 / scale;
        ctx.strokeStyle = colorOf(palette, "--ay-a");
        ctx.stroke();
      }
      if (node.label && (selected || scale >= LABEL_ZOOM)) {
        ctx.font = `${LABEL_SIZE / scale}px ${palette.font}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillStyle = colorOf(palette, "--ay-t2");
        ctx.fillText(node.label, x, y + node.radius + RING_GAP / scale);
      }
      if (ctx.globalAlpha !== 1) ctx.globalAlpha = 1;
    },
    [palette, selectedId, lit],
  );
  const paintPointerArea = useCallback((node: SimNode, color: string, ctx: CanvasRenderingContext2D) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(node.x ?? 0, node.y ?? 0, node.radius, 0, 2 * Math.PI);
    ctx.fill();
  }, []);
  const linkColor = useCallback(
    (link: SimLink) => {
      const color = colorOf(palette, toneVar(link.tone, "--ay-b2"));
      if (!lit || link.source === undefined || link.target === undefined) return color;
      return lit.has(endpointId(link.source)) && lit.has(endpointId(link.target)) ? color : withAlpha(color, DIM_LINK);
    },
    [palette, lit],
  );
  const linkLineDash = useCallback((link: SimLink) => (link.dashed === "dotted" ? LINK_DOTS : link.dashed ? LINK_DASH : null), []);

  // Group halos behind the nodes (cached unit gradient, one fill per member) and `LABEL · count` at the anchors, at
  // a constant screen size. Hooks exist only when a group asks for them.
  const wantsHalos = groups.some((group) => group.halo);
  const wantsLabels = groups.some((group) => group.label && group.anchor);
  const paintGroupHalos = useCallback(
    (ctx: CanvasRenderingContext2D) => {
      for (const group of groups) {
        if (!group.halo) continue;
        const gradient = haloGradient(ctx, colorOf(palette, toneVar(group.tone, "--ay-t2")));
        for (const node of members.get(group.id) ?? []) {
          if (!finite(node.x) || !finite(node.y)) continue;
          const r = node.radius * GROUP_HALO_SCALE;
          ctx.save();
          ctx.translate(node.x, node.y);
          ctx.scale(r, r);
          ctx.fillStyle = gradient;
          ctx.beginPath();
          ctx.arc(0, 0, 1, 0, 2 * Math.PI);
          ctx.fill();
          ctx.restore();
        }
      }
    },
    [groups, members, palette],
  );
  const paintGroupLabels = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number) => {
      ctx.save();
      ctx.font = `600 ${GROUP_LABEL_SIZE / scale}px ${palette.font}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const group of groups) {
        const count = members.get(group.id)?.length ?? 0;
        if (!group.label || !group.anchor || count === 0) continue;
        ctx.fillStyle = colorOf(palette, toneVar(group.tone, "--ay-t2"));
        ctx.fillText(`${group.label.toUpperCase()} · ${count}`, group.anchor.x, group.anchor.y);
      }
      ctx.restore();
    },
    [groups, members, palette],
  );

  // Fit once, and remember where the layout left every node (the caller's cache) on every tick and at the stop.
  const onTick = useCallback(() => {
    fitOnce();
    const cache = latest.current.data.positions;
    if (cache) attempt(() => cache.capture(graphNodes.current), undefined);
  }, [fitOnce]);
  // force-graph calls it with the release that ended the click (see "Clicks" above).
  const onNodeClick = useCallback((node: SimNode, event: MouseEvent | undefined) => {
    if (!event || !clicks.current.has(event)) return;
    attempt(() => latest.current.data.onNodeClick?.(node.id), undefined);
  }, []);
  // A kept layout (cache hit) skips the warm-up and settles gently; force-graph applies both on the next update.
  const settle = keepsLayout ? { warmupTicks: 0, d3AlphaDecay: GENTLE_ALPHA_DECAY } : { warmupTicks: 100 };

  return (
    <div ref={container} className="h-full w-full">
      <ForceGraph2D<SimNode, SimLink>
        ref={graph}
        graphData={graphData}
        width={size.width}
        height={size.height}
        nodeId="id"
        backgroundColor="transparent"
        enableZoomInteraction={false}
        enablePanInteraction={false}
        enableNodeDrag={false}
        minZoom={ZOOM_MIN}
        maxZoom={ZOOM_MAX}
        nodeCanvasObject={paintNode}
        nodeCanvasObjectMode={() => "replace"}
        nodePointerAreaPaint={paintPointerArea}
        linkColor={linkColor}
        linkWidth={1}
        linkLineDash={linkLineDash}
        onNodeClick={onNodeClick}
        {...settle}
        cooldownTicks={300}
        onEngineTick={onTick}
        onEngineStop={onTick}
        onNodeHover={onNodeHover}
        onRenderFramePre={wantsHalos ? paintGroupHalos : undefined}
        onRenderFramePost={wantsLabels ? paintGroupLabels : undefined}
      />
    </div>
  );
}
