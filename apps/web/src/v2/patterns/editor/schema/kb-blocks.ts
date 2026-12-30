import { Extension, mergeAttributes, type AnyExtension, type Editor } from "@tiptap/core";
import { Fragment, Slice, type Node as ProseNode, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState } from "@tiptap/pm/state";
import { CellSelection, TableMap, addRow } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";

import {
  KbCallout,
  KbCalloutInputRule,
  KbCode,
  KbDocumentGuards,
  KbFrontMatter,
  KbLink,
  KbLinkPolicy,
  KbMarkdownFidelity,
  KbRawMarkdown,
  KbRefDefs,
  stripKbPayloadAttributes,
} from "@/components/kb/editor/blocks";
import type { KbCalloutKind } from "@/components/kb/editor/sanitize";
import { kbSlashKey } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";
import type { TableDegradeHandler } from "@/lib/markdown-tiptap";
import { toast } from "@v2/ui";

import { mermaidExtension } from "../mermaid/mermaid-extension";

// The KB schema extensions in the v2 list (ALY-73.13; AC-09, BR-02, D-01). Only the NON-VISUAL logic of
// components/kb/editor/blocks.ts is reused, by NAME (parse and serialize rules, input rules, guards, the link
// policy); where a v1 extension writes v1 Tailwind classes in `renderHTML` the v2 list overrides `renderHTML`
// with `.extend()` and keeps the data attributes the parse rules and the DOM contract depend on. Styling is
// by data attribute under `[data-ay-editor]` (styles/editor.css). `getKbBlockExtensions` is NOT imported: it
// carries the v1 Mermaid NodeView.

/** Link class of the editor (the KB link policy, with v2 tokens instead of the v1 utilities). */
const LINK_CLASS = "text-ay-a underline decoration-ay-f underline-offset-2 hover:decoration-ay-a";

/** KB link: only D-08 targets become links (`kb-page:`, `kb-attachment:`, absolute http(s)/mailto); the kb preset. */
export const v2Link = KbLink.configure({ HTMLAttributes: { class: LINK_CLASS } });

/**
 * Link of the base preset: the stock TipTap policy (relative and absolute http(s), mailto, tel, fragments; scripts
 * refused), so a spec or epic body keeps its relative links. Same mark name, same serialization as `v2Link`.
 */
// extension-link 3.19.0 let any `scheme:` through isAllowedUri (regex bug); 3.32.0 fixed it, so the KB schemes
// are registered explicitly (ALY-143.2).
export const v2PlainLink = KbLink.configure({
  protocols: ["kb-page", "kb-attachment"],
  isAllowedUri: (url, context) => context.defaultValidate(url),
  HTMLAttributes: { class: LINK_CLASS },
});

export const v2Code = KbCode;

export const v2Callout = KbCallout.extend({
  renderHTML({ node, HTMLAttributes }) {
    const kind = (node.attrs.kind as KbCalloutKind) ?? "note";
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        role: "note",
        "data-callout-label": kbStrings.editor.blocks.calloutLabels[kind],
      }),
      0,
    ];
  },
});

export const v2FrontMatter = KbFrontMatter.extend({
  renderHTML({ HTMLAttributes }) {
    return ["pre", mergeAttributes(HTMLAttributes, { "data-kb-front-matter": "" }), ["code", 0]];
  },
});

export const v2RefDefs = KbRefDefs.extend({
  renderHTML({ HTMLAttributes }) {
    return ["pre", mergeAttributes(HTMLAttributes, { "data-kb-ref-defs": "" }), ["code", 0]];
  },
});

export const v2RawMarkdown = KbRawMarkdown.extend({
  renderHTML({ node }) {
    return ["span", { "data-kb-raw": String(node.attrs.source) }, String(node.attrs.source)];
  },
});

// ---- table cells (ALY-137.1; AC-01, AC-02, BR-01, BR-02, BR-05, D-02, D-04) ------------------------------------------
//
// Both presets carry `KbDocumentGuards` (D-02): a cell holds exactly one paragraph, so a list, a heading or a second
// block typed, pasted or split into a cell is refused with the guard notice. The base preset adds `BaseTableCellKeys`
// (Enter moves down a row) and `BasePaste` (multi-line text pasted into a cell becomes one line; pasted HTML loses
// the KB payload attributes, as in the kb preset). The kb preset keeps the stock Enter, which its guards refuse inside
// a cell (AC-01: its Enter is unchanged). A table the Markdown cannot hold (merged cells, a line break in a cell...) is
// written flattened by the adapter (lib/markdown-tiptap, ALY-143), never as "[table]"; `tableFlattenNotice` turns its
// `onDegrade` into one notice per document.

const CELL_TYPES = new Set(["tableCell", "tableHeader"]);

