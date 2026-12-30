import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// The old serializer's outputs (the old Markdown library 0.9.0, v2 editor) for the inputs the frozen golden does not hold, recorded
// once in legacy-oracle.json when the old library was removed (ALY-143.9). The tests that compared the adapter with the
// live old engine now compare it with these fixed expectations.

const ORACLE = JSON.parse(readFileSync(resolve(import.meta.dirname, "legacy-oracle.json"), "utf8")) as { entries: Record<string, string> };

/** What the old engine wrote for `markdown` in the kb (default) or base preset; throws when the input was never recorded. */
export function legacy(markdown: string, kbPolicy = true): string {
  const output = ORACLE.entries[`${kbPolicy ? "kb" : "base"}\u0000${markdown}`];
  if (output === undefined) throw new Error(`legacy-oracle.json has no entry for this input (${kbPolicy ? "kb" : "base"}): ${JSON.stringify(markdown.slice(0, 60))}`);
  return output;
}
