import { createHash } from "crypto";
import { chunkContentHash, chunkPage, type ChunkDraft } from "../../../../modules/kb/search/chunker.js";
import { measureScaling, recordScaling } from "../../../test-metrics.js";

const BASE = { spaceName: "Docs", ancestorTitles: ["Guides", "Setup"], pageTitle: "Install" };
const run = (contentMarkdown: string, over: Partial<typeof BASE> = {}): ChunkDraft[] =>
  chunkPage({ ...BASE, ...over, contentMarkdown });
const tokens = (s: string): number => Math.ceil(s.length / 4);
const restore = (chunks: ChunkDraft[]): string => chunks.map((c) => c.text).join("");
const para = (chars: number, ch = "a"): string => `${ch.repeat(chars)}\n\n`;

describe("chunkPage (AC-01, D-31)", () => {
  it("makes a title-only page one chunk, for empty and whitespace-only content", () => {
    for (const content of ["", "  \n\n"]) {
      const chunks = run(content);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatchObject({
        ordinal: 0,
        headingPath: [],
        breadcrumb: "Docs > Guides > Setup > Install",
        text: "Install",
      });
    }
  });

  it("builds the breadcrumb as space > ancestors > page title > heading path", () => {
    const chunks = run("# One\nalpha\n\n## Two\nbeta\n\n### Three\ngamma\n");
    expect(chunks.map((c) => c.headingPath)).toEqual([["One"], ["One", "Two"], ["One", "Two", "Three"]]);
    expect(chunks[2].breadcrumb).toBe("Docs > Guides > Setup > Install > One > Two > Three");
    expect(chunks.map((c) => c.ordinal)).toEqual([0, 1, 2]);
  });

  it("uses a sibling heading path, not the previous sibling's", () => {
    const chunks = run("# A\n## B\nx\n## C\ny\n# D\nz\n");
    expect(chunks.map((c) => c.headingPath)).toEqual([["A", "B"], ["A", "C"], ["D"]]);
  });

  it("gives text before the first heading its own chunk", () => {
    const chunks = run("intro text\n\n# H\nbody\n");
    expect(chunks).toHaveLength(2);
    expect(chunks[0].headingPath).toEqual([]);
    expect(chunks[0].breadcrumb).toBe("Docs > Guides > Setup > Install");
    expect(chunks[0].text).toContain("intro text");
    expect(chunks[0].text).not.toContain("# H");
    expect(chunks[1].text).toContain("# H");
  });

  it("skips empty sections", () => {
    const chunks = run("# A\n\n# B\nbody\n\n## C\n\n");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headingPath).toEqual(["B"]);
  });

  it("keeps H4 and deeper inside their section", () => {
    const chunks = run("# A\ntext\n\n#### Deep\nmore\n\n##### Deeper\nlast\n");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headingPath).toEqual(["A"]);
    expect(chunks[0].text).toContain("#### Deep");
    expect(chunks[0].text).toContain("##### Deeper");
  });

  it("ignores headings inside code fences and honours setext headings", () => {
    const md = "# A\n\n```md\n# not a heading\n## nor this\n```\n\nSetext\n======\n\nbody\n";
    const chunks = run(md);
    expect(chunks.map((c) => c.headingPath)).toEqual([["A"], ["Setext"]]);
    expect(chunks[0].text).toContain("# not a heading");
    expect(restore(chunks)).toBe(md);
  });

  it("packs blocks into the window without exceeding 500 tokens and fills past 200", () => {
    const md = "# S\n\n" + Array.from({ length: 40 }, () => para(400)).join("");
    const chunks = run(md);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((c) => expect(tokens(c.text)).toBeLessThanOrEqual(500));
    chunks.slice(0, -1).forEach((c) => expect(tokens(c.text)).toBeGreaterThanOrEqual(200));
    expect(restore(chunks)).toBe(md);
  });

  it("keeps an oversized code fence and a Mermaid block atomic", () => {
    const code = "```ts\n" + "const x = 1;\n".repeat(400) + "```\n\n";
    const mermaid = "```mermaid\n" + "A-->B;\n".repeat(500) + "```\n\n";
    const md = `# S\n\nbefore\n\n${code}between\n\n${mermaid}after\n`;
    const chunks = run(md);
    expect(chunks.filter((c) => c.text.includes(code.trimEnd()))).toHaveLength(1);
    expect(chunks.filter((c) => c.text.includes(mermaid.trimEnd()))).toHaveLength(1);
    expect(restore(chunks)).toBe(md);
  });

  it("splits a table above the cap by rows repeating the header", () => {
    const header = "| id | name |\n| --- | --- |\n";
    const rows = Array.from({ length: 400 }, (_, i) => `| ${i} | ${"n".repeat(20)} |\n`);
    const md = `# T\n\n${header}${rows.join("")}`;
    const chunks = run(md);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((c) => expect(tokens(c.text)).toBeLessThanOrEqual(500));
    const tableChunks = chunks.filter((c) => c.text.includes("| --- | --- |"));
    expect(tableChunks).toHaveLength(chunks.length);
    tableChunks.slice(1).forEach((c) => expect(c.text.startsWith(header)).toBe(true));
    // every row appears exactly once, in order
    const allRows = chunks.flatMap((c) => c.text.split("\n").filter((l) => /^\| \d+ \|/.test(l)));
    expect(allRows).toEqual(rows.map((r) => r.trimEnd()));
    // restoration modulo the repeated header on continuation chunks
    const restored = chunks.map((c, i) => (i === 0 ? c.text : c.text.slice(header.length))).join("");
    expect(restored).toBe(md);
  });

  it("keeps a table within the cap atomic", () => {
    const table = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n";
    const md = `# T\n\n${para(1500)}${table}`;
    const chunks = run(md);
    expect(chunks.filter((c) => c.text.includes(table))).toHaveLength(1);
    expect(restore(chunks)).toBe(md);
  });

  it("merges a tail under 80 tokens upward but not one of 80 or more", () => {
    const merged = run(`# S\n\n${para(1900)}${para(300, "b")}`);
    expect(merged).toHaveLength(1);
    const apart = run(`# S\n\n${para(1900)}${para(340, "b")}`);
    expect(apart).toHaveLength(2);
  });

  it("splits an oversized paragraph or list on line boundaries", () => {
    const list = Array.from({ length: 300 }, (_, i) => `- item number ${i} ${"w".repeat(30)}\n`).join("");
    const md = `# L\n\n${list}`;
    const chunks = run(md);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((c) => expect(tokens(c.text)).toBeLessThanOrEqual(500));
    expect(restore(chunks)).toBe(md);
  });

  it("stores sha256(breadcrumb + NUL + text) as content_hash (spec v4)", () => {
    const chunks = run("# A\nbody\n");
    const expected = createHash("sha256")
      .update(chunks[0].breadcrumb + "\u0000" + chunks[0].text)
      .digest("hex");
    expect(chunks[0].contentHash).toBe(expected);
    const other = run("# A\nbody\n", { pageTitle: "Other" });
    expect(other[0].contentHash).not.toBe(chunks[0].contentHash);
  });

  it("is deterministic with dense 0-based ordinals, no empty chunk, and restores content (CRLF too)", () => {
    const md =
      "front\r\n\r\n# A\r\ntext\r\n\r\n## B\r\n\r\n| x | y |\r\n| - | - |\r\n| 1 | 2 |\r\n\r\n# C\r\n\r\n```\r\n# hi\r\n```\r\n";
    const first = run(md);
    const second = run(md);
    expect(second).toEqual(first);
    expect(first.map((c) => c.ordinal)).toEqual(first.map((_, i) => i));
    expect(first.map((c) => c.headingPath)).toEqual([[], ["A"], ["A", "B"], ["C"]]);
    first.forEach((c) => expect(c.text.trim()).not.toBe(""));
    expect(restore(first)).toBe(md);
  });

  it("restores content when nothing but empty sections exist", () => {
    const md = "# A\n\n## B\n";
    const chunks = run(md);
    expect(chunks).toHaveLength(1);
    expect(restore(chunks)).toBe(md);
  });

  describe("correction round 1", () => {
    it("caps titles and the whole breadcrumb on every chunk", () => {
      const md = `# ${"h".repeat(100_000)}\nbody\n\n## ${"k".repeat(100_000)}\nmore\n\n### ${"z".repeat(5000)}\nlast\n`;
      const chunks = run(md, {
        spaceName: "s".repeat(100_000),
        ancestorTitles: Array.from({ length: 50 }, (_, i) => `ancestor-${i}-${"x".repeat(150)}`),
        pageTitle: "p".repeat(100_000),
      });
      expect(chunks.length).toBeGreaterThanOrEqual(3);
      chunks.forEach((c) => {
        expect(c.breadcrumb.length).toBeLessThanOrEqual(1000);
        c.headingPath.forEach((h) => expect(h.length).toBeLessThanOrEqual(200));
      });
      expect(restore(chunks)).toBe(md);
    });

    it("drops middle ancestors first and keeps space and page title", () => {
      const ancestors = Array.from({ length: 30 }, (_, i) => `ancestor-${i}-${"x".repeat(40)}`);
      const [c] = run("body\n", { ancestorTitles: ancestors });
      expect(c.breadcrumb.length).toBeLessThanOrEqual(1000);
      expect(c.breadcrumb.startsWith("Docs > ancestor-0-")).toBe(true);
      expect(c.breadcrumb.endsWith("ancestor-29-" + "x".repeat(40) + " > Install")).toBe(true);
      expect(c.breadcrumb).toContain(" > … > ");
      expect(c.breadcrumb).not.toContain("ancestor-15-");
    });

    it("does not repeat an oversized table header", () => {
      const header = `| ${"h".repeat(1500)} | b |\n| - | - |\n`;
      const rows = Array.from({ length: 400 }, (_, i) => `| ${i} | ${"n".repeat(20)} |\n`);
      const md = `# T\n\n${header}${rows.join("")}`;
      const chunks = run(md);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.filter((c) => c.text.includes("h".repeat(1500)))).toHaveLength(1);
      chunks.forEach((c) => expect(tokens(c.text)).toBeLessThanOrEqual(579));
      expect(restore(chunks)).toBe(md);
    });

    it("never orphans a closing fence inside a list item or blockquote", () => {
      const fenceLines = (t: string): number => t.split("\n").filter((l) => /^[\s>]*(```|~~~)/.test(l)).length;
      for (let pad = 0; pad < 70; pad += 1) {
        const items = Array.from({ length: 40 + pad }, (_, i) => `- item ${i} ${"w".repeat(40)}\n`).join("");
        const fenced = `- fenced\n  \`\`\`\n${"  code line here\n".repeat(30)}  \`\`\`\n`;
        const listMd = `# L\n\n${items}${fenced}${items}`;
        const quote = Array.from({ length: 60 + pad }, (_, i) => `> quote ${i} ${"q".repeat(40)}\n>\n`).join("");
        const quoteMd = `# Q\n\n${quote}> \`\`\`\n${"> code\n".repeat(30)}> \`\`\`\n${quote}`;
        for (const md of [listMd, quoteMd]) {
          const chunks = run(md);
          chunks.forEach((c) => expect(fenceLines(c.text) % 2).toBe(0));
          expect(restore(chunks)).toBe(md);
        }
      }
    });

    it("honours fence length: a shorter run inside a longer fence does not close it", () => {
      const inner = "````\n```\n" + "line\n".repeat(600) + "````\n";
      const md = `# F\n\n- item\n\n  ${"x".repeat(10)}\n\n${inner}`;
      const chunks = run(md);
      expect(chunks.filter((c) => c.text.includes(inner))).toHaveLength(1);
    });

    it("does not merge a short tail onto a table part and bounds merged size", () => {
      const header = "| id | name |\n| --- | --- |\n";
      const rows = Array.from({ length: 200 }, (_, i) => `| ${i} | ${"n".repeat(20)} |\n`).join("");
      const md = `# T\n\n${header}${rows}\nshort tail\n`;
      const chunks = run(md);
      const last = chunks[chunks.length - 1];
      expect(last.text.trim()).toBe("short tail");
      for (let n = 100; n < 170; n += 1) {
        const t = `# T\n\n${header}${Array.from({ length: n }, (_, i) => `| ${i} | ${"n".repeat(20)} |\n`).join("")}`;
        run(t).forEach((c) => expect(c.text.split("| id | name |").length - 1).toBeLessThanOrEqual(1));
      }
      const prose = run(`# S\n\n${para(1900)}${para(314, "b")}`);
      expect(prose).toHaveLength(1);
      expect(tokens(prose[0].text)).toBeLessThanOrEqual(500 + 79);
    });

    it("merges at exactly 79 tokens and not at 80", () => {
      // para(n) is n + 2 characters; 316 characters = 79 tokens, 317 = 80 tokens
      expect(run(`# S\n\n${para(1900)}${para(314, "b")}`)).toHaveLength(1);
      expect(run(`# S\n\n${para(1900)}${para(315, "b")}`)).toHaveLength(2);
    });

    it("keeps the same hash for duplicated sections and leaves matching to ordinal (documented)", () => {
      const chunks = run("# A\nsame\n# A\nsame\n");
      expect(chunks).toHaveLength(2);
      expect(chunks[0].contentHash).toBe(chunks[1].contentHash);
      expect(chunks.map((c) => c.ordinal)).toEqual([0, 1]);
    });

    it("handles setext H2, a table after a paragraph, and no tail merge across sections", () => {
      const setext = run("# A\n\nbody\n\nSub\n---\n\nmore\n");
      expect(setext.map((c) => c.headingPath)).toEqual([["A"], ["A", "Sub"]]);
      const mixed = run("# S\n\nintro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n");
      expect(mixed).toHaveLength(1);
      const across = run(`# A\n\n${para(1900)}# B\n\ntiny\n`);
      expect(across.map((c) => c.headingPath)).toEqual([["A"], ["B"]]);
    });

    it("keeps a single oversized table row whole and loses no row", () => {
      const header = "| id | name |\n| --- | --- |\n";
      const big = `| big | ${"b".repeat(4000)} |\n`;
      const rows = ["| 1 | a |\n", big, "| 3 | c |\n"];
      const md = `# T\n\n${header}${rows.join("")}`;
      const chunks = run(md);
      expect(chunks.filter((c) => c.text.includes(big))).toHaveLength(1);
      const body = chunks.map((c, i) => (c.text.startsWith(header) && i > 0 ? c.text.slice(header.length) : c.text)).join("");
      expect(body).toBe(md);
    });
  });

  it("separates breadcrumb and text with one NUL so boundary-shifted pairs do not collide", () => {
    expect(chunkContentHash("S > P > A", "x")).not.toBe(chunkContentHash("S > P", " > Ax"));
    expect(chunkContentHash("S > P", "body")).toBe(
      createHash("sha256").update("S > P\u0000body").digest("hex"),
    );
  });

  describe("correction round 3", () => {
    const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const noLone = (c: ChunkDraft): void => {
      expect(LONE.test(c.breadcrumb)).toBe(false);
      c.headingPath.forEach((h) => expect(LONE.test(h)).toBe(false));
    };

    it("never cuts a surrogate pair when clipping titles", () => {
      const title = "a".repeat(198) + "😀" + "b".repeat(10);
      const md = `# ${title}\nbody\n`;
      const chunks = run(md, { pageTitle: title, spaceName: title, ancestorTitles: [title] });
      chunks.forEach(noLone);
      expect(chunks[0].headingPath[0].length).toBeLessThanOrEqual(200);
      expect(restore(chunks)).toBe(md);
    });

    it("never cuts a surrogate pair at the breadcrumb cap", () => {
      const h3 = "c".repeat(186) + "😀" + "c".repeat(12);
      const md = `# ${"h".repeat(200)}\n## ${"i".repeat(200)}\n### ${h3}\nbody\n`;
      const chunks = run(md, { spaceName: "s".repeat(200), pageTitle: "p".repeat(200), ancestorTitles: [] });
      expect(chunks).toHaveLength(1);
      expect(chunks[0].breadcrumb.length).toBeLessThanOrEqual(1000);
      noLone(chunks[0]);
    });

    it("never cuts a surrogate pair when splitting a long line", () => {
      const md = `# E\n\na${"😀".repeat(3000)}\n`;
      const chunks = run(md);
      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((c) => expect(LONE.test(c.text)).toBe(false));
      expect(restore(chunks)).toBe(md);
    });

    it("builds breadcrumbs in linear time for many ancestors and chunks (ratio)", () => {
      const ancestorsOf = (n: number) => Array.from({ length: n }, (_, i) => `ancestor-${i}-${"x".repeat(30)}`);
      const md = Array.from({ length: 2000 }, (_, i) => `# s${i}\nbody ${i}\n\n`).join("");
      const few = ancestorsOf(62);
      const many = ancestorsOf(500);
      const chunks = run(md, { ancestorTitles: many });
      expect(chunks).toHaveLength(2000);
      chunks.forEach((c) => expect(c.breadcrumb.length).toBeLessThanOrEqual(1000));
      // 8x the ancestors for the same 2,000 chunks: linear is at most 8x (the chunks dominate, so
      // about 1x), a breadcrumb quadratic in the ancestors would be about 52x
      const scaling = measureScaling(() => run(md, { ancestorTitles: few }), () => run(md, { ancestorTitles: many }), {
        samples: 5,
        maxRatio: 32,
      });
      recordScaling("kb.chunker.breadcrumbs.500-vs-62-ancestors", scaling, { chunks: chunks.length });
      expect(scaling.ratio).toBeLessThan(32);
    });

    it("reserves the heading line when splitting an oversized line (A1)", () => {
      const heading = `# ${"H".repeat(148)}\n`;
      const md = `${heading}${"w".repeat(3000)}\n`;
      const chunks = run(md);
      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((c) => expect(tokens(c.text)).toBeLessThanOrEqual(500));
      expect(restore(chunks)).toBe(md);
    });

    it("bounds chunks by 500 + heading + 79 on a near-window fixture (A1)", () => {
      const heading = "# H\n\n";
      const md = `${heading}${para(1998)}${para(314, "b")}`;
      const chunks = run(md);
      const bound = 500 + Math.ceil(heading.length / 4) + 79;
      chunks.forEach((c) => expect(tokens(c.text)).toBeLessThanOrEqual(bound));
      expect(restore(chunks)).toBe(md);
    });

    it("splits an oversized table after a paragraph with the intro in its own chunk (A2)", () => {
      const header = "| id | name |\n| --- | --- |\n";
      const rows = Array.from({ length: 300 }, (_, i) => `| ${i} | ${"n".repeat(20)} |\n`);
      for (const sep of ["\n\n", "\n"]) {
        const md = `# T\n\nintro line${sep}${header}${rows.join("")}`;
        const chunks = run(md);
        expect(chunks.length).toBeGreaterThan(2);
        const parts = chunks.filter((c) => c.text.includes("| --- | --- |"));
        parts.slice(1).forEach((c) => expect(c.text.startsWith(header)).toBe(true));
        if (sep === "\n\n") {
          expect(chunks[0].text).toContain("intro line");
          expect(chunks[0].text).not.toContain("| id |");
        }
        const firstPart = chunks.findIndex((c) => c.text.includes("| --- | --- |"));
        const restored = chunks.map((c, i) => (i > firstPart && c.text.startsWith(header) ? c.text.slice(header.length) : c.text));
        expect(restored.join("")).toBe(md);
      }
    });

    it("pins that a short chunk next to a table part is never merged (A3)", () => {
      const header = "| id | name |\n| --- | --- |\n";
      const rows = Array.from({ length: 300 }, (_, i) => `| ${i} | ${"n".repeat(20)} |\n`).join("");
      const md = `# T\n\nintro\n\n${header}${rows}\nouter tail\n`;
      const chunks = run(md);
      expect(chunks[0].text.trim()).toBe("# T\n\nintro".trim());
      expect(chunks[chunks.length - 1].text.trim()).toBe("outer tail");
    });
  });

  describe("heading path and index of the section routes (ALY-54 AC-07, D-04)", () => {
    const route = (chunks: ChunkDraft[]) => chunks.map((c) => ({ headingPath: c.headingPath, headingIndex: (c as { headingIndex?: unknown }).headingIndex }));

    it("gives every chunk the zero-based index of its heading among identical paths of the page", () => {
      const chunks = run("# A\nx\n\n## B\ny\n\n# A\nz\n\n## B\nw\n\n## B\nv\n");
      expect(route(chunks)).toEqual([
        { headingPath: ["A"], headingIndex: 0 },
        { headingPath: ["A", "B"], headingIndex: 0 },
        { headingPath: ["A"], headingIndex: 1 },
        { headingPath: ["A", "B"], headingIndex: 1 },
        { headingPath: ["A", "B"], headingIndex: 2 },
      ]);
    });

    it("counts headings, not chunks: empty sections and deeper headings count, the chunks of a split section share its index", () => {
      const long = Array.from({ length: 12 }, () => para(400, "l")).join("");
      const md = `#### Dup\n\npre\n\n# Dup\n\n# Dup\n\nbody one\n\n#### Note\n\ndeep text\n\n# Dup\n\n${long}`;
      const chunks = run(md);
      // `#### Dup` before any heading has the path ["Dup"] in the outline (index 0); the empty `# Dup` is 1
      expect(route(chunks.slice(0, 2))).toEqual([
        { headingPath: [], headingIndex: 0 },
        { headingPath: ["Dup"], headingIndex: 2 },
      ]);
      expect(chunks[0].text).toContain("#### Dup");
      expect(chunks[1].text).toContain("body one");
      expect(chunks[1].text).toContain("#### Note");
      const split = chunks.slice(2);
      expect(split.length).toBeGreaterThan(1);
      expect(route(split)).toEqual(split.map(() => ({ headingPath: ["Dup"], headingIndex: 3 })));
      expect(restore(chunks)).toBe(md.replace("# Dup\n\n# Dup\n\nbody", "# Dup\n\nbody"));
    });

    it("gives text before the first heading and a title-only page the empty path with index 0", () => {
      expect(route(run("intro\n\n# H\nbody\n"))[0]).toEqual({ headingPath: [], headingIndex: 0 });
      expect(route(run(""))).toEqual([{ headingPath: [], headingIndex: 0 }]);
      expect(route(run("# A\n\n## B\n"))).toEqual([{ headingPath: [], headingIndex: 0 }]);
    });

    it("takes the path from the outline (markup removed, entities decoded, setext lines joined, cut at 200, empty entries kept) and keeps the breadcrumb and hash as indexed", () => {
      const markup = run("# **Bold** `code` [link](http://x) &amp; more\nbody\n");
      expect(route(markup)).toEqual([{ headingPath: ["Bold code link & more"], headingIndex: 0 }]);
      expect(markup[0].breadcrumb).toBe("Docs > Guides > Setup > Install > **Bold** `code` [link](http://x) &amp; more");
      expect(markup[0].contentHash).toBe(chunkContentHash("Docs > Guides > Setup > Install > **Bold** `code` [link](http://x) &amp; more", markup[0].text));

      const long = run(`# ${"h".repeat(250)}\nbody\n`);
      expect(route(long)).toEqual([{ headingPath: ["h".repeat(200)], headingIndex: 0 }]);
      expect(long[0].breadcrumb).toBe(`Docs > Guides > Setup > Install > ${"h".repeat(199)}…`);

      const setext = run("Line one\nline two\n===\n\nbody\n");
      expect(route(setext)).toEqual([{ headingPath: ["Line one line two"], headingIndex: 0 }]);
      expect(setext[0].breadcrumb).toBe("Docs > Guides > Setup > Install > Line one\nline two");

      const empty = run("#\n\n## B\n\nbody\n\n#\n\n## B\n\nmore\n");
      expect(route(empty)).toEqual([
        { headingPath: ["", "B"], headingIndex: 0 },
        { headingPath: ["", "B"], headingIndex: 1 },
      ]);
      expect(empty[0].breadcrumb).toBe("Docs > Guides > Setup > Install > B");
    });

    it("still chunks a page with more headings than the section routes accept", () => {
      const md = "# e\n\n".repeat(5001) + "# last\n\nbody\n";
      expect(route(run(md))).toEqual([{ headingPath: ["last"], headingIndex: 0 }]);
    });
  });

  it("keeps a long page title unclipped in title-only chunk text but clips the breadcrumb", () => {
    const title = "t".repeat(300);
    const [chunk] = run("", { pageTitle: title });
    expect(chunk.text).toBe(title);
    expect(chunk.breadcrumb).toBe(`Docs > Guides > Setup > ${"t".repeat(199)}…`);
  });
});
