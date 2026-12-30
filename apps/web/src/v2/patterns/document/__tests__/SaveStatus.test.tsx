import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SaveStatus, useAutosave } from "../..";
import type { SaveState } from "../autosave";
import { SAVED_VISIBLE_MS, SAVE_STATUS_TEXT, SAVING_MIN_MS } from "../SaveStatus";

// Save-state chip (ALY-134.4; BR-02, AC-02, NFR-02, NFR-03).

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const region = () => screen.getByRole("status");

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("SaveStatus (ALY-134.4)", () => {
  it("is a polite live region that is empty for idle, dirty and read-only", () => {
    for (const state of ["idle", "dirty", "read-only"] as SaveState[]) {
      const { unmount } = render(<SaveStatus state={state} />);
      expect(region()).toHaveAttribute("aria-live", "polite");
      expect(region()).toHaveTextContent("");
      unmount();
    }
  });

  it.each([
    ["offline", "Offline, changes kept"],
    ["failed", "Could not save your changes."],
    ["conflict", "Conflict"],
    ["not-kept", "Not kept on this device"],
    ["lost-access", "You no longer have access"],
  ] as [SaveState, string][])("shows %s until the state changes", async (state, text) => {
    render(<SaveStatus state={state} />);
    expect(region()).toHaveTextContent(text);
    await advance(60_000);
    expect(region()).toHaveTextContent(text);
    expect(SAVE_STATUS_TEXT[state]).toBe(text);
  });

  it("keeps Saving… visible for at least ~600 ms, then shows Saved, which hides after ~2.5 s", async () => {
    const { rerender } = render(<SaveStatus state="idle" />);
    rerender(<SaveStatus state="saving" />);
    expect(region()).toHaveTextContent("Saving…");
    await advance(100);
    rerender(<SaveStatus state="saved" />); // the request ended after 100 ms
    expect(region()).toHaveTextContent("Saving…");
    await advance(SAVING_MIN_MS - 100 - 1);
    expect(region()).toHaveTextContent("Saving…");
    await advance(2);
    expect(region()).toHaveTextContent("Saved");
    await advance(SAVED_VISIBLE_MS - 20);
    expect(region()).toHaveTextContent("Saved");
    await advance(40);
    expect(region()).toHaveTextContent("");
  });

  it("shows a failure at once, even before Saving… reached its minimum", async () => {
    const { rerender } = render(<SaveStatus state="saving" />);
    await advance(50);
    rerender(<SaveStatus state="failed" />);
    expect(region()).toHaveTextContent("Could not save your changes.");
  });

  it("announces Saved once: the live region text changes a single time", async () => {
    const texts: string[] = [];
    const { rerender } = render(<SaveStatus state="saving" />);
    const observer = new MutationObserver(() => texts.push(region().textContent ?? ""));
    observer.observe(region(), { childList: true, subtree: true, characterData: true });
    await advance(SAVING_MIN_MS);
    rerender(<SaveStatus state="saved" />);
    rerender(<SaveStatus state="saved" />);
    await advance(1000);
    observer.disconnect();
    expect(texts.filter((text) => text.includes("Saved"))).toHaveLength(1);
  });

  it("reserves its width with a hidden sizer so the layout does not jump", () => {
    const { container } = render(<SaveStatus state="idle" />);
    const sizer = container.querySelector('[aria-hidden="true"].invisible');
    expect(sizer).toHaveTextContent("Could not save your changes.");
  });

  it("keeps the dirty marker next to Not kept on this device", () => {
    const { container } = render(<SaveStatus state="not-kept" dirty />);
    expect(container.querySelector("[data-dirty-marker]")).not.toBeNull();
    expect(region()).toHaveTextContent("Not kept on this device");
  });

  it("offers Retry only for a retryable failure with a handler", () => {
    const onRetry = vi.fn();
    const { rerender } = render(<SaveStatus state="failed" retryable onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry saving" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<SaveStatus state="failed" onRetry={onRetry} />);
    expect(screen.queryByRole("button", { name: "Retry saving" })).toBeNull();
    rerender(<SaveStatus state="offline" retryable onRetry={onRetry} />);
    expect(screen.queryByRole("button", { name: "Retry saving" })).toBeNull();
  });

  it("draws an engine state (useAutosave is exported next to the chip)", () => {
    expect(typeof useAutosave).toBe("function");
  });

  it("uses only design tokens: no raw colors, px or arbitrary values", () => {
    const { container } = render(<SaveStatus state="failed" retryable onRetry={() => undefined} dirty />);
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|\[\d+px\]|rgb\(|style=/i);
  });
});
