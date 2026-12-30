import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { kbStrings } from "@/lib/kb-strings";
import { inspectKbMarkdown } from "@/components/kb/editor/sanitize";

import { kbClipboardHtmlHasContent } from "../attachments/clipboard";
import {
  FakeIntersectionObserver,
  SIGNED,
  UUID_A,
  UUID_B,
  destroyKbEditors,
  drop,
  fakeAttachments,
  file,
  installIntersectionObserver,
  makeKbEditor,
  markdownOf,
  paste,
} from "./kb-harness";
import type { EditorServices } from "../types";

// Editor side of kb-attachments.test.tsx of v1 (ALY-73.18; AC-03, AC-09, BR-09): upload flow, paste and drop,
// the image NodeView and the open of a file link, all on the INJECTED attachments service.

const PLACEHOLDER = "[data-kb-upload-placeholder]";

function setup(extra: Partial<EditorServices> = {}, content = "") {
  const attachments = fakeAttachments();
  const onAttachmentError = vi.fn();
  const resolver = { url: vi.fn(async () => SIGNED) };
  const services: EditorServices = { attachments: attachments.service, onAttachmentError, resolver, ...extra };
  const editor = makeKbEditor({ content, services });
  return { editor, onAttachmentError, resolver, ...attachments };
}

