// v2 scales (ALY-68, D-03, BR-06). Plain data: the Tailwind config and the tests read it, and the
// token guard excludes this file because it is where raw values are allowed to live.
//
// Sources: the prototype boards (AppNav, Brand, Themes first, then a
// count over every mirrored board). Values that drift (10.5, 12.5, 13.5 ...) are normalized to the
// nearest step of each scale (D-13 / D-14 deviation 1: "normalizing drifting values").

/** Type scale (MonoTitle sizes), in px. Most used sizes in the boards: 13 (381x), 11 (368x), 12 (324x),
 *  14 (161x), 15 (100x), 10 (79x), 16 (42x), 18 (33x), 20, 22, 24, 26, 30/32/34, 40.
 *  Drift folded: 9/9.5/10.5 -> 10 and 11; 11.5 -> 12; 12.5/13.5 -> 13 and 14; 14.5/15 -> 14 and 16;
 *  17 -> 16; 22 -> 20; 26/28 -> 24; 30/34 -> 32. Brand uses 40 and 46 for the logotype (46 -> 40). */
export const TYPE_SCALE = {
  "2xs": { size: 10, lineHeight: 1.4 },
  xs: { size: 11, lineHeight: 1.45 },
  sm: { size: 12, lineHeight: 1.5 },
  md: { size: 13, lineHeight: 1.5 },
  base: { size: 14, lineHeight: 1.5 },
  lg: { size: 16, lineHeight: 1.45 },
  xl: { size: 18, lineHeight: 1.4 },
  "2xl": { size: 20, lineHeight: 1.35 },
  "3xl": { size: 24, lineHeight: 1.3 },
  "4xl": { size: 32, lineHeight: 1.2 },
  "5xl": { size: 40, lineHeight: 1.15 },
} as const;

/** Radius steps (D-03). Prototype border-radius counts: 999 (301x), 14 (160x), 10 (148x), 12 (140x),
 *  8 (80x), 16 (72x), 18 (68x). 10 -> 8 or 12, 14 -> 12 or 16, 18 -> 16, 2/3 -> 4. */
export const RADIUS_SCALE = { 4: 4, 8: 8, 12: 12, 16: 16, pill: 999 } as const;

/** Spacing steps in px (padding/gap/margin counts in the boards: 8, 10, 6, 12, 14, 2, 4, 16, 18, 22,
 *  20, 24, 28, 40, 52). 1/3/5/7/9 snap to the even neighbours, 18 -> 16 or 20, 22 -> 24. */
export const SPACING_SCALE = [0, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 52] as const;

/** Table column width steps in px (Table `width`, ALY-69.8). Column widths in the boards sit outside the
 *  spacing scale (P-Tasks list: 34, 96, 90, 110, 140, 150; M-Team, ApiCatalog similar), so they get
 *  their own scale. Mapping: 34 -> xs (40); 90/96 -> sm (96); 110 -> md (112); 140/150 -> lg (144);
 *  160+ -> xl (160). Flexible columns (`minmax(0, 1fr)`) are the Table's `"fill"`. */
export const COLUMN_WIDTHS = { xs: 40, sm: 96, md: 112, lg: 144, xl: 160 } as const;

/** Fixed sizes and offsets of the pattern chrome in px (ALY-70.9, D-06: exact prototype values, not snapped).
 *  They sit outside the spacing steps, so they carry semantic names and Tailwind exposes them next to the
 *  spacing steps: every spacing utility takes them (`h-ay-cover`, `size-ay-tile`, `w-ay-composer`,
 *  `pt-ay-composer-top`, `bottom-ay-dock-offset`, `w-ay-status-bar`). `*-mobile` is the below-`md` layout.
 *  Sources (prototype boards); drift between copies of one element folds to the value shown:
 *  Document  KB-Note, P-Spec, P-Task / KB-Mobile-Note, PM-Spec, PM-Task: cover strip 76 / 104, mobile cover
 *            toolbar top 48 (desktop 12 is a step), icon tile 56 / 48, body column 720 (P-Task 760), floating
 *            dock bottom 22 / 30, dock item height 34 / 44, body bottom clearance under the dock 120
 *            (P-Spec, PM-Spec; KB-Note 40, KB-Mobile-Note 150).
 *  Composer  Composer.dc.html (the Memories "new memory" copy drifts: 640 / 80 / 90 / 70 / 58): panel 720,
 *            top offset 90, description height 70, field label 84, footer height 60.
 *  Toolbars  P-Tasks, Composer, PM-Tasks, M-Memories: control height 36 (search, filter chips, actions,
 *            mobile graph Fit), mobile search height 46, search width 230, listbox min-width 220 (P-Task
 *            180 / 230) and max-height 300.
 *  PropertyPanel  P-Task refs/files grid: label column 110.
 *  Board     P-Tasks, PM-Tasks: card status bar 3 (`inset 3px 0 0` shadow), mobile column switcher 38.
 *  Shell     AppNav open 232 / rail 68, items 36 (34 small), team row 44, avatar 30, account menu 224, team
 *            popover 240; MTabBar 84 with 52 items; CommandPalette 880 wide, 280 aside, top 90, input 64. */
