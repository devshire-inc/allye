import { DOMParser as PMDOMParser } from "@tiptap/pm/model";
import type { JSONContent } from "@tiptap/core";
import { Editor } from "@tiptap/react";
import { marked } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";

import corpus from "@/components/kb/__fixtures__/markdown-corpus.json";
import { kbStrings } from "@/lib/kb-strings";

import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

const hoisted = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }, toastFn: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(hoisted.toastFn, hoisted.toast) }));

// Round trip through the v2 extension list and the v2 stable serializer (ALY-73.13; AC-09, BR-02). Ported from
// components/kb/__tests__/kb-roundtrip.test.ts (the KB editor configuration): the same fixtures, the same
// expectations, against buildEditorExtensions({ kbPolicy: true }) of src/v2/patterns/editor/schema.

interface CorpusDocument {
  id: string;
  style: "agent" | "editor";
  features: string[];
  markdown: string;
}

const editors: Editor[] = [];
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
});

function make(content: string, options: { element?: HTMLElement; onUpdate?: (editor: Editor) => void } = {}): Editor {
  const editor = new Editor({
    extensions: buildEditorExtensions({ kbPolicy: true }),
    content,
    ...(options.element ? { element: options.element } : {}),
    ...(options.onUpdate ? { onUpdate: ({ editor: e }) => options.onUpdate?.(e) } : {}),
  });
  editors.push(editor);
  return editor;
}

const roundTrip = (markdown: string) => getEditorMarkdown(make(markdown));

/** Visible text (whitespace collapsed) and link targets of a Markdown text, as rendered. */
function visible(markdown: string): { text: string; links: string[] } {
  const doc = new DOMParser().parseFromString(marked.parse(markdown, { async: false }), "text/html");
  return {
    text: (doc.body.textContent ?? "").replace(/\s+/g, " ").trim(),
    links: Array.from(doc.querySelectorAll("a")).map((a) => `${a.textContent}->${a.getAttribute("href")}`),
  };
}

const documents = (corpus as { documents: CorpusDocument[] }).documents;

