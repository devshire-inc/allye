import type { Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";

import {
  copyKbCode,
  deleteKbBlock,
  isConvertible,
  kbBlockKind,
  kbTurnIntoDisabledReason,
  offerKbUndo,
  turnKbBlockInto,
  type KbTurnIntoId,
} from "@/components/kb/editor/block-ops";
import { selectedKbBlockPos } from "@/components/kb/editor/drag-utils";
import { KB_CALLOUT_KINDS, type KbCalloutKind } from "@/components/kb/editor/sanitize";
import type { KbSlashItemId } from "@/lib/kb-strings/menus";
import type { GlyphName } from "@v2/assets";

import { dockStrings as t } from "./dock-strings";
import { runSlashItem } from "./slash-extension";
import {
  canSetColumnAlign,
  getColumnAlign,
  runTableCommand,
  setColumnAlign,
  tableCommandAvailability,
  type ColumnAlign,
  type TableBlockReason,
  type TableEditCommand,
} from "./table-commands";

// Dock model (ALY-136.1; BR-01, BR-03, BR-06, AC-02, AC-03, AC-04, AC-12, D-04, D-06): ONE action registry that
// feeds the dock, the palette and the mobile accessory. Pure: no React, no DOM. Availability comes from the schema
// capability of the editor (the same probes as the slash menu's `itemAvailable`), never from the preset name.
// Underline, highlight, sub/superscript and text alignment have no Markdown syntax and are not in the registry (D-06).
//
// Contract for the callers (tasks .2, .3, .4):
//  - `contextOf(editor)` classifies the selection; `actionsFor(editor, context, options)` returns the groups to show.
//  - `options.uploadAvailable` is the caller's knowledge that an upload service exists (the base preset's
//    `services.upload` is not visible to the menus): the Image insert is offered only when it is true AND the
//    attachments extension registered `insertAttachment`.
//  - Every `run` re-checks `editor.isEditable` and returns false when the editor is read-only.
//  - Links need an address: the `link` action's `run` only removes an active link; `needsInput` tells the caller to
//    open its input and call `applyLink` (link-command.ts) with the result.
//  - Tables (ALY-137.3; AC-04, BR-03, D-03): the row and column commands, the column alignment and the Header row
//    control come from table-commands.ts (availability and reasons included). Column alignment is NOT the text
//    alignment D-06 excludes: Markdown stores it in the delimiter row (BR-04). `toggle` actions render `aria-pressed`;
//    the Header row control is always on and disabled (`explain`: it stays reachable from the keyboard so its reason
//    is read). The Table insert asks the size picker registered with `setTableSizeRequester` (through the slash item).

export type DockGroupId = "format" | "turnInto" | "insert" | "calloutKind" | "tableRow" | "tableColumn" | "tableAlign" | "block";

export interface DockOptions {
  /** An upload service is available (the Image insert needs it besides the attachments extension). Default false. */
  uploadAvailable?: boolean;
}

export interface DockAvailability {
  enabled: boolean;
  /** Why the action is disabled (shown as the title / description of the disabled control). */
  reason?: string;
}

export interface DockAction {
  id: string;
  label: string;
  glyph: GlyphName;
  shortcut?: string;
  group: DockGroupId;
  /** The action needs an address from the user (the link): `run` alone cannot complete it. */
  needsInput?: boolean;
  /** A toggle: the dock renders `aria-pressed` from `isActive` (the format marks always are). */
  toggle?: boolean;
  /** Rendered as a text button (glyph and label), as the inserts are. */
  text?: boolean;
  /** Disabled on purpose with an explanation: the control stays in the keyboard order so its reason can be read. */
  explain?: boolean;
  isActive: (editor: Editor) => boolean;
  isEnabled: (editor: Editor, options?: DockOptions) => DockAvailability;
  run: (editor: Editor, options?: DockOptions) => boolean;
}

export interface DockGroup {
  id: DockGroupId;
  label: string;
  actions: DockAction[];
}

export type DockContextKind = "hidden" | "text" | "empty" | "callout" | "table" | "diagram" | "code" | "block";

export interface DockContext {
  kind: DockContextKind;
  /** Position of the top-level block holding the selection; `null` when there is none (hidden). */
  pos: number | null;
  /** The block's label for the dock ("Table", "Diagram"...). */
  label: string;
}

const MOD = "Mod";

const ok = (): DockAvailability => ({ enabled: true });
const no = (reason: string): DockAvailability => ({ enabled: false, reason });

function inside(editor: Editor, names: readonly string[]): boolean {
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) if (names.includes($from.node(depth).type.name)) return true;
  return names.includes(editor.state.selection instanceof NodeSelection ? editor.state.selection.node.type.name : "");
}
const inCell = (editor: Editor) => inside(editor, ["tableCell", "tableHeader"]) || editor.state.selection instanceof CellSelection;
const inCode = (editor: Editor) => inside(editor, ["codeBlock", "kbMermaid"]);