/** The position before the cell holding the selection head (a cell selection: its head cell); null outside a table. */
function cellBefore(state: EditorState): number | null {
  const { selection } = state;
  if (selection instanceof CellSelection) return selection.$headCell.pos;
  const { $head } = selection;
  for (let depth = $head.depth; depth > 0; depth -= 1) {
    if (CELL_TYPES.has($head.node(depth).type.name)) return $head.before(depth);
  }
  return null;
}

/**
 * The caret goes to the end of the cell of the same column in the next row (below a rowspan: the row after it); from
 * the last row a row is added first (`addRow` of prosemirror-tables: body cells under a header row).
 */
function moveToNextRow(view: EditorView): boolean {
  const { state } = view;
  const cellPos = cellBefore(state);
  if (cellPos === null) return false;
  const $cell = state.doc.resolve(cellPos);
  const tableStart = $cell.start(-1);
  let table = $cell.node(-1);
  let map = TableMap.get(table);
  const rect = map.findCell(cellPos - tableStart);
  const tr = state.tr;
  if (rect.bottom >= map.height) {
    addRow(tr, { map, tableStart, table, left: 0, top: 0, right: map.width, bottom: map.height }, map.height);
    const grown = tr.doc.nodeAt(tableStart - 1);
    if (!grown) return false;
    table = grown;
    map = TableMap.get(table);
  }
  const target = tableStart + map.map[rect.bottom * map.width + rect.left];
  const cell = tr.doc.nodeAt(target);
  if (!cell) return false;
  view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(target + cell.nodeSize - 1), -1)).scrollIntoView());
  return true;
}

/** Newlines and the Unicode line separators inside pasted text. */
const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;

/**
 * Pasted text as ONE line for a cell: a slice made only of paragraphs (plain or rich text) that spans several lines
 * becomes one paragraph, its lines joined with a space and its inline marks kept. Anything else (a list, a heading, a
 * table) is returned as it is: the guards refuse it, or the table paste of prosemirror-tables fills the cells.
 */
function flattenIntoCell(slice: Slice, schema: Schema): Slice {
  const paragraph = schema.nodes.paragraph;
  let onlyParagraphs = slice.content.childCount > 0;
  let multiline = slice.content.childCount > 1;
  slice.content.forEach((block) => {
    if (block.type !== paragraph) onlyParagraphs = false;
    block.descendants((node) => {
      if (node.type.name === "hardBreak" || (node.isText && /[\r\n\u2028\u2029]/.test(node.text ?? ""))) multiline = true;
    });
  });
  if (!onlyParagraphs || !multiline) return slice;
  const inline: ProseNode[] = [];
  const endsWithSpace = () => {
    const last = inline[inline.length - 1];
    return !last || (last.isText && /\s$/.test(last.text ?? ""));
  };
  const space = () => {
    if (!endsWithSpace()) inline.push(schema.text(" "));
  };
  slice.content.forEach((block) => {
    if (block.content.size === 0) return;
    space();
    block.forEach((node) => {
      if (node.type.name === "hardBreak") space();
      else if (node.isText) inline.push(schema.text((node.text ?? "").replace(LINE_BREAKS, " "), node.marks));
      else inline.push(node);
    });
  });
  while (inline.length > 0 && inline[inline.length - 1].isText && (inline[inline.length - 1].text ?? "").trim() === "") inline.pop();
  return new Slice(Fragment.from(paragraph.create(null, inline)), 1, 1);
}

/**
 * Enter in a cell of the base preset (AC-01) moves to the same column of the next row, adding a row at the end, when
 * the selection is empty. Shift+Enter, a modifier, an IME composition (`isComposing`, keyCode 229, a composing view),
 * a selection that is not empty and an open slash menu pass the key through unchanged.
 *
 * Default priority on purpose: TipTap runs equal priorities from the END of the list first, so every menu plugin
 * registered after the schema (the slash menu, a picker, the Editor's own `extensions`) sees Enter before this one
 * and keeps it while its popup is open; the core keymap (registered first) runs after it, so a cell's paragraph is
 * never split.
 */
export const BaseTableCellKeys = Extension.create({
  name: "v2BaseTableCellKeys",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("v2BaseTableCellKeys"),
        props: {
          handleKeyDown: (view, event) => {
            if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
            if (event.isComposing || event.keyCode === 229 || view.composing || !view.editable) return false;
            // The slash menu never opens in a cell today (slash-extension); its Enter stays its own if that changes.
            if (!view.state.selection.empty || kbSlashKey.getState(view.state)?.open) return false;
            return moveToNextRow(view);
          },
        },
      }),
    ];
  },
});

