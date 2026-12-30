import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import corpus from "@/components/kb/__fixtures__/markdown-corpus.json";
import xss from "@/components/kb/__fixtures__/xss-fixtures.json";
import { renderKbMarkdownHtml } from "@/components/kb/editor/sanitize";
import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";

import { getEditorMarkdown, isMarkdownParseFailed } from "../index";
import {
  loadGolden,
  runNewEngine,
  type EditorConfiguration,
  type Output,
} from "./engine-harness";

// Stored documents survive the editor: each recorded case is written as recorded, writing and reading again changes
// nothing, and no text, node or mark is lost. Every known deviation below is a named exception with its reason.

vi.setConfig({ testTimeout: 180_000 });
const TIMEOUT = 180_000;

const SYNC_CONFIGURATIONS: readonly EditorConfiguration[] = ["v2Kb", "v2Base"];

// ---- the named exceptions ---------------------------------------------------------------------------------------------
// Key: `${case id} / ${configuration}`. A stale exception (one that no longer happens) fails the test, so the list only
// ever shrinks.

type Exceptions = Record<string, string>;
// Reasons. In each case the FIRST write is the frozen golden (the old library's own output, byte for byte); what differs
// is the second read of that output, a document the golden does not hold. None of them is a register entry.
const X_IMG = "base preset: the data: image is dropped by the first write (golden pins it), so the image node count differs";
const X_TRAIL = "trailing blank paragraphs and trailing spaces are not content: the first write drops them (golden pins it), the text projection of the source still holds them";
const H_UNSAFE = "an unsafe or normalized target: the first write turns a refused link, image or autolink into escaped literal text (or lowercases the scheme), so the strict viewer shows the neutralized text instead of the refused original";
const H_REWRITE = "the first write rewrites markup (tabs to spaces, code span padding, a reference image to its own block, an escaped entity) as the golden pins it; the viewer shows the rewritten form";

const H_EDGE = "an invisible character (no-break space or byte order mark) at the edge of a line: markdown-it keeps it since 14.2 (it trims only ASCII spaces, as CommonMark says), the first write drops it as the golden pins it";

const STRUCTURE_EXCEPTIONS: Exceptions = {
  "raw:remote-and-data-image / v2Base": X_IMG,
  "corpus:editor-trailing-whitespace / v2Base": X_TRAIL,
  "corpus:editor-trailing-whitespace / v2Kb": X_TRAIL,
  "final-newline:many / v2Base": X_TRAIL,
  "final-newline:many / v2Kb": X_TRAIL,
  "final-newline:many-after-fence / v2Base": X_TRAIL,
  "final-newline:many-after-fence / v2Kb": X_TRAIL,
  "final-newline:many-after-list / v2Base": X_TRAIL,
  "final-newline:many-after-list / v2Kb": X_TRAIL,
  "stable:trailing-newlines / v2Base": X_TRAIL,
  "stable:trailing-newlines / v2Kb": X_TRAIL,
};
const HTML_EXCEPTIONS: Exceptions = {
  "bom:leading / v2Kb": H_EDGE,
  "bom:with-front-matter / v2Kb": H_EDGE,
  "unicode:nbsp / v2Kb": H_EDGE,
  "anchor:in-code-span / v2Kb": H_REWRITE,
  "corpus:editor-tabs / v2Kb": H_REWRITE,
  "refdef:reference image inside a sentence / v2Kb": H_REWRITE,
  "raw:autolinks / v2Kb": H_UNSAFE,
  "xss-accept:uppercase http scheme / v2Kb": H_UNSAFE,
  "xss-image:data-html / v2Kb": H_UNSAFE,
  "xss-image:entity-javascript / v2Kb": H_UNSAFE,
  "xss-image:javascript / v2Kb": H_UNSAFE,
  "xss-image:percent-javascript / v2Kb": H_UNSAFE,
  "xss-image:vbscript / v2Kb": H_UNSAFE,
  "xss-link:data-html / v2Kb": H_UNSAFE,
  "xss-link:entity-javascript / v2Kb": H_UNSAFE,
  "xss-link:javascript / v2Kb": H_UNSAFE,
  "xss-link:vbscript / v2Kb": H_UNSAFE,
  "xss-reject:autolink javascript / v2Kb": H_UNSAFE,
  "xss-reject:data scheme / v2Kb": H_UNSAFE,
  "xss-reject:file scheme / v2Kb": H_UNSAFE,
  "xss-reject:image data uri / v2Kb": H_UNSAFE,
  "xss-reject:javascript link in nested quote list / v2Kb": H_UNSAFE,
  "xss-reject:javascript scheme / v2Kb": H_UNSAFE,
  "xss-reject:javascript scheme mixed case / v2Kb": H_UNSAFE,
  "xss-reject:javascript scheme with leading space in angle form / v2Kb": H_UNSAFE,
  "xss-reject:reference style javascript / v2Kb": H_UNSAFE,
  "xss-reject:vbscript scheme / v2Kb": H_UNSAFE,
};


