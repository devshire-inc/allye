import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { runGuarded } from "@v2/patterns/document/leave-registry";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@v2/ui";
import { paletteStore, usePaletteStore } from "../palette-store";
import { toSegments } from "./match";
import type { PaletteItem } from "./types";
import { openInNewTab } from "./openTarget";
import { flattenSections, usePaletteSections } from "./usePaletteItems";

// CommandPalette (ALY-71.8, AC-08, BR-08, D-02). Prototype CommandPalette.dc.html: 880 wide dialog,
// 64 input row with the accent `>` prompt and an esc hint, `// LABEL` group headers, rows with a tile,
// highlighted match segments, the `no matches for "q"_` empty state, and a 280 preview aside.
// Normalized: radius 20 -> 16 (Dialog), tile 32/52 kept as scale steps. Dropped (no API or out of
// scope): scope tabs for memories/people/tasks, preview detail text, "+ new note", commands.
// Motion is the Dialog's (opacity/transform, zero under reduced motion); the caret blink is omitted.

const ICON_TILE = 16;
const ICON_PREVIEW = 24;
const ROW =
  "flex w-full cursor-pointer items-center gap-ay-12 rounded-ay-8 px-ay-10 py-ay-8 text-left text-ay-base text-ay-t focus:outline-none";
const TILE =
  "flex size-ay-32 shrink-0 items-center justify-center rounded-ay-8 border border-ay-b bg-ay-r font-mono text-ay-2xs font-bold";
const KIND_TONE: Record<PaletteItem["kind"], string> = {
  recent: "text-ay-t2",
  nav: "text-ay-a",
  project: "text-ay-a",
  spec: "text-ay-blue",
  kb: "text-ay-g",
  action: "text-ay-a",
};
const KIND_LABEL: Record<PaletteItem["kind"], string> = {
  recent: "recent",
  nav: "navigate",
  project: "project",
  spec: "spec",
  kb: "note",
  action: "action",
};
const ACTION_LABEL: Record<PaletteItem["kind"], string> = {
  recent: "open note",
  nav: "go to",
  project: "open project",
  spec: "open spec",
  kb: "open note",
  action: "run",
};

