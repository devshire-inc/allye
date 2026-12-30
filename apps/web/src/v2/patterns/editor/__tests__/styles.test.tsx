import fs from "node:fs";
import path from "node:path";

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { editorSurface } from "../styles/editor-classes";
import { MarkdownViewer } from "../viewer/MarkdownViewer";
import { mountEditor } from "./editor-harness";

// data-ay-editor scoping and the neutralizing of the global v1 prose CSS (ALY-73.13; D-14, BR-05). The v1 rules
// of index.css (`.ProseMirror` lists, `.prose` tables, `.ProseMirror img`) are outranked by the two-part
// `.ay-editor[data-ay-editor]` selectors, one reset per leaking rule family.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

const css = fs.readFileSync(path.resolve(import.meta.dirname, "../styles/editor.css"), "utf8");

describe("editor surface variants", () => {
  it("carries the ay-editor class in every mode (the specificity of the scoped CSS) and tokens only", () => {
    for (const mode of ["viewer", "editor"] as const) {
      const classes = editorSurface({ mode });
      expect(classes).toContain("ay-editor");
      expect(classes).not.toMatch(/\bprose\b|text-primary|bg-muted|rounded-md/);
    }
  });

  // ALY-133 (BR-04, AC-04): one set of root classes; the mode only changes the outline; no min-height class on
  // either root (it applies to the EMPTY state, through editor.css).
  it("gives viewer and editor the same root classes except the outline, and no min-h class", () => {
    const strip = (classes: string) => classes.split(/\s+/).filter((name) => name && name !== "outline-none").sort();
    expect(strip(editorSurface({ mode: "editor" }))).toEqual(strip(editorSurface({ mode: "viewer" })));
    expect(editorSurface({ mode: "editor" })).toContain("outline-none");
    for (const mode of ["viewer", "editor"] as const) expect(editorSurface({ mode })).not.toMatch(/min-h/);
  });

  it("applies the minimum height (one css rule) to the empty viewer and the empty editor, through the real selectors", async () => {
    const rule = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/([^{}]*)\{\s*@apply min-h-ay-52;\s*\}/)![1];
    const selectors = rule.split(",").map((selector) => selector.trim());
    expect(selectors).toHaveLength(2);
    // Empty viewer: the surface root (same classes as a filled viewer), matched by the viewer selector.
    const viewer = render(<MarkdownViewer content="" kb={{}} />);
    const emptyViewer = viewer.container.querySelector('[data-ay-editor="viewer"]')!;
    expect(selectors.some((selector) => emptyViewer.matches(selector))).toBe(true);
    expect(emptyViewer).toHaveTextContent("No description provided");
    viewer.rerender(<MarkdownViewer content="Some text" kb={{}} />);
    const filled = viewer.container.querySelector('[data-ay-editor="viewer"]')!;
    expect(filled.className).toBe(emptyViewer.className);
    expect(selectors.some((selector) => filled.matches(selector))).toBe(false);
    viewer.unmount();
    // Empty editor: the ProseMirror node holding a lone placeholder paragraph.
    const empty = await mountEditor("");
    expect(selectors.some((selector) => empty.container.querySelector(selector) !== null)).toBe(true);
    empty.unmount();
    const full = await mountEditor("Some text");
    expect(selectors.some((selector) => full.container.querySelector(selector) !== null)).toBe(false);
  });

  it("carries no min-h class anywhere in a NON-empty editor, and none on the ProseMirror node either", async () => {
    const { container } = await mountEditor("Some text");
    expect(container.querySelector('[class*="min-h"]')).toBeNull();
    expect(screen.getByRole("textbox")).not.toHaveClass("min-h-ay-52");
  });

  it("marks an empty editor so the empty-state rule applies", async () => {
    const { container } = await mountEditor("");
    expect(container.querySelector(".ProseMirror > p.is-editor-empty:only-child")).not.toBeNull();
  });

  it("marks the viewer root with data-ay-editor", () => {
    const { container } = render(<MarkdownViewer content="x" kb={{}} />);
    expect(container.querySelector(`[data-ay-editor="viewer"].ay-editor`)).not.toBeNull();
  });
});

