import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DraftBanner, decideDraftOnOpen, type StoredDraftLike } from "../..";

// Restore banner and the decision on open (ALY-134.5; AC-08, AC-12, NFR-02).

const copy = (over: Partial<StoredDraftLike> = {}): StoredDraftLike => ({
  text: "typed offline",
  base: "b1",
  savedAt: Date.UTC(2026, 9, 1, 12, 0),
  tabId: "tab",
  seq: 1,
  ...over,
});

describe("decideDraftOnOpen (AC-12)", () => {
  it("does nothing without a stored copy", () => {
    expect(decideDraftOnOpen(null, { value: "x", base: "b1" })).toEqual({ kind: "none" });
  });

  it("drops a copy equal to the server text silently (trimmed)", () => {
    expect(decideDraftOnOpen(copy({ text: "same\n" }), { value: "same", base: "b9" })).toEqual({ kind: "drop" });
  });

  it("an older base keeps ITS base and shows the banner without rebasing", () => {
    const decision = decideDraftOnOpen(copy({ base: "b1" }), { value: "server moved on", base: "b2" });
    expect(decision).toMatchObject({ kind: "banner", variant: "older-base", base: "b1" });
  });

  it("a copy on the current base, or with no known base, is a newer copy", () => {
    expect(decideDraftOnOpen(copy({ base: "b2" }), { value: "server", base: "b2" })).toMatchObject({ kind: "banner", variant: "newer", base: "b2" });
    expect(decideDraftOnOpen(copy({ base: null }), { value: "server", base: "b2" })).toMatchObject({ kind: "banner", variant: "newer", base: null });
    expect(decideDraftOnOpen(copy({ base: "b1" }), { value: "server", base: null })).toMatchObject({ variant: "newer" });
  });

  it("uses the caller's sameness check", () => {
    expect(decideDraftOnOpen(copy({ text: "A" }), { value: "a", base: "b" }, (a, b) => a.toLowerCase() === b.toLowerCase())).toEqual({ kind: "drop" });
  });
});

describe("DraftBanner (AC-08, AC-12)", () => {
  it("offers Restore, Discard and View changes for an older base, and returns focus after Restore and Discard", () => {
    const onRestore = vi.fn();
    const onDiscard = vi.fn();
    const onViewChanges = vi.fn();
    const returnFocus = vi.fn();
    render(<DraftBanner variant="older-base" savedAt={copy().savedAt} onRestore={onRestore} onDiscard={onDiscard} onViewChanges={onViewChanges} returnFocus={returnFocus} />);
    expect(screen.getByRole("group", { name: "Unsaved copy" })).toHaveTextContent("The document changed since then");
    fireEvent.click(screen.getByRole("button", { name: "View changes" }));
    expect(onViewChanges).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Restore unsaved copy" }));
    expect(onRestore).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Discard unsaved copy" }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(returnFocus).toHaveBeenCalledTimes(2);
  });

  it("a newer copy offers only Restore and Discard", () => {
    render(<DraftBanner variant="newer" savedAt={copy().savedAt} onRestore={() => undefined} onDiscard={() => undefined} onViewChanges={() => undefined} />);
    expect(screen.queryByRole("button", { name: "View changes" })).toBeNull();
    expect(screen.getByRole("group", { name: "Unsaved copy" })).toHaveTextContent("Unsaved changes from");
  });

  it("the other-tab variant is what the storage event raises", () => {
    render(<DraftBanner variant="other-tab" savedAt={copy().savedAt} onRestore={() => undefined} onDiscard={() => undefined} />);
    expect(screen.getByRole("group", { name: "Unsaved copy" })).toHaveTextContent("Another tab has newer unsaved changes");
  });

  it("never takes focus when it appears", () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    render(<DraftBanner variant="newer" savedAt={copy().savedAt} onRestore={() => undefined} onDiscard={() => undefined} />);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