// ---- the corpus ---------------------------------------------------------------------------------------------------------

interface Document {
  id: string;
  markdown: string;
}

const golden = loadGolden();
const read = (file: string): string => readFileSync(resolve(import.meta.dirname, "../../../", file), "utf8");

function inputs(): Document[] {
  const out: Document[] = golden.cases.map(({ id, markdown }) => ({ id, markdown }));
  const seen = new Set(out.map((d) => d.markdown));
  const add = (id: string, markdown: string) => {
    if (!seen.has(markdown)) {
      seen.add(markdown);
      out.push({ id, markdown });
    }
  };
  for (const document of (corpus as { documents: Array<{ id: string; markdown: string }> }).documents) add(`kb-corpus:${document.id}`, document.markdown);
  const fixtures = xss as { reject: Array<{ name: string; markdown: string }>; accept: Array<{ name: string; markdown: string }>; rejectText: Array<{ name: string; markdown: string }> };
  for (const group of ["reject", "accept", "rejectText"] as const) for (const entry of fixtures[group]) add(`xss-${group}:${entry.name}`, entry.markdown);
  for (const file of ["components/ui/__tests__/fixtures/spec-canonical.md", "components/ui/__tests__/fixtures/spec-noncanonical.md", "v2/patterns/editor/__tests__/fixtures/spec-canonical.md", "v2/patterns/editor/__tests__/fixtures/spec-noncanonical.md"]) add(`spec:${file}`, read(file));
  return out;
}

const DOCUMENTS = inputs();
const isText = (output: Output | undefined): output is string => typeof output === "string";

/** Collects the keys that violate a check, minus the named exceptions; stale exceptions are violations too. */
function verdict(violations: string[], exceptions: Exceptions, scope: string = ""): string[] {
  const unexpected = violations.filter((key) => !(key in exceptions));
  // Only the exceptions of the configuration under test can be stale in this run (`scope` is the suffix of their keys).
  const stale = Object.keys(exceptions).filter((key) => scope !== "" && key.endsWith(` / ${scope}`) && !violations.includes(key)).map((key) => `stale exception: ${key}`);
  return [...unexpected, ...stale];
}

/** Reports every violation in the failure message (an array diff is truncated). */
function expectNone(violations: string[]): void {
  expect(violations.join("\n")).toBe("");
}

// ---- projections ----------------------------------------------------------------------------------------------------------

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

function open(markdown: string, kbPolicy: boolean): Editor {
  const editor = new Editor({ extensions: buildEditorExtensions({ kbPolicy }), content: markdown });
  editors.push(editor);
  return editor;
}

/** The plain-text projection: every text node in document order, blocks separated by a newline. */
function textProjection(editor: Editor): string {
  return editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", "\n");
}

/** Node and mark type counts of the JSON. */
function typeCounts(json: JSONContent, counts: Record<string, number> = {}): Record<string, number> {
  if (json.type) counts[`node:${json.type}`] = (counts[`node:${json.type}`] ?? 0) + 1;
  for (const mark of json.marks ?? []) counts[`mark:${mark.type}`] = (counts[`mark:${mark.type}`] ?? 0) + 1;
  for (const child of json.content ?? []) typeCounts(child, counts);
  return counts;
}

/** Everything a round trip must keep: text, node and mark counts, and (KB preset) the strict viewer HTML. */
function roundTrip(markdown: string, kbPolicy: boolean) {
  const before = open(markdown, kbPolicy);
  const written = getEditorMarkdown(before);
  const after = open(written, kbPolicy);
  return {
    written,
    rewritten: getEditorMarkdown(after),
    failed: isMarkdownParseFailed(before),
    text: [textProjection(before), textProjection(after)] as const,
    counts: [typeCounts(before.getJSON()), typeCounts(after.getJSON())] as const,
  };
}

