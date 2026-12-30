import { Suspense, useCallback, useEffect, useRef, useState } from "react";

import { Button, ErrorState, Skeleton, useConfirm, type UserError } from "@v2/ui";

import { LazyMarkdownViewer } from "../editor";
import type { SaveFailure, StoredDraftLike } from "./autosave";

// Conflict panel and restore banner of the editing patterns (ALY-134.5; BR-05, AC-08, AC-11, AC-12, D-05,
// NFR-02). Presentational: the screen injects the reads and the intents (D-03 of ALY-70).
//  - SaveConflict: autosave is paused (BR-05). Compare loads "theirs" through an injected NORMAL read call (never
//    from a 409 body, D-05) and shows both texts with the strict viewer (`kb={{}}`: no raw HTML, inert images and
//    links), side by side from md and stacked on phones. Keep mine sits behind a confirm that names the other
//    author when known; Take theirs adopts the remote text. A 403/404 while reading shows "You no longer have
//    access" and no content.
//  - DraftBanner: a stored copy found on open (Restore / Discard / View changes) or a NEWER copy written by
//    another tab. It never takes focus and never touches the editor on its own.
//  - decideDraftOnOpen: the pure rule for a stored copy against the server text (AC-12).
// Focus goes back to the editor through `returnFocus` after Restore, Keep mine and Take theirs (NFR-02).

/** The strict viewer policy (no raw HTML as elements, no remote images, inert links). */
const STRICT = {} as const;

export interface RemoteVersion {
  value: string;
  /** The remote base to save on top of (`updated_at` or a revision). */
  base: string | null;
  /** Who saved it, when the read tells. */
  author?: string | null;
}

export interface SaveConflictProps {
  /** Our text (what the editor holds). */
  mine: string;
  /** A normal read of the current remote version; rejections go through `classify`. */
  loadTheirs: (signal: AbortSignal) => Promise<RemoteVersion>;
  /** Same classification as the engine: `access` and `deleted` mean the person lost access. */
  classify: (error: unknown) => SaveFailure;
  /** Keep mine: resend our text on top of the fresh remote base. */
  onKeepMine: (theirs: RemoteVersion) => void | Promise<void>;
  /** Take theirs: the screen re-seeds the editor with `theirs.value` and calls the engine's `takeTheirs`. */
  onTakeTheirs: (theirs: RemoteVersion) => void | Promise<void>;
  /** Named in the Keep mine confirm when known (for example from the last activity). */
  otherAuthor?: string | null;
  busy?: boolean;
  /** A failure of the last action, built by the caller with `toUserError`. */
  error?: UserError | null;
  /** Moves focus back to the editor. */
  returnFocus?: () => void;
}

type Remote =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; version: RemoteVersion }
  | { status: "no-access" }
  | { status: "failed" };

export function SaveConflict({
  mine,
  loadTheirs,
  classify,
  onKeepMine,
  onTakeTheirs,
  otherAuthor,
  busy = false,
  error,
  returnFocus,
}: SaveConflictProps) {
  const confirm = useConfirm();
  const [remote, setRemote] = useState<Remote>({ status: "idle" });
  const [comparing, setComparing] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abort.current?.abort();
    };
  }, []);

  /** Reads theirs once per request; a stale result (aborted, unmounted) is dropped. */
  const read = useCallback(async (): Promise<RemoteVersion | null> => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setRemote({ status: "loading" });
    try {
      const version = await loadTheirs(controller.signal);
      if (controller.signal.aborted) return null;
      setRemote({ status: "ready", version });
      return version;
    } catch (failure) {
      if (controller.signal.aborted) return null;
      const kind = classify(failure).kind;
      setRemote({ status: kind === "access" || kind === "deleted" ? "no-access" : "failed" });
      return null;
    }
  }, [loadTheirs, classify]);

  const compare = async () => {
    setComparing(true);
    await read();
  };

  /** Runs the caller's intent; a rejection is the caller's to show through `error`, never unhandled. */
  const resolve = async (intent: (theirs: RemoteVersion) => void | Promise<void>, theirs: RemoteVersion) => {
    try {
      await intent(theirs);
    } catch {
      return;
    }
    if (mounted.current) returnFocus?.();
  };

  const keepMine = async () => {
    const ok = await confirm({
      title: "Keep your version?",
      description: otherAuthor
        ? `${otherAuthor} saved changes to this document in the meantime. Keeping yours replaces them.`
        : "Someone saved changes to this document in the meantime. Keeping yours replaces them.",
      confirmLabel: "Keep mine",
      cancelLabel: "Cancel",
      tone: "danger",
    });
    if (!ok || !mounted.current) return;
    const theirs = await read(); // always fresh: the base to save on top of
    if (!theirs || !mounted.current) return;
    await resolve(onKeepMine, theirs);
  };

  const takeTheirs = async () => {
    // What Compare showed is what is taken; without a comparison the version is read now.
    const theirs = remote.status === "ready" ? remote.version : await read();
    if (!theirs || !mounted.current) return;
    await resolve(onTakeTheirs, theirs);
  };

  const noAccess = remote.status === "no-access";
  const disabled = busy || remote.status === "loading" || noAccess;

  return (
    <section
      role="region"
      aria-label="Save conflict"
      aria-busy={busy || remote.status === "loading"}
      className="flex flex-col gap-ay-12 rounded-ay-12 border border-ay-red bg-ay-p p-ay-16"
    >
      <div className="flex flex-col gap-ay-4">
        <h2 className="m-ay-0 font-mono text-ay-md font-bold text-ay-t">This document changed while you were editing</h2>
        <p className="m-ay-0 text-ay-md text-ay-m">
          Autosave is paused. Nothing is overwritten until you choose: compare the two versions, keep yours or take theirs.
        </p>
      </div>

      {noAccess ? (
        <p role="alert" className="m-ay-0 text-ay-md text-ay-red">
          You no longer have access
        </p>
      ) : null}
      {remote.status === "failed" ? (
        <p role="alert" className="m-ay-0 text-ay-md text-ay-red">
          Could not load their version. Try again.
        </p>
      ) : null}
      {error ? <ErrorState error={error} variant="inline" /> : null}

      {comparing && !noAccess && remote.status !== "failed" ? (
        <div
          data-testid="conflict-compare"
          className="grid grid-cols-1 gap-ay-12 md:grid-cols-2"
        >
          <VersionPane label="Mine" content={mine} />
          {remote.status === "ready" ? (
            <VersionPane label={remote.version.author ? `Theirs (${remote.version.author})` : "Theirs"} content={remote.version.value} />
          ) : (
            <div aria-label="Loading their version" className="flex flex-col gap-ay-8">
              <Skeleton className="h-ay-24 w-full" />
              <Skeleton className="h-ay-24 w-full" />
            </div>
          )}
        </div>
      ) : null}

      <div role="group" aria-label="Resolve conflict" className="flex flex-wrap items-center gap-ay-8">
        <Button variant="ghost" size="sm" disabled={disabled} onClick={() => void compare()} aria-label="Compare versions">
          Compare
        </Button>
        <Button variant="ghost" size="sm" disabled={disabled} onClick={() => void keepMine()} aria-label="Keep my version">
          Keep mine
        </Button>
        <Button size="sm" disabled={disabled} onClick={() => void takeTheirs()} aria-label="Take their version">
          Take theirs
        </Button>
      </div>
    </section>
  );
}

