import { Extension, type Editor } from "@tiptap/core";
import type { Node as ProseNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import { parseKbLinkTarget } from "@/components/kb/editor/sanitize";
import { kbStrings } from "@/lib/kb-strings";

import type { EditorAttachmentKind, EditorAttachmentsService, EditorServices } from "../types";
import { PLACEHOLDER_CANCEL_CLASS, PLACEHOLDER_CLASS } from "./attachment-classes";
import { kbClipboardHtmlHasContent } from "./clipboard";
import { createImageNodeView } from "./image-node-view";
import { createVisibilityObserver, type VisibilityObserver } from "./visibility";

// The v2 attachments extension of the kb preset (ALY-73.18; AC-03, AC-09, BR-09, D-07): paste / drop / picker
// upload with a progress placeholder, the lazy NodeView of `kb-attachment:` images and Ctrl/Cmd+click to open a
// file link. v2-owned copy of the runtime of components/kb/editor/attachments.ts (a mixed module: v1 DOM and
// visuals) on INJECTED services (`services.attachments`, `resolver`, `canWrite`, `onAttachmentError`): nothing is
// imported from lib/kb-attachments.
//
// - The upload placeholder is a widget decoration, never a document node: nothing of an upload in flight can
//   reach the Markdown (autosave, history) and a cancelled upload leaves no trace.
// - On success the reference is `![alt](kb-attachment:<id>)` for images and `[name](kb-attachment:<id>)` for
//   files (D-08), the reference text comes from the service (`ref`).
// - Only writers upload (`canWrite` and an editable view); a read-only editor ignores paste and drop.
// - Without `services.attachments` there are no commands (so no image/file slash items), no upload and no
//   paste/drop handling; the image NodeView stays (it only renders and never loads a remote src).
// - Paste and drop are ALSO handled at the DOM-event level: ProseMirror asks the editor's own `handlePaste` /
//   `handleDrop` props (the Editor's base image upload) before the plugins', and that handler swallows every
//   file when `services.upload` is absent. A DOM handler runs before them all.

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    kbAttachments: {
      /** Opens the file picker (slash menu) and uploads what is chosen at the selection. */
      insertAttachment: (options?: { kind?: EditorAttachmentKind }) => ReturnType;
      /** Uploads files at `at` (default: after the selection). */
      uploadAttachments: (files: File[], at?: number) => ReturnType;
    };
  }
}

export interface V2AttachmentsOptions {
  services: EditorServices;
}

interface UploadSlot {
  key: string;
  pos: number;
}

const uploadsKey = new PluginKey<UploadSlot[]>("v2KbAttachmentUploads");

type UploadMeta = { add: UploadSlot } | { remove: string };

interface Runtime {
  writable: () => boolean;
  start: (files: File[], at?: number) => void;
  pick: (kind?: EditorAttachmentKind) => void;
  abortAll: () => void;
  placeholders: () => Map<string, HTMLElement>;
}

interface BatchEntry {
  key: string;
  controller: AbortController;
  file: File;
  /** Set once the upload ended: the data to insert, or `null` when it failed or was cancelled. */
  outcome?: { id: string; kind: EditorAttachmentKind } | null;
}

function buildPlaceholder(label: string, onCancel: () => void) {
  const strings = kbStrings.attachments.upload;
  const dom = document.createElement("span");
  dom.className = PLACEHOLDER_CLASS;
  dom.setAttribute("data-kb-upload-placeholder", "");
  dom.setAttribute("role", "status");
  dom.setAttribute("aria-label", strings.uploading.replace("{name}", label));
  dom.setAttribute("contenteditable", "false");
  const name = document.createElement("span");
  name.textContent = label;
  const progress = document.createElement("progress");
  progress.max = 100;
  progress.value = 0;
  progress.setAttribute("aria-label", strings.progressLabel);
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = PLACEHOLDER_CANCEL_CLASS;
  cancel.textContent = strings.cancel;
  cancel.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  });
  dom.append(name, progress, cancel);
  return { dom, progress };
}

function canWriteNow(services: EditorServices): boolean {
  const { canWrite } = services;
  return typeof canWrite === "function" ? canWrite() !== false : canWrite !== false;
}