/** The caret is in an EMPTY paragraph that is a direct child of the document (not in a list, quote, callout or cell). */
function isEmptyTopLevelParagraph(editor: Editor): boolean {
  const { selection } = editor.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  return $from.depth === 1 && $from.parent.type.name === "paragraph" && $from.parent.content.size === 0;
}

/** Classifies the selection for the dock (BR-04: only a non-empty text selection hides it). */
export function contextOf(editor: Editor): DockContext {
  const hidden: DockContext = { kind: "hidden", pos: null, label: "" };
  if (editor.isDestroyed) return hidden;
  const { selection } = editor.state;
  if (selection instanceof TextSelection && !selection.empty) return hidden;
  if (!(selection instanceof NodeSelection || selection instanceof CellSelection || selection instanceof TextSelection)) return hidden;
  const pos = selectedKbBlockPos(editor);
  const make = (kind: DockContextKind): DockContext => ({ kind, pos, label: t.blockLabels[kind === "hidden" ? "block" : kind] });
  if (selection instanceof CellSelection) return make("table");
  const names: string[] = [];
  if (selection instanceof NodeSelection) names.push(selection.node.type.name);
  for (let depth = selection.$from.depth; depth > 0; depth -= 1) names.push(selection.$from.node(depth).type.name);
  if (names.some((name) => name === "table" || name === "tableCell" || name === "tableHeader")) return make("table");
  if (names.includes("kbMermaid")) return make("diagram");
  if (names.includes("codeBlock")) return make("code");
  if (selection instanceof NodeSelection) return make("block");
  if (names.includes("kbCallout")) return make("callout");
  return make(isEmptyTopLevelParagraph(editor) ? "empty" : "text");
}

function editableGuard(editor: Editor): DockAvailability | null {
  return editor.isEditable ? null : no(t.reasons.readOnly);
}

// ---- Format -----------------------------------------------------------------------------------------------------

interface MarkSpec {
  id: "bold" | "italic" | "strike" | "code";
  mark: string;
  label: string;
  glyph: GlyphName;
  shortcut: string;
  toggle: (editor: Editor) => boolean;
}

const MARK_SPECS: readonly MarkSpec[] = [
  { id: "bold", mark: "bold", label: t.formatItems.bold, glyph: "bold", shortcut: `${MOD}+B`, toggle: (e) => e.chain().focus().toggleBold().run() },
  { id: "italic", mark: "italic", label: t.formatItems.italic, glyph: "italic", shortcut: `${MOD}+I`, toggle: (e) => e.chain().focus().toggleItalic().run() },
  { id: "strike", mark: "strike", label: t.formatItems.strike, glyph: "strike", shortcut: `${MOD}+Shift+S`, toggle: (e) => e.chain().focus().toggleStrike().run() },
  { id: "code", mark: "code", label: t.formatItems.code, glyph: "api", shortcut: `${MOD}+E`, toggle: (e) => e.chain().focus().toggleCode().run() },
];

function markAction(spec: MarkSpec): DockAction {
  return {
    id: spec.id,
    label: spec.label,
    glyph: spec.glyph,
    shortcut: spec.shortcut,
    group: "format",
    isActive: (editor) => editor.isActive(spec.mark),
    isEnabled: (editor) => editableGuard(editor) ?? (inside(editor, ["codeBlock", "kbMermaid"]) ? no(t.reasons.inCode) : ok()),
    run: (editor) => editor.isEditable && spec.toggle(editor),
  };
}