export const SIZES = {
  cover: 76,
  "cover-mobile": 104,
  "cover-bar-mobile": 48,
  tile: 56,
  "tile-mobile": 48,
  doc: 720,
  "dock-offset": 22,
  "dock-offset-mobile": 30,
  "dock-item": 34,
  "dock-item-mobile": 44,
  "dock-clear": 120,
  // Spec sidebar card (P-Spec.dc.html aside and padding): width 320, content gutter 350, top 96, max height 660.
  "spec-card": 320,
  "spec-card-gutter": 350,
  "spec-card-top": 96,
  "spec-card-max": 660,
  composer: 720,
  "composer-top": 90,
  "composer-body": 70,
  "composer-label": 84,
  "composer-foot": 60,
  control: 36,
  "control-mobile": 46,
  search: 230,
  listbox: 220,
  "listbox-max": 300,
  "panel-label": 110,
  "status-bar": 3,
  "switcher-mobile": 38,
  // Shell (ALY-71.2; AppNav, App, CommandPalette, MApp, MTabBar boards). Header and titlebar have no
  // prototype board: 52 matches the palette row and 32 the window-control height.
  nav: 232,
  "nav-rail": 68,
  "nav-item": 36,
  "nav-item-sm": 34,
  "nav-team": 44,
  "nav-avatar": 30,
  "nav-menu": 224,
  "nav-pop": 240,
  header: 52,
  titlebar: 32,
  tabbar: 84,
  "tabbar-item": 52,
  "mobile-row": 54,
  palette: 880,
  "palette-aside": 280,
  // Memories reader list column (ALY-127.3; concept A "reader_" board, 400px).
  "reader-list": 400,
  // Memories lens panel and its graph block (ALY-128.2; concept A lens_panel, 380 x 330).
  "reader-lens": 380,
  "lens-graph": 330,
  "palette-top": 90,
  "palette-input": 64,
  "palette-max": 600,
  "palette-list-max": 430,
  "palette-row": 48,
  "palette-tile": 52,
  // Live crew glyphs (ALY-215 D-01, D-12; Live.dc.html): lane ship 27, mini mothership 30, mothership 54.
  "crew-ship": 27,
  "crew-mini-mother": 30,
  "crew-mother": 54,
  // KB folder tree (ALY-253 D-26; KfA-Desk / KfA-Phone boards). Values the spacing steps already hold stay
  // steps: space tile 20 / 24, icon button 28, touch chevron width 28, pane padding 14/10/12, indent 4, 32
  // (desktop depth 0, 2) and 10, 28 (touch depth 0, 1). Pane 320, search 34 / 44, scope chip 22, overview
  // card min height 84, place card key column 92.
  "kb-pane": 320,
  "kb-search": 34,
  "kb-search-touch": 44,
  "kb-chip": 22,
  "kb-card": 84,
  "kb-place-key": 92,
  // Tree KB rows (ALY-253.1): row min height 30 / 44, 1 px row gap, chevron button 18 x 22 (touch 28 x 36,
  // the 18 also being the leaf spacer), indent 4 + 14 per depth (desktop) and 10 + 18 (touch), up to depth 8.
  "tree-row": 30,
  "tree-row-touch": 44,
  "tree-gap": 1,
  "tree-chevron": 18,
  "tree-chevron-h": 22,
  "tree-chevron-touch-h": 36,
  "tree-indent-1": 18,
  "tree-indent-3": 46,
  "tree-indent-4": 60,
  "tree-indent-5": 74,
  "tree-indent-6": 88,
  "tree-indent-7": 102,
  "tree-indent-8": 116,
  "tree-indent-touch-2": 46,
  "tree-indent-touch-3": 64,
  "tree-indent-touch-4": 82,
  "tree-indent-touch-5": 100,
  "tree-indent-touch-6": 118,
  "tree-indent-touch-7": 136,
  "tree-indent-touch-8": 154,
  // Connect-agent dialog (ALY-254, D-13; CaA-Desk / CaA-Phone boards). Values that equal a spacing step (close
  // and chip height 32, step badge 24, tag gutter) use the step, not a size token. Panel 900 x 800 sits 48 from
  // the top, rail 220, mobile Close 44, copy button and harness glyph 26 high, "setup" tag 18 high.
  "connect-dialog": 900,
  "connect-dialog-h": 800,
  "connect-dialog-top": 48,
  "connect-rail": 220,
  "connect-close-mobile": 44,
  "connect-copy": 26,
  "connect-mark": 26,
  "connect-tag": 18,
} as const;

