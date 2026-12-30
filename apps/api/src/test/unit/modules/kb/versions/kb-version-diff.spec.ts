import { HttpException } from "@nestjs/common";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseMarkdown } from "../../../../../modules/kb/content-guard/index.js";
import { blockDiff as blockDiffWith, diffBlocks, KB_DIFF_MAX_BLOCKS } from "../../../../../modules/kb/versions/kb-version-diff.js";

/** Test splitter: offsets of the sync parser, in the shape the isolated split answers. */
const split = async (md: string) => parseMarkdown(md).map((b) => ({ type: b.type, start: b.start, end: b.end }));
const blockDiff = (a: string, b: string) => blockDiffWith(a, b, split);

const types = (items: ReturnType<typeof diffBlocks>) => items.map((i) => i.type);

describe("block diff (AC-09)", () => {
  it("marks identical documents unchanged with indexes and no text", async () => {
    const md = "# A\n\nOne.\n\nTwo.\n";
    const items = await blockDiff(md, md);
    expect(items.length).toBeGreaterThan(0);
    expect(types(items).every((t) => t === "unchanged")).toBe(true);
    expect(items.map((i) => [i.from_index, i.to_index])).toEqual(items.map((_, n) => [n, n]));
    expect(items.every((i) => i.text === null && i.from_text === null)).toBe(true);
  });

  it("reports added, removed and changed blocks with their text", () => {
    const from = ["# T\n\n", "Keep.\n\n", "Old.\n\n", "Gone.\n"];
    const to = ["# T\n\n", "Keep.\n\n", "New.\n\n", "Fresh.\n"];
    const items = diffBlocks(from, to);
    expect(items[0]).toMatchObject({ type: "unchanged", from_index: 0, to_index: 0 });
    expect(items[1]).toMatchObject({ type: "unchanged", from_index: 1, to_index: 1 });
    expect(items[2]).toEqual({ type: "changed", from_index: 2, to_index: 2, text: "New.\n\n", from_text: "Old.\n\n" });
    expect(items[3]).toEqual({ type: "changed", from_index: 3, to_index: 3, text: "Fresh.\n", from_text: "Gone.\n" });
    const added = diffBlocks(["a\n\n"], ["a\n\n", "b\n"]);
    expect(added[1]).toEqual({ type: "added", from_index: null, to_index: 1, text: "b\n", from_text: null });
    const removed = diffBlocks(["a\n\n", "b\n"], ["a\n\n"]);
    expect(removed[1]).toEqual({ type: "removed", from_index: 1, to_index: null, text: "b\n", from_text: null });
  });

  it("is deterministic and keeps the order of both sides", () => {
    const from = ["a", "b", "c", "d", "e"];
    const to = ["x", "b", "d", "y", "e", "z"];
    const first = diffBlocks(from, to);
    expect(diffBlocks(from, to)).toEqual(first);
    const fromSeen = first.filter((i) => i.from_index !== null).map((i) => i.from_index);
    const toSeen = first.filter((i) => i.to_index !== null).map((i) => i.to_index);
    expect(fromSeen).toEqual([0, 1, 2, 3, 4]);
    expect(toSeen).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("treats blocks that differ only by line endings or trailing spaces as unchanged", () => {
    const items = diffBlocks(["line  \r\n"], ["line\n"]);
    expect(types(items)).toEqual(["unchanged"]);
  });

  it("handles empty sides", () => {
    expect(diffBlocks([], [])).toEqual([]);
    expect(types(diffBlocks([], ["a"]))).toEqual(["added"]);
    expect(types(diffBlocks(["a"], []))).toEqual(["removed"]);
  });

  it("refuses more than 5,000 blocks on either side with KB_LIMIT_EXCEEDED (block_count)", () => {
    const many = Array.from({ length: KB_DIFF_MAX_BLOCKS + 1 }, (_, i) => `b${i}`);
    for (const args of [[many, []], [[], many]] as const) {
      try {
        diffBlocks([...args[0]], [...args[1]]);
        throw new Error("expected throw");
      } catch (error) {
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(422);
        expect((error as HttpException).getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "block_count" } });
      }
    }
  });

  it("stays correct on large, mostly different documents (bounded work)", () => {
    const from = Array.from({ length: 3000 }, (_, i) => `f${i}`);
    const to = Array.from({ length: 3000 }, (_, i) => `t${i}`);
    const items = diffBlocks(from, to);
    expect(items.filter((i) => i.from_index !== null)).toHaveLength(3000);
    expect(items.filter((i) => i.to_index !== null)).toHaveLength(3000);
    expect(items.every((i) => i.type === "changed")).toBe(true);
  });

  it("slices the blocks from the offsets of the split (CRLF kept in the text)", async () => {
    const items = await blockDiff("# A\r\n\r\nOne.\r\n", "# A\r\n\r\nTwo.\r\n");
    expect(types(items).slice(0, -1).every((t) => t === "unchanged")).toBe(true);
    expect(items[items.length - 1].type).toBe("changed");
    expect(items[items.length - 1].text).toContain("Two.");
    expect(items[items.length - 1].from_text).toContain("One.");
  });

  it("uses only the injected (isolated) splitter: the module never imports or calls the sync parser", async () => {
    const calls: string[] = [];
    const fake = async (md: string) => {
      calls.push(md);
      return [{ start: 0, end: md.length }];
    };
    const items = await blockDiffWith("one", "two", fake);
    expect(calls).toEqual(["one", "two"]);
    expect(items).toEqual([{ type: "changed", from_index: 0, to_index: 0, text: "two", from_text: "one" }]);
    const source = readFileSync(join(__dirname, "../../../../../modules/kb/versions/kb-version-diff.ts"), "utf8");
    expect(source).not.toMatch(/parseMarkdown/);
  });

  it("propagates a refusal of the splitter (busy, unavailable, complexity) untouched", async () => {
    const refusal = Object.assign(new Error("busy"), { status: 429 });
    await expect(blockDiffWith("a", "b", async () => { throw refusal; })).rejects.toBe(refusal);
  });

  it("leaves blank-line space blocks out of items, indexes and the 5,000-block cap", async () => {
    const items = await blockDiff("# A\n\n\n\nOne.\n\n\n", "# A\n\n\n\nTwo.\n\n\n");
    expect(items.map((i) => i.type)).toEqual(["unchanged", "changed"]);
    expect(items.map((i) => [i.from_index, i.to_index])).toEqual([[0, 0], [1, 1]]);
    // 5,000 content blocks separated by blank lines are 10,000 parser blocks: still within the cap
    const doc = Array.from({ length: 5000 }, (_, i) => `p${i}`).join("\n\n");
    await expect(blockDiff(doc, doc)).resolves.toHaveLength(5000);
    const over = Array.from({ length: 5001 }, (_, i) => `p${i}`).join("\n\n");
    await expect(blockDiff(over, "x")).rejects.toMatchObject({ response: { details: { limit: "block_count" } } });
  });
});
