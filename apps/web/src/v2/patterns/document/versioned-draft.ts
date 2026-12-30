import { useCallback, useEffect, useRef, useState } from "react";

import type { DraftMirrorEventLike, DraftMirrorLike, StoredDraftLike } from "./autosave";

// Local draft of a versioned document (ALY-140.1; BR-01, BR-02, BR-03, BR-06, BR-07, AC-01, AC-02, AC-05, AC-06,
// AC-08, D-01, D-04, NFR-01). Specs and skills never autosave to the server (that would mint a version): the
// edit is mirrored on this device on every change and only "Publish version" talks to the API. By design the
// hook has NO save or network callback. Presentational contract (D-03 of ALY-70): the screen injects the
// device mirror (built with `makeDraftMirror`) and the "same text" check; nothing here imports a service,
// hook, context or lib module.
//
// Writes: synchronous on every change of `value` (never on mount, never when `value` equals `published`), and
// again on pagehide / hidden. A write that returns false is "not-kept" and the field stays dirty. The tab id
// and sequence numbers live in the mirror: `clear` removes only an entry this tab wrote and a write older
// than another tab's is ignored (AC-06). A stored draft keeps ITS base when the published version moved
// (D-04): `restore()` returns it and later writes keep it. `enabled: false` (loading, gate lost, spec closed)
// writes nothing more; what was read stays readable. Changes made while disabled are NOT drafted: only the next
// change after re-enabling is (the baseline is the value seen when enabled turned true). pagehide / hidden only
// rewrite when something is not yet on the device (a change, or a failed write), so a tab never re-stamps an
// entry with a fresh sequence number and clobbers a newer one from another tab. The mirror API does not say
// whether a write was ignored as older (it reports true), so the hook reports `draft` after a true.

/** The device mirror this hook needs: the autosave one plus the read of the stored copy. */
export interface VersionedDraftMirror extends DraftMirrorLike {
  read: () => StoredDraftLike | null;
}

export type VersionedDraftState = "idle" | "draft" | "not-kept";

export interface VersionedDraftOptions {
  mirror: VersionedDraftMirror;
  /** The current text of the editor. */
  value: string;
  /** The published text (the draft is compared with it). */
  published: string;
  /** The base the published text was read at (opaque; for example `updated_at` or the version number). */
  base: string | null;
  /** False while loading, without the gate, or when the document is closed: nothing is written. */
  enabled: boolean;
  /** True when two texts are the same document; default compares trimmed text. */
  isSame?: (a: string, b: string) => boolean;
}

export interface VersionedDraftRestore {
  text: string;
  base: string | null;
}

export interface VersionedDraftApi {
  /** A copy is stored on this device (found on open or written since). */
  hasDraft: boolean;
  savedAt: number | null;
  /** "draft" = Draft saved on this device; "not-kept" = Not kept on this device. */
  state: VersionedDraftState;
  /**
   * A stored copy (found on open, or written by another tab) awaits restore() or discard(). While it does,
   * the hook neither writes nor clears: typing leaves the stored copy and its base untouched. Screens show the
   * banner and may lock the editor.
   */
  pending: boolean;
  /** The stored draft was typed on a different published base than the current one. */
  olderBase: boolean;
  /** The stored copy to put in the editor (its own base is kept), or null. */
  restore: () => VersionedDraftRestore | null;
  /** Drops the stored copy (the user chose to). */
  discard: () => void;
  /** After a successful publish: drops the stored copy and forgets the unsaved change. */
  clear: () => void;
}

const sameTrimmed = (a: string, b: string): boolean => a.trim() === b.trim();

