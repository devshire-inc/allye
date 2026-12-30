import { Editor, Extension, type MarkdownToken } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KB_MAX_MARKDOWN_CHARS } from "@/components/kb/editor/sanitize";
import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";

import { createMarkdownExtension, getEditorMarkdown, isMarkdownParseFailed, markdownParseFailure, MAX_MARKDOWN_CHARS, sanitizeDocJson } from "../index";

// Parse failure (ALY-143.3; AC-16, D-23): the adapter parses inside a try/catch and refuses input
// over 250,000 characters. On failure the editor is non-editable, the log never receives the content, and
// `getEditorMarkdown` returns the ORIGINAL string so a submit or autosave never sends an empty or partial body.

const SECRET = "secret-body-zq91";
const ORIGINAL = `# Draft\n\n${SECRET} must survive.\n\n@@trigger\n`;

/** A tokenizer that fails on demand, like a bug in a repo rule or a stack overflow in marked. */
function failingExtension(error: Error) {
  return Extension.create({
    name: "probeFailing",
    markdownTokenizer: {
      name: "probeFailing",
      level: "block",
      start: (src: string) => src.indexOf("@@trigger"),
      tokenize: (src: string): MarkdownToken | undefined => {
        if (src.startsWith("@@trigger")) throw error;
        return undefined;
      },
    },
  });
}

const editors: Editor[] = [];
const spies: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  for (const method of ["error", "warn", "log", "info", "debug"] as const) spies.push(vi.spyOn(console, method).mockImplementation(() => undefined));
});
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
  spies.splice(0).forEach((spy) => spy.mockRestore());
});

const loggedText = () => spies.flatMap((spy) => spy.mock.calls.map((call) => JSON.stringify(call, (_key, value: unknown) => (value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value)))).join("\n");

function create(content: string, extra: ReturnType<typeof buildEditorExtensions> = []) {
  const editor = new Editor({ extensions: [...buildEditorExtensions({ kbPolicy: true }), ...extra], content });
  editors.push(editor);
  return editor;
}

/** The submit and autosave paths of the screens read the Markdown through the adapter and send it as the body. */
function submitBody(editor: Editor): string {
  const body = getEditorMarkdown(editor);
  if (body.trim() === "") throw new Error("an empty body would be sent");
  return body;
}

describe("the size cap", () => {
  it("equals the viewer's KB_MAX_MARKDOWN_CHARS", () => {
    expect(MAX_MARKDOWN_CHARS).toBe(KB_MAX_MARKDOWN_CHARS);
    expect(MAX_MARKDOWN_CHARS).toBe(250_000);
  });

  it("refuses 250,001 characters: not editable, the original is kept, nothing logged with the content", () => {
    const original = `${SECRET} ${"a".repeat(MAX_MARKDOWN_CHARS)}`.slice(0, MAX_MARKDOWN_CHARS + 1);
    expect(original).toHaveLength(250_001);
    const editor = create(original);
    expect(isMarkdownParseFailed(editor)).toBe(true);
    expect(markdownParseFailure(editor)).toEqual({ reason: "too-large", length: 250_001 });
    expect(editor.isEditable).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(original);
    expect(submitBody(editor)).toBe(original);
    expect(loggedText()).not.toContain(SECRET);
  });

  it("accepts exactly 250,000 characters", () => {
    const original = "a".repeat(MAX_MARKDOWN_CHARS);
    const editor = create(original);
    expect(isMarkdownParseFailed(editor)).toBe(false);
    expect(editor.isEditable).toBe(true);
  });
});

