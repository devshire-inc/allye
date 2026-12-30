import { createHash } from "node:crypto";
import { contentSha256, normalizeContentForHash } from "../../../../../modules/kb/pages/content-hash.js";
import { measureScaling, recordScaling } from "../../../../test-metrics.js";

describe("content hash (D-09, AC-60)", () => {
  it("normalizes newlines and trailing spaces only", () => {
    expect(normalizeContentForHash("a  \r\nb\t\r\n\r\n  c \n")).toBe("a\nb\n\n  c\n");
    expect(normalizeContentForHash("x\ry")).toBe("x\ny");
  });

  it("hashes the normalized text as lower-case hex sha256 of UTF-8", () => {
    const expected = createHash("sha256").update("a\nb\n", "utf8").digest("hex");
    expect(contentSha256("a \r\nb\r\n")).toBe(expected);
    expect(contentSha256("")).toBe(createHash("sha256").update("").digest("hex"));
  });

  it("is equivalent to the previous (quadratic) normalizer on a seeded random corpus", () => {
    const old = (md: string) => md.replace(/\r\n?/g, "\n").replace(/[ \t]+(?=\n|$)/g, "");
    let seed = 20261011;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const alphabet = [" ", " ", "\t", "\n", "\r\n", "\r", "a", "b", "é", "😀"];
    for (let i = 0; i < 20_000; i += 1) {
      const length = Math.floor(next() * 40);
      let text = "";
      for (let j = 0; j < length; j += 1) text += alphabet[Math.floor(next() * alphabet.length)];
      if (next() < 0.2) text += " \t  "; // trailing run at the end of the input
      expect(normalizeContentForHash(text)).toBe(old(text));
    }
  });

  it("is linear on long space runs: the cost does not grow with the run length (AC-03, ratio)", () => {
    // same total size (about 7,000 lines of 256 spaces), runs of 16 vs 1,024 spaces inside the line:
    // linear stays about 1x, the previous normalizer retried every offset of a run (measured 60x)
    const doc = (run: number): string =>
      Array.from({ length: Math.floor((7000 * 258) / (run + 2)) }, () => `a${" ".repeat(run)}b`).join("\n");
    const short = doc(16);
    const long = doc(1024);
    expect(normalizeContentForHash(long)).toBe(long); // the runs are inside the line, not trailing
    const scaling = measureScaling(() => normalizeContentForHash(short), () => normalizeContentForHash(long), { maxRatio: 8 });
    recordScaling("kb.content-hash.normalize.run-1024-vs-16", scaling, { chars: long.length });
    expect(scaling.ratio).toBeLessThan(8);

    const trailing = Array.from({ length: 7000 }, () => `a${" ".repeat(256)}`).join("\n");
    expect(normalizeContentForHash(trailing)).toBe(Array.from({ length: 7000 }, () => "a").join("\n"));
  });
});