describe("neutralizing the v1 global CSS under [data-ay-editor]", () => {

  // ALY-137.3 (AC-07): the QA-002 rules must reach the REAL table DOM of both modes: the viewer's table, and the
  // editor's table inside TipTap's `.tableWrapper` node view. jsdom applies no CSS, so the proof is selector matching;
  // the rendering at 390 and 1852 px (borders, horizontal scroll) is manual evidence attached to the PR.
  it("applies the bordered, scrolling table rules to the real table DOM in view and edit mode (AC-07)", async () => {
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selectors, body]) => ({
      selectors: selectors.split(",").map((selector) => selector.trim()),
      body,
    }));
    const tableRule = rules.find((rule) => rule.selectors.some((s) => s.endsWith(" table")) && /\boverflow-x-auto\b/.test(rule.body))!;
    const cellRule = rules.find((rule) => rule.selectors.some((s) => s.endsWith(" td")) && /\bborder-ay-b\b/.test(rule.body))!;
    expect(tableRule.body).toMatch(/\bblock\b/);
    expect(cellRule.body).toMatch(/(^|\s)border(\s|$)/);
    const covered = (element: Element, selectors: string[]) => selectors.some((selector) => element.matches(selector));
    const TABLE_MD = "| a | b | c |\n| --- | :-: | --: |\n| 1 | 2 |  |\n";
    const check = (table: HTMLTableElement | null) => {
      expect(table).not.toBeNull();
      expect(covered(table!, tableRule.selectors)).toBe(true);
      const cells = [...table!.querySelectorAll("th, td")];
      expect(cells).toHaveLength(6);
      for (const cell of cells) expect(covered(cell, cellRule.selectors)).toBe(true);
    };
    const viewer = render(<MarkdownViewer content={TABLE_MD} kb={{}} />);
    check(viewer.container.querySelector("table"));
    viewer.unmount();
    const { container } = await mountEditor(TABLE_MD);
    const editorTable = container.querySelector<HTMLTableElement>(".ProseMirror .tableWrapper > table");
    check(editorTable);
    // The table is the scroll box: nothing styles TipTap's wrapper (a clip there would hide the overflow), and no inline
    // width pins the table (TipTap only writes a min-width from its column floor).
    expect(css).not.toMatch(/tableWrapper/);
    expect(editorTable!.style.width).toBe("");
  });

});

// DOM-structure parity (AC-04): the same markdown yields the same sequence of block types as viewer and editor.
describe("viewer and editor block structure", () => {
  const corpus = [
    "# Title\n\n## Section\n\nA paragraph with **bold** and [a link](https://example.com).",
    "- one\n- two\n  - nested\n\n1. first\n2. second",
    "| a | b |\n| --- | --- |\n| 1 | 2 |",
    "> [!NOTE]\n> A callout",
    "```mermaid\ngraph TD; A-->B\n```",
    "Rule [AC-01] anchored\n\n---\n\n> quote",
  ].join("\n\n");

  const kindOf = (element: Element): string => {
    if (element.matches("[data-callout]")) return "callout";
    if (element.querySelector(":scope > pre, :scope > [data-ay-code-header]") || element.matches("pre") || element.matches("[data-mermaid]")) return "code";
    return element.tagName.toLowerCase();
  };
  const sequence = (root: Element): string[] => {
    const out: string[] = [];
    const walk = (parent: Element) => {
      // The editor wraps a table in a scroll wrapper element (the viewer's table is the box itself): same block.
      for (const child of Array.from(parent.children).map((node) => (node.matches(".tableWrapper") ? (node.querySelector(":scope > table") ?? node) : node))) {
        const kind = kindOf(child);
        out.push(kind);
        if (["ul", "ol", "table", "callout", "blockquote"].includes(kind)) {
          for (const inner of Array.from(child.querySelectorAll("li, tr, th, td"))) out.push(inner.tagName.toLowerCase());
        }
      }
    };
    walk(root);
    return out;
  };

  it("renders the same sequence of block types in both modes", async () => {
    const viewer = render(<MarkdownViewer content={corpus} kb={{}} />);
    const viewerRoot = viewer.container.querySelector('[data-ay-editor="viewer"]')!;
    const viewerSeq = sequence(viewerRoot);
    viewer.unmount();
    const { container } = await mountEditor(corpus);
    const editorSeq = sequence(container.querySelector(".ProseMirror")!);
    expect(editorSeq.length).toBeGreaterThan(10);
    expect(editorSeq).toEqual(viewerSeq);
  });
});
