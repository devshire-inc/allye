import { createElement } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isSafeCssValue } from "@/components/ui/mermaid-block";
import { DEFAULT_DARK, DEFAULT_LIGHT, THEME_IDS, THEME_TOKENS, modeOf } from "@v2/tokens";

import { MermaidView } from "../mermaid/MermaidView";
import { renderMermaidSvg, resetMermaidRuntime } from "../mermaid/render";
import {
  MERMAID_TOKEN_NAMES,
  buildMermaidThemeConfig,
  mermaidPaletteFromTokens,
  mermaidPaletteSignature,
  type MermaidPalette,
} from "../mermaid/theme-config";

// Mermaid theme from the live Allye tokens (ALY-255.2; AC-09, AC-10, AC-11, AC-16, D-06, D-07, D-10, D-11,
// D-12, NFR-01). The builder is checked over the 26 token sets; render.ts through its initialize arguments (mocked
// mermaid); MermaidView through a page theme change on the document element.

const mermaidMock = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaidMock }));

const SAFE_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><g><text>hello</text></g></svg>';
const OPAQUE = /^#[0-9a-f]{6}$/;

/** Declaration values of a CSS text (nested rules flattened: only `prop: value` pairs). */
function declarationValues(css: string): string[] {
  return [...css.matchAll(/\{([^{}]*)\}/g)].flatMap((body) =>
    body[1]
      .split(";")
      .map((declaration) => declaration.trim())
      .filter(Boolean)
      .map((declaration) => declaration.slice(declaration.indexOf(":") + 1).trim()),
  );
}

const colourVariables = (variables: Readonly<Record<string, string | boolean>>) =>
  Object.entries(variables).filter(([name]) => !["darkMode", "fontFamily", "fontSize"].includes(name));

