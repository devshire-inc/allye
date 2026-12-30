import { useRef, useState } from "react";
import { Link } from "react-router-dom";

import { specPath } from "@/lib/projects/routes";
import type { SpecAnchor, TaskDetail } from "@/types/projects.types";
import { Popover, PopoverAnchor, PopoverContent, useConfirm } from "@v2/ui";
import { PROJECTS_LABELS } from "@/lib/projects/labels";

import { EditableDisplay, EmptyValue } from "./EditableText";

// Refs of a task (TK-11): anchors as links to the spec anchor, a picker of the spec's non-deprecated
// anchors; closing the picker saves, Esc cancels (with unsaved picks it asks "Discard changes?" first).

export interface TaskRefsProps {
  projectKey: string;
  specKey: string;
  refs: string[];
  refsDetail?: TaskDetail["refs_detail"];
  anchors: SpecAnchor[];
  editable: boolean;
  onChange: (refs: string[]) => void;
  error?: string | null;
}

const CHIP =
  "rounded-ay-6 border border-ay-b2 bg-ay-as px-ay-8 py-ay-2 font-mono text-ay-sm text-ay-a no-underline hover:border-ay-a";

export function TaskRefs({ projectKey, specKey, refs, refsDetail = [], anchors, editable, onChange, error }: TaskRefsProps) {
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>(refs);
  const confirming = useRef(false);
  const detail = new Map(refsDetail.map((r) => [r.anchor, r]));
  const options = anchors.filter((a) => !a.deprecated);

  const setOpenAndSave = (next: boolean) => {
    if (!next && confirming.current) return;
    if (next) setDraft(refs);
    else if (open && draft.join(",") !== refs.join(",")) onChange(draft);
    setOpen(next);
  };

  const cancelOnEscape = async () => {
    if (draft.join(",") !== refs.join(",")) {
      confirming.current = true;
      const discard = await confirm({
        title: "Discard changes?",
        description: PROJECTS_LABELS.unsavedChanges,
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
        tone: "danger",
      });
      confirming.current = false;
      if (!discard) return;
    }
    setDraft(refs);
    setOpen(false);
  };

  return (
    <div className="flex flex-col gap-ay-4">
      <Popover open={open} onOpenChange={setOpenAndSave}>
        <PopoverAnchor asChild>
          <div>
            <EditableDisplay label="Refs" editable={editable} onEdit={() => setOpenAndSave(true)}>
              <div className="flex flex-wrap items-center gap-ay-6">
                {refs.length === 0 ? <EmptyValue>{editable ? "No refs. Click to pick anchors." : "No refs"}</EmptyValue> : null}
                {refs.map((ref) => {
                  const d = detail.get(ref);
                  return (
                    <Link
                      key={ref}
                      to={specPath(projectKey, specKey, ref)}
                      title={d?.text ?? (d?.deprecated ? "Deprecated anchor" : ref)}
                      className={`${CHIP} ${d?.deprecated ? "line-through opacity-60" : ""}`}
                    >
                      {ref}
                    </Link>
                  );
                })}
              </div>
            </EditableDisplay>
          </div>
        </PopoverAnchor>
        <PopoverContent
          align="start"
          aria-label="Pick refs"
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            void cancelOnEscape();
          }}
        >
          <div role="group" aria-label="Spec anchors" className="flex max-h-ay-listbox-max w-ay-listbox flex-col gap-ay-2 overflow-y-auto">
            {options.length === 0 ? <p className="m-ay-0 p-ay-8 text-ay-sm text-ay-m">The spec has no anchors.</p> : null}
            {options.map((a) => {
              const checked = draft.includes(a.anchor);
              return (
                <button
                  key={a.anchor}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  onClick={() => setDraft((prev) => (prev.includes(a.anchor) ? prev.filter((x) => x !== a.anchor) : [...prev, a.anchor]))}
                  className="flex flex-col items-start rounded-ay-8 border-0 bg-transparent px-ay-8 py-ay-6 text-left text-ay-sm text-ay-t hover:bg-ay-r"
                >
                  <span className="font-mono">{`${checked ? "✓ " : ""}${a.anchor}`}</span>
                  <span className="max-w-full truncate text-ay-xs text-ay-m">{a.text}</span>
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
      {error ? (
        <p role="alert" className="m-ay-0 text-ay-sm text-ay-red">
          {error}
        </p>
      ) : null}
    </div>
  );
}
