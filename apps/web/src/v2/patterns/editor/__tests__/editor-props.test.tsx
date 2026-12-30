import { act, fireEvent, waitFor } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Editor } from "../Editor";
import { focusEditor, md, mountEditor, typeText, typeThroughRules } from "./editor-harness";

// Props contract of the v2 Editor (ALY-73.14; AC-02, BR-03, D-07): modes, readOnly, onEditorReady, placeholder,
// data-* passthrough, menus slot, stable serialization, upload guard, focus helpers, input rules and shortcuts.

afterEach(() => vi.restoreAllMocks());

describe("Editor stable serialization and the editor handle", () => {
  it("saves anchors unescaped on Cmd+S and exposes the editor once", async () => {
    const onSave = vi.fn();
    const onEditorReady = vi.fn();
    const { editor } = await mountEditor("- [AC-01] one\n", { onSave, onEditorReady });
    await waitFor(() => expect(onEditorReady).toHaveBeenCalledTimes(1));
    expect(onEditorReady).toHaveBeenCalledWith(editor);
    fireEvent.keyDown(editor.view.dom, { key: "s", metaKey: true });
    expect(onSave).toHaveBeenCalledWith("- [AC-01] one\n");
  });

  it("emits through the stable serializer (headings 1-6, `-` bullets, one trailing newline)", async () => {
    const { editor, onChange } = await mountEditor("");
    act(() => {
      editor.commands.setContent("* a\n* b\n\n###### six\n", { emitUpdate: true, contentType: "markdown" });
    });
    expect(onChange).toHaveBeenLastCalledWith("- a\n- b\n\n###### six\n");
  });
});

describe("Editor modes", () => {
  it("controlled: applies an external value", async () => {
    const { editor, rerender } = await mountEditor("one\n", { mode: "controlled" });
    rerender(<Editor value={"two\n"} mode="controlled" />);
    expect(md(editor)).toBe("two\n");
  });

  it("uncontrolled: seeds once from value and never applies or echoes a later value", async () => {
    const { editor, rerender, onChange } = await mountEditor("seed\n", { mode: "uncontrolled" });
    expect(md(editor)).toBe("seed\n");
    rerender(<Editor value={"other\n"} mode="uncontrolled" onChange={onChange} />);
    expect(md(editor)).toBe("seed\n");
    expect(onChange).not.toHaveBeenCalled();
    focusEditor(editor);
    typeText(editor, "!");
    expect(onChange).toHaveBeenLastCalledWith("seed!\n");
    rerender(<Editor value={"seed!\n"} mode="uncontrolled" onChange={onChange} />);
    expect(md(editor)).toBe("seed!\n");
  });

  it("defaults to controlled", async () => {
    const { editor, rerender } = await mountEditor("one\n");
    rerender(<Editor value={"two\n"} />);
    expect(md(editor)).toBe("two\n");
  });
});

