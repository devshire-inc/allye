import { Lexer } from "marked";
import type { Token, Tokens } from "marked";
import { parseMarkdown } from "../../../../../modules/kb/content-guard/index.js";
import { contentSha256 } from "../../../../../modules/kb/pages/content-hash.js";
import {
  buildHeadings,
  HEADING_RAW_MAX_CHARS,
  HEADING_TEXT_MAX_CHARS,
  locateSection,
  plainHeadingText,
  SECTION_MAX_HEADINGS,
  sectionText,
  spliceSection,
  verifySplice,
  type StructureReason,
} from "../../../../../modules/kb/sections/section-outline.js";

const spansOf = (md: string) => parseMarkdown(md).map((b) => ({ type: b.type, start: b.start, end: b.end }));
const headingsOf = (md: string) => buildHeadings(md, spansOf(md));
const verify = (before: string, heading: ReturnType<typeof headingsOf>[number], mode: "replace" | "append" | "prepend", after: string) =>
  verifySplice({ mode, heading, before, beforeSpans: spansOf(before), after, afterSpans: spansOf(after) });
const outline = (md: string) => headingsOf(md).map((h) => ({ path: h.path, level: h.level, index: h.index }));

describe("plainHeadingText (D-05: inline markup removed, linear, bounded)", () => {
  const cases: Array<[string, string]> = [
    ["Plain words", "Plain words"],
    ["**Bold** and *em* and _em_", "Bold and em and em"],
    ["`code *not em*` here", "code *not em* here"],
    ["Link [the docs](https://example.com/a_b) now", "Link the docs now"],
    ["![alt text](kb-attachment:abc) image", "alt text image"],
    ["snake_case_word", "snake_case_word"],
    ["2 * 3 = 6", "2 * 3 = 6"],
    ["Escaped \\*star\\* and \\# hash", "Escaped *star* and # hash"],
    ["~~gone~~ text", "gone text"],
    ["<https://example.com> auto", "https://example.com auto"],
    ["a   spaced    out", "a spaced out"],
    ["unmatched ` tick", "unmatched ` tick"],
    ["`` a ` b `` x", "a ` b x"],
    // unmatched delimiters stay literal (CommonMark)
    ["*unmatched star", "*unmatched star"],
    ["trailing _", "trailing _"],
    ["a ** b", "a ** b"],
    ["~single~ and ~~double~~", "single and double"],
    ["~~~three~~~ and ~x", "~~~three~~~ and ~x"],
    ["***both***", "both"],
    // entities
    ["AT&amp;T &copy; &reg; &lt;x&gt; &quot;q&quot; &apos;a&apos;", "AT&T \u00a9 \u00ae <x> \"q\" 'a'"],
    ["&#35; &#x41; &#0; &unknown; &amp", "# A \ufffd &unknown; &amp"],
    ["\\&amp; literal", "&amp; literal"],
    // links without a definition stay literal brackets; with an inline target they keep the text
    ["[nope][zzz] and [qqq]", "nope and [qqq]"],
    ["[a](u) [b][] x]", "a b x]"],
  ];
  it.each(cases)("%j -> %j", (input, expected) => {
    expect(plainHeadingText(input)).toBe(expected);
  });

  it("reference links resolve without looking at definitions: full and collapsed keep the text, shortcut stays literal", () => {
    expect(plainHeadingText("[text][ref] and [x][Other  Label] and [t][]")).toBe("text and x and t");
    expect(plainHeadingText("[ref] and ![alt][ref] and [a] [b]")).toBe("[ref] and alt and [a] [b]");
  });

  it("a definition elsewhere on the page never renames a heading path", () => {
    const heading = "# See [foo] and [bar][baz]\n";
    const without = headingsOf(heading + "\ntext\n")[0].path;
    const withDef = headingsOf(heading + "\ntext\n\n[foo]: https://example.com\n[baz]: https://example.com/b\n")[0].path;
    expect(withDef).toEqual(without);
    expect(without).toEqual(["See [foo] and bar"]);
  });

  it("cuts on a code point boundary: never a lone surrogate at the 200-character or 1000-character cut", () => {
    const wellFormed = (t: string) => {
      expect(() => encodeURIComponent(t)).not.toThrow();
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t)).toBe(false);
    };
    const atTextCut = plainHeadingText("a".repeat(HEADING_TEXT_MAX_CHARS - 1) + "\u{1F600} tail");
    wellFormed(atTextCut);
    expect(atTextCut).toBe("a".repeat(HEADING_TEXT_MAX_CHARS - 1));
    const atRawCut = plainHeadingText("`" + "b ".repeat(10) + "` " + "\u{1F600}".repeat(600));
    wellFormed(atRawCut);
    const rawBoundary = "x".repeat(999) + "\u{1F600}" + "y";
    wellFormed(plainHeadingText(rawBoundary));
    // through the outline (ATX and setext, the budget cut of multi-line setext text included)
    for (const md of [`# ${"a".repeat(199)}\u{1F600} tail\n`, `${"a".repeat(199)}\u{1F600} tail\n====\n`, `${"w ".repeat(480)}\u{1F600}${"\u{1F600}".repeat(5)}\nsecond\n===\n`]) {
      for (const h of headingsOf(md)) h.path.forEach(wellFormed);
    }
  });

  it("builds every heading of bracket-heavy documents", () => {
    const outlineOf = (n: number) => {
      // the sync parser refuses such lines, so the heading blocks are described directly (offsets only)
      const lines = Array.from({ length: n }, (_, i) => `## ${i % 2 === 0 ? "[".repeat(990) : "![".repeat(495)}\n`);
      const md = lines.join("");
      const spans: Array<{ type: string; start: number; end: number }> = [];
      let pos = 0;
      for (const line of lines) {
        spans.push({ type: "heading", start: pos, end: pos + line.length });
        pos += line.length;
      }
      return () => buildHeadings(md, spans);
    };
    expect(outlineOf(100)()).toHaveLength(100);
    expect(outlineOf(400)()).toHaveLength(400);
  });

  it("cuts a long heading to the path limit", () => {
    expect(plainHeadingText("x".repeat(5000))).toHaveLength(HEADING_TEXT_MAX_CHARS);
  });

  // each input is built at a size near the 1,000 character bound and at 1/8 of it, with the text expected from each
  it.each([
    ["backtick runs of growing length", (n: number) => Array.from({ length: n }, (_, i) => "`".repeat((i % 7) + 1)).join(" ").slice(0, n), ["`` ``` ```` ````` `````` ``````` ``` ```` ````` `````` ``````` ` ```` ````` `````` ``````` ` `` ```` `", "`` ``` ```` ````` `````` ``````` ``` ```` ````` `````` ``````` ` ```` ````` `````` ``````` ` `` ````` `````` ``````` ` `` ``` `````` ``````` ` `` ``` ```` ``````` ` `` ``` ```` ````` ` `` ``` ```` ```"]],
    ["](", (n: number) => "](".repeat(n / 2), ["](".repeat(60), "](".repeat(100)]],
    ["<", (n: number) => "<".repeat(n), ["<".repeat(120), "<".repeat(200)]],
    ["[ then ]", (n: number) => "[".repeat(n / 2) + "]".repeat(n / 2), ["[".repeat(60) + "]".repeat(60), "[".repeat(200)]],
    ["*_", (n: number) => "*_".repeat(n / 2), ["", ""]],
    ["backslashes", (n: number) => "\\".repeat(n), ["\\".repeat(60), "\\".repeat(200)]],
    ["[a][", (n: number) => "[a][".repeat(n / 4), ["a".repeat(15) + "[", "a".repeat(120) + "["]],
    ["[a] ", (n: number) => "[a] ".repeat(n / 4), ["[a] ".repeat(30).trim(), "[a] ".repeat(50).trim()]],
    ["*a ", (n: number) => "*a ".repeat(n / 3), ["*a ".repeat(40).trim(), "*a ".repeat(66) + "*a"]],
    ["_a_ and ~~", (n: number) => "_a_ ".repeat(n / 4 - n / 48) + "~~".repeat(n / 24), ["a ".repeat(27) + "~~".repeat(5), "a ".repeat(100).trim()]],
    ["&#", (n: number) => "&#".repeat(n / 2), ["&#".repeat(60), "&#".repeat(100)]],
    ["&amp", (n: number) => "&amp".repeat(n / 4), ["&amp".repeat(30), "&amp".repeat(50)]],
  ])("handles adversarial input: %s (near the bound and at 1/8)", (_name, make, [fromSmall, fromLarge]) => {
    const small = make(120);
    const large = make(960);
    expect(large.length).toBeLessThanOrEqual(HEADING_RAW_MAX_CHARS);
    expect(plainHeadingText(small)).toBe(fromSmall);
    expect(plainHeadingText(large)).toBe(fromLarge);
  });
});

