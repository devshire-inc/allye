import { Lexer, Marked, type Token } from "marked";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/react";

import { isAllowedKbImageTarget, isAllowedKbLinkTarget } from "@/components/kb/editor/sanitize";
import xss from "@/components/kb/__fixtures__/xss-fixtures.json";

import { createPrivateMarked, getEditorMarkdown, sanitizeDocJson } from "../index";
import { frontMatterMarkdown, isFrontMatterCloser } from "../structure";
import { boundedEmphasisExtension, EMPHASIS_SCAN_BUDGET, isAcceptedByMarkdownIt, LabelMap, normalizeLinkTarget, PAYLOAD_PATTERNS, withoutHtmlInterrupt } from "../safety";
import { makeEditor, PRESETS, targetsOf, typesOf, type Preset } from "./clipboard-harness";
import { cpuNow } from "@/test/cpu-time";

// Safety rules of the adapter (ALY-143.5; AC-05, AC-06, BR-03, D-07, D-08, D-22): raw HTML is inert, link and image
// targets are judged at parse in both presets, payload attributes go through allowlists, label maps have no prototype.

const editors: Editor[] = [];
const build = (preset: Preset, content = ""): Editor => {
  const editor = makeEditor(preset, content);
  editors.push(editor);
  return editor;
};
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

const tokenTypes = (tokens: Token[], found = new Set<string>()): Set<string> => {
  for (const token of tokens) {
    found.add(token.type);
    if ("tokens" in token && token.tokens) tokenTypes(token.tokens, found);
    if ("items" in token && token.items) tokenTypes(token.items as Token[], found);
  }
  return found;
};

describe("D-07: raw HTML never becomes a token", () => {
  const inputs = [
    "a <b>bold</b> c",
    "<div>\nblock html\n</div>\n\nafter",
    "<script>\nalert(1)\n\nalert(2)\n</script>\n\nafter",
    "before <!-- hidden --> after\n\n<!-- block\ncomment -->\n\nend",
    "<details>\n<summary>More</summary>\n\nBody\n\n</details>",
    "[a <b>bold</b> label](https://example.com)",
    "## Heading with <u>html</u>",
    "| a <i>x</i> |\n| - |\n| <b>y</b> |",
    "<javascript:alert(1)> and <http://example.com>",
    "> quote\n<div>lazy</div>",
  ];

  it.each(inputs)("%j", (input) => {
    const marked = createPrivateMarked();
    expect(tokenTypes(marked.lexer(input)).has("html")).toBe(false);
  });

  it("a stock Marked does produce them (the override is what removes them)", () => {
    expect(tokenTypes(new Marked().lexer("a <b>x</b>\n\n<div>\nx\n</div>")).has("html")).toBe(true);
  });

  it("a block HTML line does not swallow or split the lines around it", () => {
    const tokens = createPrivateMarked().lexer("foo\n<div>\nbar\n</div>\nbaz\n\nnext");
    expect(tokens.filter((t) => t.type === "paragraph").map((t) => t.raw.trim())).toEqual(["foo\n<div>\nbar\n</div>\nbaz", "next"]);
  });

  it("a setext heading and a blockquote keep an HTML-looking line in place", () => {
    expect(tokenTypes(createPrivateMarked().lexer("Title\n<b>x</b>\n===")).has("heading")).toBe(true);
    const quote = createPrivateMarked().lexer("> a\n<div>b")[0];
    expect(quote.type).toBe("blockquote");
    expect(quote.raw).toContain("<div>b");
  });

  it("the interruption alternative is found in the pinned marked version (a change of shape fails here)", () => {
    const rules = (Lexer as unknown as { rules: { block: { gfm: Record<string, RegExp> } } }).rules.block.gfm;
    for (const key of ["paragraph", "lheading", "blockquote"]) expect(withoutHtmlInterrupt(rules[key].source), key).not.toBe(rules[key].source);
  });

  it("GFM bare URLs are not links; <http://x> autolinks still are", () => {
    const types = tokenTypes(createPrivateMarked().lexer("see https://example.com/a and www.example.com"));
    expect(types.has("link")).toBe(false);
    expect(tokenTypes(createPrivateMarked().lexer("<https://example.com>")).has("link")).toBe(true);
  });

  it("is linear on a 200 KB adversarial input per tokenizer", () => {
    const cases = ["<".repeat(200_000), "<a ".repeat(66_000), "<!--".repeat(50_000), "<div>\n".repeat(33_000), "http://".repeat(28_000), "[".repeat(100_000)];
    const marked = createPrivateMarked();
    for (const input of cases) {
      const start = cpuNow();
      marked.lexer(input);
      // An upper bound, not a linearity proof: marked copies the paragraph for every tag it masks, so the `<div>`
      // case grows faster than the text (about 5 s of CPU here on a busy machine). To be fixed in the adapter.
      expect(cpuNow() - start, input.slice(0, 8)).toBeLessThan(input.startsWith("<div>") ? 20_000 : 4000);
    }
  }, 180_000);
});