describe("v2 schema round trip: supported blocks", () => {
  const blocks: Record<string, string> = {
    paragraph: "First paragraph with **bold**, *italic* and `code`.\n\nSecond paragraph.\n",
    headings: "# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six\n",
    "bullet list": "- one\n- two\n",
    "ordered list": "1. first\n2. second\n",
    "task list": "- [ ] open\n- [x] done\n",
    blockquote: "> quoted\n\nafter\n",
    "code fence": "```ts\nconst a = 1;\n```\n",
    table: "| a | b |\n| --- | --- |\n| 1 | 2 |\n",
    "horizontal rule": "Above.\n\n---\n\nBelow.\n",
    link: "See [docs](https://example.com/docs).\n",
    "kb-page link": "Read [guide](kb-page:k7Xp3mQ9ab) and [section](kb-page:k7Xp3mQ9ab#rollback).\n",
    "kb-attachment image": "![Diagram](kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001)\n",
    mermaid: "```mermaid\ngraph TD\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]\n```\n",
    "mermaid with inner fence text": '````mermaid\ngraph TD\n  A["```"] --> B\n````\n',
    "callout note": "> [!NOTE]\n> Remember this.\n",
    "callout multi paragraph": "> [!WARNING]\n> First paragraph.\n>\n> Second paragraph.\n",
    "callout with list": "> [!TIP]\n> - one\n> - two\n",
    "callout beside quote": "> [!IMPORTANT]\n> Read first.\n\n> plain quote\n",
    "anchors stay unescaped": "- [AC-01] WHEN a user opens a page THE SYSTEM SHALL render it.\n- [NEEDS CLARIFICATION] who owns this?\n",
    "adjacent bullet lists": "- a\n- b\n\n\n* c\n* d\n",
  };
  for (const [name, markdown] of Object.entries(blocks)) {
    it(`keeps ${name} identical`, () => {
      expect(roundTrip(markdown)).toBe(markdown);
    });
  }

  it("turns a callout into a callout node (not a blockquote), with every kind", () => {
    for (const kind of ["note", "tip", "important", "warning", "caution"]) {
      const first = make(`> [!${kind.toUpperCase()}]\n> Careful.\n`).state.doc.firstChild!;
      expect(first.type.name).toBe("kbCallout");
      expect(first.attrs.kind).toBe(kind);
      expect(first.textContent).toBe("Careful.");
    }
  });

  it("parses a mermaid fence into the diagram node, other fences stay code blocks", () => {
    const editor = make("```mermaid\ngraph TD\n```\n\n```js\nlet a\n```\n");
    expect(editor.state.doc.child(0).type.name).toBe("kbMermaid");
    expect(editor.state.doc.child(1).type.name).toBe("codeBlock");
  });

  it("upgrades a code block whose language becomes mermaid", () => {
    const editor = make("```js\ngraph TD\n```\n");
    editor.commands.updateAttributes("codeBlock", { language: "mermaid" });
    expect(editor.state.doc.child(0).type.name).toBe("kbMermaid");
  });

  it("keeps the schema extensions of the base list (marks the menus do not expose included)", () => {
    const names = make("").extensionManager.extensions.map((extension) => extension.name);
    for (const name of ["underline", "highlight", "subscript", "superscript", "textAlign", "taskList", "taskItem", "table", "image", "markdown"]) {
      expect(names, name).toContain(name);
    }
    for (const name of ["kbLinkPolicy", "kbMermaid", "kbCallout", "kbCalloutInputRule", "kbDocumentGuards", "kbFrontMatter", "kbRefDefs", "kbRawMarkdown", "kbMarkdownFidelity"]) {
      expect(names, name).toContain(name);
    }
    expect(names.filter((name) => name === "link")).toHaveLength(1);
    expect(names.filter((name) => name === "code")).toHaveLength(1);
    expect(names.filter((name) => name === "underline")).toHaveLength(1);
  });

  it("keeps the stock Enter in table cells: the base preset's table cell keys are not in the KB list (ALY-137 AC-01)", () => {
    const names = make("").extensionManager.extensions.map((extension) => extension.name);
    expect(names).not.toContain("v2BaseTableCellKeys");
    expect(names).not.toContain("v2BasePaste");
  });

  it("writes a table Markdown cannot hold as GFM (never [table]) with one notice per editor (ALY-137 D-04)", () => {
    hoisted.toast.info.mockClear();
    const p = (text: string): JSONContent => ({ type: "paragraph", content: [{ type: "text", text }] });
    const editor = new Editor({
      extensions: buildEditorExtensions({ kbPolicy: true }),
      content: {
        type: "doc",
        content: [
          {
            type: "table",
            content: [
              { type: "tableRow", content: [{ type: "tableHeader", content: [p("h")] }] },
              { type: "tableRow", content: [{ type: "tableCell", content: [p("one"), p("two")] }] },
            ],
          },
        ],
      },
    });
    editors.push(editor);
    expect(getEditorMarkdown(editor)).toBe("| h |\n| --- |\n| one two |\n");
    getEditorMarkdown(editor);
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
    expect(hoisted.toast.info).toHaveBeenCalledWith(kbStrings.menus.tableFlatten.notice, expect.anything());
  });

  it("never parses raw HTML and never accepts base64 images", () => {
    const html = roundTrip("a <b>bold</b> c\n");
    expect(html).toContain("&lt;b&gt;");
    expect(make("![x](data:image/png;base64,AAAA)\n").getHTML()).not.toContain("<img");
  });
});

describe("v2 schema round trip: shared corpus (agent style is byte identical)", () => {
  for (const doc of documents.filter((d) => d.style === "agent")) {
    it(`agent document ${doc.id}`, () => {
      expect(roundTrip(doc.markdown)).toBe(doc.markdown);
    });
  }

  it("keeps reference-style links when the text is edited after load (full form, definition kept)", () => {
    const markdown = "See [guide] and [other][x].\n\n[guide]: https://example.com/g\n[x]: https://example.com/x\n";
    expect(roundTrip(markdown)).toBe(markdown);
  });

  it("writes an inline link when the destination no longer matches the definition", () => {
    const editor = make("See [guide][g].\n\n[g]: https://example.com/g\n");
    editor.commands.selectAll();
    editor.commands.setLink({ href: "https://example.com/changed" });
    const md = getEditorMarkdown(editor);
    expect(md).toContain("](https://example.com/changed)");
    expect(md).toContain("[g]: https://example.com/g");
  });
});