describe("outline (AC-20)", () => {
  it("lists ATX headings with paths, levels and zero-based index among identical paths", () => {
    const md = "# Guide\n\nintro\n\n## Setup\n\ntext\n\n## Usage\n\n### Setup\n\n## Setup\n\nagain\n";
    expect(outline(md)).toEqual([
      { path: ["Guide"], level: 1, index: 0 },
      { path: ["Guide", "Setup"], level: 2, index: 0 },
      { path: ["Guide", "Usage"], level: 2, index: 0 },
      { path: ["Guide", "Usage", "Setup"], level: 3, index: 0 },
      { path: ["Guide", "Setup"], level: 2, index: 1 },
    ]);
  });

  it("supports setext headings of both levels, multi-line setext text and closing hashes", () => {
    const md = "Title\n=====\n\nSub *one*\n---\n\nTwo line\nheading\n===\n\n### Closed ###\n\n#\n";
    expect(outline(md)).toEqual([
      { path: ["Title"], level: 1, index: 0 },
      { path: ["Title", "Sub one"], level: 2, index: 0 },
      { path: ["Two line heading"], level: 1, index: 0 },
      { path: ["Two line heading", "Closed"], level: 3, index: 0 },
      { path: [""], level: 1, index: 0 },
    ]);
  });

  it("ignores headings in code fences, indented code, lists and blockquotes", () => {
    const md = "# Real\n\n```\n# fake\n## fake\n```\n\n    # indented\n\n- # in list\n\n> # quote\n\n~~~md\n# tilde\n~~~\n\n## Also real\n";
    expect(outline(md).map((h) => h.path)).toEqual([["Real"], ["Real", "Also real"]]);
  });

  it("ends a section at the next heading of the same or a higher level and at the end of the page", () => {
    const md = "# A\n\na\n\n## B\n\nb\n\n### C\n\nc\n\n## D\n\nd\n\n# E\n\ne";
    const h = headingsOf(md);
    const text = (title: string) => sectionText(md, h.find((x) => x.text === title) as never);
    expect(text("A")).toBe("# A\n\na\n\n## B\n\nb\n\n### C\n\nc\n\n## D\n\nd\n\n");
    expect(text("B")).toBe("## B\n\nb\n\n### C\n\nc\n\n");
    expect(text("C")).toBe("### C\n\nc\n\n");
    expect(text("D")).toBe("## D\n\nd\n\n");
    expect(text("E")).toBe("# E\n\ne"); // end of page, no trailing newline
  });

  it("handles CRLF documents", () => {
    const md = "# A\r\n\r\ntext\r\n\r\n## B\r\n\r\nbody\r\n";
    expect(outline(md)).toEqual([
      { path: ["A"], level: 1, index: 0 },
      { path: ["A", "B"], level: 2, index: 0 },
    ]);
  });

  it("reads `\\s` after the hashes like the lexer: NBSP, U+3000, U+FEFF, VT and FF", () => {
    for (const space of ["\u00a0", "\u3000", "\ufeff", "\u000b", "\u000c", "\u2003"]) {
      const md = `# A\n\n#${space}B\n\nx\n\n##${space}C ##\n`;
      expect(outline(md)).toEqual([
        { path: ["A"], level: 1, index: 0 },
        { path: ["B"], level: 1, index: 0 },
        { path: ["B", "C"], level: 2, index: 0 },
      ]);
    }
  });

  it("splits lines at a lone CR like the lexer (setext in a CR-only document)", () => {
    const md = "# T\rbody\r\rFoo\r===\rmore\r";
    expect(outline(md)).toEqual([
      { path: ["T"], level: 1, index: 0 },
      { path: ["Foo"], level: 1, index: 0 },
    ]);
    const [t, foo] = headingsOf(md);
    expect(sectionText(md, t)).toBe("# T\rbody\r\r");
    expect(sectionText(md, foo)).toBe("Foo\r===\rmore\r");
  });

  it("never skips a heading block: an unreadable one is listed best effort and flagged", () => {
    const md = "x\n";
    const spans = [{ type: "heading", start: 0, end: 2 }];
    const [h] = buildHeadings(md, spans);
    expect(h).toMatchObject({ degraded: true, level: 1 });
  });

  it("has no headings for a page without them and for an empty page", () => {
    expect(outline("just text\n")).toEqual([]);
    expect(outline("")).toEqual([]);
  });

  it("caps the number of headings", () => {
    const md = Array.from({ length: SECTION_MAX_HEADINGS + 1 }, () => "#\n").join("");
    expect(() => headingsOf(md)).toThrow(RangeError);
  });
});

