import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { DIAGRAM_LOADS_MESSAGE, diagramMayLoad, isOwnResource } from "@/lib/remote-images";
import { sanitizeMermaidSvg } from "@/components/ui/mermaid-block";
import { THEME_TOKENS } from "@v2/tokens";

import { MermaidView } from "../mermaid/MermaidView";
import { renderMermaidSvg, resetMermaidRuntime } from "../mermaid/render";
import { mermaidPaletteFromTokens } from "../mermaid/theme-config";
import { MarkdownViewer } from "../viewer/MarkdownViewer";
import { ManagedImagesProvider } from "../viewer/managed-images";

// A document loads nothing from another host (ALY-368): the owner of that host would see who reads it. Real Mermaid.

const EVIL = "https://evil.example/p.png";
const POLICIES = [["trusted", { trusted: true }], ["anchors", { anchors: {} }]] as const;

/** Every address that an element of `root` would load. */
function loaded(root: ParentNode): string[] {
  return [...root.querySelectorAll("*")].flatMap((el) =>
    [...el.attributes]
      .filter(({ name }) => !(el.localName === "a" && name === "href"))
      .filter(({ value }) => value.includes("evil.example"))
      .map(({ name }) => `${el.localName}.${name}`),
  );
}

describe("isOwnResource", () => {
  it.each(["/logo.png", "./a.png", "/api/storage/x", "data:image/png;base64,AAAA", "blob:http://localhost/1", `${window.location.origin}/a.png`])(
    "%s is ours",
    (src) => expect(isOwnResource(src)).toBe(true),
  );
  it.each([EVIL, "//evil.example/p.png", "\\\\evil.example\\p.png", "HTTPS:evil.example", "ftp://evil.example/x", "https://localhost.evil.example/", "http://[", null])(
    "%s is not",
    (src) => expect(isOwnResource(src)).toBe(false),
  );
});

