// @vitest-environment node
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { MD_MEDIA_QUERY, SIZES, SPACING_SCALE } from "@v2/tokens/scales";

// AC-08: Tailwind exposes the v2 tokens and scales under the `ay` namespace and every pre-existing
// (v1) key of the resolved config is unchanged. The snapshot was recorded from the config BEFORE the
// `ay` additions. The config lives outside src/ (a static import would escape it), so a child node
// process loads it with vite's own config loader and prints the resolved theme as JSON.
const CONFIG = path.resolve(import.meta.dirname, "../../../tailwind.config.ts");
const LOADER = `
import { loadConfigFromFile } from "vite";
import resolveConfig from "tailwindcss/resolveConfig.js";
const loaded = await loadConfigFromFile({ command: "build", mode: "test" }, process.argv[1]);
if (!loaded) throw new Error("config not found");
process.stdout.write(JSON.stringify(resolveConfig(loaded.config).theme));
`;

type Json = Record<string, unknown>;

/** Resolved theme as plain JSON (functions dropped), with every `ay`-named key removed. */
function withoutAy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAy);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Json)
        .filter(([key]) => key !== "ay" && !key.startsWith("ay-"))
        .map(([key, v]) => [key, withoutAy(v)]),
    );
  }
  return value;
}

const plain = JSON.parse(
  execFileSync(process.execPath, ["--input-type=module", "-e", LOADER, CONFIG], {
    cwd: path.resolve(import.meta.dirname, "../../.."),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }),
) as Json;

