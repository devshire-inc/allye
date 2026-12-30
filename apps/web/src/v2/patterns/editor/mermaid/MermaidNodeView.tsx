import { NodeSelection, Selection } from "@tiptap/pm/state";
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@v2/ui";
import { cn } from "@v2/ui/cn";

import { KB_MERMAID_PREVIEW_DEBOUNCE_MS } from "@/components/kb/editor/blocks";
import { KB_MERMAID_MAX_EDGES, KB_MERMAID_MAX_TEXT_SIZE } from "@/components/ui/mermaid-block";
import { kbStrings } from "@/lib/kb-strings";

import { MermaidView } from "./MermaidView";
import { mermaidViewStrings } from "./strings";
import { MERMAID_TEMPLATES, type MermaidTemplate } from "./templates";

// v2 Mermaid NodeView of the editor (ALY-73.13, ALY-138, ALY-255.1): editable source and debounced live preview.
// The Code / Split / Preview group chooses what shows; the source stays in the DOM when hidden (it is the node's
// content). A block opens in Preview (the diagram alone), in editable and read-only editors alike; a block that is
// EMPTY when it mounts in an editable editor opens in Split (template chips, source and live preview) and keeps it.
// The initial view is decided once at mount; afterwards only a button press changes it, plus one automatic switch:
// when the editor selection enters the hidden source of a Preview block (or the block mounts in Preview in a focused
// editor whose caret is already inside it), the block reveals it in Split. Pressing Preview moves a caret that sits in
// the source out of the block, so the source is never edited while hidden. Split sits side by side when the CONTAINER (not the viewport) is at least 560px wide,
// stacked (code first, preview below) otherwise. The view is per block instance, never serialized nor persisted.
// Keeps the DOM contract of the KB block (the `data-kb-mermaid` attribute, the toggle group and the labelled source
// and preview regions).

type View = "split" | "code" | "preview";

