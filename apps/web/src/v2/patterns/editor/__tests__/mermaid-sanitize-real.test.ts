import { beforeAll, describe, expect, it } from "vitest";

import { isSafeDiagramStyleSheet, sanitizeMermaidSvg } from "@/components/ui/mermaid-block";
import { THEME_TOKENS } from "@v2/tokens";

import { renderMermaidSvg, resetMermaidRuntime } from "../mermaid/render";
import { mermaidPaletteFromTokens } from "../mermaid/theme-config";

// The Allye styling survives both sanitizers on REAL Mermaid 11 SVG (ALY-255.2; AC-12..AC-16, D-13). No mock:
// mermaid renders in jsdom with layout stubs (getBBox / getComputedTextLength), through render.ts (initialize with
// the Allye theme config), then the raw SVG of the sample set goes through the strict and the default sanitizer.

const proto = SVGElement.prototype as unknown as Record<string, unknown>;
proto.getBBox = function getBBox(this: Element) {
  return { x: 0, y: 0, width: Math.max(8, (this.textContent ?? "").length * 7), height: 16 };
};
proto.getComputedTextLength = function getComputedTextLength(this: Element) {
  return (this.textContent ?? "").length * 7;
};

const PALETTE = mermaidPaletteFromTokens(THEME_TOKENS.allye, "dark");
const FONT = "ui-monospace, monospace";
const KB = { hardened: true, maxTextSize: 50_000, maxEdges: 500 } as const;

const FLOWCHART = [
  "flowchart TD",
  "  subgraph G [Release]",
  "    A([Start]) --> B{Ready?}",
  "  end",
  "  B -->|yes| C[Ship]:::key",
  "  B --> D[Wait]",
  "  class D key",
].join("\n");

const SAMPLES: Record<string, string> = {
  flowchart: FLOWCHART,
  sequence: ["sequenceDiagram", "  participant U as User", "  participant S as System", "  U->>S: Request", "  Note over S: Work", "  S-->>U: Response"].join("\n"),
  class: ["classDiagram", "  class Animal {", "    +String name", "    +eat()", "  }", "  Animal <|-- Duck"].join("\n"),
  state: ["stateDiagram-v2", "  [*] --> Draft", "  Draft --> Review", "  Review --> [*]"].join("\n"),
  er: ["erDiagram", "  CUSTOMER ||--o{ ORDER : places", "  CUSTOMER {", "    string name", "  }"].join("\n"),
};

// Mermaid's stock colours (base/default themes) and font: none may remain once the Allye variables apply.
const STOCK = ["#fff4dd", "#fff5ad", "#ececff", "#9370db", "trebuchet"];

type MermaidApi = typeof import("mermaid").default;
let mermaid: MermaidApi;

function styleOf(svg: string): { id: string; css: string } {
  const host = document.createElement("div");
  host.innerHTML = svg;
  const root = host.querySelector("svg");
  return { id: root?.getAttribute("id") ?? "", css: root?.querySelector("style")?.textContent ?? "" };
}

let counter = 0;
async function raw(source: string): Promise<string> {
  counter += 1;
  return (await mermaid.render(`real-${counter}`, source)).svg;
}

beforeAll(async () => {
  resetMermaidRuntime();
  mermaid = (await import("mermaid")).default;
  // Initializes mermaid with the Allye theme exactly as the app does (hardened = KB).
  await renderMermaidSvg({ code: "flowchart TD\n  A --> B", id: "real-init", palette: PALETTE, mode: "dark", fontFamily: FONT, ...KB });
});

describe("real Mermaid SVG keeps the Allye <style> through both sanitizers (AC-15)", () => {
  it.each(Object.keys(SAMPLES))("%s", async (name) => {
    const svg = await raw(SAMPLES[name]);
    const source = styleOf(svg);
    expect(source.css).toContain("var(--ay-p)");
    expect(isSafeDiagramStyleSheet(source.css, source.id)).toBe(true);
    for (const strict of [true, false]) {
      const kept = styleOf(sanitizeMermaidSvg(svg, { strict }));
      expect(kept.css, `strict=${strict}`).toBe(source.css);
    }
    // AC-13: token-derived colours, no stock palette colour, the mono font.
    const lower = svg.toLowerCase();
    for (const stock of STOCK) expect(lower, stock).not.toContain(stock);
    expect(source.css).toContain(PALETTE.p);
    // Mermaid minifies the stylesheet (stylis): the configured mono family appears without the blank.
    expect(source.css).toContain(`font-family:${FONT.replace(", ", ",")}`);
  });
});