describe("locateSection", () => {
  const md = "# A\n\n## S\n\none\n\n## S\n\ntwo\n";
  const h = headingsOf(md);
  it("finds a unique path without an index", () => {
    expect(locateSection(h, ["A"], undefined)).toMatchObject({ kind: "found", position: 0 });
  });
  it("needs the index for a duplicated path", () => {
    expect(locateSection(h, ["A", "S"], undefined)).toEqual({ kind: "ambiguous" });
    expect(locateSection(h, ["A", "S"], 1)).toMatchObject({ kind: "found", position: 2 });
    expect(locateSection(h, ["A", "S"], 2)).toEqual({ kind: "not_found" });
  });
  it("is not found for a missing or partial path", () => {
    expect(locateSection(h, ["S"], undefined)).toEqual({ kind: "not_found" });
    expect(locateSection(h, ["A", "Nope"], 0)).toEqual({ kind: "not_found" });
  });
});

describe("spliceSection (AC-21)", () => {
  const md = "intro\n\n# A\n\nold a\n\n## B\n\nold b\n\n# C\n\nold c\n";
  const find = (m: string, title: string) => headingsOf(m).find((x) => x.text === title) as never;
  const target = (m: string, title: string) => find(m, title) as ReturnType<typeof headingsOf>[number];

  it("replace changes the body only and keeps every other byte identical", () => {
    const h = target(md, "B");
    const out = spliceSection(md, h, "replace", "new b\n");
    expect(out).toBe("intro\n\n# A\n\nold a\n\n## B\n\nnew b\n\n# C\n\nold c\n");
    expect(out.slice(0, h.lineEnd)).toBe(md.slice(0, h.lineEnd));
    expect(out.endsWith(md.slice(h.end))).toBe(true);
  });

  it("replace of a parent section replaces its sub sections too", () => {
    const out = spliceSection(md, target(md, "A"), "replace", "only\n");
    expect(out).toBe("intro\n\n# A\n\nonly\n\n# C\n\nold c\n");
  });

  it("replace with an empty text clears the body", () => {
    expect(spliceSection(md, target(md, "B"), "replace", "")).toBe("intro\n\n# A\n\nold a\n\n## B\n# C\n\nold c\n");
  });

  it("append adds after the existing body with a blank line", () => {
    const out = spliceSection("# A\n\nold\n", target("# A\n\nold\n", "A"), "append", "added");
    expect(out).toBe("# A\n\nold\n\nadded\n");
  });

  it("append inside a section that has sub sections goes to the end of the whole section", () => {
    const out = spliceSection(md, target(md, "A"), "append", "tail");
    expect(out).toBe("intro\n\n# A\n\nold a\n\n## B\n\nold b\n\ntail\n\n# C\n\nold c\n");
  });

  it("prepend adds right under the heading with a blank line before the old body", () => {
    const m = "# A\nold\n";
    expect(spliceSection(m, target(m, "A"), "prepend", "first")).toBe("# A\nfirst\n\nold\n");
    const withBlank = "# A\n\nold\n";
    expect(spliceSection(withBlank, target(withBlank, "A"), "prepend", "first")).toBe("# A\n\nfirst\n\nold\n");
  });

  it("works on a section at the end of the page without a trailing newline", () => {
    const m = "# A\n\nlast";
    expect(spliceSection(m, target(m, "A"), "append", "more")).toBe("# A\n\nlast\n\nmore\n");
    expect(spliceSection(m, target(m, "A"), "replace", "x")).toBe("# A\n\nx\n");
    const bare = "# A";
    expect(spliceSection(bare, target(bare, "A"), "append", "x")).toBe("# A\nx\n");
  });

  it("keeps CRLF style for the line breaks it adds", () => {
    const m = "# A\r\n\r\nold\r\n\r\n# B\r\n";
    const out = spliceSection(m, target(m, "A"), "replace", "new");
    expect(out).toBe("# A\r\n\r\n" + "new\r\n\r\n" + "# B\r\n");
  });

  it("keeps a setext heading line untouched and separates a following setext heading", () => {
    const m = "Title\n=====\n\nbody\n\nNext\n====\n";
    const out = spliceSection(m, target(m, "Title"), "replace", "x");
    expect(out).toBe("Title\n=====\n\nx\n\nNext\n====\n");
    expect(headingsOf(out).map((x) => x.text)).toEqual(["Title", "Next"]);
  });

  it("an empty or whitespace-only append or prepend changes nothing", () => {
    for (const text of ["", " ", "\n", " \t\n\n"]) {
      expect(spliceSection(md, target(md, "B"), "append", text)).toBe(md);
      expect(spliceSection(md, target(md, "B"), "prepend", text)).toBe(md);
    }
  });

  it("a whitespace-only replace clears the body exactly like an empty one", () => {
    for (const text of [" ", "\n", " \t\n\n"]) {
      expect(spliceSection(md, target(md, "B"), "replace", text)).toBe(spliceSection(md, target(md, "B"), "replace", ""));
    }
  });

  it("keeps the line break style of a CR-only heading", () => {
    const m = "# A\r\rold\r# B\r";
    expect(spliceSection(m, target(m, "A"), "replace", "new")).toBe("# A\r\rnew\r\r# B\r");
  });
});