describe("v2 reference definitions (AC-06)", () => {
  it.each([
    ["mid-document definitions", "Intro [a][x].\n\n[x]: https://example.com/x\n\n## Middle\n\nMore [b][y].\n\n[y]: https://example.com/y\n\nEnd.\n"],
    ["next-line title", 'See [a][x].\n\n[x]: https://example.com/x\n    "Next line title"\n'],
    ["reference image", "![Diagram][img]\n\n[img]: kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001\n"],
    ["collapsed and shortcut image", "![img][]\n\n![other]\n\n[img]: kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001\n[other]: kb-attachment:7e7e7e7e-0000-4000-8000-00000000a002\n"],
    ["definition inside a quote", "> See [a][x].\n>\n> [x]: https://example.com/x\n"],
    ["link around a code span (inline)", "See [`code`](https://example.com/x) now.\n"],
    ["link around a code span (reference)", "See [`code`][x].\n\n[x]: https://example.com/x\n"],
    ["link text mixing code and plain text", "See [a `code` b](https://example.com/x).\n"],
    ["code span next to a link", "Use `code` and [link](https://example.com/x).\n"],
    ["multi-line title definition", 'See [a][x].\n\n[x]: https://example.com/x "multi\nline title"\n'],
    ["unused definition kept", "Plain text.\n\n[unused]: https://example.com/u\n"],
  ])("%s is byte identical", (_name, markdown) => {
    expect(roundTrip(markdown)).toBe(markdown);
  });

  it("applies definitions added by a remote setContent and keeps them across an unrelated merge", () => {
    const editor = make("See text.\n");
    expect(getEditorMarkdown(editor)).toBe("See text.\n");
    editor.commands.setContent("See [a][x].\n\n[x]: https://example.com/x\n", { contentType: "markdown" });
    expect(getEditorMarkdown(editor)).toBe("See [a][x].\n\n[x]: https://example.com/x\n");
    editor.commands.setContent("Intro changed.\n\nSee [a][x].\n\n[x]: https://example.com/x\n", { contentType: "markdown" });
    expect(getEditorMarkdown(editor)).toBe("Intro changed.\n\nSee [a][x].\n\n[x]: https://example.com/x\n");
    editor.commands.setContent("See [a][x].\n\n[x]: https://example.com/changed\n", { contentType: "markdown" });
    expect(getEditorMarkdown(editor)).toBe("See [a][x].\n\n[x]: https://example.com/changed\n");
  });

  it("tracks the final-newline convention of the text being loaded", () => {
    const editor = make("No final newline");
    expect(getEditorMarkdown(editor)).toBe("No final newline");
    editor.commands.setContent("With final newline\n", { contentType: "markdown" });
    expect(getEditorMarkdown(editor)).toBe("With final newline\n");
  });

  it("pins the residuals with their exact current output", () => {
    expect(roundTrip("- item [a][x]\n\n  [x]: https://example.com/x\n")).toBe("- item [a][x]\n\n    [x]: https://example.com/x\n");
    expect(roundTrip("Before ![alt][i] after.\n\n[i]: kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001\n")).toBe(
      "Before\n\n![alt][i]\n\nafter.\n\n[i]: kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001\n",
    );
  });
});

describe("v2 schema round trip: shared corpus (editor style is stable)", () => {
  for (const doc of documents.filter((d) => d.style === "editor")) {
    it(`editor document ${doc.id} settles after one pass`, () => {
      const once = roundTrip(doc.markdown);
      expect(roundTrip(once)).toBe(once);
    });

    it(`editor document ${doc.id} keeps its visible text and links`, () => {
      expect(visible(roundTrip(doc.markdown))).toEqual(visible(doc.markdown));
    });
  }
});

