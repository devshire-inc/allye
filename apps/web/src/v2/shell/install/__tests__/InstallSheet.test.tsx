import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import { InstallSheet } from "../InstallSheet";

// AC-20 (ALY-272.8): the iOS "How to install" sheet, D-10 copy, both Sheet renderings (drawer from md, vaul below).
const original = window.matchMedia;

function setViewport(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? wide : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function Harness() {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={opener} type="button" onClick={() => setOpen(true)}>
        How to install
      </button>
      <InstallSheet open={open} onOpenChange={setOpen} returnFocusRef={opener} />
    </>
  );
}

// vaul closes with its own CSS exit animation, which Radix Presence waits for; jsdom never fires animationend.
async function expectClosed() {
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

afterEach(() => {
  window.matchMedia = original;
});

describe.each([
  ["drawer (md and above)", true],
  ["bottom sheet (below md)", false],
])("InstallSheet as %s", (_name, wide) => {
  const user = userEvent.setup();
  const openSheet = async () => {
    const opener = screen.getByRole("button", { name: "How to install" });
    await user.click(opener);
    return { opener, dialog: await screen.findByRole("dialog", { name: "Install Allye" }) };
  };

  beforeEach(() => {
    setViewport(wide);
    render(<Harness />);
  });

  it("is closed until opened, then shows the title and the four steps in order", async () => {
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const { dialog } = await openSheet();
    expect(dialog).toBeInTheDocument();
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual([
      "Tap Share in the browser toolbar.",
      "Choose Add to Home Screen.",
      "Keep Open as Web App on, if you see it.",
      "Open Allye from your Home Screen and sign in.",
    ]);
    expect(screen.getByRole("list").tagName).toBe("OL");
  });

  it("closes on Done and returns focus to the trigger", async () => {
    const { opener } = await openSheet();
    // fireEvent: vaul reads a computed transform on pointerup that jsdom does not have.
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await expectClosed();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    const { opener } = await openSheet();
    await user.keyboard("{Escape}");
    await expectClosed();
    await waitFor(() => expect(opener).toHaveFocus());
  });
});
