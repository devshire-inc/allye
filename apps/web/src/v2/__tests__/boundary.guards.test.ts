// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { parse } from "@typescript-eslint/parser";
import { describe, expect, it } from "vitest";

// Repository guards for the v2 import boundary (ALY-67.2) and the raw HTML rule (ALY-338): nothing in src/ may
// switch `v2-boundary/imports` or every rule off, nothing in src/v2 may switch `no-restricted-syntax` off, and
// src/ holds no symlinks (the boundary rule resolves real paths).
const SRC = path.resolve(import.meta.dirname, "../..");
const SCRIPT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function walk(dir: string, found: { files: string[]; links: string[] }) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) found.links.push(path.relative(SRC, full));
    else if (entry.isDirectory()) walk(full, found);
    else if (SCRIPT.test(entry.name)) found.files.push(full);
  }
  return found;
}

const DIRECTIVE = /^\s*(eslint-disable-next-line|eslint-disable-line|eslint-disable|eslint-enable|eslint)(?=\s|$)([\s\S]*)$/;

/** ESLint directive comments in `code` that could silence a guarded rule, as "file:line: comment". `filePath` is relative to src/. */
function lintEscapes(code: string, filePath: string): string[] {
  if (!code.includes("eslint")) return [];
  const guarded = filePath.startsWith("v2/") ? ["v2-boundary", "no-restricted-syntax"] : ["v2-boundary"];
  // Named, because typescript-eslint cannot guess it once another test of the same worker loaded an ESLint config.
  const { comments = [] } = parse(code, { comment: true, loc: true, filePath, jsx: true, tsconfigRootDir: path.dirname(SRC) });
  return comments.flatMap((comment) => {
    const match = DIRECTIVE.exec(comment.value);
    if (!match) return [];
    const [, kind, body] = match;
    const rules = body.split(/\s-{2,}(?:\s|$)/)[0].trim();
    // ESLint reads a list without any rule name (`,` or `""`) as every rule.
    const blanket = kind.startsWith("eslint-disable") && rules.replace(/[\s,"']/g, "") === "";
    return blanket || guarded.some((rule) => rules.includes(rule)) ? [`${filePath}:${comment.loc.start.line}: ${comment.value.trim()}`] : [];
  });
}

describe("v2 boundary guards", () => {
  const tree = walk(SRC, { files: [], links: [] });

  it("detects the directives it guards against", () => {
    const sample = (comment: string, file = "lib/x.ts") => lintEscapes(`export const a = 1;\n${comment}\n`, file);
    expect(sample("/* eslint-disable */")).toEqual(["lib/x.ts:2: eslint-disable"]);
    expect(sample("// eslint-disable-next-line")).toHaveLength(1);
    expect(sample("// eslint-disable-line -- why")).toHaveLength(1);
    expect(sample("/* eslint-disable --- why */")).toHaveLength(1);
    expect(sample("/* eslint-disable , */")).toHaveLength(1);
    expect(sample('/* eslint-disable "" */')).toHaveLength(1);
    expect(sample('/* eslint v2-boundary/imports: "off" */')).toHaveLength(1);
    expect(sample("/* eslint-disable v2-boundary/imports */")).toHaveLength(1);
    expect(sample("// eslint-disable-next-line react-hooks/exhaustive-deps -- reason")).toEqual([]);
    expect(sample("/* eslint-enable */")).toEqual([]);
    expect(lintEscapes('export const s = "/* eslint-disable */";\n', "x.ts")).toEqual([]);
    // The raw HTML rule exists only in src/v2 (ALY-338).
    expect(sample("// eslint-disable-next-line no-restricted-syntax -- why", "v2/ui/x.tsx")).toHaveLength(1);
    expect(sample('/* eslint no-restricted-syntax: "off" */', "v2/ui/x.tsx")).toHaveLength(1);
    expect(sample("// eslint-disable-next-line no-restricted-syntax")).toEqual([]);
  });

  it("finds none of them in src/", () => {
    expect(tree.files.length).toBeGreaterThan(0);
    const found = tree.files.flatMap((file) =>
      lintEscapes(fs.readFileSync(file, "utf8"), path.relative(SRC, file).split(path.sep).join("/")),
    );
    expect(found).toEqual([]);
  });

  it("finds no symlinks in src/", () => {
    expect(tree.links).toEqual([]);
  });
});
