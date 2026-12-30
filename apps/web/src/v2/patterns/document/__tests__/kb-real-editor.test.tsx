import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeKbPageLinkPicker } from "@/components/kb/editor/page-links";
import { kbStrings } from "@/lib/kb-strings";
import { Document } from "@v2/patterns";

import { fakeAttachments, installIntersectionObserver, UUID_A } from "../../editor/__tests__/kb-harness";
import { typeThroughRules } from "../../editor/__tests__/editor-harness";
import { DocumentBody } from "../DocumentBody";
import { EDITOR_FLOATING_CONTROL_SELECTOR } from "../editor-controls";

// Document with the REAL editor and the kb preset (ALY-73.21; AC-02, D-07): the kb preset's attachments image view is
// the only image view (the Document's strict images are not applied), and the `[[` picker is a floating control of the
// editor (focus moving into it never reports a blur, so the mobile dock cannot flicker).

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

beforeAll(() => import("@v2/patterns/document/editor-module"), 20_000);
beforeEach(() => installIntersectionObserver());
afterEach(() => act(() => closeKbPageLinkPicker()));
const SLOW = { timeout: 10_000 };

async function liveEditor(container: HTMLElement): Promise<Editor> {
  const root = await waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror");
    expect(element?.editor).toBeDefined();
    return element as HTMLElement & { editor: Editor };
  }, SLOW);
  return root.editor;
}

describe("Document with the kb preset, real editor", () => {
  it("mounts the kb extensions and uses the attachments image view only (no strict images), with a kb policy object", async () => {
    const { service } = fakeAttachments();
    const resolver = { url: vi.fn(async () => "https://signed.example/a") };
    const { container } = render(
      <Document
        title="Page"
        icon={{ text: "P" }}
        value={`![shot](kb-attachment:${UUID_A})\n`}
        onChange={vi.fn()}
        preset="kb"
        kb={{ pageHref: () => "#" }}
        services={{ attachments: service, resolver }}
      />,
    );
    const editor = await liveEditor(container);
    const names = editor.extensionManager.extensions.map((extension) => extension.name);
    expect(names).toContain("v2KbAttachments");
    expect(names).not.toContain("editorStrictImages");
    await waitFor(() => expect(container.querySelector("[data-kb-attachment-image]")).not.toBeNull(), SLOW);
    expect(container.querySelector("[data-editor-image]")).toBeNull();
    const imageViews = editor.view.props.nodeViews ?? {};
    expect(Object.keys(imageViews)).not.toContain("editorStrictImages");
  });

  it("still applies the strict images under the base preset (unchanged)", async () => {
    const { container } = render(
      <Document title="Doc" icon={{ text: "D" }} value="![x](https://evil.example/x.png)" onChange={vi.fn()} />,
    );
    const editor = await liveEditor(container);
    expect(editor.extensionManager.extensions.map((e) => e.name)).toContain("editorStrictImages");
  });

  it("calls onSave after flushing the pending change on Cmd+S", async () => {
    const calls: string[] = [];
    const { container } = render(
      <Document
        title="Doc"
        icon={{ text: "D" }}
        value="Body"
        onChange={() => calls.push("change")}
        onSave={() => {
          calls.push("save");
        }}
        changeDebounceMs={5_000}
      />,
    );
    const editor = await liveEditor(container);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("!", editor.state.doc.content.size - 1));
    });
    expect(calls).toEqual([]);
    fireEvent.keyDown(editor.view.dom, { key: "s", ctrlKey: true });
    expect(calls).toEqual(["change", "save"]);
  });
});

describe("Document focus with the page link picker", () => {
  it("lists the picker marker among the floating controls", () => {
    expect(EDITOR_FLOATING_CONTROL_SELECTOR).toContain("[data-kb-page-link-picker]");
  });

  it("keeps the editing focus (no false report) when focus moves from ProseMirror into the [[ picker search input", async () => {
    const onEditorFocusChange = vi.fn();
    const services = { searchPages: vi.fn(async () => []) };
    const { container } = render(
      <div>
        <DocumentBody value="" readOnly={false} onChange={vi.fn()} preset="kb" services={services} onEditorFocusChange={onEditorFocusChange} />
        <button type="button">Outside</button>
      </div>,
    );
    const editor = await liveEditor(container);
    act(() => {
      editor.commands.focus("end");
      editor.view.focus();
    });
    await waitFor(() => expect(onEditorFocusChange).toHaveBeenCalledWith(true));
    typeThroughRules(editor, "[[");
    const input = await screen.findByRole("combobox", { name: kbStrings.rail.picker.searchLabel });
    expect(container.contains(input)).toBe(false);
    act(() => input.focus());
    expect(onEditorFocusChange.mock.calls).toEqual([[true]]);
    act(() => screen.getByRole("button", { name: "Outside" }).focus());
    expect(onEditorFocusChange.mock.calls).toEqual([[true], [false]]);
  });

  it("forwards the placeholder prop to the real editor's empty paragraph", async () => {
    const { container } = render(
      <Document title="Page" icon={{ text: "P" }} value="" onChange={vi.fn()} preset="kb" kb={{ pageHref: () => "#" }} placeholder="Type '/' for blocks" />,
    );
    await liveEditor(container);
    await waitFor(() => expect(container.querySelector("p[data-placeholder]")?.getAttribute("data-placeholder")).toBe("Type '/' for blocks"), SLOW);
  });
});