const LINK_ACTION: DockAction = {
  id: "link",
  label: t.formatItems.link,
  glyph: "link",
  shortcut: `${MOD}+K`,
  group: "format",
  needsInput: true,
  isActive: (editor) => editor.isActive("link"),
  isEnabled: (editor) => editableGuard(editor) ?? (inside(editor, ["codeBlock", "kbMermaid"]) ? no(t.reasons.inCode) : ok()),
  // Removing is the only thing that needs no address; adding goes through `applyLink` after the caller asks for one.
  run: (editor) => editor.isEditable && editor.isActive("link") && editor.chain().focus().extendMarkRange("link").unsetLink().run(),
};

// ---- Turn into --------------------------------------------------------------------------------------------------

const TURN_SPECS: ReadonlyArray<{ target: KbTurnIntoId; glyph: GlyphName; node: string }> = [
  { target: "paragraph", glyph: "text", node: "paragraph" },
  { target: "heading1", glyph: "heading1", node: "heading" },
  { target: "heading2", glyph: "heading2", node: "heading" },
  { target: "heading3", glyph: "heading3", node: "heading" },
  { target: "bulletList", glyph: "list", node: "bulletList" },
  { target: "orderedList", glyph: "listordered", node: "orderedList" },
  { target: "taskList", glyph: "check", node: "taskList" },
  { target: "quote", glyph: "quote", node: "blockquote" },
  { target: "codeBlock", glyph: "api", node: "codeBlock" },
  { target: "callout", glyph: "info", node: "kbCallout" },
];

function turnAction(spec: (typeof TURN_SPECS)[number]): DockAction {
  const blockNode = (editor: Editor) => {
    const pos = selectedKbBlockPos(editor);
    return pos === null ? null : { pos, node: editor.state.doc.nodeAt(pos) };
  };
  return {
    id: `turn.${spec.target}`,
    label: t.turn[spec.target],
    glyph: spec.glyph,
    group: "turnInto",
    isActive: (editor) => {
      const found = blockNode(editor);
      return !!found?.node && kbBlockKind(found.node) === spec.target;
    },
    isEnabled: (editor) => {
      const guard = editableGuard(editor);
      if (guard) return guard;
      if (inCell(editor)) return no(t.reasons.inTableCell);
      const found = blockNode(editor);
      if (!found?.node) return no(t.reasons.noBlock);
      if (!isConvertible(found.node)) return no(t.reasons.notConvertible);
      const reason = kbTurnIntoDisabledReason(found.node, spec.target);
      return reason ? no(reason) : ok();
    },
    run: (editor) => {
      if (!editor.isEditable || !contextOk(editor, spec.target)) return false;
      const found = blockNode(editor);
      return found ? turnKbBlockInto(editor, found.pos, spec.target) : false;
    },
  };
}

/** The run-time re-check of a conversion: same rules as `isEnabled` without the allocation of a reason. */
function contextOk(editor: Editor, target: KbTurnIntoId): boolean {
  if (inCell(editor)) return false;
  const pos = selectedKbBlockPos(editor);
  const node = pos === null ? null : editor.state.doc.nodeAt(pos);
  return !!node && isConvertible(node) && kbTurnIntoDisabledReason(node, target) === null;
}

// ---- Insert -----------------------------------------------------------------------------------------------------

type InsertId = "table" | "diagram" | "image" | "callout" | "divider" | "taskList";

const INSERT_SPECS: ReadonlyArray<{ id: InsertId; slash: KbSlashItemId; glyph: GlyphName }> = [
  { id: "table", slash: "table", glyph: "table" },
  { id: "diagram", slash: "mermaid", glyph: "network" },
  { id: "image", slash: "image", glyph: "image" },
  { id: "callout", slash: "callout", glyph: "info" },
  { id: "divider", slash: "divider", glyph: "divider" },
  { id: "taskList", slash: "taskList", glyph: "check" },
];