function createRuntime(getEditor: () => Editor | null, service: EditorAttachmentsService, services: EditorServices): Runtime {
  const live = new Map<string, { dom: HTMLElement; controller: AbortController }>();
  let sequence = 0;
  const refOf = (id: string) => service.ref?.(id) ?? `kb-attachment:${id}`;

  const writable = () => {
    const editor = getEditor();
    return !!editor && !editor.isDestroyed && editor.isEditable && canWriteNow(services);
  };

  const drop = (key: string) => {
    live.delete(key);
    const editor = getEditor();
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr.setMeta(uploadsKey, { remove: key } satisfies UploadMeta));
  };

  /** Writes the reference at the placeholder's (mapped) position and removes the placeholder. */
  const insert = (key: string, id: string, kind: EditorAttachmentKind, filename: string) => {
    const editor = getEditor();
    if (!editor || editor.isDestroyed) return;
    const slot = uploadsKey.getState(editor.state)?.find((item) => item.key === key);
    if (!slot || !editor.isEditable) {
      drop(key);
      return;
    }
    const ref = refOf(id);
    const remove = ({ tr }: { tr: { setMeta: (k: unknown, v: unknown) => unknown } }) => {
      tr.setMeta(uploadsKey, { remove: key } satisfies UploadMeta);
      return true;
    };
    const chain = editor.chain().command(remove as never);
    let ok: boolean;
    if (kind === "image") {
      const alt = service.label(filename, kbStrings.attachments.defaultImageAlt);
      ok = chain.insertContentAt(slot.pos, { type: "image", attrs: { src: ref, alt } }).run();
    } else {
      const label = service.label(filename, kbStrings.attachments.defaultFileLabel);
      ok = chain
        .command(({ tr, state }) => {
          const link = state.schema.marks.link;
          if (!link) return false;
          const text = state.schema.text(label, [link.create({ href: ref })]);
          const at = Math.min(slot.pos, tr.doc.content.size);
          const inline = tr.doc.resolve(at).parent.isTextblock;
          tr.insert(at, inline ? text : state.schema.nodes.paragraph.create(null, text));
          return true;
        })
        .run();
    }
    live.delete(key);
    if (!ok) drop(key);
  };

  /** References of one paste / drop / pick are written in selection order, whatever order the uploads finish in. */
  const drain = (batch: BatchEntry[], cursor: { next: number }) => {
    while (cursor.next < batch.length && batch[cursor.next].outcome !== undefined) {
      const entry = batch[cursor.next];
      cursor.next += 1;
      if (entry.outcome) insert(entry.key, entry.outcome.id, entry.outcome.kind, entry.file.name);
    }
  };

  const launch = (entry: BatchEntry, pos: number, batch: BatchEntry[], cursor: { next: number }) => {
    const editor = getEditor();
    if (!editor) return;
    const { key, controller, file } = entry;
    const label = service.label(file.name, kbStrings.attachments.defaultFileLabel);
    const end = (outcome: BatchEntry["outcome"]) => {
      if (entry.outcome !== undefined) return;
      entry.outcome = outcome;
      if (!outcome) drop(key);
      drain(batch, cursor);
    };
    const { dom, progress } = buildPlaceholder(label, () => {
      // Cancel: the placeholder goes now, a late answer is ignored.
      controller.abort();
      end(null);
    });
    live.set(key, { dom, controller });
    editor.view.dispatch(editor.state.tr.setMeta(uploadsKey, { add: { key, pos } } satisfies UploadMeta));
    service
      .upload(file, {
        signal: controller.signal,
        onProgress: (fraction) => {
          progress.value = Math.round(fraction * 100);
        },
      })
      .then(
        ({ id, kind }) => end(controller.signal.aborted ? null : { id, kind }),
        (error: unknown) => {
          const cancelled = controller.signal.aborted || service.isAborted?.(error) === true;
          end(null);
          if (!cancelled) services.onAttachmentError?.({ type: "upload", file, error });
        },
      );
  };

  const start = (files: File[], at?: number) => {
    if (!writable()) return;
    const editor = getEditor();
    if (!editor) return;
    const pos = Math.min(at ?? editor.state.selection.to, editor.state.doc.content.size);
    const batch: BatchEntry[] = [];
    for (const file of files) {
      const checked = service.validate(file);
      if (!checked.ok) {
        services.onAttachmentError?.({ type: "rejected", file, reason: checked.reason ?? "type" });
        continue;
      }
      batch.push({ key: `upload-${(sequence += 1)}`, controller: new AbortController(), file });
    }
    const cursor = { next: 0 };
    for (const entry of batch) launch(entry, pos, batch, cursor);
  };

  const pick = (kind?: EditorAttachmentKind) => {
    if (!writable()) return;
    const editor = getEditor();
    if (!editor) return;
    const at = editor.state.selection.to;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    const { image, file } = service.accept;
    input.accept = (kind === "image" ? image : kind === "file" ? file : [...image, ...file]).join(",");
    input.addEventListener("change", () => {
      const chosen = Array.from(input.files ?? []);
      if (chosen.length > 0) start(chosen, at);
    });
    input.click();
  };

  return {
    writable,
    start,
    pick,
    abortAll: () => {
      for (const { controller } of live.values()) controller.abort();
      live.clear();
    },
    placeholders: () => new Map([...live].map(([key, item]) => [key, item.dom])),
  };
}