describe("flowchart mapping on real output (AC-12, AC-14)", () => {
  it("scopes every Allye rule to the flowchart root and matches its nodes, decision, subgraph, edges and markers", async () => {
    const svg = await raw(FLOWCHART);
    const { id, css } = styleOf(sanitizeMermaidSvg(svg, { strict: true }));
    const host = document.createElement("div");
    host.innerHTML = svg;
    const root = host.querySelector("svg") as SVGSVGElement;
    expect(root.classList.contains("flowchart")).toBe(true);
    const scope = `#${id}.flowchart`;
    // Each selector family of themeCSS is in the kept sheet and has real elements to style.
    const families: [string, string][] = [
      [`${scope} .node rect`, ".node rect.label-container"],
      [`${scope} .node polygon.label-container`, ".node polygon.label-container"],
      [`${scope} .node.key rect`, ".node.key rect.label-container"],
      [`${scope} .cluster>rect`, ".cluster > rect"],
      [`${scope} .flowchart-link`, ".flowchart-link"],
      [`${scope} .marker.flowchart-v2`, "marker.marker.flowchart-v2"],
      [`${scope} .edgeLabel text`, ".edgeLabel text"],
      [`${scope} .cluster-label text`, ".cluster-label text"],
    ];
    for (const [selector, element] of families) {
      expect(css, selector).toContain(selector);
      expect(root.querySelector(element), element).not.toBeNull();
    }
    expect(css).toContain(`${scope} .node.key{filter:drop-shadow(0 0 30px var(--ay-glow));}`);
    // Both key syntaxes put the class on the node.
    expect(root.querySelectorAll(".node.key")).toHaveLength(2);
    // The stadium is a path: the radius rule (rect.label-container) cannot flatten its pill.
    const stadium = root.querySelector('[id*="flowchart-A-"]') as Element;
    expect(stadium.querySelector("rect.label-container")).toBeNull();
    expect(stadium.querySelector("path")).not.toBeNull();
  });

  it("keeps an author's classDef (later, !important) and style (inline) above the Allye rules", async () => {
    const svg = await raw(`${FLOWCHART}\n  classDef key fill:#ff0000\n  style D stroke:#00ff00`);
    const { css } = styleOf(sanitizeMermaidSvg(svg, { strict: true }));
    const allye = css.indexOf("{fill:var(--ay-a);stroke:var(--ay-a);}");
    const author = css.search(/\.key rect\{fill:#ff0000 ?!important;?\}/);
    expect(allye).toBeGreaterThan(-1);
    expect(author).toBeGreaterThan(allye);
    const host = document.createElement("div");
    host.innerHTML = svg;
    const d = host.querySelector('[id*="flowchart-D-"] rect.label-container');
    expect(d?.getAttribute("style")).toMatch(/stroke:#00ff00/);
  });
});

describe("ER relationship label on real output (BR-07, AC-13)", () => {
  it("draws the label box in bg and the text in t2 with a bg halo, so the text is not hidden by its box", async () => {
    const svg = await raw(SAMPLES.er);
    const { id, css } = styleOf(sanitizeMermaidSvg(svg, { strict: true }));
    const host = document.createElement("div");
    host.innerHTML = svg;
    const root = host.querySelector("svg") as SVGSVGElement;
    expect(root.classList.contains("erDiagram")).toBe(true);
    // Mermaid's `.edgeLabel .label{fill:…}` is inherited by BOTH the box and the text (same colour: text invisible).
    const label = root.querySelector(".edgeLabel .label") as Element;
    expect(label.querySelector("rect.background")).not.toBeNull();
    expect(label.querySelector("text")?.textContent).toBe("places");
    const scope = `#${id}.erDiagram`;
    expect(css).toContain(`${scope} .edgeLabel rect{fill:var(--ay-bg);opacity:1;}`);
    expect(css).toContain(`${scope} .edgeLabel text{fill:var(--ay-t2);stroke:var(--ay-bg);stroke-width:4;paint-order:stroke;font-size:11px;}`);
  });
});

describe("trusted content (htmlLabels on, default sanitizer)", () => {
  it("keeps the Allye <style> and styles the HTML key label", async () => {
    counter += 1;
    const out = await renderMermaidSvg({ code: FLOWCHART, id: `real-${counter}`, palette: PALETTE, mode: "dark", fontFamily: FONT, hardened: false });
    const { id, css } = styleOf(out);
    expect(css).toContain(`#${id}.flowchart .node.key .label{color:var(--ay-ai);font-weight:bold;}`);
    const host = document.createElement("div");
    host.innerHTML = out;
    expect(host.querySelector(".node.key .label foreignObject")?.textContent).toBe("Ship");
  });
});

describe("KB content cannot change the theme (AC-16)", () => {
  it("drops an %%{init}%% or front-matter theme in hardened mode", async () => {
    for (const code of [
      '%%{init: {"theme":"forest","themeVariables":{"primaryColor":"#ff0000"}}}%%\nflowchart TD\n  A --> B',
      "---\nconfig:\n  theme: forest\n  themeVariables:\n    primaryColor: '#ff0000'\n---\nflowchart TD\n  A --> B",
    ]) {
      counter += 1;
      const out = await renderMermaidSvg({ code, id: `real-${counter}`, palette: PALETTE, mode: "dark", fontFamily: FONT, ...KB });
      const { css } = styleOf(out);
      expect(css).toContain("var(--ay-p)");
      expect(out.toLowerCase()).not.toContain("#ff0000");
      expect(css).toContain(PALETTE.p);
    }
  });
});
