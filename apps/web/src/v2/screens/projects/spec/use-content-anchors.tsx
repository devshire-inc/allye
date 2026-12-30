import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { useAppUrl } from "@/hooks/use-app-url";
import { isDesktop } from "@/lib/desktop";
import { parseAnchors } from "@/lib/markdown-anchors";
import { anchorTasksMap } from "@/lib/projects/anchors";
import { anchorHref, specPath } from "@/lib/projects/routes";
import type { SpecAnchor, SpecCoverage, Task } from "@/types/projects.types";
import type { DocumentViewerAnchors } from "@v2/patterns";

import { SpecAnchorCard } from "./SpecAnchorCard";

// Anchors of the spec content (BR-04, SC-05..SC-07): links, deprecated marks, hover / tap card and the
// scroll-to-anchor of the URL (`#AC-03` on web, `?anchor=` on desktop, lib/projects/routes). The viewer
// itself is the Document pattern's body; this hook only produces its `anchors` policy and the card.

const HIGHLIGHT_CLASSES = ["ring-2", "ring-ay-a", "ring-offset-2", "ring-offset-ay-bg"];
const CLOSE_DELAY_MS = 200;

export interface UseContentAnchorsArgs {
  content: string;
  projectKey: string;
  specKey: string;
  anchors: SpecAnchor[];
  coverage?: SpecCoverage | null;
  tasks: Pick<Task, "key" | "title" | "status" | "refs">[];
  /** The element the rendered content lives in (the Document root). */
  containerRef: RefObject<HTMLElement | null>;
  /** Scroll to the anchor of the URL (off while editing or previewing). */
  followLocation: boolean;
}

/** A malformed escape in a hand-edited hash falls back to the raw text instead of throwing. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function useContentAnchors({
  content,
  projectKey,
  specKey,
  anchors,
  coverage,
  tasks,
  containerRef,
  followLocation,
}: UseContentAnchorsArgs): { viewerAnchors: DocumentViewerAnchors; card: React.ReactNode } {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const appUrl = useAppUrl();
  const desktop = isDesktop();
  const [target, setTarget] = useState<{ id: string; el: HTMLElement } | null>(null);
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const deprecated = useMemo(() => new Set(anchors.filter((a) => a.deprecated).map((a) => a.anchor)), [anchors]);
  const resolved = useMemo(() => {
    const set = new Set(anchors.filter((a) => a.resolved).map((a) => a.anchor));
    parseAnchors(content).anchors.forEach((a) => a.resolved && set.add(a.anchor));
    return set;
  }, [anchors, content]);
  const tasksByAnchor = useMemo(() => anchorTasksMap(anchors, coverage, tasks), [anchors, coverage, tasks]);
  const anchorInfo = useMemo(() => new Map(anchors.map((a) => [a.anchor, a])), [anchors]);
  const hrefFor = useCallback((id: string) => anchorHref(id, desktop), [desktop]);

  const cancelClose = useCallback(() => clearTimeout(closeTimer.current), []);
  const scheduleClose = useCallback(() => {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  }, []);
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const goToAnchor = useCallback(
    (id: string) => {
      if (desktop) {
        const next = new URLSearchParams(searchParams);
        next.set("anchor", id);
        setSearchParams(next, { replace: true });
      } else {
        navigate({ pathname: location.pathname, search: location.search, hash: id }, { replace: true });
      }
    },
    [desktop, searchParams, setSearchParams, navigate, location.pathname, location.search],
  );

  const viewerAnchors = useMemo<DocumentViewerAnchors>(
    () => ({
      deprecated,
      resolved,
      hrefFor,
      onAnchorHover: (id, el) => {
        if (id && el) {
          cancelClose();
          setTarget({ id, el });
          setOpen(true);
        } else {
          scheduleClose();
        }
      },
      onAnchorClick: (id, el) => {
        cancelClose();
        setTarget({ id, el });
        setOpen(true);
        goToAnchor(id);
      },
    }),
    [deprecated, resolved, hrefFor, cancelClose, scheduleClose, goToAnchor],
  );

  const rawHash = location.hash.replace(/^#/, "");
  const anchorFromUrl = desktop ? searchParams.get("anchor") : safeDecode(rawHash);
  useEffect(() => {
    if (!followLocation || !anchorFromUrl) return undefined;
    const id = CSS.escape(anchorFromUrl);
    // Anchors (`AC-03`) and open-item markers (`clarification-2`, linked from SPEC_HAS_OPEN_ITEMS errors).
    // The body loads lazily (editor chunk), so the element may not exist yet: look again for a moment.
    let highlighted: HTMLElement | null = null;
    let clear: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const find = () => {
      const el = containerRef.current?.querySelector<HTMLElement>(`[data-anchor="${id}"], [id="${id}"]`);
      if (!el) return false;
      el.scrollIntoView?.({ behavior: "smooth", block: "center" });
      el.classList.add(...HIGHLIGHT_CLASSES);
      highlighted = el;
      clear = setTimeout(() => el.classList.remove(...HIGHLIGHT_CLASSES), 2000);
      return true;
    };
    let poll: ReturnType<typeof setInterval> | undefined;
    if (!find()) {
      poll = setInterval(() => {
        tries += 1;
        if (find() || tries >= 40) clearInterval(poll);
      }, 50);
    }
    return () => {
      clearInterval(poll);
      clearTimeout(clear);
      highlighted?.classList.remove(...HIGHLIGHT_CLASSES);
    };
  }, [followLocation, anchorFromUrl, content, containerRef]);

  const info = target ? anchorInfo.get(target.id) : undefined;
  const card = (
    <SpecAnchorCard
      target={target}
      open={open}
      onOpenChange={setOpen}
      text={info?.text}
      deprecated={info?.deprecated ?? (target ? deprecated.has(target.id) : false)}
      tasks={target ? (tasksByAnchor.get(target.id) ?? []) : []}
      linkUrl={target ? appUrl(specPath(projectKey, specKey, target.id, desktop)) : ""}
      onPointerEnter={cancelClose}
      onPointerLeave={scheduleClose}
    />
  );
  return { viewerAnchors, card };
}