export function useVersionedDraft(options: VersionedDraftOptions): VersionedDraftApi {
  const { mirror, value, published, base, enabled } = options;
  const isSame = options.isSame ?? sameTrimmed;

  const [hasDraft, setHasDraft] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [state, setState] = useState<VersionedDraftState>("idle");
  const [draftBase, setDraftBase] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const latest = useRef({ value, published, base, enabled, isSame, mirror });
  latest.current = { value, published, base, enabled, isSame, mirror };
  /** The stored copy found on open (or by another tab), until restored or discarded. */
  const stored = useRef<StoredDraftLike | null>(null);
  const pendingRef = useRef(false);
  /** Texts this hook knows are (or may be) on the device: the copy found on open / by another tab, and what it wrote. */
  const known = useRef<Set<string>>(new Set());
  /** The base the draft being written was typed on; null = take the current one on the next write. */
  const writeBase = useRef<string | null>(null);
  const seenMirror = useRef<VersionedDraftMirror | null>(null);
  const openedFor = useRef<VersionedDraftMirror | null>(null);
  const lastSeen = useRef<string | null>(null);
  /** The value changed since open or since the last clear. */
  const dirty = useRef(false);
  /** The latest value is on the device (last write succeeded and nothing changed since). */
  const written = useRef(false);

  const setPendingBoth = useCallback((next: boolean): void => {
    pendingRef.current = next;
    setPending(next);
  }, []);

  const writeNow = useCallback((): void => {
    const cur = latest.current;
    if (!cur.enabled || !dirty.current || pendingRef.current || written.current) return;
    if (cur.isSame(cur.value, cur.published)) return;
    const useBase = writeBase.current ?? cur.base;
    const kept = cur.mirror.write(cur.value, useBase);
    if (!kept) {
      written.current = false;
      setState("not-kept");
      return;
    }
    written.current = true;
    known.current.add(cur.value);
    writeBase.current = useBase;
    stored.current = null;
    setDraftBase(useBase);
    setHasDraft(true);
    setSavedAt(Date.now());
    setState("draft");
  }, []);

  // Open: read the stored copy once per mirror, when the document is loaded (AC-02). A new mirror resets all.
  useEffect(() => {
    if (seenMirror.current !== mirror) {
      seenMirror.current = mirror;
      openedFor.current = null;
      stored.current = null;
      known.current = new Set();
      writeBase.current = null;
      dirty.current = false;
      written.current = false;
      lastSeen.current = null;
      pendingRef.current = false;
      setPending(false);
      setHasDraft(false);
      setSavedAt(null);
      setDraftBase(null);
      setState("idle");
    }
    if (!enabled || openedFor.current === mirror) return;
    openedFor.current = mirror;
    lastSeen.current = value;
    const copy = mirror.read();
    if (!copy) return;
    if (isSame(copy.text, published)) {
      mirror.clear(published);
      return;
    }
    stored.current = copy;
    known.current.add(copy.text);
    setPendingBoth(true);
    setDraftBase(copy.base);
    setHasDraft(true);
    setSavedAt(copy.savedAt);
  }, [enabled, mirror, value, published, isSame, setPendingBoth]);

  // Every change of `value` after open: write synchronously, or drop the copy when it equals the published text.
  useEffect(() => {
    if (!enabled || openedFor.current !== mirror || lastSeen.current === null) return;
    if (lastSeen.current === value) return;
    lastSeen.current = value;
    dirty.current = true;
    written.current = false;
    // An undecided stored copy is never overwritten or cleared by typing (it waits for restore / discard).
    if (pendingRef.current) return;
    if (isSame(value, published)) {
      // Back to the published text (AC-02): nothing to keep, and no state of ours left.
      const removed = mirror.clear(published);
      if (removed || mirror.read() === null) {
        stored.current = null;
        writeBase.current = null;
        setDraftBase(null);
        setHasDraft(false);
        setSavedAt(null);
        setState("idle");
      }
      return;
    }
    writeNow();
  }, [enabled, mirror, value, published, isSame, writeNow]);

  // pagehide / hidden: write what is not on the device yet; logout: the auth context flushes the same way.
  useEffect(() => {
    if (!enabled) return undefined;
    const onPageHide = () => writeNow();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") writeNow();
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    const unregister = mirror.registerFlush?.(() => writeNow());
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
      unregister?.();
    };
  }, [enabled, mirror, writeNow]);

  // A newer copy from another tab waits for a decision; the editor is never overwritten silently.
  useEffect(() => {
    if (!mirror.subscribe) return undefined;
    return mirror.subscribe((event: DraftMirrorEventLike) => {
      if (event.type === "invalidated") {
        stored.current = null;
        setPendingBoth(false);
        setDraftBase(null);
        setHasDraft(false);
        setSavedAt(null);
        return;
      }
      const cur = latest.current;
      if (!cur.enabled || cur.isSame(event.draft.text, cur.published)) return;
      stored.current = event.draft;
      known.current.add(event.draft.text);
      setPendingBoth(true);
      setDraftBase(event.draft.base);
      setHasDraft(true);
      setSavedAt(event.draft.savedAt);
    });
  }, [mirror, setPendingBoth]);

  const forget = useCallback((): void => {
    const cur = latest.current;
    cur.mirror.clear(cur.published);
    // An entry of an earlier page load has another tab id: `clear(text)` removes it only while it still holds
    // exactly a text we know (found on open or written by us), so a newer entry of another tab survives (AC-06).
    for (const text of known.current) cur.mirror.clear(text);
    known.current = new Set();
    // `clear` removes only an entry this tab wrote: report what is really left on the device.
    const left = cur.mirror.read();
    stored.current = null;
    writeBase.current = null;
    setPendingBoth(false);
    setDraftBase(left ? left.base : null);
    setHasDraft(left !== null);
    setSavedAt(left ? left.savedAt : null);
    setState("idle");
  }, [setPendingBoth]);

  const restore = useCallback((): VersionedDraftRestore | null => {
    const copy = stored.current;
    if (!copy) return null;
    writeBase.current = copy.base;
    stored.current = null;
    setPendingBoth(false);
    return { text: copy.text, base: copy.base };
  }, [setPendingBoth]);

  const discard = useCallback((): void => {
    dirty.current = false;
    written.current = false;
    forget();
  }, [forget]);

  const clear = useCallback((): void => {
    dirty.current = false;
    written.current = false;
    lastSeen.current = latest.current.value;
    forget();
  }, [forget]);

  const olderBase = hasDraft && draftBase !== null && base !== null && draftBase !== base;

  return { hasDraft, savedAt, state, pending, olderBase, restore, discard, clear };
}