describe("verifySplice (block structure, AC-21)", () => {
  const run = (md: string, title: string, text: string, mode: "replace" | "append" | "prepend") => {
    const h = headingsOf(md).find((x) => x.text === title) as ReturnType<typeof headingsOf>[number];
    const out = spliceSection(md, h, mode, text);
    return verify(md, h, mode, out);
  };
  const md = "# A\n\n## B\n\nb\n\n## C\n\nc\n";
  it("accepts plain text and deeper headings in every mode", () => {
    for (const mode of ["replace", "append", "prepend"] as const) {
      expect(run(md, "B", "plain\n", mode)).toBe("ok");
      expect(run(md, "B", "### deeper\n\ntext\n", mode)).toBe("ok");
    }
  });
  it("flags a heading of the same or a higher level", () => {
    expect(run(md, "B", "## same\n", "replace")).toBe("heading_level");
    expect(run(md, "B", "# higher\n", "append")).toBe("heading_level");
    expect(run(md, "B", "Setext\n===\n", "prepend")).toBe("heading_level");
  });
  it("flags a heading hidden behind NBSP or U+3000 after the hashes (AC-21 bypass)", () => {
    const m = "# T\n\nbody\n";
    expect(run(m, "T", "#\u00a0Same level\n", "append")).toBe("heading_level");
    expect(run(m, "T", "#\u3000Same level\n", "prepend")).toBe("heading_level");
    expect(run(m, "T", "#\u00a0Same level\n", "replace")).toBe("heading_level");
  });
  it("accepts legitimate blocks next to every kind of old block (no false positives)", () => {
    const cases: Array<[string, string, "append" | "prepend", string]> = [
      ["fenced code after a paragraph", "# A\n\ntext\n", "append", "```js\nconst x = 1;\n```"],
      ["fenced code before a closed fence", "# A\n\n```\nold\n```\n", "prepend", "```\nnew\n```"],
      ["paragraph after a list", "# A\n\n- a\n- b\n", "append", "after the list"],
      ["paragraph before a quote", "# A\n\n> quoted\n", "prepend", "before the quote"],
      ["paragraph after a table", "# A\n\n| a | b |\n|---|---|\n| 1 | 2 |\n", "append", "after the table"],
      ["list after a list (absorbed)", "# A\n\n- a\n- b\n", "append", "- c"],
      ["list before a list (absorbed)", "# A\n\n- b\n- c\n", "prepend", "- a"],
      ["quote after a quote (absorbed)", "# A\n\n> one\n", "append", "> two"],
      ["table after a table", "# A\n\n| a | b |\n|---|---|\n| 1 | 2 |\n", "append", "| c | d |\n|---|---|\n| 3 | 4 |"],
      ["rule after a paragraph", "# A\n\ntext\n", "append", "---"],
      ["rule before a list", "# A\n\n- a\n", "prepend", "---"],
    ];
    for (const [name, md, mode, text] of cases) {
      const h = headingsOf(md)[0];
      expect({ name, verdict: verify(md, h, mode, spliceSection(md, h, mode, text)) }).toEqual({ name, verdict: "ok" });
    }
  });

  it("explains the structure verdict: open fence, indented code, other", () => {
    const reasonOf = (md: string, mode: "append" | "prepend", text: string) => {
      const h = headingsOf(md)[0];
      const out = spliceSection(md, h, mode, text);
      const explain: { reason?: StructureReason } = {};
      const verdict = verifySplice(
        { mode, heading: h, before: md, beforeSpans: spansOf(md), after: out, afterSpans: spansOf(out) },
        explain,
      );
      return { verdict, reason: explain.reason };
    };
    expect(reasonOf("# A\n\n```\nopen\n", "append", "more")).toEqual({ verdict: "structure", reason: "open_fence" });
    expect(reasonOf("# A\n\ntext\n", "prepend", "```\ncode")).toEqual({ verdict: "structure", reason: "open_fence" });
    expect(reasonOf("# A\n\n    indented\n", "append", "    more")).toMatchObject({ verdict: "structure", reason: "indented_code" });
  });

  it("flags text that swallows or reshapes the following blocks", () => {
    expect(run(md, "B", "```\nunterminated\n", "replace")).toBe("structure");
    expect(run(md, "B", "```\nunterminated\n", "append")).toBe("structure");
  });
  it("flags an append that closes a fence the page already left open (tail reshaped)", () => {
    const m = "# T\n\nbody\n\n# A\n```\n# A\n";
    expect(run(m, "T", "```", "append")).toBe("structure");
  });
  it("flags a prepend that opens a fence over the old body, at the end of the page", () => {
    const m = "# A\n\n## C\n\nx\n";
    expect(run(m, "C", "```\ncode", "prepend")).toBe("structure");
  });
  it("flags an append into a body that ends inside an open fence", () => {
    const m = "# A\n\n```\nopen fence\n";
    expect(run(m, "A", "more text", "append")).toBe("structure");
  });
});

