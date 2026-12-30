// @vitest-environment node
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// ALY-338, AC-01 and AC-02: no file of src/v2 writes raw HTML, except the two viewers (eslint.config.js).
// The stricter rules of src/v2/screens/kb are proved in kb-lint.test.ts.
const APP = path.resolve(import.meta.dirname, "../../..");
const eslint = new ESLint({ cwd: APP });
const RULE = "no-restricted-syntax";

describe("raw HTML lint of src/v2", () => {
  it.each([
    ["dangerouslySetInnerHTML", "export const A = ({ h }: { h: string }) => <div dangerouslySetInnerHTML={{ __html: h }} />;"],
    ["dangerouslySetInnerHTML in props", "export const p = (h: string) => ({ dangerouslySetInnerHTML: { __html: h } });"],
    ["innerHTML", "export const f = (el: HTMLElement, h: string) => { el.innerHTML = h; };"],
    ["outerHTML", "export const f = (el: HTMLElement, h: string) => { el.outerHTML = h; };"],
    ["srcDoc", "export const A = ({ h }: { h: string }) => <iframe srcDoc={h} />;"],
    ["srcDoc in props", "export const p = (h: string) => ({ srcDoc: h });"],
    ["srcdoc on an element", "export const f = (el: HTMLIFrameElement, h: string) => { el.srcdoc = h; };"],
    ["srcdoc by setAttribute", "export const f = (el: HTMLElement, h: string) => { el.setAttribute('srcdoc', h); };"],
    ["insertAdjacentHTML", "export const f = (el: HTMLElement, h: string) => { el.insertAdjacentHTML('beforeend', h); };"],
    ["createContextualFragment", "export const f = (h: string) => document.createRange().createContextualFragment(h);"],
    ["setHTMLUnsafe", "export const f = (el: HTMLElement, h: string) => { el.setHTMLUnsafe(h); };"],
    ["document.write", "export const f = (h: string) => { document.write(h); };"],
    ["document.writeln of a window", "export const f = (w: Window, h: string) => { w.document.writeln(h); };"],
    ["document.write of a frame", "export const f = (el: HTMLIFrameElement, h: string) => { el.contentDocument!.write(h); };"],
    ["document.write of an owner", "export const f = (el: HTMLElement, h: string) => { (el.ownerDocument as Document).write(h); };"],
    ["document.write of a destructured frame", "export const f = ({ contentDocument }: HTMLIFrameElement, h: string) => { contentDocument?.write(h); };"],
  ])("refuses %s", async (_name, code) => {
    // Next to a viewer: the exception is two exact files, not their folder.
    const [result] = await eslint.lintText(code, { filePath: path.join(APP, "src/v2/patterns/editor/viewer/Fixture.tsx") });
    const errors = result.messages.filter((m) => m.ruleId === RULE && m.severity === 2);
    expect(errors.map((m) => m.message)).toEqual([expect.stringMatching(/^v2 code must not .*v2 Document viewer\.$/)]);
  });

  it("accepts the two viewers and the drafts' own mirror.write", async () => {
    const results = await eslint.lintFiles([
      "src/v2/patterns/editor/viewer/MarkdownViewer.tsx",
      "src/v2/patterns/editor/mermaid/MermaidView.tsx",
      "src/v2/patterns/document/autosave.ts",
    ]);
    expect(results).toHaveLength(3);
    expect(results.flatMap((r) => r.messages).filter((m) => m.ruleId === RULE)).toEqual([]);
  });
});