/** Container width (px) from which Split sits side by side (D-05). */
export const MERMAID_SPLIT_MIN_WIDTH = 560;

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export function V2MermaidNodeView({ node, editor, getPos }: NodeViewProps) {
  // `width` is null until measured: the first render is stacked and hidden, so the measured layout lands before paint.
  const wrapperRef = useRef<HTMLElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  // Decided once at mount, never recomputed: an empty block of an editable editor starts in Split, any other in Preview.
  const [view, setView] = useState<View>(() => (editor.isEditable && node.textContent.trim() === "" ? "split" : "preview"));
  useLayoutEffect(() => {
    const element = wrapperRef.current;
    if (!element) return undefined;
    setWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const wide = width !== null && width >= MERMAID_SPLIT_MIN_WIDTH;
  // The source range of this node in the current document, or null when the node is gone.
  const sourceRange = () => {
    const pos = getPos();
    if (typeof pos !== "number") return null;
    const current = editor.state.doc.nodeAt(pos);
    if (!current) return null;
    return { pos, size: current.nodeSize, start: pos + 1, end: pos + current.nodeSize - 1 };
  };
  const selectionInSource = () => {
    const range = sourceRange();
    if (!range) return null;
    const { from, to } = editor.state.selection;
    return (from >= range.start && from <= range.end) || (to >= range.start && to <= range.end) ? range : null;
  };
  // Reveal: while in Preview, the selection of an editable editor entering this node's source switches it to Split.
  // Only selection updates count, never focus (a click's focus precedes its selection: the stale start-of-document
  // caret would flip the first block). On subscribe, a focused caret already inside (mount, paste) also reveals.
  useEffect(() => {
    if (view !== "preview") return undefined;
    const reveal = () => {
      if (editor.isEditable && selectionInSource()) setView("split");
    };
    if (editor.isFocused) reveal();
    editor.on("selectionUpdate", reveal);
    return () => {
      editor.off("selectionUpdate", reveal);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- selectionInSource reads getPos/editor, both listed.
  }, [view, editor, getPos]);
  // Pressing Preview hides the source: a caret inside it moves to the nearest place after the block (or before it),
  // else the block itself is selected, so Enter or typing never edits text the user cannot see. Focus is kept.
  const choose = (mode: View) => {
    const range = mode === "preview" && editor.isEditable ? selectionInSource() : null;
    if (range) {
      const { doc } = editor.state;
      const target =
        Selection.findFrom(doc.resolve(range.pos + range.size), 1, true) ??
        Selection.findFrom(doc.resolve(range.pos), -1, true) ??
        NodeSelection.create(doc, range.pos);
      editor.view.dispatch(editor.state.tr.setSelection(target));
    }
    setView(mode);
  };
  const preview = useDebouncedValue(node.textContent, KB_MERMAID_PREVIEW_DEBOUNCE_MS);
  const labels = kbStrings.editor.blocks;
  const toggle = kbStrings.menus.mermaid;
  const isEmpty = node.textContent.trim() === "";
  // BR-02: a template only ever fills an EMPTY diagram. One transaction, so one undo step.
  const applyTemplate = (template: MermaidTemplate) => {
    const pos = getPos();
    if (typeof pos !== "number" || !editor.isEditable) return;
    const current = editor.state.doc.nodeAt(pos);
    if (!current || current.type !== node.type || current.textContent.trim() !== "") return;
    const from = pos + 1;
    editor.view.dispatch(editor.state.tr.insertText(template.source, from, from + current.content.size));
    editor.view.focus();
  };
  const button = (mode: View, text: string) => (
    <Button
      variant="ghost"
      size="sm"
      aria-pressed={view === mode}
      className={cn(view === mode && "bg-ay-r text-ay-t")}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => choose(mode)}
    >
      {text}
    </Button>
  );
  return (
    <NodeViewWrapper
      ref={wrapperRef}
      data-kb-mermaid=""
      data-ay-mermaid-node=""
      data-kb-mermaid-view={view}
      data-ay-mermaid-layout={wide ? "row" : "stacked"}
      className="my-ay-12 flex flex-col gap-ay-8"
    >
      <div contentEditable={false} role="group" aria-label={toggle.toggleLabel} className="flex select-none gap-ay-4">
        {button("code", toggle.code)}
        {button("split", mermaidViewStrings.split)}
        {button("preview", toggle.preview)}
      </div>
      {isEmpty && editor.isEditable ? (
        <div contentEditable={false} role="group" aria-label={mermaidViewStrings.templatesLabel} className="flex select-none flex-wrap gap-ay-4">
          {MERMAID_TEMPLATES.map((template) => (
            <Button
              key={template.id}
              variant="ghost"
              size="sm"
              data-ay-mermaid-template={template.id}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyTemplate(template)}
            >
              {template.label}
            </Button>
          ))}
        </div>
      ) : null}
      <div
        data-ay-mermaid-body=""
        className={cn("flex gap-ay-8", wide && view === "split" ? "flex-row" : "flex-col", width === null && "invisible")}
      >
        <pre
          aria-label={labels.mermaidLabel}
          className={cn(
            "m-ay-0 min-w-0 flex-1 overflow-x-auto rounded-ay-16 border border-ay-b bg-ay-bg p-ay-16 font-mono text-ay-sm text-ay-t2",
            view === "preview" && "hidden",
          )}
        >
          {/* `as` is typed "div" only; a <code> keeps the KB markup (code.language-mermaid) and the copy/paste rules. */}
          <NodeViewContent as={"code" as "div"} className="language-mermaid" />
        </pre>
        {/* Kept mounted (hidden in Code view) so the last valid diagram survives a view switch (BR-03); a hidden diagram is not visible, so it does not render. */}
        <div
          contentEditable={false}
          role="group"
          aria-label={labels.mermaidPreviewLabel}
          className={cn("min-w-0 flex-1 select-none", view === "code" && "hidden")}
        >
          {preview.trim() === "" ? (
            <p className="m-ay-0 text-ay-sm italic text-ay-m">{labels.mermaidPlaceholder}</p>
          ) : (
            <MermaidView code={preview} keepLastValid hardened maxTextSize={KB_MERMAID_MAX_TEXT_SIZE} maxEdges={KB_MERMAID_MAX_EDGES} />
          )}
        </div>
      </div>
    </NodeViewWrapper>
  );
}