describe.each(POLICIES)("viewer, %s policy", (_name, props) => {
  it("shows a link in the place of a remote picture and keeps our own", () => {
    const { container } = render(<MarkdownViewer content={`![Chart](${EVIL}) ![](${EVIL}?n=1) ![logo](/logo.png)`} {...props} />);
    expect([...container.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(["/logo.png"]);
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Chart (evil.example)", EVIL],
      ["Image (evil.example)", `${EVIL}?n=1`],
    ]);
    expect(links.every((a) => a.rel === "noopener noreferrer" && a.target === "_blank")).toBe(true);
  });

  it("keeps the link around a remote picture, with its text", () => {
    const { container } = render(<MarkdownViewer content={`[![build](${EVIL})](https://ci.example/run)`} {...props} />);
    expect([...container.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["build", "https://ci.example/run"]]);
  });

  it.each([
    `<img src="/a.png" srcset="${EVIL} 2x">`,
    `<picture><source srcset="${EVIL}"><img src="/a.png"></picture>`,
    `<video src="${EVIL}" poster="${EVIL}"></video>`,
    `<video poster="${EVIL}" src="/a.mp4"><source src="${EVIL}"><track src="${EVIL}"></video>`,
    `<audio src="//evil.example/a.mp3"></audio>`,
    `<table background="${EVIL}"><tr><td background="${EVIL}">x</td></tr></table>`,
    `<svg><image href="${EVIL}"/><image xlink:href="${EVIL}"/><filter id="f"><feImage href="${EVIL}"/></filter><rect fill="url(${EVIL})" filter="url('${EVIL}#f')"/></svg>`,
    `<input type="checkbox" src="${EVIL}">`,
  ])("loads nothing for %s", (html) => {
    const { container } = render(<MarkdownViewer content={`before\n\n${html}\n`} {...props} />);
    expect(container.textContent).toContain("before");
    expect(loaded(container)).toEqual([]);
  });

  it("blocks it next to stored images and around a diagram too", () => {
    const images = { resolver: { url: vi.fn() }, bind: vi.fn(() => () => undefined) };
    const { container } = render(
      <ManagedImagesProvider value={images}>
        <MarkdownViewer content={`![x](${EVIL}) ![s](/api/storage/0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10)\n\n\`\`\`mermaid\ngraph TD\n\`\`\`\n`} {...props} />
      </ManagedImagesProvider>,
    );
    expect(container.querySelector("[data-kb-attachment-image]")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(loaded(container)).toEqual([]);
  });
});

describe("diagrams", () => {
  const LOADING: [string, string][] = [
    ["an image shape", `flowchart TD\n A@{ img: "${EVIL}", label: "x" }`],
    ["an image shape on several lines", `flowchart TD\n A@{\n  shape: rect\n  "img" : '${EVIL}'\n }`],
    ["an escaped image key", `flowchart TD\n A@{ "\\x69mg": "${EVIL}" }`],
    ["a second image key", `flowchart TD\n A@{ img: "data:image/png;base64,AA", b: 1 }\n B@{ img: "${EVIL}" }`],
    ["an actor icon", `sequenceDiagram\n participant A\n properties A: {"icon": "${EVIL}"}\n A->>A: x`],
    ["an actor icon with an escape", `sequenceDiagram\n participant A\n properties A: {"\\u0069con": "${EVIL}"}\n A->>A: x`],
    ["an actor icon cut by a tag", `sequenceDiagram\n participant A\n properties A: {"ic<b></b>on": "${EVIL}"}\n A->>A: x`],
    ["settings from the page", `sequenceDiagram\n participant A\n details A: some-id\n A->>A: x`],
    ["a style", `flowchart TD\n A-->B\n style A cursor:url(${EVIL})`],
    ["an escaped style", `flowchart TD\n A-->B\n classDef k cursor:\\75rl(${EVIL})`],
    ["a theme style", `%%{init: {"themeCSS": ".node{background:url(${EVIL})}"}}%%\nflowchart TD\n A-->B`],
    ["an escape in a font", `%%{init: {"fontFamily": "x;} *{background:\\\\75rl(${EVIL})}"}}%%\nflowchart TD\n A-->B`],
    ["an escape in a directive without an end", `flowchart TD\n A-->B\n%%{init: {"altFontFamily": "\\\\75rl(${EVIL})"}`],
    ["an escape in the settings block", `%% note\n---\nconfig:\n  fontFamily: '\\75rl(${EVIL})'\n---\nflowchart TD\n A-->B`],
    ["an escape in the settings block, old line endings", `---\rconfig:\r  altFontFamily: '\\75rl(${EVIL})'\r---\rflowchart TD\r A-->B`],
    ["page settings with old line endings", "sequenceDiagram\r participant A\r details A: some-id\r A->>A: x"],
  ];
  it.each(LOADING)("%s is not drawn", (_name, source) => expect(diagramMayLoad(source)).toBe(true));

  it.each([
    'flowchart TD\n A@{ shape: rounded, label: "Images" } --> B["see https://example.com/a.png"]',
    'flowchart TD\n A@{ img: "data:image/png;base64,AAAA" }',
    "---\ntitle: Plan\n---\n%%{init: {\"theme\": \"dark\"}}%%\nflowchart TD\n A[one\\ntwo]",
    "flowchart TD\n A[Code style\\nguide] --> B\n style A fill:#fff\n click B \"https://example.com\"",
    'sequenceDiagram\n participant A\n properties A: {"icon": "@clock"}\n A->>A: details of: properties, icon',
  ])("an ordinary diagram is drawn: %s", (source) => expect(diagramMayLoad(source)).toBe(false));

  it("the viewer shows the source with the reason", async () => {
    const { container } = render(<MermaidView code={LOADING[0][1]} theme="light" />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-error]")?.textContent).toContain(DIAGRAM_LOADS_MESSAGE));
    expect(container.querySelector("pre code")?.textContent).toBe(LOADING[0][1]);
  });

  it("the cleaned SVG of a trusted diagram keeps no address that loads", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:url(${EVIL})}</style><image href="${EVIL}"/><rect id="r" style="cursor:url(${EVIL})" marker-end="url(#m)"/></svg>`;
    const out = sanitizeMermaidSvg(svg);
    expect(out).not.toContain("evil.example");
    expect(out).toContain("url(#m)");
  });
});

describe("real Mermaid while it draws", () => {
  const proto = SVGElement.prototype as unknown as Record<string, unknown>;
  const inserted: string[] = [];
  beforeAll(() => {
    proto.getBBox = () => ({ x: 0, y: 0, width: 50, height: 16 });
    proto.getComputedTextLength = () => 50;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    inserted.length = 0;
  });

  it.each([false, true])("puts no picture of a label in the page (hardened: %s)", async (hardened) => {
    resetMermaidRuntime();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!;
    vi.spyOn(Element.prototype, "innerHTML", "set").mockImplementation(function (this: Element, value: string) {
      if (this.isConnected) inserted.push(value);
      original.set!.call(this, value);
    });
    const label = `<img src='${EVIL}'>text<span style='background:url(#x)'>s</span>`;
    const directive = `%%{init: {"dompurifyConfig": {"ADD_TAGS": ["img"]}, "themeCSS": ".evil{color:red}"}}%%\n`;
    const svg = await renderMermaidSvg({
      code: `${directive}flowchart TD\n A["${label}"] -->|"${label}"| B`,
      id: `load-${hardened}`,
      palette: mermaidPaletteFromTokens(THEME_TOKENS.allye, "dark"),
      mode: "dark",
      fontFamily: "monospace",
      hardened,
    });
    expect(svg).toContain("text");
    expect(svg).not.toContain(".evil");
    expect(inserted.filter((html) => /<img|evil\.example/i.test(html))).toEqual([]);
    if (!hardened) expect(inserted.length).toBeGreaterThan(0);
  });

  it.each([
    '%%{init: {"fontFamily": "EvilFont", "altFontFamily": "EvilFont", "themeVariables": {"fontFamily": "EvilFont"}}}%%\n',
    "---\nconfig:\n  fontFamily: EvilFont\n  altFontFamily: EvilFont\n  themeVariables:\n    fontFamily: EvilFont\n---\n",
  ])("keeps the font of the page whatever the diagram sets: %s", async (settings) => {
    resetMermaidRuntime();
    const svg = await renderMermaidSvg({
      code: `${settings}flowchart TD\n A --> B`,
      id: "font",
      palette: mermaidPaletteFromTokens(THEME_TOKENS.allye, "dark"),
      mode: "dark",
      fontFamily: "monospace",
      hardened: false,
    });
    expect(svg).toContain("font-family:monospace");
    expect(svg).not.toContain("EvilFont");
  });
});