function VersionPane({ label, content }: { label: string; content: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-ay-4">
      <span className="font-mono text-ay-xs text-ay-m">{label}</span>
      <div className="max-h-ay-spec-card-max overflow-auto rounded-ay-8 border border-ay-b bg-ay-bg p-ay-12">
        <Suspense fallback={<Skeleton className="h-ay-24 w-full" />}>
          <LazyMarkdownViewer content={content} kb={STRICT} emptyText="Empty." />
        </Suspense>
      </div>
    </div>
  );
}

// ── Draft banner ────────────────────────────────────────────────────────────

export type DraftBannerVariant = "older-base" | "newer" | "other-tab";

export interface DraftBannerProps {
  variant: DraftBannerVariant;
  /** When the copy was written (epoch ms). */
  savedAt: number;
  onRestore: () => void;
  onDiscard: () => void;
  /** Offered for a copy typed on an older version of the document. */
  onViewChanges?: () => void;
  returnFocus?: () => void;
}

const WHEN = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

const BANNER_TEXT: Readonly<Record<DraftBannerVariant, string>> = {
  "older-base": "Unsaved changes from {when} were found on this device. The document changed since then.",
  newer: "Unsaved changes from {when} were found on this device.",
  "other-tab": "Another tab has newer unsaved changes from {when}.",
};

export function DraftBanner({ variant, savedAt, onRestore, onDiscard, onViewChanges, returnFocus }: DraftBannerProps) {
  const text = BANNER_TEXT[variant].replace("{when}", WHEN.format(new Date(savedAt)));
  return (
    <section
      role="group"
      aria-label="Unsaved copy"
      data-draft-variant={variant}
      className="flex flex-wrap items-center gap-ay-8 rounded-ay-8 border border-ay-b2 bg-ay-p px-ay-12 py-ay-8"
    >
      <p className="m-ay-0 flex-1 text-ay-md text-ay-t">{text}</p>
      <Button
        size="sm"
        onClick={() => {
          onRestore();
          returnFocus?.();
        }}
        aria-label="Restore unsaved copy"
      >
        Restore
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          onDiscard();
          returnFocus?.();
        }}
        aria-label="Discard unsaved copy"
      >
        Discard
      </Button>
      {variant === "older-base" && onViewChanges ? (
        <Button variant="ghost" size="sm" onClick={onViewChanges} aria-label="View changes">
          View changes
        </Button>
      ) : null}
    </section>
  );
}

// ── Decision on open ────────────────────────────────────────────────────────

export interface ServerText {
  value: string;
  base: string | null;
}

export type DraftDecision =
  | { kind: "none" }
  /** The copy equals the server text: dropped silently (the caller clears it from the device). */
  | { kind: "drop" }
  /** Show the banner. `base` is the copy's OWN base: restoring never rebases silently. */
  | { kind: "banner"; variant: "older-base" | "newer"; draft: StoredDraftLike; base: string | null };

/**
 * What to do with a stored copy when a field opens (AC-12): none -> nothing; equal to the server text -> drop;
 * typed on an older base than the server's -> banner "older-base" (Restore, Discard, View changes) keeping ITS
 * base; otherwise (on the current base, or an unknown one) -> banner "newer" (Restore, Discard).
 */
export function decideDraftOnOpen(
  copy: StoredDraftLike | null,
  server: ServerText,
  isSame: (a: string, b: string) => boolean = (a, b) => a.trim() === b.trim(),
): DraftDecision {
  if (!copy) return { kind: "none" };
  if (isSame(copy.text, server.value)) return { kind: "drop" };
  const older = copy.base !== null && server.base !== null && copy.base !== server.base;
  return { kind: "banner", variant: older ? "older-base" : "newer", draft: copy, base: copy.base };
}
