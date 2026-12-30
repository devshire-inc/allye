import { act, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { focusEditor, mountEditor, typeText } from "./editor-harness";
import { fakeAttachments } from "./kb-harness";

// Strict images by default (ALY-73.25; AC-02, AC-09, BR-09): opening an editor never fetches an image. `base`
// renders every image node as inert alt text, `images="trusted"` keeps the stock <img>, the kb preset keeps its
// attachments view and ignores the option.

const MARKDOWN = [
  "![remote](https://evil.example/a.png)",
  "![inline](data:image/png;base64,AAAA)",
  "![rel](./local.png)",
  "![](https://evil.example/noalt.png)",
  "",
].join("\n\n");

/** Spies on every way a browser could start an image request. */
function watchNetwork() {
  const created: string[] = [];
  const RealImage = window.Image;
  vi.stubGlobal(
    "Image",
    function ImageSpy(this: unknown, ...args: ConstructorParameters<typeof Image>) {
      created.push("new Image");
      return new RealImage(...args);
    },
  );
  const srcSet = vi.spyOn(HTMLImageElement.prototype, "src", "set");
  const fetchSpy = vi.fn(() => Promise.reject(new Error("blocked")));
  vi.stubGlobal("fetch", fetchSpy);
  const open = vi.spyOn(XMLHttpRequest.prototype, "open");
  return { created, srcSet, fetchSpy, open };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Editor images default (strict)", () => {
  it("renders alt text (a base64 src is never an image node), never an <img>, and starts no request on open", async () => {
    const net = watchNetwork();
    const { container, editor } = await mountEditor(MARKDOWN);
    expect(editor.view.dom.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    const views = [...container.querySelectorAll('[role="img"]')];
    expect(views.map((node) => node.textContent)).toEqual(["remote", "rel", "image"]);
    expect(views[2]?.getAttribute("aria-label")).toBe("Image");
    expect(net.created).toEqual([]);
    expect(net.srcSet).not.toHaveBeenCalled();
    expect(net.fetchSpy).not.toHaveBeenCalled();
    expect(net.open).not.toHaveBeenCalled();
  });

  it("keeps the nodes and their src: the markdown round-trips after an unrelated edit", async () => {
    const { editor, onChange } = await mountEditor(MARKDOWN);
    focusEditor(editor);
    typeText(editor, "x");
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const out = String(onChange.mock.calls.at(-1)?.[0]);
    expect(out).toContain("![remote](https://evil.example/a.png)");
    expect(out).toContain("![rel](./local.png)");
    expect(out).toContain("![](https://evil.example/noalt.png)");
    // The schema never makes an image node of a base64 src (allowBase64 false), under both policies.
    expect(out).not.toContain("data:image");
  });

  it("is strict when `images` is explicitly strict, too", async () => {
    const { container } = await mountEditor(MARKDOWN, { images: "strict" });
    expect(container.querySelectorAll("img")).toHaveLength(0);
  });

  it("registers the extension once, under the base preset only", async () => {
    const { editor } = await mountEditor("x");
    expect(editor.extensionManager.extensions.filter((e) => e.name === "editorStrictImages")).toHaveLength(1);
  });
});

describe("managed references in the strict editor (ALY-220, AC-10, BR-04)", () => {
  it("renders `![alt](/api/storage/<uuid>)` as inert alt text and starts no request", async () => {
    const net = watchNetwork();
    const ref = "/api/storage/0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10";
    const { container, editor } = await mountEditor(`![shot](${ref})\n`);
    expect(editor.view.dom.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect([...container.querySelectorAll('[role="img"]')].map((node) => node.textContent)).toEqual(["shot"]);
    expect(net.created).toEqual([]);
    expect(net.srcSet).not.toHaveBeenCalled();
    expect(net.fetchSpy).not.toHaveBeenCalled();
    expect(net.open).not.toHaveBeenCalled();
  });
});

describe("Editor images trusted", () => {
  it("keeps the stock <img> for an image of the app only: one of another host is inert and starts no request (ALY-368)", async () => {
    const net = watchNetwork();
    const { container, editor } = await mountEditor(MARKDOWN, { images: "trusted" });
    const srcs = [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    expect(srcs).toEqual(["./local.png"]);
    expect(container.querySelector("img")?.className).toContain("max-w-full");
    expect([...container.querySelectorAll('[data-editor-image="inert"]')].map((node) => node.textContent)).toEqual(["remote", "image"]);
    expect(net.created).toEqual([]);
    expect(net.srcSet).not.toHaveBeenCalled();
    expect(editor.getMarkdown()).toContain("![remote](https://evil.example/a.png)");
    expect(editor.extensionManager.extensions.map((e) => e.name)).not.toContain("editorStrictImages");
  });
});

describe("kb preset ignores `images`", () => {
  it.each(["strict", "trusted"] as const)("keeps the attachments view as the only image view (%s)", async (images) => {
    const { editor } = await mountEditor("![a](kb-attachment:00000000-0000-4000-8000-000000000001)\n", {
      preset: "kb",
      images,
      services: { attachments: fakeAttachments().service },
    });
    const names = editor.extensionManager.extensions.map((e) => e.name);
    expect(names).toContain("v2KbAttachments");
    expect(names).not.toContain("editorStrictImages");
    await waitFor(() => expect(editor.view.dom.querySelector("[data-kb-attachment-image]")).not.toBeNull());
    expect(editor.view.dom.querySelector("[data-editor-image]")).toBeNull();
  });
});

describe("uploads still go through the service guards", () => {
  it("does not preload a managed reference returned by the upload (ALY-220, AC-06)", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: vi.fn() }));
    const net = watchNetwork();
    const ref = "/api/storage/0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10";
    const upload = vi.fn(async () => ref);
    const { editor } = await mountEditor("", { services: { upload } });
    const file = new File(["x"], "shot.png", { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [], getData: () => "" } });
    act(() => void editor.view.dom.dispatchEvent(event));
    await waitFor(() => expect(editor.getMarkdown()).toContain(ref));
    expect(net.created).toEqual([]);
    expect(net.srcSet).not.toHaveBeenCalledWith(ref);
    expect(net.fetchSpy).not.toHaveBeenCalled();
  });

  it("a pasted image file is uploaded through services.upload, not fetched", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: vi.fn() }));
    const upload = vi.fn(() => new Promise<string>(() => undefined));
    const { editor } = await mountEditor("", { services: { upload } });
    const file = new File(["x"], "shot.png", { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [], getData: () => "" } });
    act(() => void editor.view.dom.dispatchEvent(event));
    await waitFor(() => expect(upload).toHaveBeenCalledWith(file));
    // The blob preview is an inert node too, and the file was not turned into base64.
    expect(editor.getHTML()).not.toContain("data:");
    await waitFor(() => expect(editor.view.dom.querySelector('[role="img"]')).not.toBeNull());
    expect(editor.view.dom.querySelectorAll("img")).toHaveLength(0);
  });
});