/** Easing shared by every v2 animation (109 uses in the boards). */
export const EASING = "cubic-bezier(.2,.8,.2,1)";

/** Motion durations in ms, from the prototype keyframe usage (`animation:<name> <t> ...`):
 *  rise .35/.4/.45s (-> 400), sheet .3s, dim .18/.2s (-> 200), toast .2s, pop .16/.22s (-> 220),
 *  drawer .26s, push .28s. Only transform and opacity are animated (BR-06). */
export const DURATIONS_MS = {
  rise: 400,
  sheet: 300,
  dim: 200,
  toast: 200,
  pop: 220,
  drawer: 260,
  push: 280,
} as const;

export type DurationName = keyof typeof DURATIONS_MS;

/** Elevation recipes by role (prototype `box-shadow` counts, colors are the theme vars --ay-sh/--ay-shs).
 *  Drift folded to the nearest recipe of the same role:
 *  float  0 12px 30px sh (13x; also 0 14px 30px 8x, 0 14px 34px, 0 10px 30px) - toasts, pills, small popovers;
 *  menu   0 18px 40px sh (9x; also 0 18px 44px 6x, 0 16px 40px 5x) - menus, popovers, tooltips;
 *  sm     0 10px 24px sh (3x; also 0 8px 24px/20px) - floating buttons;
 *  drawer -20px 0 50px sh (2x; also -24px 0 60px) - side drawers;
 *  dialog 0 30px 80px shs (4x; also 0 30px 70px 3x, 0 24px 60px, 0 20px 50px) - dialogs, sheets;
 *  modal  0 40px 100px shs (5x, 20px radius) - large modals and command palette;
 *  glow   0 0 30px glow (2x). */
export const SHADOWS = {
  sm: "0 10px 24px var(--ay-sh)",
  float: "0 12px 30px var(--ay-sh)",
  menu: "0 18px 40px var(--ay-sh)",
  drawer: "-20px 0 50px var(--ay-sh)",
  dialog: "0 30px 80px var(--ay-shs)",
  modal: "0 40px 100px var(--ay-shs)",
  glow: "0 0 30px var(--ay-glow)",
} as const;

/** Entry keyframes (transform/opacity only). Majority variant of the prototype wins:
 *  rise translateY(10px) (8px drift), pop translateY(10px) scale(.98) (6px drift), drawer translateX(24px)
 *  with opacity (also 100% / 40px variants), toast translate(-50%,10px) (8/12px drift), push translateX(28px).
 *  `ease: "ease"` for dim and toast follows the prototype (`animation:dim .2s ease both`). */
