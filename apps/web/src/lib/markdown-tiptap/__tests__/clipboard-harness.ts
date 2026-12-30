import { Editor } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";

import { buildEditorExtensions } from "@v2/patterns/editor/schema/extensions";

// Test helpers of the safety tests (ALY-143.5): the two presets on the new engine, a fake `DataTransfer` (jsdom has
// none) and the link and image targets found in a document.

export type Preset = "kb" | "base";
export const PRESETS: readonly Preset[] = ["kb", "base"];

export function makeEditor(preset: Preset, content = ""): Editor {
  return new Editor({ extensions: buildEditorExtensions({ kbPolicy: preset === "kb" }), content });
}

/** The few members of `DataTransfer` that ProseMirror's clipboard code reads and writes. */
export class FakeDataTransfer {
  private readonly data = new Map<string, string>();
  readonly files: File[] = [];
  readonly items: unknown[] = [];

  constructor(initial: Record<string, string> = {}) {
    for (const [type, value] of Object.entries(initial)) this.data.set(type, value);
  }

  get types(): string[] {
    return [...this.data.keys()];
  }

  getData(type: string): string {
    return this.data.get(type) ?? "";
  }

  setData(type: string, value: string): void {
    this.data.set(type, value);
  }

  clearData(): void {
    this.data.clear();
  }
}

function clipboardEvent(type: "paste" | "copy", data: FakeDataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: data });
  return event;
}

/** Pastes `text` (and optionally `html`) into the editor through a real paste event; true when the editor handled it. */
export function paste(editor: Editor, text: string, html?: string): boolean {
  const data = new FakeDataTransfer({ "text/plain": text, ...(html === undefined ? {} : { "text/html": html }) });
  const event = clipboardEvent("paste", data);
  editor.view.dom.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Copies the current selection through a real copy event and returns what was put on the clipboard. */
export function copy(editor: Editor): FakeDataTransfer {
  const data = new FakeDataTransfer();
  editor.view.dom.dispatchEvent(clipboardEvent("copy", data));
  return data;
}

export interface Targets {
  links: string[];
  images: string[];
}

/** Every link `href` and image `src` of a document. */
export function targetsOf(node: JSONContent, found: Targets = { links: [], images: [] }): Targets {
  if (node.type === "image") found.images.push(String(node.attrs?.src ?? ""));
  for (const mark of node.marks ?? []) if (mark.type === "link") found.links.push(String(mark.attrs?.href ?? ""));
  for (const child of node.content ?? []) targetsOf(child, found);
  return found;
}

/** Every node type in a document. */
export function typesOf(node: JSONContent, found = new Set<string>()): Set<string> {
  if (node.type) found.add(node.type);
  for (const child of node.content ?? []) typesOf(child, found);
  return found;
}