function hasCommand(editor: Editor, name: string): boolean {
  return typeof (editor.commands as Record<string, unknown>)[name] === "function";
}

/** Schema capability of an insert (the slash menu's `itemAvailable`, plus the upload service for the image). */
function insertSupported(editor: Editor, id: InsertId, options: DockOptions): boolean {
  const nodes = editor.schema.nodes;
  switch (id) {
    case "table":
      return !!nodes.table;
    case "diagram":
      return !!nodes.kbMermaid;
    case "callout":
      return !!nodes.kbCallout;
    case "taskList":
      return !!nodes.taskList;
    case "divider":
      return !!nodes.horizontalRule;
    case "image":
      return hasCommand(editor, "insertAttachment") && options.uploadAvailable === true;
  }
}

function insertAvailability(editor: Editor): DockAvailability {
  const guard = editableGuard(editor);
  if (guard) return guard;
  if (inCell(editor)) return no(t.reasons.inTableCell);
  if (inCode(editor)) return no(t.reasons.inCode);
  // AC-03: only an empty top-level paragraph. A paragraph with text, a list or task item and a callout would be
  // converted or toggled off instead of receiving the block.
  return isEmptyTopLevelParagraph(editor) ? ok() : no(t.reasons.notEmpty);
}

function insertAction(spec: (typeof INSERT_SPECS)[number]): DockAction {
  return {
    id: `insert.${spec.id}`,
    label: t.insertItems[spec.id],
    glyph: spec.glyph,
    group: "insert",
    isActive: () => false,
    isEnabled: (editor, options = {}) => {
      if (!insertSupported(editor, spec.id, options)) return no(spec.id === "image" && !options.uploadAvailable ? t.reasons.noUpload : t.reasons.unsupported);
      return insertAvailability(editor);
    },
    run: (editor, options = {}) => {
      if (!editor.isEditable || !insertSupported(editor, spec.id, options) || !insertAvailability(editor).enabled) return false;
      if (spec.id === "image") return editor.commands.insertAttachment({ kind: "image" });
      // Same code path as the slash item: an empty range deletes nothing, the block is applied at the caret.
      const { from } = editor.state.selection;
      const before = editor.state.doc;
      runSlashItem(editor, { from, to: from }, spec.slash);
      return editor.state.doc !== before;
    },
  };
}

// ---- Callout kind -----------------------------------------------------------------------------------------------

function calloutKindAction(kind: KbCalloutKind): DockAction {
  return {
    id: `calloutKind.${kind}`,
    label: t.calloutKinds[kind],
    glyph: "info",
    group: "calloutKind",
    isActive: (editor) => editor.isActive("kbCallout", { kind }),
    isEnabled: (editor) => {
      if (!editor.schema.nodes.kbCallout) return no(t.reasons.unsupported);
      return editableGuard(editor) ?? (editor.isActive("kbCallout") ? ok() : no(t.reasons.notInCallout));
    },
    run: (editor) => editor.isEditable && editor.isActive("kbCallout") && editor.chain().focus().updateAttributes("kbCallout", { kind }).run(),
  };
}

// ---- Block ------------------------------------------------------------------------------------------------------

const DELETE_BLOCK: DockAction = {
  id: "block.delete",
  label: t.deleteBlock,
  glyph: "trash",
  group: "block",
  isActive: () => false,
  isEnabled: (editor) => editableGuard(editor) ?? (selectedKbBlockPos(editor) === null ? no(t.reasons.noBlock) : ok()),
  run: (editor) => {
    if (!editor.isEditable) return false;
    const pos = selectedKbBlockPos(editor);
    if (pos === null || !deleteKbBlock(editor, pos)) return false;
    offerKbUndo(editor, t.blockDeleted);
    return true;
  },
};

/** The diagram under the caret (a caret in its source or a NodeSelection of it), as a top-level block position. */
function diagramPos(editor: Editor): number | null {
  const pos = selectedKbBlockPos(editor);
  return pos !== null && editor.state.doc.nodeAt(pos)?.type.name === "kbMermaid" ? pos : null;
}

