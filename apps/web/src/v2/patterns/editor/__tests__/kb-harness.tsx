import { Editor } from "@tiptap/core";
import { vi } from "vitest";

import { extensionsForPreset } from "../presets/registry";
import { getEditorMarkdown } from "../schema/stable-markdown";
import type { EditorAttachmentKind, EditorAttachmentsService, EditorServices } from "../types";

// Shared fakes of the kb preset tests (ALY-73.18): jsdom has no layout, no IntersectionObserver and no storage.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

export const UUID_A = "11111111-1111-4111-8111-111111111111";
export const UUID_B = "22222222-2222-4222-8222-222222222222";
export const SIGNED = "https://signed.example/object/sign/kb/a?token=SECRET-TOKEN-A";

export class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  targets = new Set<Element>();
  constructor(readonly callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(el: Element) {
    this.targets.add(el);
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  disconnect() {
    this.targets.clear();
  }
  static intersect(el: Element) {
    for (const observer of FakeIntersectionObserver.instances) {
      if (observer.targets.has(el)) observer.callback([{ target: el, isIntersecting: true }]);
    }
  }
}

export function installIntersectionObserver() {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  Object.defineProperty(window, "IntersectionObserver", { configurable: true, writable: true, value: FakeIntersectionObserver });
}

export const file = (name: string, type: string, size = 100) => {
  const f = new File(["x"], name, { type });
  Object.defineProperty(f, "size", { value: size });
  return f;
};

export interface PendingUpload {
  file: File;
  signal: AbortSignal;
  onProgress?: (fraction: number) => void;
  resolve: (value: { id: string; kind: EditorAttachmentKind }) => void;
  reject: (error: unknown) => void;
}

const IMAGES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const FILES = ["application/pdf", "text/plain", "text/csv"];

/** A fake attachments service: every upload stays pending until the test settles it. */
export function fakeAttachments(overrides: Partial<EditorAttachmentsService> = {}) {
  const uploads: PendingUpload[] = [];
  const service: EditorAttachmentsService = {
    validate: (f) => {
      const kind = IMAGES.includes(f.type) ? "image" : FILES.includes(f.type) ? "file" : null;
      if (!kind) return { ok: false, reason: "type" };
      if (!(f.size > 0)) return { ok: false, reason: "empty" };
      if (kind === "image" && f.size > 10 * 1024 * 1024) return { ok: false, reason: "imageSize" };
      if (kind === "file" && f.size > 25 * 1024 * 1024) return { ok: false, reason: "fileSize" };
      return { ok: true, kind };
    },
    upload: (f, options) =>
      new Promise((resolve, reject) => {
        uploads.push({ file: f, signal: options.signal, onProgress: options.onProgress, resolve, reject });
      }),
    isAborted: (error) => (error as { name?: string } | null)?.name === "AbortError",
    accept: { image: IMAGES, file: FILES },
    label: (name, fallback) => name.replace(/[[\]<>]/g, "").replace(/[\u{202e}\u{200b}]/gu, " ").replace(/\s+/g, " ").trim() || fallback,
    openAttachment: vi.fn(async () => undefined),
    ...overrides,
  };
  return { service, uploads };
}

export interface KbEditorOptions {
  content?: string;
  services?: EditorServices;
}

const live: Editor[] = [];
export function destroyKbEditors() {
  live.splice(0).forEach((editor) => editor.destroy());
}

/** A bare TipTap editor on the kb preset's extensions (what `extensionsForPreset("kb")` gives the Editor). */
export function makeKbEditor({ content = "", services = {} }: KbEditorOptions = {}) {
  const editor = new Editor({ extensions: extensionsForPreset("kb", services), content });
  live.push(editor);
  return editor;
}

export const markdownOf = (editor: Editor) => getEditorMarkdown(editor);

export function paste(editor: Editor, files: File[], types: string[] = ["Files"], html = "") {
  const event = {
    clipboardData: { files, types, getData: (type: string) => (type === "text/html" ? html : "") },
    preventDefault: vi.fn(),
  } as unknown as ClipboardEvent;
  const handled = editor.view.someProp("handlePaste", (f) => f(editor.view, event, null as never)) === true;
  return { handled, event };
}

export function drop(editor: Editor, files: File[]) {
  vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: 1, inside: -1 });
  const event = { dataTransfer: { files }, clientX: 5, clientY: 5, preventDefault: vi.fn() } as unknown as DragEvent;
  const handled = editor.view.someProp("handleDrop", (f) => f(editor.view, event, null as never, false)) === true;
  return { handled, event };
}
