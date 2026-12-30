import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/*
 * ALY-289 AC-08: the old refusal code (a high-risk request could only be denied remotely) appears nowhere in src or the tests.
 * The needle is built from fragments so this file never contains it.
 */
const NEEDLE = ["risk", "high", "deny", "only"].join("_");
const ROOT = resolve(__dirname, "../../../../..");
const SKIP = new Set(["node_modules", "dist", ".git", "coverage"]);

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (st.isFile() && st.size < 5_000_000) out.push(full);
  }
  return out;
}

describe("the old high-risk refusal code is gone (ALY-289 AC-08)", () => {
  it("src holds no occurrence", () => {
    const hits = walk(join(ROOT, "src"), []).filter((f) => readFileSync(f, "utf8").includes(NEEDLE));
    expect(hits.map((f) => f.slice(ROOT.length))).toEqual([]);
  });
  it("src/test (the tests directory) holds no occurrence and the scan reads files", () => {
    const files = walk(join(ROOT, "src", "test"), []);
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((f) => readFileSync(f, "utf8").includes(NEEDLE))).toEqual([]);
  });
});