describe("a failing tokenizer", () => {
  it("a forced throw: non-editable, original returned, log spy never sees the content", () => {
    const editor = create(ORIGINAL, [failingExtension(new Error(`tokenizer bug near ${SECRET}`))]);
    expect(isMarkdownParseFailed(editor)).toBe(true);
    expect(markdownParseFailure(editor)).toEqual({ reason: "parse-error", errorName: "Error", length: ORIGINAL.length });
    expect(editor.isEditable).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(ORIGINAL);
    expect(submitBody(editor)).toBe(ORIGINAL);
    expect(spies.some((spy) => spy.mock.calls.length > 0)).toBe(true); // it IS logged...
    expect(loggedText()).not.toContain(SECRET); // ...without the content, and without the error message that quotes it
    expect(loggedText()).not.toContain("Draft");
  });

  it("a stack overflow (RangeError) is the same failure state", () => {
    const editor = create(ORIGINAL, [failingExtension(new RangeError("Maximum call stack size exceeded"))]);
    expect(markdownParseFailure(editor)).toMatchObject({ reason: "parse-error", errorName: "RangeError" });
    expect(editor.isEditable).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(ORIGINAL);
    expect(loggedText()).not.toContain(SECRET);
  });

  it("a failure later (setContent with Markdown) also keeps the original and blocks editing", () => {
    const editor = create("fine\n", [failingExtension(new Error("boom"))]);
    expect(editor.isEditable).toBe(true);
    editor.commands.setContent(ORIGINAL, { contentType: "markdown", emitUpdate: false });
    expect(editor.isEditable).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(ORIGINAL);
    expect(loggedText()).not.toContain(SECRET);
  });

  it("a later good parse recovers and restores the editable state it had", () => {
    const editor = create("fine\n", [failingExtension(new Error("boom"))]);
    editor.commands.setContent(ORIGINAL, { contentType: "markdown", emitUpdate: false });
    expect(editor.isEditable).toBe(false);
    editor.commands.setContent("good again\n", { contentType: "markdown", emitUpdate: false });
    expect(isMarkdownParseFailed(editor)).toBe(false);
    expect(editor.isEditable).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("good again\n");
  });

  it("an editor that was read-only stays read-only after recovery", () => {
    const editor = new Editor({ extensions: [StarterKit, createMarkdownExtension({ stable: true }), failingExtension(new Error("boom"))], content: "fine", editable: false });
    editors.push(editor);
    editor.commands.setContent(ORIGINAL, { contentType: "markdown", emitUpdate: false });
    editor.commands.setContent("ok", { contentType: "markdown", emitUpdate: false });
    expect(editor.isEditable).toBe(false);
  });

  it("the failure callback receives no content", () => {
    const onParseFailure = vi.fn();
    const editor = new Editor({ extensions: [StarterKit, createMarkdownExtension({ stable: true, onParseFailure }), failingExtension(new Error(SECRET))], content: ORIGINAL });
    editors.push(editor);
    expect(onParseFailure).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onParseFailure.mock.calls)).not.toContain(SECRET);
  });
});

describe("partial parses never drive the failure state", () => {
  it("an oversize insertContent leaves the document, getEditorMarkdown and editable untouched", () => {
    const editor = create("fine\n");
    const before = getEditorMarkdown(editor);
    editor.commands.insertContent(`${SECRET}${"a".repeat(MAX_MARKDOWN_CHARS)}`, { contentType: "markdown" });
    expect(isMarkdownParseFailed(editor)).toBe(false);
    expect(editor.isEditable).toBe(true);
    expect(getEditorMarkdown(editor)).toBe(before);
    expect(loggedText()).not.toContain(SECRET);
  });

  it("a throwing insertContent leaves the document intact", () => {
    const editor = create("fine\n", [failingExtension(new Error("boom"))]);
    const before = getEditorMarkdown(editor);
    editor.commands.insertContent(ORIGINAL, { contentType: "markdown" });
    expect(isMarkdownParseFailed(editor)).toBe(false);
    expect(editor.isEditable).toBe(true);
    expect(getEditorMarkdown(editor)).toBe(before);
    expect(loggedText()).not.toContain(SECRET);
  });

  it("after a failed seed, a good insertContent keeps failed, non-editable and the original", () => {
    const editor = create(ORIGINAL, [failingExtension(new Error("boom"))]);
    editor.commands.insertContent("good\n", { contentType: "markdown" });
    expect(isMarkdownParseFailed(editor)).toBe(true);
    expect(editor.isEditable).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(ORIGINAL);
  });

  it("a non-string input to the parse is a parse error, not a crash", () => {
    const editor = create("fine\n");
    const parse = editor.markdown?.parse as (input: unknown) => unknown;
    expect(() => parse(42)).not.toThrow();
  });
});

describe("the sanitize choke point", () => {
  it("rebuilds the tree from plain data and drops malformed nodes and prototype-bearing keys", () => {
    const attrs = JSON.parse('{"level":2,"__proto__":{"polluted":true},"constructor":"x"}') as Record<string, unknown>;
    const out = sanitizeDocJson({
      type: "doc",
      content: [{ type: "heading", attrs, content: [{ type: "text", text: "t", marks: [{ type: "bold" }] }], extra: "dropped" } as never, { nope: true } as never],
    });
    expect(out).toEqual({ type: "doc", content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "t", marks: [{ type: "bold" }] }] }] });
    expect(Object.hasOwn(out.content?.[0].attrs ?? {}, "__proto__")).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("applies the registered per-type attribute sanitizers on every parse path", () => {
    const sanitized = vi.fn((attrs: Record<string, unknown>) => ({ level: attrs.level === 2 ? 2 : 1 }));
    const editor = new Editor({ extensions: [StarterKit, createMarkdownExtension({ stable: true, attributeSanitizers: { heading: sanitized } })], content: "## Two\n" });
    editors.push(editor);
    expect(sanitized).toHaveBeenCalled();
    sanitized.mockClear();
    editor.commands.setContent("### Three\n", { contentType: "markdown", emitUpdate: false });
    expect(sanitized).toHaveBeenCalled();
    expect(editor.getJSON().content?.[0].attrs).toMatchObject({ level: 1 });
  });
});