describe("a stored document survives the editor (BR-02)", () => {
  // One pass per preset: open, write, open what was written, write again.
  it.each(SYNC_CONFIGURATIONS)("%s: written as recorded, stable on the second save, with no text, node or mark lost", async (configuration) => {
    const recorded = new Map(golden.cases.map(({ id, outputs }) => [id, outputs[configuration]]));
    const problems: string[] = [];
    const structure: string[] = [];
    for (const { id, markdown } of DOCUMENTS) {
      const { written, rewritten, failed, text, counts } = roundTrip(markdown, configuration === "v2Kb");
      if (recorded.has(id) && written !== recorded.get(id)) problems.push(`${id}: differs from the recorded output`);
      if (rewritten !== written) problems.push(`${id}: the second save changes it`);
      const sameCounts = JSON.stringify(Object.entries(counts[0]).sort()) === JSON.stringify(Object.entries(counts[1]).sort());
      if (!failed && (text[0] !== text[1] || !sameCounts)) structure.push(`${id} / ${configuration}`);
      editors.splice(0).forEach((editor) => editor.destroy());
      await new Promise((resolve) => setImmediate(resolve));
    }
    expectNone(problems);
    expectNone(verdict(structure, STRUCTURE_EXCEPTIONS, configuration));
  }, TIMEOUT);

  it("the viewer renders the same HTML before and after", () => {
    const violations: string[] = [];
    for (const { id, markdown } of DOCUMENTS) {
      const written = runNewEngine(markdown, "v2Kb");
      if (isText(written) && renderKbMarkdownHtml(markdown) !== renderKbMarkdownHtml(written)) violations.push(`${id} / v2Kb`);
    }
    expectNone(verdict(violations, HTML_EXCEPTIONS, "v2Kb"));
  }, TIMEOUT);
});

describe("ordered lists written with aligned markers survive a reopen (BR-02)", () => {
  // The old writer pads numbers so the dots line up; the library's tokenizer used to drop the items from the tenth on.
  const twelve = Array.from({ length: 12 }, (_, i) => `${i + 1}. item ${i + 1}\n`).join("");
  const aligned = Array.from({ length: 12 }, (_, i) => `${String(i + 1).padStart(2)}. item ${i + 1}\n`).join("");

  it.each(["v2Kb", "v2Base"] as const)("%s: twelve items are written aligned and read back as twelve", (configuration) => {
    const written = runNewEngine(twelve, configuration);
    expect(written).toBe(aligned);
    expect(runNewEngine(aligned, configuration)).toBe(aligned);
  });

  it("keeps the continuation of an item and a nested list under the aligned markers", () => {
    const source = " 8. a\n\n    more\n\n 9. b\n    - n\n\n10. c\n";
    const once = runNewEngine(source, "v2Kb") as string;
    expect(runNewEngine(once, "v2Kb")).toBe(once);
    const after = open(once, true);
    expect(textProjection(after)).toBe(textProjection(open(source, true)));
    expect(textProjection(after)).toContain("more");
    expect(textProjection(after)).toContain("c");
  });

  it("a tab-indented sublist under aligned markers stays a list", () => {
    for (const [source, word] of [[" 9. a\n\t- sub\n10. b\n", "sub"], [" 9. a\n  \t- sub\n10. b\n", "sub"], [" 9. a\n\t\t- deep\n10. b\n", "deep"]] as const) {
      expect(JSON.stringify(open(source, true).getJSON()), JSON.stringify(source)).not.toContain('"codeBlock"');
      const once = runNewEngine(source, "v2Kb") as string;
      expect(runNewEngine(once, "v2Kb")).toBe(once);
      expect(textProjection(open(once, true))).toContain(word);
      expect(textProjection(open(once, true))).toContain("b");
    }
  });

  it("a nested ordered list under an unaligned marker is not flattened", () => {
    const source = "1. a\n   1. n\n   2. m\n2. b\n";
    expect(runNewEngine(source, "v2Kb")).toBe(source);
  });
});
