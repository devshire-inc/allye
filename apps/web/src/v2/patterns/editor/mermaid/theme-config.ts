import { DEFAULT_DARK, DEFAULT_LIGHT, THEME_TOKENS } from "@v2/tokens";
import { RADIUS_SCALE, SHADOWS, TYPE_SCALE } from "@v2/tokens/scales";

import type { MermaidTheme } from "../types";

// Mermaid theme from the Allye tokens (ALY-255.2; AC-09, AC-10, D-06, D-07, D-08, D-09). Pure: no DOM, no React.
// `themeVariables` hold OPAQUE `#rrggbb` colours (Mermaid derives class/state/ER colours from them with khroma,
// which cannot parse `var()` and derives poorly from translucent colours): every token is resolved, an rgba token
// is composited over `bg`, an unreadable one takes the default theme of the same mode. `themeCSS` keeps
// `var(--ay-*)` references (live, scoped by Mermaid under `#<svg id>`), lengths from the scales and unitless SVG
// numbers, so it passes the token guard and the strict sanitizer (no color-mix, oklch, url() or `@` rule).

/** The tokens resolved into `themeVariables` (the UX mapping of the spec). */
export const MERMAID_TOKEN_NAMES = ["bg", "p", "r", "b", "b2", "t", "t2", "m", "rs", "red"] as const;
export type MermaidTokenName = (typeof MERMAID_TOKEN_NAMES)[number];

/** Opaque `#rrggbb` colour of each used token. */
export type MermaidPalette = Readonly<Record<MermaidTokenName, string>>;

/** Font family used when the diagram root has no computed one (jsdom, detached nodes). */
export const MERMAID_FALLBACK_FONT = "monospace";

type Rgba = readonly [number, number, number, number];

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_FUNCTION = /^rgba?\(([^()]*)\)$/i;

function channel(text: string, max: number): number | null {
  const value = text.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)%?$/.test(value)) return null;
  const number = value.endsWith("%") ? (Number.parseFloat(value) / 100) * max : Number.parseFloat(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(0, number)) : null;
}

/** `#rgb[a]`, `#rrggbb[aa]`, `rgb()` / `rgba()` (comma or space syntax) to RGBA; anything else is null. */
export function parseTokenColor(raw: string | null | undefined): Rgba | null {
  const value = (raw ?? "").trim();
  const hex = HEX.exec(value);
  if (hex) {
    const digits = hex[1].length <= 4 ? [...hex[1]].map((digit) => digit + digit).join("") : hex[1];
    const parts = digits.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
    return [parts[0], parts[1], parts[2], parts.length === 4 ? parts[3] / 255 : 1];
  }
  const fn = RGB_FUNCTION.exec(value);
  if (!fn) return null;
  const parts = fn[1].includes(",") ? fn[1].split(",") : fn[1].replace("/", " ").trim().split(/\s+/);
  if (parts.length !== 3 && parts.length !== 4) return null;
  const rgb = parts.slice(0, 3).map((part) => channel(part, 255));
  const alpha = parts.length === 4 ? channel(parts[3], 1) : 1;
  if (rgb.some((part) => part === null) || alpha === null) return null;
  return [rgb[0] as number, rgb[1] as number, rgb[2] as number, alpha];
}

const toHex = (value: number) => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, "0");

/** `color` composited over the opaque `under`, as `#rrggbb`. */
function opaque(color: Rgba, under: Rgba): string {
  const [r, g, b, a] = color;
  const mix = (top: number, bottom: number) => top * a + bottom * (1 - a);
  return `#${toHex(mix(r, under[0]))}${toHex(mix(g, under[1]))}${toHex(mix(b, under[2]))}`;
}

/**
 * The palette of a token record (the page's computed `--ay-*` values, or a `THEME_TOKENS` entry): each used token
 * resolved to an opaque `#rrggbb`; unreadable tokens take the default theme of `mode` (D-06).
 */
export function mermaidPaletteFromTokens(tokens: Readonly<Partial<Record<MermaidTokenName, string | null>>>, mode: MermaidTheme): MermaidPalette {
  const fallback = THEME_TOKENS[mode === "light" ? DEFAULT_LIGHT : DEFAULT_DARK];
  const fallbackBg = parseTokenColor(fallback.bg) as Rgba;
  const solidFallbackBg: Rgba = [fallbackBg[0], fallbackBg[1], fallbackBg[2], 1];
  const bgColor = parseTokenColor(tokens.bg) ?? fallbackBg;
  const bgHex = opaque(bgColor, solidFallbackBg);
  const bg = parseTokenColor(bgHex) as Rgba;
  const resolve = (name: MermaidTokenName) => opaque(parseTokenColor(tokens[name]) ?? (parseTokenColor(fallback[name]) as Rgba), bg);
  return Object.fromEntries(MERMAID_TOKEN_NAMES.map((name) => [name, name === "bg" ? bgHex : resolve(name)])) as MermaidPalette;
}

/** Stable value identity of a palette (part of the Mermaid initialize key). */
export function mermaidPaletteSignature(palette: MermaidPalette): string {
  return MERMAID_TOKEN_NAMES.map((name) => palette[name]).join(" ");
}

const px = (value: number) => `${value}px`;
/** Unitless SVG stroke widths (user units) of the UX mapping: nodes and edges, subgraph border, edge-label halo. */
const STROKE = { line: 1.5, cluster: 1, halo: 4 } as const;
const v = (name: string) => `var(--ay-${name})`;

