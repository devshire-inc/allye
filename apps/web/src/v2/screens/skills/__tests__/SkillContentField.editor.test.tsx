import type { Editor as TiptapEditor } from "@tiptap/react";
import { act, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { SkillContentField } from "../SkillEditor/SkillContentField";

// The Skills Content field over the REAL v2 Editor (ALY-75.10; jsdom, no stub): mounting and normalization never
// emit, a real edit emits prefix + body + one newline. ProseMirror measures ranges; jsdom has no layout.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;
document.elementFromPoint = document.elementFromPoint ?? (() => null);

beforeAll(() => import("@v2/patterns/editor/Editor"), 20_000);
const SLOW = { timeout: 10_000 };

const FRONT = "---\nname: x\n---\n\n";

describe("SkillContentField with the real editor", () => {
  it("mounts a front-matter skill without emitting and shows only the body", async () => {
    const onChange = vi.fn();
    render(<SkillContentField value={`${FRONT}# Title\n\nText\n`} onChange={onChange} />);
    const box = await screen.findByRole("textbox", { name: "Content" }, SLOW);
    expect(box).toHaveTextContent("TitleText");
    expect(box).not.toHaveTextContent("name: x");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("an edit emits the untouched prefix, the edited body and one trailing newline", async () => {
    const onChange = vi.fn();
    render(<SkillContentField value={`${FRONT}Text\n`} onChange={onChange} />);
    const box = await screen.findByRole("textbox", { name: "Content" }, SLOW);
    const editor = (box as HTMLElement & { editor?: TiptapEditor }).editor;
    expect(editor).toBeDefined();
    act(() => {
      editor!.commands.insertContentAt(editor!.state.doc.content.size - 1, "!");
    });
    expect(onChange).toHaveBeenLastCalledWith(`${FRONT}Text!\n`);
  });

  it("without front matter the saved value is the body with one trailing newline", async () => {
    const onChange = vi.fn();
    render(<SkillContentField value="Text" onChange={onChange} />);
    const box = await screen.findByRole("textbox", { name: "Content" }, SLOW);
    const editor = (box as HTMLElement & { editor?: TiptapEditor }).editor!;
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "!");
    });
    expect(onChange).toHaveBeenLastCalledWith("Text!\n");
  });
  it("renders a remote image as inert alt text (no <img>) and keeps the image markdown on an unrelated edit", async () => {
    const onChange = vi.fn();
    render(<SkillContentField value={`${FRONT}![x](https://evil.example/p.png)\n`} onChange={onChange} />);
    const box = await screen.findByRole("textbox", { name: "Content" }, SLOW);
    await screen.findByRole("img", { name: "x" }, SLOW);
    expect(box.querySelector("img")).toBeNull();
    expect(box.querySelector("[src]")).toBeNull();
    const editor = (box as HTMLElement & { editor?: TiptapEditor }).editor!;
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "!");
    });
    expect(onChange.mock.calls.at(-1)?.[0]).toContain("![x](https://evil.example/p.png)");
  });
});