describe("buildMermaidThemeConfig over the 26 themes (AC-10)", () => {
  it.each(THEME_IDS.map((id) => [id]))("%s: opaque token colours, darkMode from the mode, safe themeCSS", (id) => {
    const tokens = THEME_TOKENS[id];
    const mode = modeOf(id);
    const palette = mermaidPaletteFromTokens(tokens, mode);
    const config = buildMermaidThemeConfig({ palette, mode, fontFamily: "monospace" });

    expect(config.theme).toBe("base");
    expect(config.darkMode).toBe(mode === "dark");
    expect(config.themeVariables.darkMode).toBe(mode === "dark");
    const colours = colourVariables(config.themeVariables);
    expect(colours.length).toBeGreaterThanOrEqual(35);
    for (const [name, value] of colours) expect(value, name).toMatch(OPAQUE);
    // Derived from this theme's tokens: an opaque hex token is taken as is.
    for (const name of MERMAID_TOKEN_NAMES) {
      if (/^#[0-9a-f]{6}$/i.test(tokens[name])) expect(palette[name], name).toBe(tokens[name].toLowerCase());
    }
    expect(config.themeVariables.primaryColor).toBe(palette.p);
    expect(config.themeVariables.lineColor).toBe(palette.m);
    const all = JSON.stringify(config);
    for (const banned of ["color-mix", "oklch", "url("]) expect(all).not.toContain(banned);
    expect(JSON.stringify(config.themeVariables)).not.toContain("var(");
    const values = declarationValues(config.themeCSS);
    expect(values.length).toBeGreaterThan(20);
    for (const value of values) expect(isSafeCssValue(value), value).toBe(true);
  });

  it("composites an rgba token over bg and falls back to the default theme of the mode for unreadable tokens (D-06)", () => {
    const palette = mermaidPaletteFromTokens({ bg: "#000000", p: "rgba(255, 255, 255, 0.5)", t: "nonsense", m: "rgb(16 32 48 / 1)" }, "dark");
    expect(palette.bg).toBe("#000000");
    expect(palette.p).toBe("#808080");
    expect(palette.m).toBe("#102030");
    expect(palette.t).toBe(THEME_TOKENS[DEFAULT_DARK].t.toLowerCase());
    expect(mermaidPaletteFromTokens({}, "light")).toEqual(mermaidPaletteFromTokens(THEME_TOKENS[DEFAULT_LIGHT], "light"));
    expect(mermaidPaletteFromTokens({}, "dark")).toEqual(mermaidPaletteFromTokens(THEME_TOKENS[DEFAULT_DARK], "dark"));
  });

  it("themeCSS uses var(--ay-*) colours, scale lengths and no !important, so author classDef/style win (D-07, AC-14)", () => {
    const { themeCSS, fontSize, themeVariables } = buildMermaidThemeConfig({
      palette: mermaidPaletteFromTokens(THEME_TOKENS.allye, "dark"),
      mode: "dark",
      fontFamily: "monospace",
    });
    expect(themeCSS).not.toContain("!important");
    expect(themeCSS).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(themeCSS).toContain("var(--ay-p)");
    expect(themeCSS).toMatch(/\.node\.key[^{]*\{[^}]*fill: var\(--ay-a\)/);
    expect(themeCSS).toContain("drop-shadow(0 0 30px var(--ay-glow))");
    expect(fontSize).toBe(12);
    expect(themeVariables.fontSize).toBe("12px");
  });

  it("the palette signature changes with any used colour and only then", () => {
    const base = mermaidPaletteFromTokens(THEME_TOKENS.allye, "dark");
    const same: MermaidPalette = { ...base };
    expect(mermaidPaletteSignature(same)).toBe(mermaidPaletteSignature(base));
    expect(mermaidPaletteSignature({ ...base, m: "#010203" })).not.toBe(mermaidPaletteSignature(base));
  });
});

const DARK = mermaidPaletteFromTokens(THEME_TOKENS.allye, "dark");
const NORD = mermaidPaletteFromTokens(THEME_TOKENS.nord, "dark");

describe("renderMermaidSvg initialize (AC-09, AC-16, NFR-01)", () => {
  beforeEach(() => {
    mermaidMock.initialize.mockReset();
    mermaidMock.render.mockReset().mockResolvedValue({ svg: SAFE_SVG });
    resetMermaidRuntime();
  });

  const request = { code: "graph TD; A-->B", hardened: true, maxTextSize: 50_000, maxEdges: 500, mode: "dark" as const, fontFamily: "ui-monospace, monospace" };

  it("initializes with the base theme built from the palette, keeping the security options on top", async () => {
    await renderMermaidSvg({ ...request, id: "m1", palette: DARK });
    const expected = buildMermaidThemeConfig({ palette: DARK, mode: "dark", fontFamily: "ui-monospace, monospace" });
    const config = mermaidMock.initialize.mock.calls[0][0];
    expect(config).toMatchObject({
      ...expected,
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      maxTextSize: 50_000,
      maxEdges: 500,
    });
    expect(["default", "dark", "neutral", "forest"]).not.toContain(config.theme);
  });

  it("re-initializes once per palette, mode or font change and never for the same one", async () => {
    await renderMermaidSvg({ ...request, id: "a", palette: DARK });
    await renderMermaidSvg({ ...request, id: "b", palette: { ...DARK } });
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1);
    await renderMermaidSvg({ ...request, id: "c", palette: NORD });
    await renderMermaidSvg({ ...request, id: "d", palette: NORD });
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(2);
    expect(mermaidMock.initialize.mock.calls[1][0].themeVariables.primaryColor).toBe(NORD.p);
    await renderMermaidSvg({ ...request, id: "e", palette: NORD, mode: "light" });
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(3);
    expect(mermaidMock.initialize.mock.calls[2][0].darkMode).toBe(false);
    await renderMermaidSvg({ ...request, id: "f", palette: NORD, mode: "light", fontFamily: "monospace" });
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(4);
    expect(mermaidMock.render).toHaveBeenCalledTimes(6);
  });
});

describe("MermaidView follows the page tokens (AC-09, AC-11, D-10, D-11, D-12)", () => {
  let sheet: HTMLStyleElement;

  beforeEach(() => {
    mermaidMock.initialize.mockReset();
    mermaidMock.render.mockReset().mockResolvedValue({ svg: SAFE_SVG });
    resetMermaidRuntime();
    sheet = document.createElement("style");
    sheet.textContent = [
      `html[data-theme="nord"] { --ay-p: ${THEME_TOKENS.nord.p}; --ay-m: ${THEME_TOKENS.nord.m}; }`,
      `[data-ay-mermaid].font-mono { font-family: "Mono Test", monospace; }`,
    ].join("\n");
    document.head.appendChild(sheet);
  });

  afterEach(() => {
    sheet.remove();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("class");
  });

  const lastConfig = () => mermaidMock.initialize.mock.calls.at(-1)?.[0];

  it("initializes with the page palette, the page mode as darkMode and the root's computed mono font", async () => {
    document.documentElement.setAttribute("data-theme", "allyelight");
    const { container } = render(createElement(MermaidView, { code: "graph TD; A-->B" }));
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(container.querySelector("[data-ay-mermaid]")?.className).toContain("font-mono");
    // jsdom has no theme stylesheet: every token falls back to the default theme of the page mode.
    const light = mermaidPaletteFromTokens(THEME_TOKENS[DEFAULT_LIGHT], "light");
    expect(lastConfig()).toMatchObject({ theme: "base", darkMode: false, fontFamily: '"Mono Test", monospace' });
    expect(lastConfig().themeVariables.primaryColor).toBe(light.p);
  });

  it("the theme prop only sets darkMode: colours still follow the page (D-11)", async () => {
    const { container } = render(createElement(MermaidView, { code: "graph TD; A-->B", theme: "light" }));
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(lastConfig()).toMatchObject({ theme: "base", darkMode: false });
    expect(lastConfig().themeVariables.primaryColor).toBe(DARK.p);
  });

  it("re-initializes once and re-renders every mounted diagram when a used token changes; nothing on a no-op change", async () => {
    const view = render(
      createElement("div", null, createElement(MermaidView, { code: "graph TD; A-->B" }), createElement(MermaidView, { code: "graph TD; C-->D" })),
    );
    await waitFor(() => expect(view.container.querySelectorAll("[data-ay-mermaid-svg] svg")).toHaveLength(2));
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1);
    expect(mermaidMock.render).toHaveBeenCalledTimes(2);

    await act(async () => document.documentElement.setAttribute("data-theme", "nord"));
    await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(4));
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(2);
    expect(lastConfig().themeVariables.primaryColor).toBe(THEME_TOKENS.nord.p.toLowerCase());
    expect(lastConfig().themeVariables.lineColor).toBe(THEME_TOKENS.nord.m.toLowerCase());

    // A class / style mutation that changes no used value: no initialize, no render.
    await act(async () => {
      document.documentElement.setAttribute("class", "unrelated");
      document.documentElement.style.setProperty("--ay-unused", "1");
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(2);
    expect(mermaidMock.render).toHaveBeenCalledTimes(4);

    // A style change of a used token (inline on the document element) restyles too.
    await act(async () => document.documentElement.style.setProperty("--ay-m", "#123456"));
    await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(6));
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(3);
    expect(lastConfig().themeVariables.lineColor).toBe("#123456");
    document.documentElement.style.removeProperty("--ay-m");
    document.documentElement.style.removeProperty("--ay-unused");
  });

  it("an off-screen diagram does not render on a theme change and renders with the current palette when shown (NFR-02)", async () => {
    let notify: (visible: boolean) => void = () => undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          notify = (isIntersecting) => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      render(createElement(MermaidView, { code: "graph TD; A-->B" }));
      await act(async () => document.documentElement.setAttribute("data-theme", "nord"));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(mermaidMock.render).not.toHaveBeenCalled();
      await act(async () => notify(true));
      await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(1));
      expect(lastConfig().themeVariables.primaryColor).toBe(THEME_TOKENS.nord.p.toLowerCase());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