describe("v2 KB link policy", () => {
  it("drops targets outside D-08 on parse and keeps kb-page / kb-attachment links", () => {
    const out = roundTrip(
      "[a](//evil.example) [b](kb-page:k7Xp3mQ9ab) [c](https://ok.example) [d](/relative) [e](kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001)\n",
    );
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("/relative");
    expect(out).toContain("[b](kb-page:k7Xp3mQ9ab)");
    expect(out).toContain("[c](https://ok.example)");
    expect(out).toContain("(kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001)");
  });

  function linkMarks(href: string): number {
    const editor = make("");
    const holder = document.createElement("div");
    holder.innerHTML = `<p><a href="${href}">x</a></p>`;
    return PMDOMParser.fromSchema(editor.schema).parse(holder).firstChild!.firstChild!.marks.length;
  }

  it.each(["ftp://files.example/a", "tel:+5511999999999", "sms:+5511999999999", "cid:abc", "//evil.example", "/relative"])(
    "rejects %s",
    (href) => {
      expect(linkMarks(href)).toBe(0);
    },
  );

  it.each(["https://example.com", "http://example.com", "mailto:a@example.com", "kb-page:k7Xp3mQ9ab#sec", "#heading"])(
    "accepts %s",
    (href) => {
      expect(linkMarks(href)).toBe(1);
    },
  );

  it("renders links with the v2 classes, not the v1 utilities", () => {
    const html = make("[a](https://example.com)\n").getHTML();
    expect(html).toContain("text-ay-a");
    expect(html).not.toMatch(/text-primary|hover:text-primary/);
  });
});

describe("v2 initial content policy for images", () => {
  it("never mounts a remote image from the initial content and keeps it as text", () => {
    const updates: string[] = [];
    const editor = make("before\n\n![x](https://evil.example/p.png)\n\n![d](data:image/png;base64,AAAA)\n\nafter\n", {
      onUpdate: (e) => updates.push(getEditorMarkdown(e)),
    });
    expect(editor.getHTML()).not.toContain("<img");
    expect(editor.getHTML()).toContain('data-kb-raw="![x](https://evil.example/p.png)"');
    expect(editor.getText()).toContain("after");
    expect(updates).toEqual([]);
    expect(getEditorMarkdown(editor)).toBe("before\n\n![x](https://evil.example/p.png)\n\n![d](data:image/png;base64,AAAA)\n\nafter\n");
  });

  it("keeps attachment images as images", () => {
    expect(make("![a](kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001)\n").getHTML()).toContain("<img");
  });

  it("turns an image inserted later into text instead of deleting it", () => {
    const editor = make("hello\n");
    editor.commands.setImage({ src: "https://evil.example/x.png", alt: "late" });
    expect(editor.getHTML()).not.toContain("<img");
    expect(getEditorMarkdown(editor)).toContain("!\\[late\\](https://evil.example/x.png)");
  });
});

// jsdom has no ClipboardEvent; ProseMirror's `pasteHTML` only needs an Event carrying `clipboardData`.
if (typeof globalThis.ClipboardEvent === "undefined") {
  class ClipboardEventStub extends Event {
    clipboardData = null;
  }
  (globalThis as unknown as { ClipboardEvent: unknown }).ClipboardEvent = ClipboardEventStub;
}