export const KEYFRAMES_AY = {
  "ay-rise": { from: { opacity: "0", transform: "translateY(10px)" }, to: { opacity: "1", transform: "none" } },
  "ay-pop": { from: { opacity: "0", transform: "translateY(10px) scale(.98)" }, to: { opacity: "1", transform: "none" } },
  "ay-sheet": { from: { transform: "translateY(100%)" }, to: { transform: "none" } },
  "ay-drawer": { from: { opacity: "0", transform: "translateX(24px)" }, to: { opacity: "1", transform: "none" } },
  "ay-dim": { from: { opacity: "0" }, to: { opacity: "1" } },
  /** Loading pulse (Skeleton): opacity only, played infinite + alternate by `animate-ay-pulse`. */
  "ay-pulse": { from: { opacity: "1" }, to: { opacity: "0.5" } },
  // With fill-mode `backwards` the -50% end transform is NOT held after the entry: a consumer must centre
  // with classes (left-1/2 -translate-x-1/2) rather than rely on this animation's transform.
  "ay-toast": {
    from: { opacity: "0", transform: "translate(-50%,10px)" },
    to: { opacity: "1", transform: "translate(-50%,0)" },
  },
  "ay-push": { from: { opacity: "0", transform: "translateX(28px)" }, to: { opacity: "1", transform: "none" } },
} as const;

/** Tokens exposed as `ay-<name>` colors (CSS variables set per theme in themes.generated.css). */
export const COLOR_TOKEN_NAMES = [
  "bg", "p", "r", "b", "b2", "t", "t2", "m", "a", "ai", "as", "g", "blue", "warn", "red", "vio",
  "cyan", "f", "cs", "ws", "rs", "sh", "shs", "scrim", "glow", "ar", "bc", "mr",
] as const;

const rem = (px: number) => `${px / 16}rem`;

/** Tailwind-ready forms of the scales; the keys carry the `ay-` prefix (AC-08). */
export const TAILWIND_AY = {
  colors: Object.fromEntries(COLOR_TOKEN_NAMES.map((n) => [n, `var(--ay-${n})`])),
  borderRadius: Object.fromEntries(
    Object.entries(RADIUS_SCALE).map(([k, v]) => [`ay-${k}`, k === "pill" ? "999px" : rem(v)]),
  ),
  spacing: Object.fromEntries(SPACING_SCALE.map((v) => [`ay-${v}`, rem(v)])),
  /** SIZES, spread into `spacing` next to the steps by tailwind.config.ts (ALY-70.9). */
  sizes: Object.fromEntries(Object.entries(SIZES).map(([k, v]) => [`ay-${k}`, rem(v)])),
  fontSize: Object.fromEntries(
    Object.entries(TYPE_SCALE).map(([k, v]) => [`ay-${k}`, [rem(v.size), { lineHeight: String(v.lineHeight) }]]),
  ),
  transitionDuration: Object.fromEntries(
    (Object.keys(DURATIONS_MS) as DurationName[]).map((n) => [`ay-${n}`, `var(--ay-dur-${n})`]),
  ),
  transitionTimingFunction: { ay: "var(--ay-ease)" },
  boxShadow: Object.fromEntries(Object.entries(SHADOWS).map(([k, v]) => [`ay-${k}`, v])),
  keyframes: KEYFRAMES_AY,
  // Durations are the --ay-dur-* vars, which motion.css zeroes under prefers-reduced-motion.
  // One-shot entries use fill-mode `backwards`, not `both`: their end state equals the element's normal
  // state, and `forwards` would pin `transform: none` over a library's own transform (e.g. sonner's
  // stacking/swipe transform on the toast) for the element's whole life.
  animation: {
    ...Object.fromEntries(
      (Object.keys(DURATIONS_MS) as DurationName[]).map((n) => [
        `ay-${n}`,
        `ay-${n} var(--ay-dur-${n}) ${n === "dim" || n === "toast" ? "ease" : "var(--ay-ease)"} backwards`,
      ]),
    ),
    // Skeleton pulse: token duration (zero under reduced motion) and ease, looping back and forth.
    "ay-pulse": "ay-pulse var(--ay-dur-toast) var(--ay-ease) infinite alternate both",
  },
} as const;

/** Media query of Tailwind's `md` breakpoint (BR-05: Sheet is a drawer at `md` and above). A literal so
 *  runtime code does not ship the Tailwind default theme; `tailwind-config.test.ts` asserts it equals the
 *  resolved config's `theme.screens.md`. */
export const MD_MEDIA_QUERY = "(min-width: 768px)";

/** Media query of Tailwind's `xl` breakpoint (spec cover fold, ALY-131). */
export const XL_MEDIA_QUERY = "(min-width: 1280px)";

/** Live below this width shows only the list and no view toggle (ALY-206 BR-05: under 760 px). */
export const LIVE_COMPACT_MEDIA_QUERY = "(max-width: 759px)";