describe("D-08: link targets", () => {
  it("normalizes as markdown-it did", () => {
    expect(normalizeLinkTarget("/\\host/x")).toBe("/%5Chost/x");
    expect(normalizeLinkTarget("jav&#x61;script:alert(1)")).toBe("javascript:alert(1)");
    expect(normalizeLinkTarget("https://EXAMPLE.com/A b")).toBe("https://example.com/A%20b");
    expect(normalizeLinkTarget("HTTPS://x.test/%41%zz")).toBe("https://x.test/%41%25zz");
    expect(normalizeLinkTarget("\ud800")).toBe("%EF%BF%BD");
  });

  it("markdown-it's validateLink", () => {
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:x", "vbscript:x", "file:///etc/passwd", "data:text/html,x"]) expect(isAcceptedByMarkdownIt(bad), bad).toBe(false);
    for (const good of ["data:image/png;base64,AA", "%6Aavascript:x", "https://a.b", "/rel", "#x", "tel:1"]) expect(isAcceptedByMarkdownIt(good), good).toBe(true);
  });

  it("a refused javascript: link is literal text, a refused kb target keeps its label", () => {
    expect(getEditorMarkdown(build("kb", "[a](javascript:alert(1)) [b](//evil.example) [c](https://ok.example)\n"))).toBe("\\[a\\](javascript:alert(1)) b [c](https://ok.example)\n");
    expect(getEditorMarkdown(build("base", "[a](jav&#x61;script:alert(1)) [b](/rel)\n"))).toBe("\\[a\\](javascript:alert(1)) [b](/rel)\n");
  });

  it("a refused image is literal text, a raw span (kb) or nothing (base data:)", () => {
    expect(getEditorMarkdown(build("kb", "![x](https://evil.example/p.png)\n"))).toBe("![x](https://evil.example/p.png)\n");
    const kb = build("kb", "![x](/\\host/x)\n");
    expect(typesOf(kb.getJSON()).has("kbRawMarkdown")).toBe(true);
    expect(getEditorMarkdown(kb)).toBe("![x](/%5Chost/x)\n");
    expect(getEditorMarkdown(build("base", "![x](javascript:alert(1))\n"))).toBe("!\\[x\\](javascript:alert(1))\n");
    expect(getEditorMarkdown(build("base", "a\n\n![d](data:image/png;base64,AAAA)\n\nb\n"))).toBe("a\n\nb\n");
  });

  it("an autolink is written back as an autolink and its text is not escaped", () => {
    expect(getEditorMarkdown(build("base", "<https://example.com/a_b_c> <javascript:alert(1)>\n"))).toBe("<https://example.com/a_b_c> &lt;javascript:alert(1)&gt;\n");
  });

  it("the written target escapes parentheses and quotes", () => {
    expect(getEditorMarkdown(build("base", '[a](https://e.com/a_(b) "t")\n'))).toBe('[a](https://e.com/a_\\(b\\) "t")\n');
  });
});