function Label({ item }: { item: PaletteItem }) {
  return (
    <>
      {toSegments(item.label, item.hits).map((seg, i) =>
        seg.hit ? (
          <span key={i} className="font-bold text-ay-a underline">
            {seg.text}
          </span>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  );
}

function Tile({ item, preview = false }: { item: PaletteItem; preview?: boolean }) {
  const size = preview ? "size-ay-palette-tile rounded-ay-12 bg-ay-as border-ay-b2" : "";
  return (
    <span aria-hidden="true" className={`${TILE} ${KIND_TONE[item.kind]} ${size}`}>
      {item.glyph ? <PixelIcon name={item.glyph} size={preview ? ICON_PREVIEW : ICON_TILE} /> : item.tile}
    </span>
  );
}

/** The one global palette (D-02). State lives in `palette-store`; Cmd/Ctrl+K toggles it. */
export function CommandPalette() {
  const { open, query, openPalette, close, setQuery } = usePaletteStore();
  const navigate = useNavigate();
  const sections = usePaletteSections(open, query);
  const items = useMemo(() => flattenSections(sections), [sections]);
  const [active, setActive] = useState(0);
  const signature = items.map((i) => i.id).join("|");

  // One owner of Cmd/Ctrl+K (D-02): the header CommandBar handles it first (document listener) and marks
  // the event handled; this window listener only acts on events nobody handled, and opening is idempotent.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      const state = paletteStore.getState();
      if (state.open) state.close();
      else state.openPalette();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A forced logout unmounts the shell without going through a team switch: nothing may survive it.
  useEffect(() => () => paletteStore.reset(), []);

  useEffect(() => setActive(0), [signature]);
  const index = Math.min(active, Math.max(0, items.length - 1));
  const current = items[index];

  const go = (item: PaletteItem | undefined, newTab = false) => {
    if (!item) return;
    // Cmd/Ctrl+Enter: new tab/window; falls back to in-app navigation when no web URL can be built.
    if (newTab && openInNewTab(item.href)) {
      close();
      return;
    }
    // In-app leave: over a Document with unsaved text it asks first (ALY-292.1). The palette is already closed
    // by then, so on cancel the user is back on the page without it.
    close();
    void runGuarded(() => navigate(item.href));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : items.length - 1;
      setActive((index + step) % items.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(current, event.metaKey || event.ctrlKey);
    }
  };

  const trimmed = query.trim();
  const hasNotice = sections.some((s) => s.notice);
  let position = -1;

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? openPalette() : close())}>
      <DialogContent
        aria-describedby={undefined}
        className="mt-ay-palette-top max-h-ay-palette-max w-full max-w-ay-palette gap-ay-0 self-start overflow-hidden p-ay-0 shadow-ay-modal"
      >
        <DialogTitle className="sr-only">Search and commands</DialogTitle>
        <DialogDescription className="sr-only">Search destinations, projects, specs and notes</DialogDescription>
        <div className="flex h-ay-palette-input shrink-0 items-center gap-ay-12 border-b border-ay-b px-ay-20">
          <span aria-hidden="true" className="font-mono text-ay-2xl text-ay-a">
            &gt;
          </span>
          <input
            role="combobox"
            aria-expanded="true"
            aria-controls="v2-palette-list"
            aria-activedescendant={current ? `v2-palette-${current.id}` : undefined}
            aria-label="Search Allye"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="search destinations, projects, specs, notes…"
            className="h-ay-40 flex-1 border-0 bg-transparent font-mono text-ay-lg text-ay-t outline-none placeholder:text-ay-m"
          />
          <span aria-hidden="true" className="rounded-ay-4 border border-ay-b2 px-ay-6 py-ay-2 font-mono text-ay-xs text-ay-m">
            esc
          </span>
        </div>
        <div className="flex min-h-ay-0 flex-1">
          <div
            id="v2-palette-list"
            role="listbox"
            aria-label="Results"
            className="flex max-h-ay-palette-list-max min-w-ay-0 flex-1 flex-col gap-ay-2 overflow-y-auto p-ay-8"
          >
            {items.length === 0 && trimmed !== "" && !hasNotice ? (
              <div className="flex flex-col items-center gap-ay-10 px-ay-20 py-ay-40 text-center text-ay-m">
                <span className="font-mono text-ay-2xl text-ay-t2">
                  no matches for &quot;{trimmed}&quot;<span className="text-ay-a">_</span>
                </span>
                <span>Try fewer letters.</span>
              </div>
            ) : null}
            {sections.map((section) => (
              <div key={section.id} role="group" aria-label={section.label} className="flex flex-col gap-ay-2">
                <span className="px-ay-10 pb-ay-4 pt-ay-10 font-mono text-ay-2xs tracking-wider text-ay-m">// {section.label}</span>
                {section.notice ? (
                  <span role="status" className="px-ay-10 py-ay-8 text-ay-sm text-ay-m">
                    {section.notice}
                  </span>
                ) : null}
                {section.items.map((item) => {
                  position += 1;
                  const selected = position === index;
                  const at = position;
                  return (
                    <div
                      key={item.id}
                      id={`v2-palette-${item.id}`}
                      role="option"
                      aria-selected={selected}
                      tabIndex={-1}
                      onClick={() => go(item)}
                      onMouseEnter={() => setActive(at)}
                      className={`${ROW} ${selected ? "bg-ay-as shadow-ay-sm" : ""}`}
                    >
                      <Tile item={item} />
                      <span className="flex min-w-ay-0 flex-1 flex-col gap-ay-2">
                        <span className="truncate">
                          <Label item={item} />
                        </span>
                        {item.sub ? <span className="truncate text-ay-sm text-ay-m">{item.sub}</span> : null}
                      </span>
                      {selected ? <span className="font-mono text-ay-xs text-ay-a">↵</span> : null}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          <aside
            aria-label="Preview"
            className="hidden w-ay-palette-aside shrink-0 flex-col gap-ay-12 border-l border-ay-b bg-ay-bg p-ay-20 md:flex"
          >
            {current ? (
              <>
                <Tile item={current} preview />
                <span className="font-mono text-ay-xs text-ay-m">{KIND_LABEL[current.kind]}</span>
                <span className="font-mono text-ay-lg font-bold">{current.label}</span>
                {current.sub ? <span className="text-ay-md text-ay-t2">{current.sub}</span> : null}
                <span className="flex-1" />
                <span className="font-mono text-ay-xs text-ay-m">↵ {ACTION_LABEL[current.kind]}</span>
              </>
            ) : null}
          </aside>
        </div>
        <div className="flex h-ay-40 shrink-0 items-center gap-ay-16 border-t border-ay-b px-ay-16 font-mono text-ay-xs text-ay-m">
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span>⌘↵ new tab</span>
          <span>esc close</span>
          <span className="flex-1" />
          <span>{items.length} results</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