/**
 * Paste in the base preset, next to the document guards it now shares with the kb preset:
 *  - pasted HTML loses the KB payload attributes before it is parsed (`stripKbPayloadAttributes`, the transform the KB
 *    link policy applies in the kb preset), so a front matter or definitions block copied from another page becomes
 *    plain content instead of making the guards refuse the whole paste (the guards and the strip work as a pair);
 *  - multi-line text pasted into a cell becomes one line (AC-01).
 * Below the default priority (100; TipTap runs equal priorities from the END of the list first): it runs after the
 * paste link filter (`PasteLinkValidation`), which keeps seeing the pasted slice first.
 */
export const BasePaste = Extension.create({
  name: "v2BasePaste",
  priority: 90,

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("v2BasePaste"),
        props: {
          transformPastedHTML: (html) => stripKbPayloadAttributes(html),
          transformPasted: (slice, view) => (cellBefore(view.state) === null ? slice : flattenIntoCell(slice, view.state.schema)),
        },
      }),
    ];
  },
});

/** Sonner id of the flatten notice: several editors on one screen show one toast. */
const FLATTEN_NOTICE_ID = "v2-editor-table-flatten";

/**
 * The documents whose flatten was noticed in this page load, by a hash of the document (never its text), so a
 * remount or a re-open of the same document does not notice again.
 */
const noticedDocuments = new Set<string>();

/** cyrb53: a fast 53-bit string hash (not cryptographic; a collision only skips one notice). */
function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export interface TableFlattenNotice {
  /** The serializer's `onDegrade` (`createMarkdownExtension`). */
  onDegrade: TableDegradeHandler;
  /** Gives the handler its editor and starts a new document when the editor's document is replaced. */
  extension: AnyExtension;
}

/** Keys of documents loaded without a table: a flatten there came from this editing session only. */
let editSessions = 0;

function holdsTable(doc: ProseNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === "table") found = true;
    return !found;
  });
  return found;
}

/**
 * The flatten notice of ONE editor (D-04), at most once per DOCUMENT. The adapter calls `onDegrade` on EVERY flatten,
 * so on every write of a document that holds a table Markdown cannot hold (each change, autosave tick or outside value
 * check). The document is the one AS LOADED: the initial document, or the one a whole-document replacement brought
 * (`kbReplaceDocument`: a loaded or remote value, see sync.ts), taken before the user's edits and before any appended
 * transaction. A loaded document that holds a table is identified by a hash of its content, so the same document
 * re-opened or the Editor remounted gives no new notice; one loaded without a table can only flatten through this
 * session's edits (saved, that table is simple), so it gets a key of its own and two documents with the same content
 * (two empty bodies) never share a notice. Another document in the same editor: its own notice, at its first write.
 */
export function tableFlattenNotice(): TableFlattenNotice {
  let editor: Editor | null = null;
  // ProseMirror documents are immutable: keeping the loaded one costs a reference; it is hashed only on a flatten.
  let loaded: ProseNode | null = null;
  let documentKey: string | null = null;
  const extension = Extension.create({
    name: "v2TableFlattenNotice",
    onBeforeCreate() {
      editor = this.editor;
    },
    onTransaction({ transaction }) {
      if (transaction.getMeta("kbReplaceDocument")) {
        loaded = transaction.doc;
        documentKey = null;
      } else if (loaded === null) {
        loaded = transaction.before;
      }
    },
    onDestroy() {
      editor = null;
      loaded = null;
    },
  });
  const onDegrade: TableDegradeHandler = () => {
    if (!editor || editor.isDestroyed) return;
    if (documentKey === null) {
      // No transaction yet: the current document is the loaded one.
      const source = loaded ?? editor.state.doc;
      editSessions += 1;
      documentKey = holdsTable(source) ? hashText(JSON.stringify(source.toJSON())) : `edit:${editSessions}`;
    }
    if (noticedDocuments.has(documentKey)) return;
    noticedDocuments.add(documentKey);
    toast.info(kbStrings.menus.tableFlatten.notice, { id: FLATTEN_NOTICE_ID });
  };
  return { onDegrade, extension };
}

/**
 * The KB blocks AFTER the base list's `link` and `code` (which `buildEditorExtensions` places where the stock
 * ones go), in the order of the KB composition: link policy, Mermaid, callouts, guards, front matter,
 * reference definitions, raw Markdown, fidelity. The link policy is the kb preset's (`policy: true`); the document
 * guards are in both presets (ALY-137 D-02), and the base preset adds its table cell keys and paste.
 */
export function kbBlockExtensions({ policy = true }: { policy?: boolean } = {}): AnyExtension[] {
  return [
    ...(policy ? [KbLinkPolicy] : []),
    mermaidExtension,
    v2Callout,
    KbCalloutInputRule,
    KbDocumentGuards,
    ...(policy ? [] : [BaseTableCellKeys, BasePaste]),
    v2FrontMatter,
    v2RefDefs,
    v2RawMarkdown,
    KbMarkdownFidelity,
  ];
}