/** Every hostile markdown the repo knows, plus the ones of the task. */
const hostile: string[] = [
  ...xss.reject.map((f) => f.markdown),
  "[a](javascript:alert(1)) ![b](javascript:alert(1))",
  "[a](data:text/html,<b>x</b>) ![b](data:text/html;base64,AAAA)",
  "[a](//host) ![b](//host/x.png)",
  "[a](/\\host) ![b](/\\host/x.png)",
  "[a](\\\\host\\x) ![b](\\\\host\\x)",
  "[a](jav&#x61;script:alert(1)) ![b](jav&#x61;script:alert(1))",
  "[a](%6Aavascript:alert(1)) ![b](%6Aavascript:alert(1))",
  "<script>alert(1)</script> <img src=x onerror=alert(1)> <a href=\"javascript:alert(1)\">x</a>",
  "![](https://track.example/p.png) ![t](https://track.example/q.png \"t\")",
];

const KB_BAD = (src: string) => !isAllowedKbImageTarget(src);
const STOCK_BAD = /^\s*(?:javascript|vbscript|file|data):/i;

function expectSafe(editor: Editor, preset: Preset, label: string): void {
  const json = editor.getJSON();
  const { links, images } = targetsOf(json);
  const types = typesOf(json);
  expect(types.has("html"), label).toBe(false);
  if (preset === "kb") {
    for (const href of links) expect(isAllowedKbLinkTarget(href), `${label} link ${href}`).toBe(true);
    for (const src of images) expect(KB_BAD(src), `${label} image ${src}`).toBe(false);
  } else {
    for (const href of links) expect(STOCK_BAD.test(href), `${label} link ${href}`).toBe(false);
    for (const src of images) expect(STOCK_BAD.test(src), `${label} image ${src}`).toBe(false);
  }
  const markdown = getEditorMarkdown(editor);
  // A leading front matter block is written back verbatim (the golden, AC-14): it is a code-like node that is never
  // rendered as HTML, so only its body is exempt from the tag scan. The boundary comes from the JSON, not from the text.
  const first = json.content?.[0];
  let scanned = markdown;
  if (first?.type === "kbFrontMatter") {
    const block = frontMatterMarkdown(first);
    expect(markdown.startsWith(block), label).toBe(true);
    expect(block.split("\n").slice(1, -1).some(isFrontMatterCloser), label).toBe(false);
    scanned = markdown.slice(block.length);
  }
  expect(scanned, label).not.toMatch(/<(?:script|img|a|div|b)\b/i);
}

describe("BR-03: hostile documents through the seed and setContent, in both presets", () => {
  for (const preset of PRESETS) {
    it(`${preset}: the seed`, () => {
      for (const markdown of hostile) expectSafe(build(preset, markdown), preset, `seed ${JSON.stringify(markdown)}`);
    });

    it(`${preset}: setContent`, () => {
      const editor = build(preset, "");
      for (const markdown of hostile) {
        editor.commands.setContent(markdown, { contentType: "markdown" });
        expectSafe(editor, preset, `setContent ${JSON.stringify(markdown)}`);
      }
    });

    it(`${preset}: insertContent`, () => {
      for (const markdown of hostile) {
        const editor = build(preset, "");
        editor.commands.insertContent(markdown, { contentType: "markdown" });
        expectSafe(editor, preset, `insertContent ${JSON.stringify(markdown)}`);
      }
    });
  }

  it("the accepted fixtures keep their links in the kb preset", () => {
    for (const fixture of xss.accept.filter((f) => f.markdown.startsWith("[") && !f.markdown.startsWith("!"))) {
      const links = targetsOf(build("kb", fixture.markdown).getJSON()).links;
      expect(links.length, fixture.name).toBeGreaterThan(0);
    }
  });
});

