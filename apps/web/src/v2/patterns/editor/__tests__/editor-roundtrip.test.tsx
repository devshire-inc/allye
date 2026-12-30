import type { Editor as TiptapEditor } from "@tiptap/react";
import { act, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import canonical from "./fixtures/spec-canonical.md?raw";
import noncanonical from "./fixtures/spec-noncanonical.md?raw";
import corpus from "@/components/kb/__fixtures__/markdown-corpus.json";
import { kbStrings } from "@/lib/kb-strings";
import { parseAnchors } from "@/lib/markdown-anchors";

import { md, mountEditor, typeText } from "./editor-harness";

// Round trip through the MOUNTED v2 Editor (ALY-73.14; AC-02, BR-03). Ported as BEHAVIOR from
// components/ui/__tests__/markdown-editor-roundtrip.test.ts (stable round trip, 13) and the mounted part of
// components/kb/__tests__/kb-roundtrip.test.ts, against `<Editor preset="base">`. Tables (ALY-137.1; AC-01, AC-02,
// BR-02, D-04): the round trip of simple tables and the flatten of a table Markdown cannot hold, with its notice.

const hoisted = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }, toastFn: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(hoisted.toastFn, hoisted.toast) }));

// jsdom has no ClipboardEvent; ProseMirror's `pasteHTML` only needs an Event carrying `clipboardData`.
if (typeof globalThis.ClipboardEvent === "undefined") {
  class ClipboardEventStub extends Event {
    clipboardData = null;
  }
  (globalThis as unknown as { ClipboardEvent: unknown }).ClipboardEvent = ClipboardEventStub;
}

afterEach(cleanup);

async function stable(markdown: string): Promise<string> {
  const { editor } = await mountEditor(markdown, { mode: "uncontrolled" });
  return md(editor);
}

describe("Editor stable round trip (base preset)", () => {
  // Known difference with the v1 stable serializer: the KB Markdown fidelity writes a table delimiter row at the
  // width of the header cells (`| --- |` -> `| ----- |`), the v1 spec editor always wrote `| --- |`. Same table.
  const delimiterRows = (markdown: string) => markdown.replace(/^\|(?:\s*:?-+:?\s*\|)+$/gm, "|DELIMITER|");
  it("keeps the canonical spec byte for byte, except the width of table delimiter rows", async () => {
    const out = await stable(canonical);
    expect(delimiterRows(out)).toBe(delimiterRows(canonical));
  });

  it("does not escape anchors in bullets, numbered lists, nested lists and headings", async () => {
    const markdown = ["## [D-01] Decision", "", "- [BR-01] rule", "  - [BR-02] nested", "", "1. [AC-01] one", "2. [AC-02] two", ""].join("\n");
    const out = await stable(markdown);
    expect(out).toBe(markdown);
    expect(out).not.toContain("\\[");
    expect(parseAnchors(out).anchors.map((a) => a.anchor)).toEqual(["D-01", "BR-01", "BR-02", "AC-01", "AC-02"]);
  });

  it.each([
    ["[NEEDS CLARIFICATION] and Q anchors", "- [Q-01] Which SLA? [NEEDS CLARIFICATION]\n"],
    ["mermaid fences with their info string", "```mermaid\ngraph TD\n  A[Start] --> B{Done?}\n```\n"],
    ["tables and tight task lists", "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n- [ ] todo\n- [x] done\n"],
    ["headings 4-6", "#### H4\n\n##### H5\n\n###### H6\n"],
    ["links and escaped ordinary brackets", "See [docs](https://example.com) and \\[not a link\\].\n"],
    ["a marker followed by ( or : as text", "\\[AC-01\\](x) and \\[AC-02\\]: y\n"],
    ["anchors inside code untouched", "```\n- [AC-01] in code\n```\n\nInline `[AC-02]` code.\n"],
    ["a relative link and a remote image (base preset: no KB policy)", "See [the guide](/docs/guide).\n\n![diagram](https://cdn.example/diagram.png)\n"],
  ])("keeps %s", async (_name, markdown) => {
    expect(await stable(markdown)).toBe(markdown);
  });

  it("ends with exactly one newline when the source did, and keeps empty documents empty", async () => {
    expect(await stable("# Title\n")).toBe("# Title\n");
    expect(await stable("# Title\n\n\n")).toBe("# Title\n");
    expect(await stable("")).toBe("");
  });

  it("converges non-canonical input and is idempotent", async () => {
    const once = await stable(noncanonical);
    expect(await stable(once)).toBe(once);
    expect(once).not.toContain("* [AC-01]");
    expect(once).not.toContain("+ [BR-01]");
    expect(once).not.toContain("\\[");
    expect(once).toContain("- [AC-01] star bullets become dashes");
    expect(parseAnchors(once).anchors.map((a) => a.anchor)).toEqual(parseAnchors(noncanonical).anchors.map((a) => a.anchor));
  });
});