/** Allye rules, nested under the `#<svg id>` scope Mermaid compiles them into. Flowchart rules target the
 *  flowchart root (`&.flowchart`) so class, state and ER diagrams keep the base derivations (except the ER
 *  relationship label, scoped to `&.erDiagram`). No `!important`:
 *  an author's `classDef` (emitted later, with `!important`) and `style` (inline) keep precedence. */
function buildThemeCss(): string {
  const flow = "&.flowchart";
  const er = "&.erDiagram";
  const shapes = (scope: string) => ["rect", "polygon", "path", "circle", "ellipse"].map((shape) => `${scope} ${shape}`).join(", ");
  return [
    // Process nodes and stadium terminals (the stadium is a path: the radius rule only reaches rects).
    `${shapes(`${flow} .node`)} { fill: ${v("p")}; stroke: ${v("b2")}; stroke-width: ${STROKE.line}; }`,
    `${flow} .node rect.label-container { rx: ${px(RADIUS_SCALE[8])}; ry: ${px(RADIUS_SCALE[8])}; }`,
    `${flow} .node .label text, ${flow} .node .label tspan { fill: ${v("t")}; }`,
    // Decisions (rhombus polygon).
    `${flow} .node polygon.label-container { fill: ${v("ws")}; stroke: ${v("warn")}; }`,
    // Accent node (`A:::key` / `class A key`).
    `${shapes(`${flow} .node.key`)} { fill: ${v("a")}; stroke: ${v("a")}; }`,
    `${flow} .node.key .label text, ${flow} .node.key .label tspan { fill: ${v("ai")}; font-weight: bold; }`,
    // Trusted content renders HTML labels (htmlLabels on): their text inherits `color` from the label group.
    `${flow} .node.key .label { color: ${v("ai")}; font-weight: bold; }`,
    `${flow} .node.key { filter: drop-shadow(${SHADOWS.glow}); }`,
    // Edges, arrowheads and edge labels.
    `${flow} .flowchart-link { stroke: ${v("m")}; }`,
    `${flow} .flowchart-link.edge-thickness-normal { stroke-width: ${STROKE.line}; }`,
    `${flow} .marker.flowchart-v2 { fill: ${v("a")}; stroke: ${v("a")}; }`,
    `${flow} .edgeLabel rect { fill: ${v("bg")}; opacity: 1; }`,
    `${flow} .edgeLabel text { fill: ${v("m")}; stroke: ${v("bg")}; stroke-width: ${STROKE.halo}; paint-order: stroke; font-size: ${px(TYPE_SCALE.xs.size)}; }`,
    // Subgraphs.
    `${flow} .cluster > rect { fill: ${v("bg")}; stroke: ${v("b2")}; stroke-width: ${STROKE.cluster}; stroke-dasharray: 4 3; rx: ${px(RADIUS_SCALE[12])}; ry: ${px(RADIUS_SCALE[12])}; }`,
    `${flow} .cluster-label text, ${flow} .cluster-label tspan { fill: ${v("m")}; font-size: ${px(TYPE_SCALE.xs.size)}; }`,
    // ER relationship labels: Mermaid fills the label group (`.edgeLabel .label`), which the box AND the text
    // inherit (same colour: the text vanishes). Box in `bg`, text in `t2` with the edge-label halo.
    `${er} .edgeLabel rect { fill: ${v("bg")}; opacity: 1; }`,
    `${er} .edgeLabel text { fill: ${v("t2")}; stroke: ${v("bg")}; stroke-width: ${STROKE.halo}; paint-order: stroke; font-size: ${px(TYPE_SCALE.xs.size)}; }`,
  ].join("\n");
}

const THEME_CSS = buildThemeCss();

export interface MermaidThemeInput {
  palette: MermaidPalette;
  mode: MermaidTheme;
  fontFamily: string;
}

export interface MermaidThemeConfig {
  theme: "base";
  darkMode: boolean;
  themeVariables: Readonly<Record<string, string | boolean>>;
  themeCSS: string;
  fontFamily: string;
  fontSize: number;
}

/** The Mermaid theme configuration of a palette, a colour mode and a font (spread into `mermaid.initialize`). */
export function buildMermaidThemeConfig({ palette: c, mode, fontFamily }: MermaidThemeInput): MermaidThemeConfig {
  const darkMode = mode === "dark";
  return {
    theme: "base",
    darkMode,
    themeVariables: {
      darkMode,
      fontFamily,
      fontSize: px(TYPE_SCALE.sm.size),
      background: c.bg,
      primaryColor: c.p,
      primaryBorderColor: c.b2,
      primaryTextColor: c.t,
      secondaryColor: c.r,
      secondaryBorderColor: c.b2,
      secondaryTextColor: c.t2,
      tertiaryColor: c.bg,
      tertiaryBorderColor: c.b,
      tertiaryTextColor: c.t2,
      mainBkg: c.p,
      nodeBorder: c.b2,
      lineColor: c.m,
      textColor: c.t2,
      titleColor: c.t,
      clusterBkg: c.bg,
      clusterBorder: c.b2,
      edgeLabelBackground: c.bg,
      noteBkgColor: c.r,
      noteBorderColor: c.b2,
      noteTextColor: c.t,
      actorBkg: c.p,
      actorBorder: c.b2,
      actorTextColor: c.t,
      actorLineColor: c.m,
      signalColor: c.m,
      signalTextColor: c.t2,
      labelBoxBkgColor: c.r,
      labelBoxBorderColor: c.b2,
      labelTextColor: c.t,
      loopTextColor: c.t2,
      activationBkgColor: c.r,
      activationBorderColor: c.b2,
      errorBkgColor: c.rs,
      errorTextColor: c.red,
    },
    themeCSS: THEME_CSS,
    fontFamily,
    fontSize: TYPE_SCALE.sm.size,
  };
}
