import Highlight from "@tiptap/extension-highlight";
import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import Subscript from "@tiptap/extension-subscript";
import Superscript from "@tiptap/extension-superscript";
import { Table } from "@tiptap/extension-table";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import { TableRow } from "@tiptap/extension-table-row";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import TextAlign from "@tiptap/extension-text-align";
import Underline from "@tiptap/extension-underline";
import type { AnyExtension } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";

import { createMarkdownExtension, StableTaskListTightness } from "@/lib/markdown-tiptap";

import { PasteLinkValidation } from "./paste-links";
import { kbBlockExtensions, tableFlattenNotice, v2Code, v2Link, v2PlainLink } from "./kb-blocks";

// The v2 editor schema (ALY-73.13; AC-09, BR-02, D-01, D-07): the v2 equivalent of buildEditorExtensions of
// components/ui/markdown-editor.tsx. The stable Markdown options (headings 1-6, tight lists, `-` bullets, anchors
// verbatim, one trailing newline) are applied UNCONDITIONALLY. The base schema keeps underline, highlight,
// subscript, superscript and text alignment so a document that carries them still parses and serializes as the
// v1 editor does (and the KB code mark, which excludes them by name, compiles); the v2 menus do not expose them.
// Raw HTML is never parsed (`html: false`) and images are never base64 (`allowBase64: false`).

export interface EditorExtensionsOptions {
  placeholder?: string;
  /**
   * The KB content policy (kb preset): only D-08 link targets and remote images turned to text. Default false (base
   * preset): a spec or epic body keeps relative links and remote images. Both carry the document guards (ALY-137).
   */
  kbPolicy?: boolean;
}

export function buildEditorExtensions({ placeholder = "Start typing...", kbPolicy = false }: EditorExtensionsOptions = {}): AnyExtension[] {
  // One flatten notice per editor build (this list is built once per editor instance), deduped per document (ALY-137 D-04).
  const flattenNotice = tableFlattenNotice();
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      bulletList: { keepMarks: true, keepAttributes: false },
      orderedList: { keepMarks: true, keepAttributes: false },
      // Replaced below: the explicit underline, the KB link and the KB code mark.
      underline: false,
      link: false,
      code: false,
    }),
    StableTaskListTightness,
    Underline,
    kbPolicy ? v2Link : v2PlainLink,
    v2Code,
    TaskList,
    TaskItem.configure({ nested: true }),
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader,
    TableCell,
    Highlight.configure({
      multicolor: false,
      HTMLAttributes: { class: "rounded-ay-4 bg-ay-ws px-ay-2 text-ay-warn" },
    }),
    Subscript,
    Superscript,
    TextAlign.configure({ types: ["heading", "paragraph"] }),
    Placeholder.configure({ placeholder }),
    createMarkdownExtension({ stable: true, finalNewline: "follow-input", onDegrade: flattenNotice.onDegrade }),
    Image.configure({ inline: false, allowBase64: false, HTMLAttributes: { class: "my-ay-8 max-w-full rounded-ay-12" } }),
    PasteLinkValidation,
    ...kbBlockExtensions({ policy: kbPolicy }),
    flattenNotice.extension,
  ];
}