interface CorpusDocument {
  id: string;
  style: "agent" | "editor";
  markdown: string;
}
const documents = (corpus as { documents: CorpusDocument[] }).documents;

describe("Editor shared corpus (mounted, base preset)", () => {
  for (const doc of documents.filter((d) => d.style === "agent")) {
    it(`agent document ${doc.id} is byte identical`, async () => {
      expect(await stable(doc.markdown)).toBe(doc.markdown);
    });
  }
  for (const doc of documents.filter((d) => d.style === "editor")) {
    it(`editor document ${doc.id} settles after one pass`, async () => {
      const once = await stable(doc.markdown);
      expect(await stable(once)).toBe(once);
    });
  }

  it("a no-op external value does not emit onChange and keeps the bytes", async () => {
    const doc = documents.find((d) => d.style === "agent");
    expect(doc).toBeDefined();
    const { editor, onChange, rerender } = await mountEditor(doc?.markdown ?? "");
    const { Editor } = await import("../Editor");
    rerender(<Editor value={doc?.markdown ?? ""} onChange={onChange} />);
    expect(onChange).not.toHaveBeenCalled();
    expect(md(editor as TiptapEditor)).toBe(doc?.markdown);
  });
});

// The flatten rules themselves (spans, blocks, escapes, padding, bounds) are implemented and regression-tested by
// ALY-143 in src/lib/markdown-tiptap/__tests__/references-tables.test.ts; here they run through the mounted Editor.
describe("tables through the mounted Editor (ALY-137; AC-01, AC-02, BR-02, D-04)", () => {
  const grid = (rows: number, cols: number) => {
    const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
    const header = line(Array.from({ length: cols }, (_, c) => `h${c + 1}`));
    const delimiter = line(Array.from({ length: cols }, () => "---"));
    const body = Array.from({ length: rows - 1 }, (_, r) => line(Array.from({ length: cols }, (_, c) => `r${r + 1}c${c + 1}`)));
    return `${[header, delimiter, ...body].join("\n")}\n`;
  };

  it.each([
    ["a simple table with every alignment", "| Name | Qty | Price | x |\n| :--- | :-: | ----: | --- |\n| a | b | c | d |\n"],
    ["inline marks in cells", "| a | b |\n| --- | --- |\n| **bold** *it* | `code` [l](https://example.com) ~~s~~ |\n"],
    ["empty cells", "| a | b |\n| --- | --- |\n|  | x |\n| y |  |\n"],
    ["a 1x1 table", "| a |\n| --- |\n| b |\n"],
    ["a 6x6 table", grid(6, 6)],
  ])("keeps %s byte for byte, without a notice", async (_name, markdown) => {
    hoisted.toast.info.mockClear();
    expect(await stable(markdown)).toBe(markdown);
    expect(hoisted.toast.info).not.toHaveBeenCalled();
  });

  async function pasteTable(html: string) {
    const mounted = await mountEditor("Intro\n");
    act(() => {
      mounted.editor.commands.focus("end");
      mounted.editor.view.pasteHTML(html);
    });
    return mounted;
  }

  it("a rich pasted table (colspan, rowspan, pipe in text) is saved as GFM, never [table], with one notice across changes", async () => {
    hoisted.toast.info.mockClear();
    const { editor, onChange } = await pasteTable(
      '<table><tr><th colspan="2">Head</th><th>Z</th></tr><tr><td rowspan="2">a|b</td><td><em>c</em></td><td>d</td></tr><tr><td>e</td><td>f</td></tr></table>',
    );
    expect(onChange).toHaveBeenLastCalledWith("Intro\n\n| Head |  | Z |\n| ---- | --- | --- |\n| a\\|b | *c* | d |\n|  | e | f |\n");
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
    expect(hoisted.toast.info).toHaveBeenCalledWith(kbStrings.menus.tableFlatten.notice, expect.anything());
    act(() => {
      editor.commands.focus("start");
    });
    typeText(editor, "More ");
    expect(onChange.mock.calls.length).toBeGreaterThan(2);
    for (const [value] of onChange.mock.calls) expect(value).not.toContain("[table]");
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
  });

  it("the flatten is idempotent: flatten -> parse -> serialize yields the same text, with no new notice", async () => {
    hoisted.toast.info.mockClear();
    const { onChange } = await pasteTable('<table><tr><th colspan="2">Head</th></tr><tr><td rowspan="2">a</td><td><strong>b</strong></td></tr><tr><td>c</td></tr></table>');
    const flattened = "Intro\n\n| Head |  |\n| ---- | --- |\n| a | **b** |\n|  | c |\n";
    expect(onChange).toHaveBeenLastCalledWith(flattened);
    expect(await stable(flattened)).toBe(flattened);
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
  });

  it("a flattened `\\|` is written escaped on every save, so a flatten with a pipe is idempotent (ALY-167)", async () => {
    const flattened = "| Head |  |\n| ---- | --- |\n| a\\|b | c |\n";
    expect(await stable(flattened)).toBe("| Head |  |\n| ---- | --- |\n| a\\|b | c |\n");
  });

  // A stored table that loads as a table Markdown cannot hold as one line: a numeric entity for a newline is a control
  // character in the cell, so the table is flattened on the first write. (An image in a cell used to do it; since ALY-167 a
  // cell holds its images on one line.)
  const loadsFlattened = (label: string) => `| ${label} |\n| --- |\n| a&#10;b |\n`;

  it("a stored table that loads flattened shows the notice on open, without a user edit, and once only", async () => {
    hoisted.toast.info.mockClear();
    const { editor, onChange } = await mountEditor(loadsFlattened("Opened"));
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
    expect(hoisted.toast.info).toHaveBeenCalledWith(kbStrings.menus.tableFlatten.notice, expect.anything());
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      editor.commands.focus("start");
    });
    typeText(editor, "x");
    expect(onChange).toHaveBeenCalled();
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
  });

  it("a remount of the Editor on the same document does not notice again", async () => {
    hoisted.toast.info.mockClear();
    const first = await mountEditor(loadsFlattened("Remounted"));
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
    first.unmount();
    await mountEditor(loadsFlattened("Remounted"));
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
  });

  it("two documents in one Editor (an outside value replaces the document): each gets its own notice at its first write, once", async () => {
    hoisted.toast.info.mockClear();
    const { editor, onChange, rerender } = await mountEditor(loadsFlattened("First doc"));
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
    const { Editor } = await import("../Editor");
    const edit = () => {
      act(() => {
        editor.commands.focus("start");
      });
      typeText(editor, "y");
      act(() => {
        editor.commands.blur();
      });
    };
    rerender(<Editor value={loadsFlattened("Second doc")} onChange={onChange} />);
    edit();
    expect(hoisted.toast.info).toHaveBeenCalledTimes(2);
    rerender(<Editor value={loadsFlattened("First doc")} onChange={onChange} />);
    edit();
    expect(hoisted.toast.info).toHaveBeenCalledTimes(2);
  });

  it("Enter in the last row adds a row through the mounted Editor (onChange carries it)", async () => {
    const table = "| a | b |\n| --- | --- |\n| 1 | 2 |\n";
    const { editor, onChange } = await mountEditor(table);
    act(() => {
      // The end of the text of the last cell: inside its paragraph, cell, row and table.
      editor.commands.setTextSelection(editor.state.doc.content.size - 4);
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(`${table}|  |  |\n`);
  });

  it("a `\\|` in a simple table cell is written escaped (ALY-167)", async () => {
    expect(await stable("| a | b |\n| --- | --- |\n| x\\|y | z |\n")).toBe("| a | b |\n| --- | --- |\n| x\\|y | z |\n");
  });

  it("a stored table with an image in a cell keeps it and shows no flatten notice (ALY-167)", async () => {
    hoisted.toast.info.mockClear();
    const markdown = "| a |\n| --- |\n| x ![y](https://cdn.example/x.png) z |\n";
    expect(await stable(markdown)).toBe(markdown);
    expect(hoisted.toast.info).not.toHaveBeenCalled();
  });
});