// ALY-138.4 (AC-07, D-03): the diagram context offers Copy source and Delete block; Code / Split / Preview lives in
// the node view. Copy reads the stored source (the node's text) and keeps copyKbCode's success / failure toasts.
const COPY_DIAGRAM_SOURCE: DockAction = {
  id: "diagram.copySource",
  label: t.copySource,
  glyph: "copy",
  group: "block",
  isActive: () => false,
  isEnabled: (editor) => (diagramPos(editor) === null ? no(t.reasons.notInDiagram) : ok()),
  run: (editor) => {
    const pos = diagramPos(editor);
    if (pos === null) return false;
    void copyKbCode(editor, pos);
    return true;
  },
};

// ---- Table (ALY-137.3; AC-04, BR-03, BR-04, D-03) ---------------------------------------------------------------

/** The dock's text for a reason of table-commands.ts (BR-03: the header row is explained, never just greyed out). */
function tableReason(command: TableEditCommand, reason: TableBlockReason): string {
  switch (reason) {
    case "readOnly":
      return t.reasons.readOnly;
    case "notInTable":
      return t.reasons.notInTable;
    case "onlyColumn":
      return t.reasons.onlyColumn;
    case "headerRow":
      return command === "addRowBefore" ? t.reasons.rowAboveHeader : t.reasons.headerRow;
  }
}

const TABLE_EDIT_SPECS: ReadonlyArray<{ command: TableEditCommand; glyph: GlyphName; group: DockGroupId }> = [
  { command: "addRowBefore", glyph: "arrowup", group: "tableRow" },
  { command: "addRowAfter", glyph: "arrowdown", group: "tableRow" },
  { command: "addColumnBefore", glyph: "arrowleft", group: "tableColumn" },
  { command: "addColumnAfter", glyph: "arrowright", group: "tableColumn" },
  { command: "deleteRow", glyph: "minus", group: "tableRow" },
  { command: "deleteColumn", glyph: "minus", group: "tableColumn" },
  { command: "deleteTable", glyph: "trash", group: "block" },
];

function tableEditAction(spec: (typeof TABLE_EDIT_SPECS)[number]): DockAction {
  const availability = (editor: Editor): DockAvailability => {
    const found = tableCommandAvailability(editor, spec.command);
    return "reason" in found ? no(tableReason(spec.command, found.reason)) : ok();
  };
  return {
    id: `table.${spec.command}`,
    label: t.table[spec.command],
    glyph: spec.glyph,
    group: spec.group,
    isActive: () => false,
    isEnabled: availability,
    // Re-checks availability (read-only included); the deletes offer the Undo notice (block-ops).
    run: (editor) => runTableCommand(editor, spec.command),
  };
}

/** D-03: Markdown tables always have a header row, so the control is shown on and disabled, with the reason. */
const HEADER_ROW: DockAction = {
  id: "table.headerRow",
  label: t.table.headerRow,
  glyph: "lock",
  group: "tableRow",
  toggle: true,
  text: true,
  explain: true,
  isActive: () => true,
  isEnabled: () => no(t.reasons.headerRowAlways),
  run: () => false,
};

const ALIGN_SPECS: ReadonlyArray<{ align: ColumnAlign; glyph: GlyphName }> = [
  { align: "left", glyph: "alignleft" },
  { align: "center", glyph: "aligncenter" },
  { align: "right", glyph: "alignright" },
  { align: "none", glyph: "ban" },
];

function alignAction(spec: (typeof ALIGN_SPECS)[number]): DockAction {
  return {
    id: `table.align.${spec.align}`,
    label: t.align[spec.align],
    glyph: spec.glyph,
    group: "tableAlign",
    toggle: true,
    isActive: (editor) => getColumnAlign(editor) === spec.align,
    isEnabled: (editor) => editableGuard(editor) ?? (canSetColumnAlign(editor) ? ok() : no(t.reasons.notInTable)),
    run: (editor) => canSetColumnAlign(editor) && setColumnAlign(editor, spec.align),
  };
}

// ---- Registry ---------------------------------------------------------------------------------------------------

