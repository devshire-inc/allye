import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "../confirm/ConfirmProvider";
import { useConfirm, type ConfirmOptions } from "../confirm/useConfirm";

type Confirm = ReturnType<typeof useConfirm>;

function Harness({ options, onResult }: { options?: ConfirmOptions; onResult: (v: boolean) => void }) {
  const confirm = useConfirm();
  return (
    <button type="button" onClick={() => void confirm(options ?? { title: "Delete?" }).then(onResult)}>
      Open
    </button>
  );
}

function setup(options?: ConfirmOptions) {
  const onResult = vi.fn();
  const utils = render(
    <ConfirmProvider>
      <button type="button">outside</button>
      <Harness options={options} onResult={onResult} />
    </ConfirmProvider>,
  );
  return { onResult, ...utils };
}

describe("Confirm", () => {
  it("resolves true on confirm and closes", async () => {
    const user = userEvent.setup();
    const { onResult } = setup({ title: "Delete?", description: "Gone forever." });
    await user.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("alertdialog", { name: "Delete?" });
    expect(dialog).toHaveAccessibleDescription("Gone forever.");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onResult).toHaveBeenCalledExactlyOnceWith(true);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("resolves false on cancel, Esc and outside click", async () => {
    const user = userEvent.setup();
    const { onResult, baseElement } = setup();
    const open = screen.getByRole("button", { name: "Open" });
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onResult).toHaveBeenLastCalledWith(false);
    await user.click(open);
    await user.keyboard("{Escape}");
    expect(onResult).toHaveBeenCalledTimes(2);
    expect(onResult).toHaveBeenLastCalledWith(false);
    await user.click(open);
    const overlay = baseElement.querySelector(".bg-ay-scrim");
    expect(overlay).not.toBeNull();
    await user.click(overlay as Element);
    expect(onResult).toHaveBeenCalledTimes(3);
    expect(onResult).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("a second call while pending resolves false immediately and leaves the first untouched", async () => {
    const user = userEvent.setup();
    let confirm: Confirm | undefined;
    function Grab() {
      confirm = useConfirm();
      return null;
    }
    render(
      <ConfirmProvider>
        <Grab />
      </ConfirmProvider>,
    );
    let first: Promise<boolean> | undefined;
    act(() => {
      first = confirm!({ title: "First" });
    });
    let second: boolean | undefined;
    await act(async () => {
      second = await confirm!({ title: "Second" });
    });
    expect(second).toBe(false);
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    expect(screen.getByRole("alertdialog", { name: "First" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await expect(first).resolves.toBe(true);
  });

  it("sequential confirms work after the first closes", async () => {
    const user = userEvent.setup();
    const { onResult } = setup();
    const open = screen.getByRole("button", { name: "Open" });
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onResult.mock.calls).toEqual([[false], [true]]);
  });

  it("resolves false when the provider unmounts while pending", async () => {
    const user = userEvent.setup();
    const { onResult, unmount } = setup();
    await user.click(screen.getByRole("button", { name: "Open" }));
    unmount();
    await act(async () => {});
    expect(onResult).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("is safe under StrictMode", async () => {
    const user = userEvent.setup();
    const onResult = vi.fn();
    render(
      <StrictMode>
        <ConfirmProvider>
          <Harness onResult={onResult} />
        </ConfirmProvider>
      </StrictMode>,
    );
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onResult).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("default tone focuses Confirm and uses the primary variant", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Open" }));
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    expect(confirmBtn).toHaveFocus();
    expect(confirmBtn.className).toContain("bg-ay-a");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
  });

  it("danger tone uses the solid danger variant and focuses Cancel", async () => {
    const user = userEvent.setup();
    setup({ title: "Delete?", tone: "danger", confirmLabel: "Delete" });
    await user.click(screen.getByRole("button", { name: "Open" }));
    const confirmBtn = screen.getByRole("button", { name: "Delete" });
    expect(confirmBtn.className).toContain("bg-ay-red");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("uses custom labels and restores focus to the opener", async () => {
    const user = userEvent.setup();
    setup({ title: "Leave?", confirmLabel: "Leave", cancelLabel: "Stay" });
    const open = screen.getByRole("button", { name: "Open" });
    await user.click(open);
    expect(screen.getByRole("button", { name: "Leave" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Stay" }));
    expect(open).toHaveFocus();
  });

  it("useConfirm outside the provider throws a clear error", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Bad() {
      useConfirm();
      return null;
    }
    expect(() => render(<Bad />)).toThrow(/ConfirmProvider/);
    spy.mockRestore();
  });

  it("alertdialog role, no describedby when there is no description", async () => {
    const user = userEvent.setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setup({ title: "Delete?" });
    await user.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("alertdialog", { name: "Delete?" });
    expect(dialog).not.toHaveAttribute("aria-describedby");
    expect(warn).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    warn.mockRestore();
    err.mockRestore();
  });

  it("falls back to default labels and title when they are empty", async () => {
    const user = userEvent.setup();
    setup({ title: "", confirmLabel: "", cancelLabel: "" });
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("alertdialog", { name: "Confirm" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Confirm" })).toHaveLength(1);
  });

  it("a stale confirm reference resolves false after the provider unmounts, and survives StrictMode", async () => {
    let confirm: Confirm | undefined;
    function Grab() {
      confirm = useConfirm();
      return null;
    }
    const { unmount } = render(
      <StrictMode>
        <ConfirmProvider>
          <Grab />
        </ConfirmProvider>
      </StrictMode>,
    );
    let pending: Promise<boolean> | undefined;
    act(() => {
      pending = confirm!({ title: "Still works" });
    });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    unmount();
    await expect(pending).resolves.toBe(false);
    await expect(confirm!({ title: "late" })).resolves.toBe(false);
  });

  it("chained confirms: danger B focuses Cancel and focus returns to the original opener", async () => {
    const user = userEvent.setup();
    function Chain() {
      const confirm = useConfirm();
      return (
        <button
          type="button"
          onClick={() => {
            void confirm({ title: "A" }).then((a) => {
              if (a) void confirm({ title: "B", tone: "danger", confirmLabel: "Delete" });
            });
          }}
        >
          Start
        </button>
      );
    }
    render(
      <ConfirmProvider>
        <Chain />
      </ConfirmProvider>,
    );
    const start = screen.getByRole("button", { name: "Start" });
    await user.click(start);
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alertdialog", { name: "B" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(start).toHaveFocus();
  });

  it("a confirm in the same tick after a settle opens a fresh dialog", async () => {
    const user = userEvent.setup();
    let confirm: Confirm | undefined;
    function Grab() {
      confirm = useConfirm();
      return null;
    }
    render(
      <ConfirmProvider>
        <Grab />
      </ConfirmProvider>,
    );
    let first: Promise<boolean> | undefined;
    act(() => {
      first = confirm!({ title: "One" });
    });
    let second: Promise<boolean> | undefined;
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    act(() => {
      second = confirm!({ title: "Two" });
    });
    await expect(first).resolves.toBe(true);
    expect(screen.getByRole("alertdialog", { name: "Two" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(second).resolves.toBe(false);
  });

  it("Esc followed by a click on Confirm resolves once, with false", async () => {
    const user = userEvent.setup();
    const { onResult } = setup();
    await user.click(screen.getByRole("button", { name: "Open" }));
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    await user.keyboard("{Escape}");
    fireEvent.click(confirmBtn);
    await act(async () => {});
    expect(onResult).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("opened from a menu item that unmounts: no focus error, dialog closes cleanly", async () => {
    const user = userEvent.setup();
    const onResult = vi.fn();
    function Menu() {
      const confirm = useConfirm();
      const [open, setOpen] = useState(true);
      return open ? (
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            void confirm({ title: "From menu" }).then(onResult);
          }}
        >
          Item
        </button>
      ) : null;
    }
    render(
      <ConfirmProvider>
        <Menu />
      </ConfirmProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Item" }));
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onResult).toHaveBeenCalledExactlyOnceWith(true);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});
