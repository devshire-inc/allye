import { act, screen, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";

import type { ComposerValues } from "..";

// Helpers of the composer tests (ALY-70.6). Not a test file.

export interface HarnessSpies {
  onSubmit: ReturnType<typeof vi.fn<(values: ComposerValues) => void | Promise<unknown>>>;
  onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;
}

export function makeSpies(): HarnessSpies {
  return {
    onSubmit: vi.fn<(values: ComposerValues) => void | Promise<unknown>>(),
    onOpenChange: vi.fn<(open: boolean) => void>(),
  };
}

/** A submit the test settles by hand. */
export function deferred() {
  let resolve: () => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** vaul waits for its CSS exit animation, which jsdom never ends: end it (as the ui Sheet test does). */
export async function expectSheetClosed() {
  await waitFor(() => {
    const dialog = screen.queryByRole("dialog");
    if (dialog && dialog.getAttribute("data-state") === "closed") {
      const end = new Event("animationend", { bubbles: true });
      Object.defineProperty(end, "animationName", { value: getComputedStyle(dialog).animationName });
      act(() => {
        dialog.dispatchEvent(end);
      });
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
}