export const V2Attachments = Extension.create<V2AttachmentsOptions, { runtime: Runtime | null }>({
  name: "v2KbAttachments",

  addOptions() {
    return { services: {} };
  },

  addStorage() {
    return { runtime: null };
  },

  addCommands() {
    if (!this.options.services.attachments) return {};
    return {
      insertAttachment:
        (options = {}) =>
        () => {
          const runtime = this.storage.runtime;
          if (!runtime || !runtime.writable()) return false;
          runtime.pick(options.kind);
          return true;
        },
      uploadAttachments:
        (files, at) =>
        () => {
          const runtime = this.storage.runtime;
          if (!runtime || !runtime.writable() || files.length === 0) return false;
          runtime.start(files, at);
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    const services = this.options.services;
    const service = services.attachments;
    const editor = this.editor;
    const runtime = service ? createRuntime(() => editor, service, services) : null;
    this.storage.runtime = runtime;
    let visibility: VisibilityObserver | null = null;
    const getVisibility = () => (visibility ??= createVisibilityObserver());

    // Returns true when the event was handled. `dom`: called from the DOM-event level (see the header).
    const onPaste = (view: EditorView, event: ClipboardEvent, dom: boolean): boolean => {
      if (!runtime) return false;
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length === 0 || !runtime.writable()) return false;
      // Rich content copied from an app (a spreadsheet range also carries a picture of itself) is pasted as
      // content, not uploaded; the wrapper of a copied web image is not content.
      const types = Array.from(event.clipboardData?.types ?? []);
      if (types.includes("text/html")) {
        const html = event.clipboardData?.getData?.("text/html") ?? "";
        if (kbClipboardHtmlHasContent(html)) {
          // At the DOM level the editor's file handler would swallow the paste next (it sees the picture): run the
          // content paste now, with an event that carries the HTML only.
          if (!dom) return false;
          event.preventDefault();
          const contentOnly = new Event("paste", { cancelable: true }) as ClipboardEvent;
          Object.defineProperty(contentOnly, "clipboardData", {
            value: { files: [], items: [], types: ["text/html"], getData: (type: string) => (type === "text/html" ? html : "") },
          });
          view.pasteHTML(html, contentOnly);
          return true;
        }
      }
      event.preventDefault();
      runtime.start(files, view.state.selection.to);
      return true;
    };
    const onDrop = (view: EditorView, event: DragEvent): boolean => {
      if (!runtime) return false;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0 || !runtime.writable()) return false;
      event.preventDefault();
      const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
      runtime.start(files, at ?? view.state.selection.to);
      return true;
    };

    return [
      new Plugin<UploadSlot[]>({
        key: uploadsKey,
        state: {
          init: () => [],
          apply(tr, value) {
            let next = value;
            if (tr.docChanged && next.length > 0) next = next.map((slot) => ({ ...slot, pos: tr.mapping.map(slot.pos) }));
            const meta = tr.getMeta(uploadsKey) as UploadMeta | undefined;
            if (meta && "add" in meta) next = [...next, meta.add];
            else if (meta && "remove" in meta) next = next.filter((slot) => slot.key !== meta.remove);
            return next;
          },
        },
        props: {
          decorations(state) {
            const slots = uploadsKey.getState(state) ?? [];
            if (slots.length === 0 || !runtime) return DecorationSet.empty;
            const live = runtime.placeholders();
            const decorations: Decoration[] = [];
            for (const slot of slots) {
              const dom = live.get(slot.key);
              if (!dom) continue;
              decorations.push(
                Decoration.widget(slot.pos, () => dom, { key: slot.key, side: -1, stopEvent: () => true, ignoreSelection: true }),
              );
            }
            return DecorationSet.create(state.doc, decorations);
          },
          // The ONLY image NodeView of the kb preset (H1: a plugin prop supplies it; Image has no addNodeView).
          nodeViews: {
            image: (node: ProseNode) => createImageNodeView(node, services.resolver, getVisibility),
          },
          handleDOMEvents: {
            paste: (view, event) => onPaste(view, event as ClipboardEvent, true),
            drop: (view, event) => (view.dragging ? false : onDrop(view, event as DragEvent)),
          },
          handlePaste: (view, event) => onPaste(view, event, false),
          handleDrop: (view, event, _slice, moved) => (moved ? false : onDrop(view, event)),
          // Writers open an attachment link with Ctrl / Cmd + click (a plain click edits the text).
          handleClick(_view, _pos, event) {
            if (!service || (!event.metaKey && !event.ctrlKey)) return false;
            const anchor = (event.target as HTMLElement | null)?.closest?.("a");
            const target = parseKbLinkTarget(anchor?.getAttribute("href"));
            if (target?.kind !== "kb-attachment") return false;
            event.preventDefault();
            const id = target.attachmentId;
            service.openAttachment(id).catch((error: unknown) => services.onAttachmentError?.({ type: "open", id, error }));
            return true;
          },
        },
        view() {
          return {
            destroy() {
              runtime?.abortAll();
              visibility?.disconnect();
              visibility = null;
            },
          };
        },
      }),
    ];
  },
});
