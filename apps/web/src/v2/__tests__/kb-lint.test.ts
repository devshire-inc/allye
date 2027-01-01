// @vitest-environment node
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// ALY-73.1: the per-file NAMED-export D-10 allow-list of the KB logic (eslint-rules/v2-boundary.js)
// and the AC-08 lint of src/v2/screens/kb (eslint.config.js).
const APP = path.resolve(import.meta.dirname, "../../..");
const eslint = new ESLint({ cwd: APP });

async function errorsOf(file: string, code: string) {
  const [res] = await eslint.lintText(code, { filePath: path.join(APP, file) });
  // The fixtures export more than components, which another rule refuses; it says nothing about the KB.
  return res.messages.filter((m) => m.severity === 2 && m.ruleId !== "react-refresh/only-export-components");
}
async function expectViolation(file: string, code: string, text: RegExp) {
  const errors = await errorsOf(file, code);
  expect(errors.some((m) => text.test(m.message)), `${text} in ${code} -> ${JSON.stringify(errors)}`).toBe(true);
}
async function expectClean(file: string, code: string) {
  expect(await errorsOf(file, code), code).toEqual([]);
}

const S = "src/v2/screens/work/Fixture.tsx";
const T = "src/v2/screens/work/__tests__/Fixture.test.ts";
const NOT_ALLOWED = /src\/v2 must not import @\/components or @\/pages/;
const NAMED_ONLY = /may import only the named non-visual exports/;
const K = "@/components/kb/";

describe("D-10: named exports of the KB logic modules", () => {
  it.each([
    [`${K}editor/sanitize`, "renderKbMarkdown, defaultKbPageHref, parseKbNavTarget, isKbImageTargetRefusal"],
    [`${K}editor/block-ops`, "turnKbBlockInto, duplicateKbBlock, deleteKbBlock"],
    [`${K}editor/slash-utils`, "getKbSlashItems, kbSlashKey"],
    [`${K}editor/bubble-utils`, "normalizeKbLinkInput"],
    [`${K}editor/drag-utils`, "moveKbBlock"],
    [`${K}editor/page-links`, "kbPageHref, KbPageLinks, extractKbHeadings"],
    [`${K}editor/page-context`, "KbPageSession, kbHeadingSlugs"],
    [`${K}editor/blocks`, "KbMermaid, KbCallout, KbLinkPolicy"],
    [`${K}KbReferrerPolicy`, "KbReferrerPolicy"],
    [`${K}kb-tree-utils`, "safeKbPath, computeMove, flattenVisible"],
    [`${K}kb-copy-utils`, "kbCopyErrorMessage"],
    [`${K}kb-shortcut-utils`, "isKbShortcutSheetKey"],
  ])("allows named imports from %s", async (source, names) => {
    await expectClean(S, `import { ${names} } from ${JSON.stringify(source)};\nexport { ${names} };`);
    await expectClean(S, `export { ${names} } from ${JSON.stringify(source)};`);
    await expectClean(S, `import { type X, ${names.split(", ")[0]} } from ${JSON.stringify(source)};\nexport type { X };\nexport { ${names.split(", ")[0]} };`);
  });

  it("allows no whole-file module any more (kb-registry was deleted in ALY-79); markdown-editor and mermaid-block are not whole-file either (ALY-73.17)", async () => {
    for (const source of [`${K}kb-registry`, `${K}kb-sidebar-utils`, `${K}kb-context`, `${K}kb-sidebar-variant`]) {
      await expectViolation(S, `import { a } from "${source}";\nexport { a };`, /components/);
    }
    for (const source of ["@/components/ui/markdown-editor", "@/components/ui/mermaid-block"]) {
      await expectViolation(S, `import * as M from "${source}";\nexport { M };`, /components|named non-visual/);
    }
  });

  it("flags namespace, default, side-effect, re-export-all, dynamic, require and glob forms", async () => {
    for (const code of [
      `import * as M from "${K}editor/sanitize";\nexport { M };`,
      `import M from "${K}editor/sanitize";\nexport { M };`,
      `import { default as M } from "${K}editor/sanitize";\nexport { M };`,
      `import M, { renderKbMarkdown } from "${K}editor/sanitize";\nexport { M, renderKbMarkdown };`,
      `import "${K}editor/sanitize";`,
      `import {} from "${K}editor/sanitize";`,
      `export * from "${K}editor/sanitize";`,
      `export * as M from "${K}editor/sanitize";`,
      `export const f = () => import("${K}editor/sanitize");`,
      `const M = require("${K}editor/sanitize");\nexport { M };`,
      `export const m = import.meta.glob("${K}editor/sanitize.ts");`,
    ]) {
      await expectViolation(S, code, NAMED_ONLY);
    }
  });

  it("flags names that are not listed", async () => {
    for (const [source, name] of [
      [`${K}editor/blocks`, "getKbBlockExtensions"],
      [`${K}editor/sanitize`, "notAnExport"],
      [`${K}kb-tree-utils`, "SlashMenu"],
      [`${K}KbReferrerPolicy`, "default as d"],
    ]) {
      await expectViolation(S, `import { renderKbMarkdown, ${name} } from ${JSON.stringify(source)};\nexport { ${name.split(" ").pop()} };`, NAMED_ONLY);
    }
    await expectViolation(S, `export { getKbBlockExtensions } from "${K}editor/blocks";`, NAMED_ONLY);
  });

  it("lets type-only imports and import types through", async () => {
    await expectClean(S, `import type { KbPageSession } from "${K}editor/page-context";\nexport type T = KbPageSession;`);
    await expectClean(S, `import type M from "${K}editor/page-context";\nexport type T = M;`);
    await expectClean(S, `export type T = import("${K}editor/page-context").KbPageSession;`);
  });

  it("lets test code use any form of an allowed module, nothing else", async () => {
    await expectClean(T, `import * as M from "${K}editor/blocks";\nexport const f = () => import("${K}editor/sanitize");\nexport { M };`);
    await expectViolation(T, `import * as M from "${K}editor/SlashMenu";\nexport { M };`, NOT_ALLOWED);
  });

  it.each([
    "editor/SlashMenu",
    "editor/BubbleMenu",
    "editor/BlockMenu",
    "editor/DragHandle",
    "editor/extensions",
    "editor/attachments",
    "editor",
    "editor/sanitize/x",
    "editor/Sanitize",
    "editor/sanitizer",
    "KbShell",
    "KbPageView",
    "kb-search-utils",
    "kb-create-utils",
    "kb-capture-utils",
    "kb-title-state",
    "kb-rail-visibility",
    "kb-tree-utilsx",
  ])("flags %s for every form (importable by nobody)", async (file) => {
    await expectViolation(S, `import { x } from "${K}${file}";\nexport { x };`, NOT_ALLOWED);
    await expectViolation(S, `import * as x from "${K}${file}";\nexport { x };`, NOT_ALLOWED);
    await expectViolation(S, `import type { x } from "${K}${file}";\nexport type X = typeof x;`, NOT_ALLOWED);
  });

  it("matches the file names case-exactly", async () => {
    await expectViolation(S, `import { renderKbMarkdown } from "@/components/KB/editor/sanitize";\nexport { renderKbMarkdown };`, NOT_ALLOWED);
    await expectViolation(S, `import { kbPageHref } from "${K}Editor/page-links";\nexport { kbPageHref };`, NOT_ALLOWED);
  });

  it("imports the JSON fixtures from test code only", async () => {
    await expectClean(T, `import xss from "${K}__fixtures__/xss-fixtures.json";\nexport { xss };`);
    await expectViolation(S, `import xss from "${K}__fixtures__/xss-fixtures.json";\nexport { xss };`, NOT_ALLOWED);
    await expectViolation(T, `import x from "${K}__fixtures__/helper.ts";\nexport { x };`, NOT_ALLOWED);
    await expectViolation(T, `import x from "${K}__fixtures__/sub/x.json";\nexport { x };`, NOT_ALLOWED);
  });
});