beforeEach(() => installIntersectionObserver());
afterEach(() => {
  destroyKbEditors();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("kb editor upload flow (AC-09)", () => {
  it("paste of an image: uploads through the service, shows a placeholder, then writes the reference", async () => {
    const { editor, uploads, onAttachmentError } = setup();
    const shot = file("shot.png", "image/png", 2048);
    const { handled, event } = paste(editor, [shot]);
    expect(handled).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(uploads).toHaveLength(1);
    expect(uploads[0].file).toBe(shot);
    expect(markdownOf(editor)).not.toContain("kb-attachment");

    uploads[0].resolve({ id: UUID_A, kind: "image" });
    await waitFor(() => expect(markdownOf(editor)).toContain(`![shot.png](kb-attachment:${UUID_A})`));
    expect(editor.view.dom.querySelector(PLACEHOLDER)).toBeNull();
    expect(onAttachmentError).not.toHaveBeenCalled();
  });

  it("shows a labelled placeholder with progress and a cancel while uploading; none of it reaches the Markdown", () => {
    const { editor, uploads } = setup();
    paste(editor, [file("big.png", "image/png", 5000)]);
    const placeholder = editor.view.dom.querySelector(PLACEHOLDER) as HTMLElement;
    expect(placeholder).not.toBeNull();
    expect(placeholder.textContent).toContain("big.png");
    expect(placeholder.getAttribute("role")).toBe("status");
    expect(placeholder.getAttribute("aria-label")).toBe("Uploading big.png");
    act(() => uploads[0].onProgress?.(0.5));
    expect((placeholder.querySelector("progress") as HTMLProgressElement).value).toBe(50);
    expect(placeholder.querySelector("button")?.textContent).toBe(kbStrings.attachments.upload.cancel);
    expect(markdownOf(editor)).not.toContain("big.png");
  });

  it("cancel aborts the upload, leaves no placeholder, no content and no message", async () => {
    const { editor, uploads, onAttachmentError } = setup();
    paste(editor, [file("big.png", "image/png")]);
    fireEvent.click(editor.view.dom.querySelector(`${PLACEHOLDER} button`) as HTMLButtonElement);
    expect(uploads[0].signal.aborted).toBe(true);
    expect(editor.view.dom.querySelector(PLACEHOLDER)).toBeNull();
    uploads[0].resolve({ id: UUID_A, kind: "image" }); // a late answer is ignored
    await new Promise((r) => setTimeout(r, 20));
    expect(markdownOf(editor).trim()).toBe("");
    expect(onAttachmentError).not.toHaveBeenCalled();
  });

  it("drop of an image uploads at the drop position and keeps the text", async () => {
    const { editor, uploads } = setup({}, "hello");
    const { handled, event } = drop(editor, [file("dropped.webp", "image/webp")]);
    expect(handled).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    uploads[0].resolve({ id: UUID_A, kind: "image" });
    await waitFor(() => expect(markdownOf(editor)).toContain(`![dropped.webp](kb-attachment:${UUID_A})`));
    expect(markdownOf(editor)).toContain("hello");
  });

  it("a file becomes a link, with the name cleaned by the service label", async () => {
    const { editor, uploads } = setup();
    paste(editor, [file("<b>Q3</b>[x]\u{202e}report.pdf", "application/pdf")]);
    uploads[0].resolve({ id: UUID_B, kind: "file" });
    await waitFor(() => expect(markdownOf(editor)).toContain(`](kb-attachment:${UUID_B})`));
    const md = markdownOf(editor);
    expect(md).toMatch(new RegExp(`^\\[bQ3/bx report\\.pdf\\]\\(kb-attachment:${UUID_B}\\)`));
    expect(md).not.toContain("<");
    expect(inspectKbMarkdown(md)).toEqual([]);
  });

  it.each([
    ["an unsupported type", file("a.zip", "application/zip"), "type"],
    ["an image over 10 MiB", file("a.png", "image/png", 10 * 1024 * 1024 + 1), "imageSize"],
    ["a file over 25 MiB", file("a.pdf", "application/pdf", 25 * 1024 * 1024 + 1), "fileSize"],
    ["an empty file", file("a.txt", "text/plain", 0), "empty"],
  ])("rejects %s with the service reason and sends nothing", (_name, f, reason) => {
    const { editor, uploads, onAttachmentError } = setup();
    paste(editor, [f]);
    expect(onAttachmentError).toHaveBeenCalledWith({ type: "rejected", file: f, reason });
    expect(uploads).toHaveLength(0);
    expect(editor.view.dom.querySelector(PLACEHOLDER)).toBeNull();
  });

  it("an upload failure removes the placeholder and is surfaced through onAttachmentError; a retry then works", async () => {
    const { editor, uploads, onAttachmentError } = setup();
    const first = file("a.png", "image/png");
    paste(editor, [first]);
    const failure = Object.assign(new Error("SERVER TEXT"), { status: 422 });
    uploads[0].reject(failure);
    await waitFor(() => expect(onAttachmentError).toHaveBeenCalledTimes(1));
    expect(onAttachmentError).toHaveBeenCalledWith({ type: "upload", file: first, error: failure });
    expect(editor.view.dom.querySelector(PLACEHOLDER)).toBeNull();
    expect(markdownOf(editor).trim()).toBe("");

    paste(editor, [first]);
    expect(uploads).toHaveLength(2);
    uploads[1].resolve({ id: UUID_A, kind: "image" });
    await waitFor(() => expect(markdownOf(editor)).toContain(`kb-attachment:${UUID_A}`));
    expect(onAttachmentError).toHaveBeenCalledTimes(1);
  });

  it("a plan-limit refusal removes the placeholder and passes the untouched error to the host once per failure (ALY-239.6)", async () => {
    const { editor, uploads, onAttachmentError } = setup();
    const a = file("a.png", "image/png");
    const b = file("b.png", "image/png");
    const refusal = Object.assign(new Error("Plan limit reached"), {
      status: 403,
      serverCode: "PLAN_LIMIT_REACHED",
      details: { feature: "storage_mb", limit: 500, current: 498 },
    });
    paste(editor, [a, b]);
    expect(editor.view.dom.querySelectorAll(PLACEHOLDER).length).toBeGreaterThan(0);
    uploads[0].reject(refusal);
    uploads[1].reject(refusal);
    await waitFor(() => expect(onAttachmentError).toHaveBeenCalledTimes(2));
    expect(onAttachmentError).toHaveBeenNthCalledWith(1, { type: "upload", file: a, error: refusal });
    expect(onAttachmentError).toHaveBeenNthCalledWith(2, { type: "upload", file: b, error: refusal });
    expect(editor.view.dom.querySelector(PLACEHOLDER)).toBeNull();
    expect(markdownOf(editor).trim()).toBe("");
  });

  it("a rejection the service calls aborted is not reported", async () => {
    const { editor, uploads, onAttachmentError } = setup();
    paste(editor, [file("a.png", "image/png")]);
    uploads[0].reject(Object.assign(new Error("x"), { name: "AbortError" }));
    await waitFor(() => expect(editor.view.dom.querySelector(PLACEHOLDER)).toBeNull());
    expect(onAttachmentError).not.toHaveBeenCalled();
  });

  it("readers never upload: paste, drop and the commands refuse (canWrite false, or a locked editor)", () => {
    const readonly = setup({ canWrite: () => false });
    expect(paste(readonly.editor, [file("a.png", "image/png")]).handled).toBe(false);
    expect(drop(readonly.editor, [file("a.png", "image/png")]).handled).toBe(false);
    expect(readonly.editor.commands.insertAttachment()).toBe(false);
    expect(readonly.editor.commands.uploadAttachments([file("a.png", "image/png")])).toBe(false);

    const staticFalse = setup({ canWrite: false });
    expect(paste(staticFalse.editor, [file("a.png", "image/png")]).handled).toBe(false);

    const locked = setup();
    locked.editor.setEditable(false);
    expect(paste(locked.editor, [file("a.png", "image/png")]).handled).toBe(false);
    expect(readonly.uploads.length + staticFalse.uploads.length + locked.uploads.length).toBe(0);
  });

  it("rich clipboard content (HTML) is pasted as content, not uploaded", () => {
    const { editor, uploads } = setup();
    const sheet = "<table><tbody><tr><td>Q1</td><td>10</td></tr></tbody></table>";
    expect(paste(editor, [file("table.png", "image/png")], ["text/plain", "text/html", "Files"], sheet).handled).toBe(false);
    expect(paste(editor, [file("t.png", "image/png")], ["text/html", "Files"], '<p>some text</p><img src="https://x/y.png">').handled).toBe(false);
    expect(uploads).toHaveLength(0);
  });

  it("a copied web image (html is only an <img> wrapper) is uploaded", () => {
    const { editor, uploads } = setup();
    const html = '<meta charset="utf-8"><img src="https://x.example/y.png" alt="">';
    expect(paste(editor, [file("y.png", "image/png")], ["text/html", "Files"], html).handled).toBe(true);
    expect(uploads).toHaveLength(1);
  });

  it("detects real clipboard content in html", () => {
    expect(kbClipboardHtmlHasContent("")).toBe(false);
    expect(kbClipboardHtmlHasContent('<html><body><!--StartFragment--><img src="https://x/y.png"><!--EndFragment--></body></html>')).toBe(false);
    expect(kbClipboardHtmlHasContent('<a href="https://x"><img src="https://x/y.png"></a>')).toBe(false);
    expect(kbClipboardHtmlHasContent('<img src="a"> caption')).toBe(true);
    expect(kbClipboardHtmlHasContent("<table><tr><td></td></tr></table>")).toBe(true);
    expect(kbClipboardHtmlHasContent('<ul><li><img src="a"></li></ul>')).toBe(true);
  });

  it("inserts several files in selection order, whatever order they finish in", async () => {
    const { editor, uploads } = setup();
    paste(editor, [file("first.png", "image/png"), file("second.png", "image/png")]);
    expect(uploads).toHaveLength(2);
    uploads[1].resolve({ id: UUID_B, kind: "image" });
    await new Promise((r) => setTimeout(r, 20));
    expect(markdownOf(editor)).not.toContain("kb-attachment");
    uploads[0].resolve({ id: UUID_A, kind: "image" });
    await waitFor(() => expect(markdownOf(editor)).toContain(`kb-attachment:${UUID_B}`));
    const md = markdownOf(editor);
    expect(md.indexOf(`kb-attachment:${UUID_A}`)).toBeGreaterThanOrEqual(0);
    expect(md.indexOf(`kb-attachment:${UUID_A}`)).toBeLessThan(md.indexOf(`kb-attachment:${UUID_B}`));
  });

  it("keeps the insertion point while the user types during the upload", async () => {
    const { editor, uploads } = setup({}, "hello world");
    editor.commands.setTextSelection(7);
    paste(editor, [file("p.png", "image/png")]);
    editor.view.dispatch(editor.state.tr.insertText("AAA", 1));
    uploads[0].resolve({ id: UUID_A, kind: "image" });
    await waitFor(() => expect(markdownOf(editor)).toContain("kb-attachment:"));
    const md = markdownOf(editor);
    expect(md.indexOf("AAAhello")).toBeGreaterThanOrEqual(0);
    expect(md.indexOf("AAAhello")).toBeLessThan(md.indexOf("!["));
    expect(md.indexOf("![")).toBeLessThan(md.indexOf("world"));
  });

  it("a paste without files is left to the editor", () => {
    const { editor } = setup();
    expect(paste(editor, [], ["text/plain"]).handled).toBe(false);
  });

  it("insertAttachment opens a picker limited to the kind and uploads the chosen files", async () => {
    const { editor, uploads } = setup();
    const inputs: HTMLInputElement[] = [];
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      inputs.push(this);
    });
    expect(editor.commands.insertAttachment({ kind: "image" })).toBe(true);
    expect(inputs[0].type).toBe("file");
    expect(inputs[0].accept).toBe("image/png,image/jpeg,image/webp,image/gif");
    Object.defineProperty(inputs[0], "files", { value: [file("picked.png", "image/png")] });
    fireEvent.change(inputs[0]);
    expect(uploads).toHaveLength(1);
    uploads[0].resolve({ id: UUID_A, kind: "image" });
    await waitFor(() => expect(markdownOf(editor)).toContain(`![picked.png](kb-attachment:${UUID_A})`));

    expect(editor.commands.insertAttachment({ kind: "file" })).toBe(true);
    expect(inputs[1].accept).toBe("application/pdf,text/plain,text/csv");
  });

  it("a destroyed editor aborts the uploads in flight", () => {
    const { editor, uploads } = setup();
    paste(editor, [file("a.png", "image/png")]);
    editor.destroy();
    expect(uploads[0].signal.aborted).toBe(true);
  });

  it("without an attachments service no command, no upload and no image or file slash item exists", () => {
    const editor = makeKbEditor({ services: { resolver: { url: vi.fn() } } });
    expect(editor.commands.insertAttachment).toBeUndefined();
    expect(paste(editor, [file("a.png", "image/png")]).handled).toBe(false);
  });
});