describe("tailwind config (AC-08)", () => {

  it("MD_MEDIA_QUERY equals the resolved md screen (Sheet breakpoint, BR-05)", () => {
    const screens = plain.screens as Record<string, string>;
    expect(MD_MEDIA_QUERY).toBe(`(min-width: ${screens.md})`);
  });

  it("exposes the v2 tokens and scales under the ay namespace", () => {
    const colors = plain.colors as Record<string, Record<string, string>>;
    expect(colors.ay.bg).toBe("var(--ay-bg)");
    expect(Object.keys(colors.ay)).toEqual(
      expect.arrayContaining(["bg", "p", "r", "b", "b2", "t", "t2", "m", "a", "ai", "as", "g", "blue", "warn", "red", "vio", "cyan", "f", "cs", "ws", "rs"]),
    );
    expect(Object.keys(plain.borderRadius as Json)).toEqual(
      expect.arrayContaining(["ay-4", "ay-8", "ay-12", "ay-16", "ay-pill"]),
    );
    expect((plain.spacing as Json)["ay-4"]).toBeDefined();
    expect((plain.fontSize as Json)["ay-base"]).toBeDefined();
    expect(Object.keys(plain.transitionDuration as Json)).toEqual(
      expect.arrayContaining(["ay-rise", "ay-sheet", "ay-dim", "ay-toast", "ay-pop", "ay-drawer", "ay-push"]),
    );
    expect((plain.transitionTimingFunction as Json).ay).toBe("var(--ay-ease)");
  });

  it("resolves the ALY-117 tokens ay-ar, ay-bc and ay-mr to CSS variables (AC-05)", () => {
    const colors = plain.colors as Record<string, Record<string, string>>;
    expect(colors.ay.ar).toBe("var(--ay-ar)");
    expect(colors.ay.bc).toBe("var(--ay-bc)");
    expect(colors.ay.mr).toBe("var(--ay-mr)");
    for (const key of ["borderColor", "textColor"]) {
      const scale = plain[key] as Record<string, unknown>;
      expect(JSON.stringify(scale.ay), key).toContain("var(--ay-bc)");
    }
  });

  // ALY-70.9 (D-06, BR-07): exact prototype sizes of the pattern chrome, written out here (not read from
  // scales.ts) so the test proves the values. Same unit as every ay step: rem at the 16px rem base.
  const PROTOTYPE_SIZES_PX: Record<string, number> = {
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
    "reader-list": 400,
    "reader-lens": 380,
    "lens-graph": 330,
    "palette-top": 90,
    "palette-input": 64,
    "palette-max": 600,
    "palette-list-max": 430,
    "palette-row": 48,
    "palette-tile": 52,
    "crew-ship": 27,
    "crew-mini-mother": 30,
    "crew-mother": 54,
    "kb-pane": 320,
    "kb-search": 34,
    "kb-search-touch": 44,
    "kb-chip": 22,
    "kb-card": 84,
    "kb-place-key": 92,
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
    "connect-dialog": 900,
    "connect-dialog-h": 800,
    "connect-dialog-top": 48,
    "connect-rail": 220,
    "connect-close-mobile": 44,
    "connect-copy": 26,
    "connect-mark": 26,
    "connect-tag": 18,
  };
  const SPACING_UTILITIES = [
    "spacing", "width", "height", "size", "minWidth", "maxWidth", "minHeight", "maxHeight", "inset", "margin",
    "padding", "translate", "flexBasis",
  ] as const;
  const toPx = (value: unknown) => {
    const m = /^(\d+(?:\.\d+)?)rem$/.exec(String(value));
    return m ? Number(m[1]) * 16 : Number.NaN;
  };

  it("resolves every prototype size token to its exact px value in each spacing utility (ALY-70.9)", () => {
    for (const utility of SPACING_UTILITIES) {
      const scale = plain[utility] as Record<string, unknown>;
      for (const [name, px] of Object.entries(PROTOTYPE_SIZES_PX)) {
        expect(toPx(scale[`ay-${name}`]), `${utility}.ay-${name}`).toBe(px);
      }
    }
  });

  // ALY-272 (D-09, AC-11, AC-12): the safe-area keys, outside SIZES. At zero insets the tab bar keys equal
  // today's `ay-tabbar` (84px) and its 24px padding, so the shell does not change on a device without insets.
  it("resolves the safe-area keys to the custom properties of tokens/safe-area.css (AC-11)", () => {
    const expected: Record<string, string> = {
      "ay-safe-top": "var(--ay-safe-top)",
      "ay-safe-right": "var(--ay-safe-right)",
      "ay-safe-bottom": "var(--ay-safe-bottom)",
      "ay-safe-left": "var(--ay-safe-left)",
      "ay-tabbar-safe": "calc(5.25rem + max(0rem, var(--ay-safe-bottom) - 1.5rem))",
      "ay-tabbar-pad": "max(1.5rem, var(--ay-safe-bottom))",
    };
    for (const utility of SPACING_UTILITIES) {
      const scale = plain[utility] as Record<string, string>;
      for (const [key, value] of Object.entries(expected)) expect(scale[key], `${utility}.${key}`).toBe(value);
    }
    expect(Object.keys(SIZES)).not.toContain("tabbar-safe");
    expect(Object.keys(SIZES).filter((name) => name.startsWith("safe"))).toEqual([]);
  });

  // ALY-272.6 (AC-13, BR-05): the overlay keys are `max(existing padding, inset)` (16, 24 and 32 px), plus one height
  // that starts below the top inset. At zero insets (`--ay-safe-*` = 0px) each resolves to the old length.
  it("resolves the overlay keys to max(existing padding, inset) and the safe height (AC-13)", () => {
    const expected: Record<string, string> = {
      "ay-inset-top": "max(1rem, var(--ay-safe-top))",
      "ay-inset-right": "max(1rem, var(--ay-safe-right))",
      "ay-inset-bottom": "max(1rem, var(--ay-safe-bottom))",
      "ay-inset-left": "max(1rem, var(--ay-safe-left))",
      "ay-inset-24-top": "max(1.5rem, var(--ay-safe-top))",
      "ay-inset-24-right": "max(1.5rem, var(--ay-safe-right))",
      "ay-inset-24-bottom": "max(1.5rem, var(--ay-safe-bottom))",
      "ay-sheet-pad-bottom": "max(2rem, var(--ay-safe-bottom))",
      "ay-dvh-safe": "calc(100dvh - var(--ay-safe-top))",
    };
    for (const utility of SPACING_UTILITIES) {
      const scale = plain[utility] as Record<string, string>;
      for (const [key, value] of Object.entries(expected)) expect(scale[key], `${utility}.${key}`).toBe(value);
    }
    expect(Object.keys(SIZES).filter((name) => /^(inset|sheet-pad|dvh)/.test(name))).toEqual([]);
  });

  it("keeps ay-tabbar at 84px, the height the safe key equals at zero insets (AC-12)", () => {
    expect(toPx((plain.height as Record<string, string>)["ay-tabbar"])).toBe(84);
    expect(SIZES.tabbar).toBe(84);
  });

  it("keeps the spec card bottom clear of the dock", () => {
    expect(SIZES["dock-offset"] + SIZES["dock-item"] + 2 * 6 + 2).toBeLessThan(SIZES["dock-clear"]);
  });

  it("ships exactly the tested size tokens, without shadowing a spacing step (ALY-70.9)", () => {
    expect(Object.keys(SIZES).sort()).toEqual(Object.keys(PROTOTYPE_SIZES_PX).sort());
    const steps = new Set(SPACING_SCALE.map((v) => `ay-${v}`));
    const spacing = plain.spacing as Record<string, string>;
    for (const v of SPACING_SCALE) expect(toPx(spacing[`ay-${v}`])).toBe(v);
    for (const name of Object.keys(SIZES)) expect(steps.has(`ay-${name}`)).toBe(false);
  });
});
