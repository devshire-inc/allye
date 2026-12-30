import { cleanup, render, screen } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SPACING_SCALE } from "@v2/tokens/scales";
import { GLYPH_NAMES, GLYPHS } from "../glyphs";
import type { GlyphName } from "../glyphs";
import { glyphFor, LUCIDE_TO_GLYPH, STAY_LUCIDE } from "../lucide-map";
import { PixelIcon } from "../PixelIcon";
import type { PixelIconSize } from "../PixelIcon";

afterEach(cleanup);

const SRC_ROOT = path.resolve(__dirname, "../../../..");

describe("PixelIcon render (AC-11)", () => {
  it("renders one currentColor path on a 0 0 9 9 viewBox for every glyph, decorative by default", () => {
    for (const name of GLYPH_NAMES) {
      const { container, unmount } = render(<PixelIcon name={name} />);
      const svg = container.querySelector("svg")!;
      expect(svg.getAttribute("viewBox")).toBe("0 0 9 9");
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.getAttribute("focusable")).toBe("false");
      expect(svg.getAttribute("shape-rendering")).toBe("crispEdges");
      const paths = svg.querySelectorAll("path");
      expect(paths).toHaveLength(1);
      expect(paths[0].getAttribute("d")).toBe(GLYPHS[name]);
      expect(paths[0].getAttribute("fill")).toBe("currentColor");
      unmount();
    }
  });

  it("with a title it is an img with an accessible name and not aria-hidden", () => {
    const { container } = render(<PixelIcon name="projects" title="Projects" />);
    const img = screen.getByRole("img", { name: "Projects" });
    expect(img.getAttribute("aria-hidden")).toBeNull();
    expect(img.getAttribute("aria-label")).toBe("Projects");
    expect(container.querySelector("svg > title")?.textContent).toBe("Projects");
  });

  it("uses a spacing-scale class (default 16) and appends className", () => {
    const { container } = render(<PixelIcon name="plus" size={24} className="text-ay-a" />);
    const cls = container.querySelector("svg")!.getAttribute("class")!;
    expect(cls).toContain("h-ay-24");
    expect(cls).toContain("text-ay-a");
    const def = render(<PixelIcon name="plus" />).container.querySelector("svg")!;
    expect(def.getAttribute("class")).toContain("h-ay-16");
  });

  it("every supported size is a step of the spacing scale", () => {
    const steps = new Set<number>(SPACING_SCALE);
    const sizes: PixelIconSize[] = [8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 52];
    const src = fs.readFileSync(path.join(__dirname, "../PixelIcon.tsx"), "utf8");
    const block = src.slice(src.indexOf("SIZE_CLASS"), src.indexOf("export function PixelIcon"));
    const keys = [...block.matchAll(/^\s+(\d+): "/gm)].map((m) => Number(m[1]));
    expect(keys.sort((a, b) => a - b)).toEqual(sizes);
    for (const size of sizes) {
      expect(steps.has(size), String(size)).toBe(true);
      const { container, unmount } = render(<PixelIcon name="plus" size={size} />);
      expect(container.querySelector("svg")!.getAttribute("class")).toContain(`h-ay-${size}`);
      unmount();
    }
  });

  it("renders nothing for an unknown name", () => {
    for (const bad of ["nope", "__proto__", "constructor", ""]) {
      const { container, unmount } = render(<PixelIcon name={bad as GlyphName} />);
      expect(container.firstChild).toBeNull();
      unmount();
    }
  });
});

const mapped = (n: string) => Object.prototype.hasOwnProperty.call(LUCIDE_TO_GLYPH, n);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "__tests__") sourceFiles(p, out);
    } else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) out.push(p);
  }
  return out;
}

