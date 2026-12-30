import { useEffect, useMemo, useState, useSyncExternalStore, type ReactElement } from "react";

import type { Editor } from "@tiptap/core";

import {
  closeKbPageLinkPicker,
  getKbPageLinkPickerRequest,
  insertKbPageLink,
  subscribeKbPageLinkPicker,
  type KbPageLinkPickerRequest,
} from "@/components/kb/editor/page-links";
import { kbHeadingFragment } from "@/components/kb/editor/page-context";
import { kbCoordsAt } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";
import { Button, ErrorState } from "@v2/ui";

import { MenuList, type MenuListItem } from "../menus/MenuList";
import { LINK_INPUT_CLASS, LISTBOX_CLASS } from "../menus/menu-classes";
import { VirtualAnchorPopover } from "../menus/VirtualAnchorPopover";
import type { EditorPageHit, EditorServices } from "../types";

// The `[[` page link picker (ALY-73.18; AC-03, BR-09, D-07): a popover list on the virtual-anchor primitives,
// anchored at the caret, opened by the request store of page-links.ts (typing `[[`, the bubble's "Link to a page",
// `openKbPageLinkPicker`). It searches through the INJECTED `services.searchPages` (debounced, aborted when the
// query changes or the picker closes), shows loading, empty and failure states (a failure with `ErrorState`
// from the caller's `describeError`), asks before linking a personal note from a shared page and inserts the
// link only through `insertKbPageLink` (which writes `kbPageHref` of a validated short id). The editor's
// selection is not touched until a row is chosen; the search field takes the focus while it is open.

const r = kbStrings.rail.picker;
const DEBOUNCE_MS = 250;
const MIN_QUERY = 2;
const LOCAL_LIMIT = 8;
const LIST_ID = "kb-page-link-list";
const OPTION_PREFIX = "kb-page-link-option-";

interface PickerRow {
  shortId: string;
  title: string;
  fragment: string | null;
  detail: string | null;
  personal: boolean;
}

type SearchState =
  | { status: "idle" | "loading"; hits: readonly EditorPageHit[] }
  | { status: "error"; hits: readonly EditorPageHit[]; error: unknown };

const isAbort = (error: unknown) => (error as { name?: string } | null)?.name === "AbortError";

function toRows(local: readonly EditorPageHit[], hits: readonly EditorPageHit[]): PickerRow[] {
  const seen = new Set<string>();
  const rows: PickerRow[] = [];
  for (const page of local.slice(0, LOCAL_LIMIT)) {
    if (seen.has(page.shortId)) continue;
    seen.add(page.shortId);
    rows.push({ shortId: page.shortId, title: page.title, fragment: null, detail: null, personal: page.personal === true });
  }
  const pages = new Set(seen);
  for (const hit of hits) {
    const last = hit.headingPath?.[hit.headingPath.length - 1];
    const fragment = last ? kbHeadingFragment(last) || null : null;
    // One row per page and section: `headingPath` carries titles only, so a repeated heading title links to the
    // first section with that slug.
    const id = `${hit.shortId}#${fragment ?? ""}`;
    if (!fragment && pages.has(hit.shortId)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ shortId: hit.shortId, title: hit.title, fragment, detail: last ? r.inSection(last) : null, personal: hit.personal === true });
  }
  return rows;
}

export interface PageLinkPickerProps {
  editor: Editor;
  services: EditorServices;
}

export function PageLinkPicker({ editor, services }: PageLinkPickerProps): ReactElement | null {
  const request = useSyncExternalStore(subscribeKbPageLinkPicker, getKbPageLinkPickerRequest, getKbPageLinkPickerRequest);
  // The editor going away never leaves a request pointing at it.
  useEffect(
    () => () => {
      if (getKbPageLinkPickerRequest()?.editor === editor) closeKbPageLinkPicker();
    },
    [editor],
  );
  if (!request || request.editor !== editor || editor.isDestroyed) return null;
  return <PickerBody key={`${request.from}:${request.to}`} editor={editor} request={request} services={services} />;
}

