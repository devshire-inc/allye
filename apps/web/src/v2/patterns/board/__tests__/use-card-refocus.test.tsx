import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useCardRefocus } from "../use-card-refocus";

// Focus return of the desktop Board (ALY-70.11, D5): the card's new element gets the focus back at once,
// or after one retry when it mounts a columns change later; never by taking a focus the user moved
// elsewhere meanwhile.

function button(name: string) {
  const node = document.createElement("button");
  node.textContent = name;
  document.body.append(node);
  return node;
}
// jsdom's hasFocus() reports whether an element was focused, not whether the window has the system focus:
// answer it explicitly (a focused window unless a test says otherwise).
let windowFocused = true;
beforeEach(() => {
  windowFocused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => windowFocused);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function setup(initial: { mounted: HTMLElement | null; exists?: boolean }) {
  const state = { mounted: initial.mounted, exists: initial.exists ?? true };
  const hook = renderHook(({ version }: { version: number }) => useCardRefocus(() => state.mounted, () => state.exists, version), {
    initialProps: { version: 0 },
  });
  return { state, ...hook };
}

describe("useCardRefocus", () => {
  it("focuses the card's element at once when it is mounted and the focus is free", () => {
    const card = button("card");
    const { result } = setup({ mounted: card });
    act(() => result.current.request("c1"));
    expect(document.activeElement).toBe(card);
    expect(result.current.target).toBeNull();
  });

  it("keeps the card pinned and retries on the next columns change when its element is not mounted yet", () => {
    const card = button("card");
    const { result, rerender, state } = setup({ mounted: null });
    act(() => result.current.request("c1"));
    expect(result.current.target).toBe("c1");
    state.mounted = card;
    rerender({ version: 1 });
    expect(document.activeElement).toBe(card);
    expect(result.current.target).toBeNull();
  });

  it("retries only once: still missing after the retry, the refocus is dropped (no later focus)", () => {
    const card = button("card");
    const { result, rerender, state } = setup({ mounted: null });
    act(() => result.current.request("c1"));
    rerender({ version: 1 });
    expect(result.current.target).toBeNull();
    state.mounted = card;
    rerender({ version: 2 });
    expect(document.activeElement).not.toBe(card);
  });

  it("never steals a focus the user moved elsewhere before the card mounted (a late refocus)", () => {
    const card = button("card");
    const other = button("other");
    const { result, rerender, state } = setup({ mounted: null });
    act(() => result.current.request("c1"));
    act(() => other.focus());
    state.mounted = card;
    rerender({ version: 1 });
    expect(document.activeElement).toBe(other);
    expect(result.current.target).toBeNull();
  });

  it("does not move a focus the user put elsewhere in the same commit", () => {
    const card = button("card");
    const other = button("other");
    other.focus();
    const { result } = setup({ mounted: card });
    act(() => result.current.request("c1"));
    expect(document.activeElement).toBe(other);
    expect(result.current.target).toBeNull();
  });

  it("drops a pending refocus on any pointerdown after the request (the user clicked elsewhere)", () => {
    const card = button("card");
    const { result, rerender, state } = setup({ mounted: null });
    act(() => result.current.request("c1"));
    expect(result.current.target).toBe("c1");
    act(() => {
      document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(result.current.target).toBeNull();
    state.mounted = card;
    rerender({ version: 1 });
    expect(document.activeElement).not.toBe(card);
  });

  it("never pulls the focus back while the document does not have the focus (another window is active)", () => {
    const card = button("card");
    windowFocused = false;
    const { result } = setup({ mounted: card });
    act(() => result.current.request("c1"));
    expect(document.activeElement).not.toBe(card);
    expect(result.current.target).toBeNull();
  });

  it("leaves nothing behind when the board unmounts: no listener, a late request does nothing", () => {
    const card = button("card");
    const removed = vi.spyOn(document, "removeEventListener");
    const { result, unmount, state } = setup({ mounted: null });
    act(() => result.current.request("c1"));
    const request = result.current.request;
    unmount();
    expect(removed.mock.calls.map(([type]) => type)).toContain("pointerdown");
    state.mounted = card;
    act(() => request("c1"));
    expect(document.activeElement).not.toBe(card);
  });

  it("drops the refocus when the card left the board", () => {
    const { result } = setup({ mounted: null, exists: false });
    act(() => result.current.request("c1"));
    expect(result.current.target).toBeNull();
  });
});