describe("kb editor image NodeView (AC-09, BR-09)", () => {
  it("renders an inert slot, signs through the injected resolver when it scrolls into view, mounts only the signed URL", async () => {
    const { editor, resolver } = setup({}, `![chart](kb-attachment:${UUID_A})\n`);
    const slot = editor.view.dom.querySelector(`span[data-kb-attachment-image="${UUID_A}"]`) as HTMLElement;
    expect(slot).not.toBeNull();
    expect(slot.getAttribute("aria-label")).toBe("chart");
    expect(editor.view.dom.querySelector("img")).toBeNull();
    await new Promise((r) => setTimeout(r, 40));
    expect(resolver.url).not.toHaveBeenCalled();

    act(() => FakeIntersectionObserver.intersect(slot));
    await waitFor(() => expect(editor.view.dom.querySelector("img")).not.toBeNull());
    const img = editor.view.dom.querySelector("img") as HTMLImageElement;
    expect(resolver.url).toHaveBeenCalledWith(UUID_A, { fresh: false });
    expect(img.getAttribute("src")).toBe(SIGNED);
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.getAttribute("alt")).toBe("chart");
    expect(markdownOf(editor)).toContain(`![chart](kb-attachment:${UUID_A})`);
    expect(markdownOf(editor)).not.toContain("signed.example");
  });

  it("a signing failure shows a failed state with a retry that asks for a fresh URL", async () => {
    const { editor, resolver } = setup({}, `![chart](kb-attachment:${UUID_A})\n`);
    resolver.url.mockRejectedValueOnce(new Error("sign"));
    const slot = editor.view.dom.querySelector(`span[data-kb-attachment-image="${UUID_A}"]`) as HTMLElement;
    act(() => FakeIntersectionObserver.intersect(slot));
    const failed = await waitFor(() => {
      const el = editor.view.dom.querySelector('[data-kb-state="failed"]') as HTMLElement;
      expect(el).not.toBeNull();
      return el;
    });
    expect(failed.textContent).toContain(kbStrings.attachments.image.failed);
    fireEvent.click(failed.querySelector("button") as HTMLButtonElement);
    await waitFor(() => expect(editor.view.dom.querySelector("img")).not.toBeNull());
    expect(resolver.url).toHaveBeenLastCalledWith(UUID_A, { fresh: true });
  });

  it("a signed URL that is not https (or local http) is never mounted", async () => {
    const { editor, resolver } = setup({}, `![x](kb-attachment:${UUID_A})\n`);
    resolver.url.mockResolvedValueOnce("javascript:alert(1)");
    const slot = editor.view.dom.querySelector(`span[data-kb-attachment-image="${UUID_A}"]`) as HTMLElement;
    act(() => FakeIntersectionObserver.intersect(slot));
    await waitFor(() => expect(editor.view.dom.querySelector('[data-kb-state="failed"]')).not.toBeNull());
    expect(editor.view.dom.querySelector("img")).toBeNull();
  });

  it("a remote image is never mounted as an element and nothing is signed", async () => {
    const { editor, resolver } = setup({}, "![x](https://evil.example/p.png)\n");
    await new Promise((r) => setTimeout(r, 40));
    expect(editor.view.dom.querySelector("img:not(.ProseMirror-separator)")).toBeNull();
    expect(resolver.url).not.toHaveBeenCalled();
    expect(markdownOf(editor)).toContain("![x](https://evil.example/p.png)");
  });

  it("an image without a resolver stays inert alt text", async () => {
    const editor = makeKbEditor({ content: `![chart](kb-attachment:${UUID_A})\n` });
    const slot = editor.view.dom.querySelector(`span[data-kb-attachment-image="${UUID_A}"]`) as HTMLElement;
    act(() => FakeIntersectionObserver.intersect(slot));
    await new Promise((r) => setTimeout(r, 20));
    expect(editor.view.dom.querySelector("img")).toBeNull();
  });
});

