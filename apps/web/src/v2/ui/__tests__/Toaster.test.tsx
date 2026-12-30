import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { PixelIcon } from "@v2/assets";

import { toast as v2Toast } from "../index";
import { Toaster } from "../Toaster";

async function toastEl(text: string): Promise<HTMLElement> {
  const el = (await screen.findByText(text)).closest("[data-sonner-toast]");
  if (!el) throw new Error(`no toast element for "${text}"`);
  return el as HTMLElement;
}

describe("v2 Toaster (AC-07, BR-04)", () => {
  afterEach(() => {
    act(() => {
      toast.dismiss();
    });
  });
  // Sonner removes a dismissed toast after its exit animation with a real timer (about 200 ms). The last
  // dismiss of the file would otherwise fire it after the jsdom environment is torn down, which throws
  // "window is not defined" as an unhandled error and fails the whole shard intermittently.
  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });

  it("renders the action button and runs its handler", async () => {
    const onClick = vi.fn();
    render(<Toaster />);
    act(() => {
      toast("Item removed", { action: { label: "Undo", onClick } });
    });
    const button = await screen.findByRole("button", { name: "Undo" });
    expect(button.className).toContain("text-ay-a");
    expect(button.className).toContain("focus-visible:outline-ay-a");
    act(() => {
      button.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("removes the toast when the close button is clicked", async () => {
    render(<Toaster />);
    act(() => {
      toast("Closable");
    });
    await toastEl("Closable");
    const close = screen.getByRole("button", { name: /close/i });
    expect(close.className).toContain("focus-visible:outline-ay-a");
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByText("Closable")).toBeNull());
  });

  it("removes the toast on toast.dismiss()", async () => {
    render(<Toaster />);
    let id: string | number = "";
    act(() => {
      id = toast("Dismissable");
    });
    await toastEl("Dismissable");
    act(() => {
      toast.dismiss(id);
    });
    await waitFor(() => expect(screen.queryByText("Dismissable")).toBeNull());
  });

  it("renders two toasts at once", async () => {
    render(<Toaster />);
    act(() => {
      toast("First");
      toast("Second");
    });
    expect(await screen.findByText("First")).toBeTruthy();
    expect(await screen.findByText("Second")).toBeTruthy();
  });

  it("renders PixelIcon svgs in the icon slots, including a custom icons override", async () => {
    render(<Toaster icons={{ info: <PixelIcon name="star" /> }} />);
    act(() => {
      toast.success("With icon");
      toast.info("Custom icon");
    });
    const ok = await toastEl("With icon");
    expect(ok.querySelector("svg[data-glyph='check']")).not.toBeNull();
    const custom = await toastEl("Custom icon");
    expect(custom.querySelector("svg[data-glyph='star']")).not.toBeNull();
  });

  it("re-exports sonner's toast: success, info, error and action render through the Toaster", async () => {
    expect(v2Toast).toBe(toast);
    const onClick = vi.fn();
    render(<Toaster />);
    act(() => {
      v2Toast.success("ok msg");
      v2Toast.info("info msg");
      v2Toast.error("err msg");
      v2Toast("with action", { action: { label: "Do it", onClick } });
    });
    for (const text of ["ok msg", "info msg", "err msg", "with action"]) await toastEl(text);
    fireEvent.click(screen.getByRole("button", { name: "Do it" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