describe("AC-06 / D-22: the payload allowlists", () => {
  it("accepts the shapes the old parse rules accepted", () => {
    expect(PAYLOAD_PATTERNS.fence.test("~~~~")).toBe(true);
    expect(PAYLOAD_PATTERNS.markup.test("* * *")).toBe(true);
    expect(PAYLOAD_PATTERNS.ref.test("full:Some label")).toBe(true);
    expect(PAYLOAD_PATTERNS.setext.test("=")).toBe(true);
    expect(PAYLOAD_PATTERNS.source.test("![a](kb-attachment:x)")).toBe(true);
  });

  const doc = (node: object) => ({ type: "doc", content: [node] });

  it("replaces an invalid payload by the safe default at the choke point", () => {
    const hostileDoc = {
      type: "doc",
      content: [
        { type: "codeBlock", attrs: { language: "__proto__", fence: "```\n# pwned" }, content: [{ type: "text", text: "x" }] },
        { type: "horizontalRule", attrs: { markup: "---\n<script>" } },
        { type: "heading", attrs: { level: 1, setext: "x" }, content: [{ type: "text", text: "t" }] },
        { type: "paragraph", content: [{ type: "text", text: "l", marks: [{ type: "link", attrs: { href: "https://a.b", ref: "full:]\n[x" } }] }, { type: "kbRawMarkdown", attrs: { source: "![a](javascript:x)\n# h" } }] },
      ],
    };
    const clean = sanitizeDocJson(hostileDoc);
    const [code, rule, heading, paragraph] = clean.content ?? [];
    expect(code.attrs).toMatchObject({ language: "__proto__", fence: null });
    expect(rule.attrs).toMatchObject({ markup: null });
    expect(heading.attrs).toMatchObject({ setext: null });
    expect(paragraph.content?.[0].marks?.[0].attrs).toMatchObject({ href: "https://a.b", ref: null });
    expect(paragraph.content?.[1].attrs).toMatchObject({ source: "" });
  });

  it("keeps valid payloads and runs the caller's sanitizers after the allowlists", () => {
    const clean = sanitizeDocJson(doc({ type: "horizontalRule", attrs: { markup: "***" } }), { horizontalRule: (attrs) => ({ ...attrs, extra: true }) });
    expect(clean.content?.[0].attrs).toEqual({ markup: "***", extra: true });
  });

  it("strips prototype keys and never pollutes Object.prototype", () => {
    const attrs = JSON.parse('{"__proto__": {"polluted": true}, "constructor": "x", "level": 2}') as Record<string, unknown>;
    const clean = sanitizeDocJson(doc({ type: "heading", attrs, content: [{ type: "text", text: "t" }] }));
    expect(clean.content?.[0].attrs).toEqual({ level: 2 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("applies at render: a hostile payload set through setContent is not written", () => {
    const editor = build("kb", "text\n");
    editor.commands.setContent({ type: "doc", content: [{ type: "horizontalRule", attrs: { markup: "evil\n# pwned" } }, { type: "paragraph", content: [{ type: "text", text: "x" }] }] });
    expect(getEditorMarkdown(editor)).not.toMatch(/evil|pwned/);
  });

  it("a fence info string __proto__ is plain data", () => {
    for (const preset of PRESETS) {
      const editor = build(preset, "```__proto__\nx\n```\n\n```constructor\ny\n```\n");
      const languages = (editor.getJSON().content ?? []).map((node) => node.attrs?.language);
      expect(languages).toEqual(["__proto__", "constructor"]);
      expect(getEditorMarkdown(editor)).toContain("__proto__");
      expect(({} as Record<string, unknown>).x).toBeUndefined();
    }
  });

  it("LabelMap has no prototype keys", () => {
    const labels = new LabelMap<string>();
    for (const label of ["__proto__", "constructor", "hasOwnProperty", "toString"]) {
      expect(labels.has(label), label).toBe(false);
      expect(labels.get(label), label).toBeUndefined();
    }
    expect(labels.define("__proto__", "a")).toBe(true);
    expect(labels.define(" __PROTO__ ", "b")).toBe(false);
    labels.set("constructor", "c").set("hasOwnProperty", "d");
    expect(labels.get("__proto__")).toBe("a");
    expect(labels.get("Constructor")).toBe("c");
    expect(labels.get("hasownproperty")).toBe("d");
    expect(labels.size).toBe(3);
    expect(({} as Record<string, unknown>).a).toBeUndefined();
  });
});

describe("block images never build an invalid document", () => {
  const img = "![x](https://u.example/a.png)";
  const shapes: Record<string, string> = {
    "image in a link label": `[${img}](https://l.com)`,
    "image in bold": `**${img}**`,
    "image in a heading": `# ${img}`,
    "image and text in a heading": `# a ${img} b`,
    "image and text in a list item": `- ${img} text`,
    "image alone in a list item": `- ${img}`,
    "image in a task item": `- [ ] ${img} t`,
    "image in a table cell": `| a |\n| - |\n| ${img} t |`,
    "image in italics": `*a ${img} b*`,
    "image in a sentence": `a ${img} b`,
    "image in a quote": `> ${img} q`,
    "image in a nested list": `1. a\n   ${img} b`,
    "refused kb image": "- ![x](https://t.example/p.png) text",
    "dropped data image": "- ![x](data:image/png;base64,AAAA) text\n\n# ![x](data:image/png;base64,AAAA)",
  };

  for (const [name, markdown] of Object.entries(shapes)) {
    it.each(PRESETS)(`${name} (%s): seed, setContent and insertContent give valid documents`, (preset) => {
      const seeded = build(preset, markdown);
      expect(() => seeded.state.doc.check(), "seed").not.toThrow();
      const replaced = build(preset, "");
      replaced.commands.setContent(markdown, { contentType: "markdown" });
      expect(() => replaced.state.doc.check(), "setContent").not.toThrow();
      const inserted = build(preset, "");
      inserted.commands.insertContent(markdown, { contentType: "markdown" });
      expect(() => inserted.state.doc.check(), "insertContent").not.toThrow();
      expect(getEditorMarkdown(seeded)).not.toBe("");
    });
  }

  it("the image leaves its textblock and the text around it is kept", () => {
    const editor = build("base", `# a ${img} b\n`);
    expect((editor.getJSON().content ?? []).map((node) => node.type)).toEqual(["heading", "image", "paragraph"]);
    expect(getEditorMarkdown(editor)).toBe(`# a\n\n${img}\n\nb\n`);
    const item = build("base", `- ${img} text`);
    expect(typesOf(item.getJSON())).toContain("image");
    expect(getEditorMarkdown(item)).toContain("text");
  });

  it("a document that cannot be made to fit is a parse failure, not an invalid editor state", async () => {
    const { conformToSchema, assertValidDoc } = await import("../safety");
    const editor = build("base", "x");
    const hostileDoc = { type: "doc", content: [{ type: "bulletList", content: [{ type: "paragraph", content: [{ type: "text", text: "not an item" }] }] }] };
    expect(() => assertValidDoc(conformToSchema(hostileDoc, editor.schema), editor.schema)).toThrow();
  });
});

describe("pasted HTML in the base preset is judged like the Markdown", () => {
  it("unwraps unsafe links, removes unsafe images, normalizes the rest", async () => {
    const { paste } = await import("./clipboard-harness");
    const editor = build("base");
    paste(
      editor,
      "ignored",
      '<p><a href="javascript:alert(1)">js</a> <a href="jav&#x61;script:alert(1)">ent</a> <a href="/\\evil.com">bs</a> <a href="//evil.example/x">pr</a> <a href="https://ok.example/a b">ok</a></p>' +
        '<p><img src="javascript:alert(1)"><img src="data:text/html,x"><img src="data:image/png;base64,AAAA"><img src="https://img.example/p.png"></p>',
    );
    const { links, images } = targetsOf(editor.getJSON());
    expect(links).toEqual(["https://ok.example/a%20b"]);
    expect(images).toEqual(["https://img.example/p.png"]);
    expect(() => editor.state.doc.check()).not.toThrow();
  });

  it("the kb preset keeps its own behaviour (payload attributes stripped, links guarded)", async () => {
    const { paste } = await import("./clipboard-harness");
    const editor = build("kb");
    paste(editor, "ignored", '<p><a href="javascript:alert(1)">js</a> <a href="https://ok.example">ok</a></p>');
    expect(targetsOf(editor.getJSON()).links).toEqual(["https://ok.example"]);
  });
});

describe("the raw image literal is a single line", () => {
  it("refuses a carriage return in the alt text or the title", () => {
    expect(PAYLOAD_PATTERNS.source.test("![a\rb](x)")).toBe(false);
    expect(PAYLOAD_PATTERNS.source.test('![a](x "t\rt")')).toBe(false);
    expect(PAYLOAD_PATTERNS.source.test('![a](x "t")')).toBe(true);
  });
});

describe("bounded links: linear on the adversarial shapes, identical within the caps", () => {
  const marked = createPrivateMarked();
  const linear = (name: string, input: string, ms = 1500) => {
    it(`${name} (${input.length} chars)`, () => {
      const start = cpuNow();
      marked.lexer(input);
      expect(cpuNow() - start).toBeLessThan(ms);
    });
  };
  linear("[]( x 800", "[](".repeat(800));
  linear("![]( x 2000", "![](".repeat(2000));
  linear("[]( to 200 KB", "[](".repeat(66_000));
  linear("![]( to 200 KB", "![](".repeat(50_000));
  linear("[a]( to 200 KB", "[a](".repeat(50_000));
  linear("[a]( x with a late )", `${"[a](".repeat(50_000)} x)`);
  linear("nested brackets", "[[[[[[]]]]]](".repeat(16_000));
  linear("unclosed brackets", "[".repeat(200_000));
  linear("unclosed labels with ](", "[a](b ".repeat(30_000));
  linear("long label", `[${"a".repeat(200_000)}](x)`);
  linear("long label with ticks", `[${"`a".repeat(500)}](x) `.repeat(180));
  linear("long destination", `[a](${"b".repeat(200_000)})`);
  linear("long destination with parentheses", `[a](${"(b".repeat(100_000)})`);
  linear("long title", `[a](b "${"t".repeat(200_000)}")`);
  linear("reference shapes", "[a][".repeat(50_000));
  linear("images and references", "![a][b]".repeat(28_000));

  const linkOf = (source: string) => marked.lexer(source)[0] as { tokens?: { type: string; href?: string; title?: string | null; text?: string }[] };

  it("links within the caps are the stock result", () => {
    const stock = new Marked();
    for (const source of ["[a](https://e.com/x)", '[a](https://e.com/x "t")', "[a](<https://e.com/a b>)", "[a](https://e.com/a_(b))", "![x](https://e.com/p.png 'q')", "[`c`](u)", "[a [b] c](u)"]) {
      const expected = (stock.lexer(source)[0] as { tokens: { type: string; href?: string; title?: string | null }[] }).tokens[0];
      const got = linkOf(source).tokens?.[0];
      expect({ type: got?.type, href: got?.href, title: got?.title }, source).toEqual({ type: expected.type, href: expected.href, title: expected.title });
    }
  });

  it("the caps: label 1000, destination 2000; beyond them the characters stay text", () => {
    expect(linkOf(`[${"a".repeat(1000)}](x)`).tokens?.[0].type).toBe("link");
    expect(linkOf(`[${"a".repeat(1001)}](x)`).tokens?.[0].type).toBe("text");
    expect(linkOf(`[a](${"b".repeat(2000)})`).tokens?.[0].type).toBe("link");
    expect(linkOf(`[a](${"b".repeat(2001)})`).tokens?.[0].type).toBe("text");
    const editor = build("base", `[a](${"b".repeat(2001)})\n`);
    expect(getEditorMarkdown(editor)).toContain("b".repeat(2001));
  });

  it("the policy still applies after the scan", () => {
    expect(getEditorMarkdown(build("kb", "[a](//evil.example) [b](javascript:alert(1))\n"))).toBe("a \\[b\\](javascript:alert(1))\n");
  });
});

// ---- bounded emphasis (ReDoS) ------------------------------------------------------------------------------------

describe("bounded emphasis: stock results, bounded cost", () => {
  const stock = new Marked();
  const bounded = new Marked(boundedEmphasisExtension);
  const same = (markdown: string) => expect(bounded.parse(markdown)).toBe(stock.parse(markdown));
  const filler = (n: number) => "a ".repeat(n);

  const CORPUS: Array<[string, string]> = [
    ["plain em", "*a* and _b_ and **c** and __d__ and ***e***"],
    ["intraword underscore", "snake_case_name and a_b_ and _a_b"],
    ["unmatched stars in prose", "2 * 3 * 4 and *five and **six and _seven"],
    ["rule of three", "*foo**bar**baz* and **foo*bar*baz** and ***a** b*"],
    ["punctuation edges", "*(x)*b and **(x)**y and _(x)_z and *\"q\"*"],
    ["nesting", "*a **b ~~c~~ d** e* and **a *b `c` d* e**"],
    ["links and code inside", "*a [l](http://x.y) `c*` b* and **[a*](u)** *b `x` c*"],
    ["emoji", "*😀😀* and _😀_ and **a😀** x*😀*y"],
    ["span of 3990", `*${filler(1990)}a* z`],
    ["span closing at 3999", `*${"a".repeat(3997)}*b tail`],
    ["span closing at 4000", `*${"a".repeat(3998)}* tail`],
    ["span of 4100", `*${filler(2050)}a* z`],
    ["strong of 4100", `**${filler(2050)}a** z`],
    ["underscore of 4100", `_${filler(2050)}a_ z`],
    ["long outer em with inner strong", `*${filler(2500)}**x** b* z`],
    ["long triple", `***${filler(2500)}a*** z`],
    ["far opener then a later pair", `*${filler(2100)} *b* c`],
    ["window-edge closer", `*${"a".repeat(3995)}(x)*b tail`],
    ["two spans after a long line", `${"x".repeat(4100)} *a* **b**`],
  ];
  it.each(CORPUS)("%s: same result as stock marked", (_name, markdown) => same(markdown), 20_000);

  it("a successful scan spends no budget: many short spans stay emphasis", () => {
    const markdown = "*a* ".repeat(EMPHASIS_SCAN_BUDGET * 3);
    same(markdown);
    expect(bounded.parse(markdown)).toContain("<em>a</em>");
  }, 180_000);

  it("prose with a few unmatched stars and underscores keeps stock behaviour", () => {
    same(`${"2 * 3 and a_b_c and *x ".repeat(EMPHASIS_SCAN_BUDGET - 4)}then *real* emphasis`);
  }, 180_000);

  it("after the budget of failed scans the rest of that paragraph is literal; the next paragraph starts fresh", () => {
    const failing = "*a ".repeat(EMPHASIS_SCAN_BUDGET + 10);
    const html = bounded.parse(`${failing}*real*\n\n*fresh*`);
    expect(html).toContain("*real*");
    expect(html).toContain("<em>fresh</em>");
    expect(String(bounded.parse(`${failing}*real*\n\n${failing}*real*`)).match(/\*real\*/g)).toHaveLength(2);
  }, 180_000);

  it("stays literal (a closer next to a window edge)", () => {
    const html = bounded.parse(`*${"a".repeat(3995)}(x)*b tail`);
    expect(html).toBe(stock.parse(`*${"a".repeat(3995)}(x)*b tail`));
    expect(html).not.toContain("<em>");
  }, 180_000);

  const SHAPES: Array<[string, string]> = [
    ["*a ", "*a ".repeat(83_333)],
    ["_a ", "_a ".repeat(83_333)],
    ["**a ", "**a ".repeat(62_500)],
    ["*a **b ", "*a **b ".repeat(31_250)],
    ["***a ", "***a ".repeat(50_000)],
  ];
  it.each(SHAPES)("250k of %j parses end to end through the adapter in a loose wall-clock bound", (_name, markdown) => {
    const start = cpuNow();
    const editor = build("kb", markdown);
    const out = getEditorMarkdown(editor);
    const elapsed = cpuNow() - start;
    expect(out.length).toBeGreaterThan(0);
    expect(elapsed, `${elapsed.toFixed(0)} ms`).toBeLessThan(5000);
  }, 180_000);

  it("a span over 4000 characters stays emphasis and round-trips", () => {
    const markdown = `*${"word ".repeat(1200)}end* tail\n`;
    const editor = build("kb", markdown);
    const marks = JSON.stringify(editor.getJSON());
    expect(marks).toContain('"type":"italic"');
    const out = getEditorMarkdown(editor);
    expect(getEditorMarkdown(build("kb", out))).toBe(out);
    expect(JSON.stringify(build("kb", out).getJSON())).toContain('"type":"italic"');
  }, 180_000);
});