describe("kb editor file links", () => {
  it("Ctrl/Cmd+click on an attachment link opens it through the service; a plain click does not", async () => {
    const { editor, service } = (() => {
      const attachments = fakeAttachments();
      const e = makeKbEditor({ content: `[report](kb-attachment:${UUID_B})\n`, services: { attachments: attachments.service } });
      return { editor: e, service: attachments.service };
    })();
    const anchor = editor.view.dom.querySelector("a") as HTMLAnchorElement;
    expect(anchor.getAttribute("href")).toBe(`kb-attachment:${UUID_B}`);
    const plain = { target: anchor, metaKey: false, ctrlKey: false, preventDefault: vi.fn() } as unknown as MouseEvent;
    expect(editor.view.someProp("handleClick", (f) => f(editor.view, 1, plain))).not.toBe(true);
    const withCtrl = { target: anchor, metaKey: false, ctrlKey: true, preventDefault: vi.fn() } as unknown as MouseEvent;
    expect(editor.view.someProp("handleClick", (f) => f(editor.view, 1, withCtrl))).toBe(true);
    expect(service.openAttachment).toHaveBeenCalledWith(UUID_B);
  });

  it("an attachment that cannot be opened is reported through onAttachmentError", async () => {
    const onAttachmentError = vi.fn();
    const failure = new Error("sign");
    const attachments = fakeAttachments({ openAttachment: vi.fn().mockRejectedValue(failure) });
    const editor = makeKbEditor({ content: `[report](kb-attachment:${UUID_B})\n`, services: { attachments: attachments.service, onAttachmentError } });
    const anchor = editor.view.dom.querySelector("a") as HTMLAnchorElement;
    const withMeta = { target: anchor, metaKey: true, ctrlKey: false, preventDefault: vi.fn() } as unknown as MouseEvent;
    editor.view.someProp("handleClick", (f) => f(editor.view, 1, withMeta));
    await waitFor(() => expect(onAttachmentError).toHaveBeenCalledWith({ type: "open", id: UUID_B, error: failure }));
  });
});