describe("oracle: the lexer's own heading set (marked.lexer) agrees with the outline", () => {
  const plainOf = (tokens: Token[] | undefined): string => {
    let out = "";
    for (const t of tokens ?? []) {
      const inline = t as Tokens.Generic;
      if (t.type === "codespan" || t.type === "escape") out += inline.text;
      else if (t.type === "br") out += " ";
      else if (inline.tokens && inline.tokens.length > 0) out += plainOf(inline.tokens);
      else out += inline.text ?? inline.raw ?? "";
    }
    return out;
  };
  const decode = (t: string) =>
    t
      .replace(/&amp;/g, "\u0001")
      .replace(/&copy;/g, "\u00a9")
      .replace(/&#35;/g, "#")
      .replace(/&#x41;/g, "A")
      .replace(/&nbsp;/g, "\u00a0")
      .replace(/\u0001/g, "&");
  const collapse = (t: string) => t.replace(/\s+/g, " ").trim();

  const oracle = (md: string) => {
    const lex = new Lexer().lex(md);
    return lex
      .filter((t): t is Tokens.Heading => t.type === "heading")
      .map((t) => ({ level: t.depth, text: collapse(decode(plainOf(t.tokens))) }));
  };

  const corpus: string[] = [
    "# T\n\nbody\n",
    "# A\n\n#\u00a0B\n\nx\n",
    "# A\n\n#\u3000B\n\nx\n",
    "#\ufeffC\n\n##\u000bD\n\n###\u000cE\n",
    "   ### Three spaces\n\n    # four spaces is code\n\n  # two\n",
    "## Closed ##\n\n## Foo#\n\n## Many ####\n\n# #\n\n#\n",
    "# AT&amp;T &copy; &#35; &#x41;\n",
    "# A\r\n\r\ntext\r\n\r\n## B\r\n",
    "# A\r\rtext\r\r## B\r",
    "Foo\n---\n\nBar\n===\n\nBaz\nqux\n===\n\nFoo\n\n---\n\nafter\n",
    "Setext *em*\n-----\n\n  Indented\n  ===\n",
    "````\n# no\n```\n# still no\n````\n\n# yes\n\n~~~\n# no\n~~~\n\n## yes too\n",
    "# *a* **b** _c_ snake_case 2 * 3\n\n## *unmatched\n\n### a * b\n",
    "# [x](u) ![img](kb-attachment:1) <https://e.com>\n",
    "# [text][r] and [t][]\n\n[r]: https://example.com\n[t]: https://example.com/t\n",
    "# `a*b` ``x`y``\n",
    "- # in list\n\n> # in quote\n\n# real\n",
    "# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six\n####### Seven\n",
  ];

  it("documented divergences: shortcut references and undefined full references, paths never depend on definitions", () => {
    const md = "# [r] and [nope][zzz]\n\n[r]: https://example.com\n";
    // the lexer turns the defined shortcut into a link and leaves the undefined full reference literal;
    // outline paths are definition-independent: the shortcut stays literal, the full reference keeps its text
    expect(oracle(md)).toEqual([{ level: 1, text: "r and [nope][zzz]" }]);
    expect(headingsOf(md).map((h) => h.text)).toEqual(["[r] and nope"]);
  });

  it.each(corpus.map((d, i) => [i, d] as const))("document %i: same headings, levels, texts and section boundaries", (_i, md) => {
    const expected = oracle(md);
    const mine = headingsOf(md);
    expect(mine.map((h) => ({ level: h.level, text: h.text }))).toEqual(expected);
    // boundaries: each section ends at the next heading of the same or a higher level
    mine.forEach((h, i) => {
      let j = i + 1;
      while (j < mine.length && mine[j].level > h.level) j += 1;
      expect(h.end).toBe(j < mine.length ? mine[j].start : md.length);
      expect(h.degraded).toBe(false);
    });
  });
});

describe("property: replace then read returns the body, everything else is unchanged", () => {
  // small deterministic PRNG (mulberry32)
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pieces = ["paragraph text", "- item one\n- item two", "```\n# not a heading\n```", "> quote", "1. a\n2. b", "| a | b |\n|---|---|\n| 1 | 2 |"];
  const gaps = [" ", " ", "\u00a0", "\u3000"];

  const makeDoc = (r: () => number): string => {
    const parts: string[] = [];
    const n = 3 + Math.floor(r() * 8);
    for (let i = 0; i < n; i += 1) {
      const kind = r();
      if (kind < 0.45) {
        const level = 1 + Math.floor(r() * 4);
        const title = ["Alpha", "Beta", "Gamma", "Beta", "*Em* Beta", "Caf\u00e9 &amp; Co"][Math.floor(r() * 6)];
        const gap = gaps[Math.floor(r() * gaps.length)];
        parts.push(r() < 0.2 && level <= 2 ? `${title}\n${level === 1 ? "===" : "---"}` : `${"#".repeat(level)}${gap}${title}`);
      } else {
        parts.push(pieces[Math.floor(r() * pieces.length)]);
      }
    }
    return parts.join("\n\n") + (r() < 0.7 ? "\n" : "");
  };

  const endsBlank = (s: string) => {
    const t = s.replace(/(\r\n|\n|\r)$/, "");
    return t !== s && (t.length === 0 || /[\r\n]$/.test(t));
  };

  it.each([["\n"], ["\r\n"], ["\r"]])("holds for random documents with %j line ends, all modes", (eol) => {
    const r = rng(eol.length * 7 + 42);
    let checked = 0;
    for (let n = 0; n < 120; n += 1) {
      const md = makeDoc(r).replace(/\n/g, eol);
      const before = headingsOf(md);
      if (before.length === 0) continue;
      const position = Math.floor(r() * before.length);
      const h = before[position];
      if (h.level === 6 || h.degraded) continue;
      const body = ["new body", "two\n\nparagraphs", "- a\n- b\n", `${"#".repeat(h.level + 1)} deep\n\ntext`][Math.floor(r() * 4)];
      const mode = (["replace", "append", "prepend"] as const)[Math.floor(r() * 3)];
      const out = spliceSection(md, h, mode, body);

      // untouched: the text up to the heading line and the text after the section
      expect(out.startsWith(md.slice(0, h.lineEnd))).toBe(true);
      expect(out.endsWith(md.slice(h.end))).toBe(true);

      const afterSpans = spansOf(out);
      const verdict = verify(md, h, mode, out);
      if (verdict !== "ok") throw new Error(JSON.stringify({ md, out, mode, body, h, verdict }));
      const after = buildHeadings(out, afterSpans);
      const found = locateSection(after, h.path, h.index);
      expect(found.kind).toBe("found");
      if (found.kind !== "found") continue;
      const readBack = sectionText(out, found.heading);
      const rawHead = md.slice(h.start, h.lineEnd);
      const headLine = /[\r\n]$/.test(rawHead) ? rawHead : rawHead + eol;
      const oldBody = md.slice(h.lineEnd, h.end);
      const tail = md.slice(h.end);
      const withEol = (t: string) => (/[\r\n]$/.test(t) ? t : t + eol);
      const sep = (t: string) => (tail.length > 0 && !endsBlank(t) ? eol : "");
      const oldBlank = /^[ \t]*[\r\n]/.test(oldBody);
      if (mode === "replace") {
        const lead = oldBlank && !/^[ \t]*[\r\n]/.test(body) ? eol : "";
        expect(readBack).toBe(headLine + lead + withEol(body) + sep(withEol(body)));
      } else if (mode === "prepend") {
        expect(readBack.startsWith(headLine + (oldBlank ? eol : "") + withEol(body))).toBe(true);
        expect(readBack.endsWith(oldBody)).toBe(true);
      } else {
        let kept = oldBody;
        if (kept.trim().length > 0) {
          if (!/[\r\n]$/.test(kept)) kept += eol;
          if (!endsBlank(kept)) kept += eol;
        }
        expect(readBack).toBe(headLine + kept + withEol(body) + sep(withEol(body)));
      }
      // every section outside the target keeps its exact hash; indexes may shift, so match by order
      before.forEach((o, i) => {
        if (!(o.end <= h.start || o.start >= h.end)) return;
        const mapped = i <= position ? after[i] : after[after.length - (before.length - i)];
        expect(mapped.path).toEqual(o.path);
        expect(contentSha256(sectionText(out, mapped))).toBe(contentSha256(sectionText(md, o)));
      });
      checked += 1;
    }
    expect(checked).toBeGreaterThan(40);
  });
});