/** The single registry (D-04): every action the dock, the palette and the accessory can show or run. */
export const DOCK_ACTIONS: readonly DockAction[] = [
  ...MARK_SPECS.map(markAction),
  LINK_ACTION,
  ...TURN_SPECS.map(turnAction),
  ...INSERT_SPECS.map(insertAction),
  ...KB_CALLOUT_KINDS.map(calloutKindAction),
  ...TABLE_EDIT_SPECS.map(tableEditAction),
  HEADER_ROW,
  ...ALIGN_SPECS.map(alignAction),
  COPY_DIAGRAM_SOURCE,
  DELETE_BLOCK,
];

export function getDockAction(id: string): DockAction | undefined {
  return DOCK_ACTIONS.find((action) => action.id === id);
}

/** Whether the editor's schema supports the action at all (an unsupported action is never offered, AC-12). */
export function isDockActionSupported(editor: Editor, action: DockAction, options: DockOptions = {}): boolean {
  const nodes = editor.schema.nodes;
  const marks = editor.schema.marks;
  const id = action.id;
  if (action.group === "format") return !!marks[id];
  if (action.group === "turnInto") {
    const spec = TURN_SPECS.find((s) => `turn.${s.target}` === id);
    return !!spec && !!nodes[spec.node];
  }
  if (action.group === "insert") return insertSupported(editor, id.slice("insert.".length) as InsertId, options);
  if (action.group === "calloutKind") return !!nodes.kbCallout;
  if (id.startsWith("table.")) return !!nodes.table;
  if (id.startsWith("diagram.")) return !!nodes.kbMermaid;
  return true;
}

const pick = (editor: Editor, options: DockOptions, ids: readonly string[]): DockAction[] =>
  ids
    .map((id) => getDockAction(id))
    .filter((action): action is DockAction => !!action && isDockActionSupported(editor, action, options));

const FORMAT_IDS = ["bold", "italic", "strike", "code", "link"] as const;
const TURN_IDS = TURN_SPECS.map((s) => `turn.${s.target}`);
const INSERT_IDS = INSERT_SPECS.map((s) => `insert.${s.id}`);
const KIND_IDS = KB_CALLOUT_KINDS.map((k) => `calloutKind.${k}`);
// AC-04 in the dock's order: rows (the Header row control with them), columns, alignment, then the table itself.
const TABLE_ROW_IDS = ["table.addRowBefore", "table.addRowAfter", "table.deleteRow", "table.headerRow"];
const TABLE_COLUMN_IDS = ["table.addColumnBefore", "table.addColumnAfter", "table.deleteColumn"];
const TABLE_ALIGN_IDS = ALIGN_SPECS.map((s) => `table.align.${s.align}`);

/** The groups to show for a context (AC-02, AC-03, AC-04); empty groups are dropped, unsupported actions never appear. */
export function actionsFor(editor: Editor, context: DockContext, options: DockOptions = {}): DockGroup[] {
  const group = (id: DockGroupId, ids: readonly string[]): DockGroup => ({ id, label: t.groups[id], actions: pick(editor, options, ids) });
  let groups: DockGroup[];
  switch (context.kind) {
    case "hidden":
      groups = [];
      break;
    case "text":
      groups = [group("format", FORMAT_IDS), group("turnInto", TURN_IDS)];
      break;
    case "empty":
      groups = [group("insert", INSERT_IDS)];
      break;
    case "callout":
      groups = [group("format", FORMAT_IDS), group("turnInto", TURN_IDS), group("calloutKind", KIND_IDS), group("block", ["block.delete"])];
      break;
    case "code":
      groups = [group("turnInto", TURN_IDS), group("block", ["block.delete"])];
      break;
    case "table":
      groups = [
        group("tableRow", TABLE_ROW_IDS),
        group("tableColumn", TABLE_COLUMN_IDS),
        group("tableAlign", TABLE_ALIGN_IDS),
        // Delete table only: Delete block would do the same (one toolbar, one way; AC-06).
        group("block", ["table.deleteTable"]),
      ];
      break;
    case "diagram":
      groups = [group("block", ["diagram.copySource", "block.delete"])];
      break;
    case "block":
      groups = [group("block", ["block.delete"])];
      break;
  }
  return groups.filter((g) => g.actions.length > 0);
}