function PickerBody({ editor, request, services }: { editor: Editor; request: KbPageLinkPickerRequest; services: EditorServices }): ReactElement {
  const { searchPages, localPages, describeError, hostPersonal = false } = services;
  const [term, setTerm] = useState("");
  const [debounced, setDebounced] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<SearchState>({ status: "idle", hits: [] });
  const [active, setActive] = useState(0);
  const [confirming, setConfirming] = useState<PickerRow | null>(null);

  // The field lives in a portal that may mount after this component: focus it when it appears.
  const [field, setField] = useState<HTMLInputElement | null>(null);
  useEffect(() => {
    field?.focus();
  }, [field]);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(term.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  useEffect(() => {
    if (debounced.length < MIN_QUERY || !searchPages) {
      setState({ status: "idle", hits: [] });
      return undefined;
    }
    const controller = new AbortController();
    setState((previous) => ({ status: "loading", hits: previous.hits }));
    searchPages(debounced, { signal: controller.signal }).then(
      (hits) => {
        if (!controller.signal.aborted) setState({ status: "idle", hits });
      },
      (error: unknown) => {
        if (controller.signal.aborted || isAbort(error)) return;
        setState({ status: "error", hits: [], error: describeError ? describeError(error) : error });
      },
    );
    return () => controller.abort();
  }, [debounced, attempt, searchPages, describeError]);

  const rows = useMemo(() => toRows(localPages?.(term) ?? [], state.hits), [localPages, term, state.hits]);
  const items = useMemo<MenuListItem[]>(
    () =>
      rows.map((row, index) => ({
        id: String(index),
        label: row.title || r.untitled,
        description: [row.personal ? kbStrings.personal.privateLabel : null, row.detail].filter(Boolean).join(" · ") || undefined,
      })),
    [rows],
  );
  const activeIndex = Math.min(active, Math.max(0, rows.length - 1));
  const loading = state.status === "loading";

  const close = () => closeKbPageLinkPicker();
  const pick = (row: PickerRow) => {
    insertKbPageLink(request, { shortId: row.shortId, title: row.title || kbStrings.shell.untitled }, row.fragment);
    close();
  };
  const choose = (row: PickerRow) => {
    // A personal note's title would be readable by everyone who can read this page: confirm first.
    if (row.personal && !hostPersonal) setConfirming(row);
    else pick(row);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    const count = rows.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (count === 0) return;
      event.preventDefault();
      setActive((activeIndex + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[activeIndex];
      if (row) choose(row);
    }
  };

  return (
    <VirtualAnchorPopover
      open
      getRect={() => kbCoordsAt(editor, request.from)}
      side="bottom"
      align="start"
      // A press outside closes it; a focus move does not (the search field and the editor trade the focus).
      onInteractOutside={(event) => {
        if (event.detail.originalEvent.type === "pointerdown") close();
      }}
      onEscapeKeyDown={(event) => {
        if (event.isComposing) return;
        close();
        editor.commands.focus();
      }}
      data-kb-page-link-picker=""
    >
      <div className="flex flex-col gap-ay-6">
        <input
          ref={setField}
          type="text"
          role="combobox"
          aria-label={r.searchLabel}
          aria-expanded
          aria-autocomplete="list"
          aria-controls={LIST_ID}
          aria-activedescendant={rows.length > 0 ? `${OPTION_PREFIX}${activeIndex}` : undefined}
          placeholder={r.placeholder}
          value={term}
          maxLength={200}
          onChange={(event) => {
            setTerm(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className={LINK_INPUT_CLASS}
        />
        {confirming ? (
          <div role="alert" className="flex flex-col gap-ay-8 rounded-ay-8 border border-ay-b2 bg-ay-as p-ay-8 text-ay-sm text-ay-t">
            <p>{r.personalWarning}</p>
            <div className="flex gap-ay-8">
              <Button size="sm" onClick={() => pick(confirming)}>
                {r.insertAnyway}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setConfirming(null)}>
                {r.cancel}
              </Button>
            </div>
          </div>
        ) : null}
        {state.status === "error" ? (
          <ErrorState variant="inline" error={state.error} onRetry={() => setAttempt((n) => n + 1)} />
        ) : (
          <MenuList
            id={LIST_ID}
            label={r.results}
            items={items}
            activeIndex={activeIndex}
            onActiveChange={setActive}
            onSelect={(item) => {
              const row = rows[Number(item.id)];
              if (row) choose(row);
            }}
            emptyLabel={loading ? r.searching : r.empty}
            optionIdPrefix={OPTION_PREFIX}
            className={LISTBOX_CLASS}
            data={{ "data-kb-page-link-list": "" }}
          />
        )}
        {loading && rows.length > 0 ? (
          <p role="status" className="px-ay-8 text-ay-xs text-ay-m">
            {r.searching}
          </p>
        ) : null}
      </div>
    </VirtualAnchorPopover>
  );
}
