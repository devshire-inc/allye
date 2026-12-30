import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DRAFT_KEY_PREFIX, makeDraftMirror, resetLocalDraftsForTests, type DraftScope } from "@/lib/local-drafts";

import { useVersionedDraft, type VersionedDraftMirror, type VersionedDraftOptions } from "../versioned-draft";

// Local draft of versioned documents (ALY-140.1; BR-01, BR-02, BR-03, BR-06, AC-01, AC-02, AC-05, AC-06,
// AC-08, D-04). The store is the real makeDraftMirror over the shared storage stub of the test setup.

const SCOPE: DraftScope = { tenant: "t1", user: "u1", team: "tm1", entity: "spec-1", field: "content", kind: "spec" };
const KEY = `${DRAFT_KEY_PREFIX}t1:u1:tm1:spec-1:content`;

const stored = () => {
  const raw = localStorage.getItem(KEY);
  return raw ? (JSON.parse(raw) as { text: string; base: string | null; tab: string; seq: number }) : null;
};

/** What another tab wrote: a raw entry with its own tab id. */
function otherTabWrites(text: string, base: string | null, seq = Date.now() + 1_000_000) {
  const now = Date.now();
  localStorage.setItem(KEY, JSON.stringify({ v: 1, text, base, at: now, exp: now + 60_000, tab: "other-tab", seq, kind: "spec", tenant: "t1", user: "u1" }));
}