describe("Editor readOnly", () => {
  it("is not editable, emits nothing and ignores Cmd+S", async () => {
    const onSave = vi.fn();
    const { editor, onChange } = await mountEditor("fixed", { readOnly: true, onSave });
    expect(editor.isEditable).toBe(false);
    expect(editor.view.dom.getAttribute("contenteditable")).toBe("false");
    fireEvent.keyDown(editor.view.dom, { key: "s", metaKey: true });
    expect(onSave).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("toggles to editable and back without recreating the editor", async () => {
    const created: TiptapEditor[] = [];
    const { editor, rerender } = await mountEditor("x", { readOnly: true, onEditorReady: (e) => created.push(e) });
    rerender(<Editor value="x" readOnly={false} onEditorReady={(e) => created.push(e)} />);
    await waitFor(() => expect(editor.isEditable).toBe(true));
    rerender(<Editor value="x" readOnly onEditorReady={(e) => created.push(e)} />);
    await waitFor(() => expect(editor.isEditable).toBe(false));
    expect(new Set(created).size).toBe(1);
  });
});

describe("Editor root", () => {
  it("renders the data-ay-editor root with the surface classes, className and a data-* passthrough", async () => {
    const { container } = await mountEditor("x", {
      className: "extra-class",
      "data-kb-page-content": "",
      "data-testid": "root",
    } as never);
    const root = container.querySelector('[data-ay-editor="editor"]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.classList.contains("ay-editor")).toBe(true);
    expect(root.classList.contains("extra-class")).toBe(true);
    expect(root.hasAttribute("data-kb-page-content")).toBe(true);
    expect(root.getAttribute("data-testid")).toBe("root");
    expect(root.querySelector(".ProseMirror")).not.toBeNull();
  });

  it("shows the placeholder on an empty document", async () => {
    const { container } = await mountEditor("", { placeholder: "Write something" });
    const empty = container.querySelector("p[data-placeholder]");
    expect(empty?.getAttribute("data-placeholder")).toBe("Write something");
  });

  it("renders the menus slot with the live editor and leaves it empty by default", async () => {
    const { container } = await mountEditor("x");
    expect(container.querySelector('[data-ay-editor="editor"]')?.children.length).toBe(1);
    const seen: Array<TiptapEditor | null> = [];
    const { container: withMenus } = await mountEditor("x", {
      menus: (editor) => {
        seen.push(editor);
        return <div data-menus="" />;
      },
    });
    expect(withMenus.querySelector("[data-menus]")).not.toBeNull();
    expect(seen.at(-1)).not.toBeNull();
  });

  it("appends extra extensions once (the slot of the menus' plugins)", async () => {
    const { Extension } = await import("@tiptap/core");
    const marker = Extension.create({ name: "slotMarker" });
    const { editor } = await mountEditor("x", { extensions: [marker] });
    expect(editor.extensionManager.extensions.some((e) => e.name === "slotMarker")).toBe(true);
  });
});

/** jsdom never loads images: the preload of an uploaded URL would wait forever. */
function stubImageLoading() {
  class LoadingImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("Image", LoadingImage);
}

describe("Editor image paste/drop guard (no upload service, never base64)", () => {
  const file = () => new File(["x"], "pic.png", { type: "image/png" });
  const pasteEvent = (files: File[]) => {
    const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    event.clipboardData = { files, getData: () => "", items: [], types: ["Files"] };
    return event;
  };
  const dropEvent = (files: File[]) => {
    const event = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    event.dataTransfer = { files, getData: () => "", types: ["Files"] };
    return event;
  };

  it("without services.upload a pasted or dropped file is ignored (default prevented, nothing inserted, no base64)", async () => {
    const { editor, onChange } = await mountEditor("");
    const paste = pasteEvent([file()]);
    act(() => {
      editor.view.dom.dispatchEvent(paste);
    });
    expect(paste.defaultPrevented).toBe(true);
    // jsdom has no layout, so ProseMirror cannot resolve the drop position: the drop prop is called directly.
    const drop = dropEvent([file()]);
    expect(editor.view.someProp("handleDrop", (f) => f(editor.view, drop as unknown as DragEvent, null as never, false))).toBe(true);
    expect(drop.defaultPrevented).toBe(true);
    expect(JSON.stringify(editor.getJSON())).not.toContain('"image"');
    expect(md(editor)).not.toContain("data:");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("with services.upload an image is inserted as a blob preview, then swapped to the uploaded URL", async () => {
    stubImageLoading();
    const create = vi.fn(() => "blob:preview-1");
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
    let resolveUpload: (url: string) => void = () => undefined;
    const upload = vi.fn(() => new Promise<string>((resolve) => (resolveUpload = resolve)));
    const { editor } = await mountEditor("", { services: { upload } });
    act(() => {
      editor.view.dom.dispatchEvent(pasteEvent([file()]));
    });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(editor.getJSON())).toContain("blob:preview-1");
    await act(async () => {
      resolveUpload("https://cdn.example/pic.png");
    });
    await waitFor(() => expect(JSON.stringify(editor.getJSON())).toContain("https://cdn.example/pic.png"));
    expect(JSON.stringify(editor.getJSON())).not.toContain("blob:");
    expect(revoke).toHaveBeenCalledWith("blob:preview-1");
    vi.unstubAllGlobals();
  });

  it("a failed upload removes the preview and reports through services.onUploadError", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview-2", revokeObjectURL: vi.fn() }));
    const onUploadError = vi.fn();
    const upload = vi.fn(() => Promise.reject(new Error("nope")));
    const { editor } = await mountEditor("", { services: { upload, onUploadError } });
    act(() => {
      editor.view.dom.dispatchEvent(pasteEvent([file()]));
    });
    await waitFor(() => expect(onUploadError).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(editor.getJSON())).not.toContain("blob:");
    vi.unstubAllGlobals();
  });

  it("an upload result that is a data: URL is refused like a failure (never base64)", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview-3", revokeObjectURL: vi.fn() }));
    const onUploadError = vi.fn();
    const upload = vi.fn(() => Promise.resolve("data:image/png;base64,AAAA"));
    const { editor } = await mountEditor("", { services: { upload, onUploadError } });
    act(() => {
      editor.view.dom.dispatchEvent(pasteEvent([file()]));
    });
    await waitFor(() => expect(onUploadError).toHaveBeenCalledTimes(1));
    expect(md(editor)).not.toContain("data:");
    vi.unstubAllGlobals();
  });
});

describe("Editor focus helpers", () => {
  it("autoFocus puts the caret in the editor at the end", async () => {
    const { editor } = await mountEditor("hello", { autoFocus: true });
    await waitFor(() => expect(editor.isFocused).toBe(true));
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
  });

  it("autoFocus sends the focus back when it falls to <body> (a trap), until the user acts", async () => {
    const { editor } = await mountEditor("hello", { autoFocus: true });
    await waitFor(() => expect(editor.isFocused).toBe(true));
    act(() => (document.activeElement as HTMLElement).blur());
    await waitFor(() => expect(editor.isFocused).toBe(true));
    fireEvent.pointerDown(document.body);
    act(() => (document.activeElement as HTMLElement).blur());
    await Promise.resolve();
    expect(editor.isFocused).toBe(false);
  });

  it("does not take the focus without autoFocus", async () => {
    const { editor } = await mountEditor("hello");
    expect(editor.isFocused).toBe(false);
  });
});

describe("Editor input rules and shortcuts", () => {
  const rules: Array<[string, string, string]> = [
    ["# ", "h1", "heading"],
    ["- ", "bullet", "bulletList"],
    ["1. ", "ordered", "orderedList"],
    ["[ ] ", "task", "taskList"],
    ["> ", "quote", "blockquote"],
    ["``` ", "code", "codeBlock"],
  ];
  for (const [trigger, , node] of rules) {
    it(`"${trigger.trim()}" at the start of a line becomes a ${node}`, async () => {
      const { editor } = await mountEditor("");
      focusEditor(editor);
      typeThroughRules(editor, trigger);
      expect(JSON.stringify(editor.getJSON())).toContain(`"type":"${node}"`);
    });
  }

  it('"---" becomes a horizontal rule', async () => {
    const { editor } = await mountEditor("para");
    focusEditor(editor);
    act(() => {
      editor.commands.splitBlock();
    });
    typeThroughRules(editor, "---");
    expect(JSON.stringify(editor.getJSON())).toContain('"type":"horizontalRule"');
  });

  it("Cmd+B, Cmd+I and Cmd+E toggle bold, italic and code", async () => {
    const { editor } = await mountEditor("word\n");
    act(() => {
      editor.commands.selectAll();
    });
    const press = (key: string) => {
      const handled = editor.view.someProp("handleKeyDown", (f) => f(editor.view, new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true })));
      return handled;
    };
    act(() => void press("b"));
    expect(md(editor)).toBe("**word**\n");
    act(() => void press("b"));
    act(() => void press("i"));
    expect(md(editor)).toBe("*word*\n");
    act(() => void press("i"));
    act(() => void press("e"));
    expect(md(editor)).toBe("`word`\n");
  });

  it("Cmd+Enter inside a code block leaves it", async () => {
    const { editor } = await mountEditor("```\ncode\n```");
    act(() => {
      editor.commands.focus("end");
      editor.commands.setTextSelection(3);
    });
    const handled = editor.view.someProp("handleKeyDown", (f) =>
      f(editor.view, new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })),
    );
    expect(handled).toBe(true);
    expect(editor.state.doc.lastChild?.type.name).toBe("paragraph");
  });
});

describe("Editor unmount", () => {
  it("destroys the ProseMirror view", async () => {
    const { editor, unmount } = await mountEditor("x");
    unmount();
    await waitFor(() => expect(editor.isDestroyed).toBe(true));
  });
});