describe("AC-08: KB screens render no raw HTML and build no href by hand", () => {
  const K_SCREEN = "src/v2/screens/kb/Fixture.tsx";
  const HREF = /must not build an href from a template literal or a concatenation/;
  const HTML = /must not use dangerouslySetInnerHTML/;

  it.each([
    ["JSX attribute", `export const A = ({ h }: { h: string }) => <div dangerouslySetInnerHTML={{ __html: h }} />;`],
    ["props object", `export const p = (h: string) => ({ dangerouslySetInnerHTML: { __html: h } });`],
  ])("flags dangerouslySetInnerHTML (%s)", async (_n, code) => {
    await expectViolation(K_SCREEN, code, HTML);
  });

  it.each([
    ["template literal", "export const A = ({ s }: { s: string }) => <a href={`/kb/${s}`}>x</a>;"],
    ["concatenation", `export const A = ({ s }: { s: string }) => <a href={"/kb/" + s}>x</a>;`],
    ["object property", "export const p = (s: string) => ({ href: `/kb/${s}` });"],
    ["string-key property", `export const p = (s: string) => ({ "href": "/kb/" + s });`],
    ["assignment", "export const f = (el: HTMLAnchorElement, s: string) => { el.href = `/kb/${s}`; };"],
    ["setAttribute", "export const f = (el: HTMLElement, s: string) => { el.setAttribute('href', `/kb/${s}`); };"],
  ])("flags an href built from a %s", async (_n, code) => {
    await expectViolation(K_SCREEN, code, HREF);
  });

  const SINK = /must not (write raw HTML|inject raw HTML)/;
  it.each([
    ["innerHTML assignment", "export const f = (el: HTMLElement, h: string) => { el.innerHTML = h; };"],
    ["outerHTML assignment", "export const f = (el: HTMLElement, h: string) => { el.outerHTML = h; };"],
    ["innerHTML property", "export const p = (h: string) => ({ innerHTML: h });"],
    ["innerHTML JSX attribute", "export const A = ({ h }: { h: string }) => <div innerHTML={h} />;"],
    ["insertAdjacentHTML", "export const f = (el: HTMLElement, h: string) => { el.insertAdjacentHTML('beforeend', h); };"],
    ["createContextualFragment", "export const f = (h: string) => document.createRange().createContextualFragment(h);"],
    ["document.write", "export const f = (h: string) => { document.write(h); };"],
    ["document.writeln", "export const f = (h: string) => { document.writeln(h); };"],
    ["write on any object", "export const f = (page: Document, h: string) => { page.write(h); };"],
    ["srcDoc", "export const A = ({ h }: { h: string }) => <iframe srcDoc={h} />;"],
    ["setHTMLUnsafe", "export const f = (el: HTMLElement, h: string) => { el.setHTMLUnsafe(h); };"],
  ])("flags the raw HTML sink %s", async (_n, code) => {
    await expectViolation(K_SCREEN, code, SINK);
  });

  it.each([
    ["as", "export const A = ({ s }: { s: string }) => <a href={`/kb/${s}` as string}>x</a>;"],
    ["non-null", `export const A = ({ s }: { s: string }) => <a href={("/kb/" + s)!}>x</a>;`],
    ["satisfies", "export const A = ({ s }: { s: string }) => <a href={`/kb/${s}` satisfies string}>x</a>;"],
    ["router to", "export const A = ({ s }: { s: string }) => <Link to={`/kb/${s}`}>x</Link>;"],
    ["to concatenation", `export const A = ({ s }: { s: string }) => <Link to={"/kb/" + s}>x</Link>;`],
    ["property as", "export const p = (s: string) => ({ href: `/kb/${s}` as string });"],
    ["to property", "export const p = (s: string) => ({ to: `/kb/${s}` });"],
    ["assignment non-null", "export const f = (el: HTMLAnchorElement, s: string) => { el.href = (`/kb/${s}`)!; };"],
    ["setAttribute as", "export const f = (el: HTMLElement, s: string) => { el.setAttribute('href', `/kb/${s}` as string); };"],
  ])("flags a link target built by hand (%s)", async (_n, code) => {
    await expectViolation(K_SCREEN, code, HREF);
  });

  it("flags window.open from content", async () => {
    await expectViolation(K_SCREEN, "export const f = (u: string) => window.open(u);", /must not open a window from content/);
    await expectViolation(K_SCREEN, "export const f = (u: string) => open(u);", /must not open a window from content/);
  });

  it("passes plain text rendering and helper-built targets (wrapped or not)", async () => {
    await expectClean(
      K_SCREEN,
      [
        `import { kbPageHref } from "@/components/kb/editor/page-links";`,
        `export const A = ({ t, id }: { t: string; id: string }) => (`,
        `  <section>`,
        `    <p>{t}</p>`,
        `    <a href={kbPageHref(id, null) as string}>{t}</a>`,
        `    <Link to={kbPageHref(id)!}>{t}</Link>`,
        `  </section>`,
        `);`,
        "export const f = (el: HTMLElement, t: string) => { el.textContent = t; el.innerText = t; };",
      ].join("\n"),
    );
  });

  it("applies to every file under screens/kb, tests included", async () => {
    await expectViolation("src/v2/screens/kb/sub/F.ts", "export const p = (s: string) => ({ href: `/x/${s}` });", HREF);
    await expectViolation("src/v2/screens/kb/__tests__/F.test.tsx", "export const A = ({ s }: { s: string }) => <a href={`/x/${s}`}>x</a>;", HREF);
  });

  it("passes helper results, static strings and static templates", async () => {
    await expectClean(
      K_SCREEN,
      [
        `import { kbPageHref } from "@/components/kb/editor/page-links";`,
        `import { defaultKbPageHref } from "@/components/kb/editor/sanitize";`,
        `import { safeKbPath } from "@/components/kb/kb-tree-utils";`,
        `import { toCanonicalSuffix } from "@/lib/kb-url";`,
        `export const A = ({ id, p }: { id: string; p: string }) => (`,
        `  <nav>`,
        `    <a href={kbPageHref(id, null)}>a</a>`,
        `    <a href={defaultKbPageHref(id, "x")}>b</a>`,
        `    <a href={safeKbPath(p) ?? "/kb"}>c</a>`,
        `    <a href={toCanonicalSuffix(p)}>d</a>`,
        `    <a href="/kb/search">e</a>`,
        "    <a href={`/kb/search`}>f</a>",
        `  </nav>`,
        `);`,
      ].join("\n"),
    );
  });

  it("does not apply the link rules outside screens/kb", async () => {
    await expectClean("src/v2/screens/work/F.tsx", "export const A = ({ s }: { s: string }) => <a href={`/w/${s}`}>x</a>;");
  });
});