describe("lucide map (D-02)", () => {
  it("maps only to valid glyphs", () => {
    const valid = new Set<string>(GLYPH_NAMES);
    for (const g of Object.values(LUCIDE_TO_GLYPH)) expect(valid.has(g)).toBe(true);
  });

  it("keeps only Github as lucide", () => {
    expect([...STAY_LUCIDE]).toEqual(["Github"]);
  });

  it("glyphFor uses own-property lookup", () => {
    expect(glyphFor("Trash2")).toBe("trash");
    for (const n of ["__proto__", "constructor", "toString", "Github", "", "Nope"]) {
      expect(glyphFor(n), n).toBeUndefined();
    }
  });

  it("covers every lucide-react import used in apps/web/src (a new icon must be mapped)", () => {
    const used = new Set<string>();
    for (const file of sourceFiles(SRC_ROOT)) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']lucide-react["']/g)) {
        if (m[1]) continue;
        for (const raw of m[2].split(",")) {
          const spec = raw.trim();
          if (!spec || spec.startsWith("type ")) continue;
          const name = spec.split(/\s+as\s+/)[0].trim();
          if (name && name !== "LucideIcon") used.add(name);
        }
      }
    }
    // sanity: the scan still sees the imports. ALY-79 deleted the v1 UI, which dropped the count from >100 to 45.
    expect(used.size).toBeGreaterThan(25);
    const missing = [...used].filter((n) => !mapped(n) && !STAY_LUCIDE.includes(n)).sort();
    expect(missing).toEqual([]);
  });

  it("finds no lucide-react import form the coverage scan cannot see", () => {
    // Namespace, re-export, deep path and dynamic imports bypass the named-import scan above.
    // Explicit allow-list (files relative to src); it may only shrink.
    const ALLOWED: string[] = [];
    const forms = [
      /import\s+(?:type\s+)?\*\s+as\s+\w+\s+from\s*["']lucide-react/,
      /export\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\s*["']lucide-react/,
      /from\s*["']lucide-react\//,
      /import\s*\(\s*["']lucide-react/,
      /import\s+["']lucide-react/,
      /import\s+(?!type\b)\w+\s*(?:,\s*\{[^}]*\})?\s+from\s*["']lucide-react["']/,
    ];
    const hits = sourceFiles(SRC_ROOT)
      .filter((f) => {
        const t = fs.readFileSync(f, "utf8");
        return forms.some((re) => re.test(t));
      })
      .map((f) => path.relative(SRC_ROOT, f))
      .sort();
    expect(hits).toEqual(ALLOWED);
  });
});

describe("nav coverage (AC-11)", () => {
  // The 16 original nav glyphs (icons.py ICONS).
  const NAV_16 = [
    "dashboard", "mywork", "projects", "todos", "docs", "kb", "memories", "skills", "team", "api",
    "appearance", "home", "more", "search", "plus", "settings",
  ];

  // The glyphs of the prototype's desktop nav and phone tab bar.
  const APP_NAV = ["dashboard", "mywork", "projects", "kb", "todos", "signal", "memories", "skills", "team", "api", "appearance"];
  const TAB_BAR = ["home", "mywork", "projects", "kb", "more"];

  it("has the 16 nav glyphs", () => {
    for (const n of NAV_16) expect(GLYPHS, n).toHaveProperty(n);
  });

  it("has every glyph of the desktop nav and the phone tab bar", () => {
    for (const n of [...APP_NAV, ...TAB_BAR]) expect(GLYPHS, n).toHaveProperty(n);
  });

  it("has a glyph for every item id of the v2 nav map", () => {
    const src = fs.readFileSync(path.join(SRC_ROOT, "v2/access/nav-permissions.ts"), "utf8");
    const ids = [...src.matchAll(/\{\s*id:\s*"([a-z-]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThanOrEqual(8);
    const alias: Record<string, string> = { "api-catalog": "api" };
    for (const id of ids) {
      const g = alias[id] ?? id.replace(/-/g, "");
      expect(GLYPHS, id).toHaveProperty(g);
    }
  });
});