function setup(overrides: Partial<VersionedDraftOptions> = {}) {
  const mirror = overrides.mirror ?? makeDraftMirror(SCOPE);
  const initial: VersionedDraftOptions = { mirror, value: "published text", published: "published text", base: "v1", enabled: true, ...overrides };
  const hook = renderHook((props: VersionedDraftOptions) => useVersionedDraft(props), { initialProps: initial });
  let current: Partial<VersionedDraftOptions> = {};
  return {
    ...hook,
    mirror,
    set(patch: Partial<VersionedDraftOptions>) {
      current = { ...current, ...patch };
      hook.rerender({ ...initial, ...current });
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("access_token", "token");
  resetLocalDraftsForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useVersionedDraft", () => {
  it("writes the draft synchronously on every change and reports it (AC-01)", () => {
    const view = setup();
    expect(view.result.current).toMatchObject({ hasDraft: false, state: "idle", savedAt: null });
    act(() => view.set({ value: "first edit" }));
    expect(stored()).toMatchObject({ text: "first edit", base: "v1" });
    expect(view.result.current).toMatchObject({ hasDraft: true, state: "draft" });
    expect(view.result.current.savedAt).not.toBeNull();
    act(() => view.set({ value: "second edit" }));
    expect(stored()?.text).toBe("second edit");
  });

  it("does not write on mount, only on change", () => {
    const write = vi.fn(() => true);
    const mirror: VersionedDraftMirror = { write, read: () => null, clear: () => false };
    setup({ mirror });
    expect(write).not.toHaveBeenCalled();
  });

  it("on pagehide retries a failed write and writes nothing when the latest value is already kept (AC-01, M1)", () => {
    let ok = false;
    const write = vi.fn(() => ok);
    const mirror: VersionedDraftMirror = { write, read: () => null, clear: () => false };
    const view = setup({ mirror });
    act(() => view.set({ value: "edited" }));
    expect(view.result.current.state).toBe("not-kept");
    ok = true;
    write.mockClear();
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(write).toHaveBeenCalledWith("edited", "v1");
    expect(view.result.current.state).toBe("draft");
    write.mockClear();
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("a hidden tab does not clobber a newer entry of another tab (M1)", () => {
    const view = setup();
    act(() => view.set({ value: "mine" }));
    otherTabWrites("newer from tab B", "v1");
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(stored()).toMatchObject({ text: "newer from tab B", tab: "other-tab" });
  });

  it("sends no request while typing or waiting (BR-01, AC-05)", () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const xhr = vi.spyOn(XMLHttpRequest.prototype, "send");
    try {
      const view = setup();
      act(() => view.set({ value: "typing" }));
      act(() => view.set({ value: "typing more" }));
      act(() => {
        vi.advanceTimersByTime(120_000);
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhr).not.toHaveBeenCalled();
      expect(stored()?.text).toBe("typing more");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows not-kept and stays dirty when the write fails (BR-06)", () => {
    const mirror: VersionedDraftMirror = { write: () => false, read: () => null, clear: () => false };
    const view = setup({ mirror });
    act(() => view.set({ value: "edited" }));
    expect(view.result.current.state).toBe("not-kept");
    expect(view.result.current.hasDraft).toBe(false);
    act(() => view.set({ value: "edited again" }));
    expect(view.result.current.state).toBe("not-kept");
  });

  it("recovers from not-kept when a later write succeeds", () => {
    let ok = false;
    const mirror: VersionedDraftMirror = { write: () => ok, read: () => null, clear: () => false };
    const view = setup({ mirror });
    act(() => view.set({ value: "a" }));
    expect(view.result.current.state).toBe("not-kept");
    ok = true;
    act(() => view.set({ value: "ab" }));
    expect(view.result.current.state).toBe("draft");
  });

  it("clears a stored draft equal to the published text on open (AC-02, BR-03)", () => {
    makeDraftMirror(SCOPE).write("published text", "v1");
    const view = setup();
    expect(stored()).toBeNull();
    expect(view.result.current.hasDraft).toBe(false);
  });

  it("never stores a value equal to the published text and drops the copy when the user returns to it (AC-02)", () => {
    const view = setup();
    act(() => view.set({ value: "edited" }));
    expect(stored()?.text).toBe("edited");
    act(() => view.set({ value: "published text" }));
    expect(stored()).toBeNull();
    expect(view.result.current).toMatchObject({ hasDraft: false, state: "idle" });
    act(() => view.set({ value: "published text  " }));
    expect(stored()).toBeNull();
  });

  it("finds a stored draft on open, keeps its own base and reports an older base (D-04)", () => {
    makeDraftMirror(SCOPE).write("typed offline", "v1");
    const view = setup({ base: "v2" });
    expect(view.result.current).toMatchObject({ hasDraft: true, olderBase: true });
    expect(view.result.current.restore()).toEqual({ text: "typed offline", base: "v1" });
    act(() => view.set({ value: "typed offline, more", base: "v2" }));
    expect(stored()).toMatchObject({ text: "typed offline, more", base: "v1" });
  });

  it("is not older when the stored base is the current one", () => {
    makeDraftMirror(SCOPE).write("typed offline", "v1");
    const view = setup({ base: "v1" });
    expect(view.result.current).toMatchObject({ hasDraft: true, olderBase: false });
  });

  it("keeps the base a draft was typed on when the published one moves", () => {
    const view = setup();
    act(() => view.set({ value: "edited" }));
    act(() => view.set({ value: "edited more", base: "v2", published: "published text v2" }));
    expect(stored()).toMatchObject({ text: "edited more", base: "v1" });
    expect(view.result.current.olderBase).toBe(true);
  });

  it("discard() and clear() remove the copy this tab wrote", () => {
    const view = setup();
    act(() => view.set({ value: "edited" }));
    act(() => view.result.current.discard());
    expect(stored()).toBeNull();
    expect(view.result.current).toMatchObject({ hasDraft: false, state: "idle" });
    act(() => view.set({ value: "edited again" }));
    expect(stored()?.text).toBe("edited again");
    act(() => {
      view.set({ published: "edited again", base: "v2" });
      view.result.current.clear();
    });
    expect(stored()).toBeNull();
    expect(view.result.current.hasDraft).toBe(false);
  });

  it("clear() after a publish forgets the unsaved change, so pagehide writes nothing (BR-01)", () => {
    const view = setup();
    act(() => view.set({ value: "edited" }));
    act(() => {
      view.set({ published: "edited", base: "v2" });
      view.result.current.clear();
    });
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(stored()).toBeNull();
  });

  it("two instances over one store: a tab clears only an entry it wrote and ignores an older write (AC-06)", () => {
    const view = setup();
    // The other tab's entry is newer than anything this tab can write now.
    otherTabWrites("from the other tab", "v1");
    act(() => view.set({ value: "mine" }));
    expect(stored()).toMatchObject({ text: "from the other tab", tab: "other-tab" });
    // This tab did not write that entry: discard cannot remove it and the hook reports what is left.
    act(() => view.result.current.discard());
    expect(stored()?.text).toBe("from the other tab");
    expect(view.result.current.hasDraft).toBe(true);

    // A second instance of this tab over the same store clears what the first one wrote.
    localStorage.clear();
    localStorage.setItem("access_token", "token");
    const first = setup();
    act(() => first.set({ value: "mine" }));
    const second = setup();
    expect(second.result.current.hasDraft).toBe(true);
    act(() => second.result.current.discard());
    expect(stored()).toBeNull();
  });

  it("offers a newer copy written by another tab without touching the editor value (AC-06)", () => {
    let listener: ((event: { type: "remote"; draft: { text: string; base: string | null; savedAt: number; tabId: string; seq: number } }) => void) | null = null;
    const mirror: VersionedDraftMirror = {
      write: () => true,
      read: () => null,
      clear: () => false,
      subscribe: (fn) => {
        listener = fn as typeof listener;
        return () => undefined;
      },
    };
    const view = setup({ mirror });
    act(() => {
      listener?.({ type: "remote", draft: { text: "other tab text", base: "v1", savedAt: 5, tabId: "x", seq: 9 } });
    });
    expect(view.result.current).toMatchObject({ hasDraft: true, savedAt: 5 });
    expect(view.result.current.restore()).toEqual({ text: "other tab text", base: "v1" });
  });

  it("writes nothing and sends nothing when disabled with a pending value; the copy stays readable (AC-08)", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const view = setup();
      act(() => view.set({ value: "edited" }));
      expect(stored()?.text).toBe("edited");
      act(() => view.set({ value: "edited while closed", enabled: false }));
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
      expect(stored()?.text).toBe("edited");
      expect(view.result.current.hasDraft).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits for the document to be loaded before reading or clearing (enabled false on open)", () => {
    makeDraftMirror(SCOPE).write("published text", "v1");
    const view = setup({ enabled: false, published: "" });
    expect(stored()).not.toBeNull();
    act(() => view.set({ enabled: true, published: "published text", value: "published text" }));
    expect(stored()).toBeNull();
  });

  it("leaves an unresolved stored draft and its base untouched while typing (B1)", () => {
    makeDraftMirror(SCOPE).write("typed offline", "v1");
    const before = stored();
    const view = setup({ base: "v2" });
    expect(view.result.current.pending).toBe(true);
    act(() => view.set({ value: "typing on the new text", base: "v2" }));
    expect(stored()).toEqual(before);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(stored()).toEqual(before);
    expect(view.result.current).toMatchObject({ hasDraft: true, pending: true, olderBase: true });
  });

  it("does not clear an unresolved stored draft when the user types back to the published text (B1)", () => {
    makeDraftMirror(SCOPE).write("typed offline", "v1");
    const before = stored();
    const view = setup({ base: "v2" });
    act(() => view.set({ value: "something", base: "v2" }));
    act(() => view.set({ value: "published text", base: "v2" }));
    expect(stored()).toEqual(before);
    expect(view.result.current.hasDraft).toBe(true);
  });

  it("restore() and discard() resolve the pending copy (B1)", () => {
    makeDraftMirror(SCOPE).write("typed offline", "v1");
    const view = setup({ base: "v2" });
    act(() => {
      view.result.current.restore();
    });
    expect(view.result.current.pending).toBe(false);
    act(() => view.set({ value: "typed offline", base: "v2" }));
    expect(stored()).toMatchObject({ text: "typed offline", base: "v1" });

    localStorage.clear();
    localStorage.setItem("access_token", "token");
    makeDraftMirror(SCOPE).write("other", "v1");
    const second = setup({ base: "v2" });
    expect(second.result.current.pending).toBe(true);
    act(() => second.result.current.discard());
    expect(second.result.current).toMatchObject({ pending: false, hasDraft: false });
    expect(stored()).toBeNull();
  });

  it("resets its state when the mirror changes (M2)", () => {
    makeDraftMirror(SCOPE).write("typed offline", "v1");
    const view = setup({ base: "v2" });
    expect(view.result.current).toMatchObject({ hasDraft: true, pending: true });
    const empty: VersionedDraftMirror = { write: () => true, read: () => null, clear: () => false };
    act(() => view.set({ mirror: empty, base: "v2" }));
    expect(view.result.current).toMatchObject({ hasDraft: false, pending: false, savedAt: null, state: "idle", olderBase: false });
    expect(view.result.current.restore()).toBeNull();
  });

  it("ignores a remote copy when disabled or equal to the published text, and handles invalidated (M3)", () => {
    type Listener = NonNullable<VersionedDraftMirror["subscribe"]> extends (fn: infer F) => unknown ? F : never;
    let listener: Listener | null = null;
    const mirror: VersionedDraftMirror = {
      write: () => true,
      read: () => null,
      clear: () => false,
      subscribe: (fn) => {
        listener = fn;
        return () => undefined;
      },
    };
    const draft = (text: string) => ({ type: "remote" as const, draft: { text, base: "v1", savedAt: 5, tabId: "x", seq: 9 } });
    const view = setup({ mirror, enabled: false });
    act(() => listener?.(draft("other tab text")));
    expect(view.result.current.hasDraft).toBe(false);
    act(() => view.set({ enabled: true }));
    act(() => listener?.(draft("published text")));
    expect(view.result.current.hasDraft).toBe(false);
    act(() => listener?.(draft("other tab text")));
    expect(view.result.current).toMatchObject({ hasDraft: true, pending: true });
    act(() => listener?.({ type: "invalidated" }));
    expect(view.result.current).toMatchObject({ hasDraft: false, pending: false });
  });

  it("discard() removes a copy left by an earlier page load (another tab id), but not a newer one written after open (AC-06)", () => {
    otherTabWrites("typed before the reload", "v1", 1);
    const view = setup({ base: "v1" });
    expect(view.result.current).toMatchObject({ pending: true, hasDraft: true });
    act(() => view.result.current.discard());
    expect(stored()).toBeNull();
    expect(view.result.current).toMatchObject({ hasDraft: false, pending: false });

    otherTabWrites("typed before the reload", "v1", 1);
    const second = setup({ base: "v1" });
    otherTabWrites("newer from tab B", "v1");
    act(() => second.result.current.discard());
    expect(stored()).toMatchObject({ text: "newer from tab B", tab: "other-tab" });
    expect(second.result.current.hasDraft).toBe(true);
  });

  it("clear() removes the stale earlier-load entry when the restore rewrite failed", () => {
    otherTabWrites("typed before the reload", "v1", 1);
    const real = makeDraftMirror(SCOPE);
    const failing: VersionedDraftMirror = { ...real, write: () => false };
    const view = setup({ mirror: failing, base: "v1" });
    act(() => {
      view.result.current.restore();
    });
    act(() => view.set({ mirror: failing, value: "typed before the reload", base: "v1" }));
    expect(view.result.current.state).toBe("not-kept");
    expect(stored()?.tab).toBe("other-tab");
    act(() => {
      view.set({ mirror: failing, value: "typed before the reload", published: "typed before the reload", base: "v2" });
      view.result.current.clear();
    });
    expect(stored()).toBeNull();
  });
});