describe("v2 clipboard guard and payload validation (verbatim nodes)", () => {
  const mounted = (content = "start\n") => make(content, { element: document.createElement("div") });
  const nodeTypes = (editor: Editor) => {
    const names: string[] = [];
    editor.state.doc.descendants((node) => {
      names.push(node.type.name);
    });
    return names;
  };

  it.each([
    ["raw markdown with a remote image", '<p><span data-kb-raw="![x](https://evil.example/p.png)">x</span></p>', "kbRawMarkdown"],
    ["raw markdown with html", '<p><span data-kb-raw="<script>alert(1)</script>">y</span></p>', "kbRawMarkdown"],
    ["reference definitions with a javascript target", "<pre data-kb-ref-defs><code>[x]: javascript:alert(1)\n</code></pre>", "kbRefDefs"],
    ["front matter with an injected block", "<pre data-kb-front-matter><code>a: b\n---\n# injected\n[l](javascript:alert(1))</code></pre>", "kbFrontMatter"],
  ])("pasted HTML cannot build %s", (_name, html, nodeType) => {
    const editor = mounted();
    editor.view.pasteHTML(html);
    expect(nodeTypes(editor)).not.toContain(nodeType);
    const out = getEditorMarkdown(editor).replace(/^```[\s\S]*?^```$/gm, "");
    expect(out).not.toMatch(/\]\(javascript:/i);
    expect(out).not.toMatch(/^\[x\]: javascript:/m);
    expect(out).not.toMatch(/!\[x\]\(https:\/\/evil/);
  });

  it("pasted HTML cannot carry a javascript link, a script or a remote image as live syntax", () => {
    const editor = mounted();
    editor.view.pasteHTML('<p><a href="javascript:alert(1)">bad</a> <script>alert(1)</script></p><img src="https://evil.example/p.png" alt="pix">');
    const out = getEditorMarkdown(editor);
    expect(out).not.toMatch(/\]\(javascript:/i);
    expect(out).not.toContain("<script");
    expect(out).not.toMatch(/(^|[^\\])!\[pix\]\(https/);
    expect(nodeTypes(editor)).not.toContain("image");
  });

  it("pasted payload attributes are stripped (marker, fence, setext, ref)", () => {
    const editor = mounted("");
    editor.view.pasteHTML(
      '<hr data-markup="---&#10;&lt;script&gt;"><pre data-fence="~~~&#10;&lt;script&gt;"><code>x</code></pre><h2 data-setext="=">T</h2><p><a href="https://ok.example" data-kb-ref="full:evil&#10;[x](javascript:alert(1))">l</a></p>',
    );
    const out = getEditorMarkdown(editor);
    expect(out).not.toContain("<script");
    expect(out).not.toMatch(/\]\(javascript:/i);
    expect(out).toContain("[l](https://ok.example)");
  });

  it("in-editor copy/paste still works for a Mermaid block and a callout", () => {
    const editor = mounted("");
    editor.view.pasteHTML(
      '<pre data-kb-mermaid=""><code class="language-mermaid">graph TD\n  A-->B</code></pre><div data-callout="warning"><p>careful</p></div>',
    );
    expect(nodeTypes(editor)).toContain("kbMermaid");
    expect(nodeTypes(editor)).toContain("kbCallout");
    const out = getEditorMarkdown(editor);
    expect(out).toContain("```mermaid\ngraph TD\n  A-->B\n```");
    expect(out).toContain("> [!WARNING]\n> careful");
  });

  it("the node rules also validate the payload of HTML that bypasses the clipboard", () => {
    const editor = mounted();
    const parse = (html: string) => {
      const holder = document.createElement("div");
      holder.innerHTML = html;
      return PMDOMParser.fromSchema(editor.schema).parse(holder);
    };
    const types = (doc: ReturnType<typeof parse>) => {
      const names: string[] = [];
      doc.descendants((n) => {
        names.push(n.type.name);
      });
      return names;
    };
    expect(types(parse('<p><span data-kb-raw="<script>alert(1)</script>">y</span></p>'))).not.toContain("kbRawMarkdown");
    expect(types(parse('<p><span data-kb-raw="![x](https://evil.example/p.png)">y</span></p>'))).toContain("kbRawMarkdown");
    const defs = parse('<pre data-kb-ref-defs><code>[a]: https://ok.example "t"\n&lt;script&gt;alert(1)&lt;/script&gt;\n# heading\n[b]: javascript:alert(1)</code></pre>');
    expect(defs.firstChild!.type.name).toBe("kbRefDefs");
    expect(defs.firstChild!.textContent).toBe('[a]: https://ok.example "t"\n[b]: javascript:alert(1)');
    expect(parse("<pre data-kb-front-matter><code>a: b\n---\n# injected</code></pre>").firstChild!.textContent).toBe("a: b\n# injected");
  });
});
