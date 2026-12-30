import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  Dialog,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  type DialogContentProps,
} from "../Dialog";

function Example({ modalRequired = false }: { modalRequired?: boolean }) {
  return (
    <div>
      <button type="button">outside</button>
      <Dialog>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent modalRequired={modalRequired}>
          <DialogHeader>
            <DialogTitle>Sign out?</DialogTitle>
            <DialogDescription>You will be signed out.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose>Cancel</DialogClose>
            <button type="button">Confirm</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

describe("Dialog", () => {
  it("opens, wires title and description, and closes via DialogClose with focus restored", async () => {
    const user = userEvent.setup();
    render(<Example />);
    const trigger = screen.getByRole("button", { name: "Open" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Sign out?" });
    expect(dialog).toHaveAccessibleDescription("You will be signed out.");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("traps focus: Tab cycles inside the dialog", async () => {
    const user = userEvent.setup();
    render(<Example />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog");
    for (let i = 0; i < 6; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it("closes on Escape and restores focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<Example />);
    const trigger = screen.getByRole("button", { name: "Open" });
    await user.click(trigger);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("closes on outside click", async () => {
    const user = userEvent.setup();
    const { baseElement } = render(<Example />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const overlay = baseElement.querySelector(".bg-ay-scrim");
    expect(overlay).not.toBeNull();
    await user.click(overlay as Element);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("modalRequired ignores Escape and outside click, but DialogClose still closes", async () => {
    const user = userEvent.setup();
    const { baseElement } = render(<Example modalRequired />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(baseElement.querySelector(".bg-ay-scrim") as Element);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("works controlled", async () => {
    const user = userEvent.setup();
    function Controlled() {
      const [open, setOpen] = useState(true);
      return (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent>
            <DialogTitle>T</DialogTitle>
            <DialogDescription>D</DialogDescription>
          </DialogContent>
        </Dialog>
      );
    }
    render(<Controlled />);
    expect(screen.getByRole("dialog", { name: "T" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("uses only token motion and shadow classes (AC-10) and a size variant", async () => {
    const user = userEvent.setup();
    const { baseElement } = render(<Example />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("animate-ay-pop", "shadow-ay-dialog", "max-w-md");
    expect(baseElement.querySelector(".bg-ay-scrim")).toHaveClass("animate-ay-dim");
    expect(baseElement.innerHTML).not.toMatch(/transition-(all|colors)|animate-in|backdrop-/);
  });

  it("nested dialogs: Escape closes only the inner one; a modalRequired outer stays", async () => {
    const user = userEvent.setup();
    render(
      <Dialog defaultOpen>
        <DialogContent modalRequired>
          <DialogTitle>Outer</DialogTitle>
          <DialogDescription>outer</DialogDescription>
          <Dialog>
            <DialogTrigger>Open inner</DialogTrigger>
            <DialogContent>
              <DialogTitle>Inner</DialogTitle>
              <DialogDescription>inner</DialogDescription>
            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>,
    );
    await user.click(screen.getByRole("button", { name: "Open inner" }));
    expect(screen.getByRole("dialog", { name: "Inner" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Inner" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Outer" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Outer" })).toBeInTheDocument();
  });

  it("warns in development when the title is missing", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <Dialog defaultOpen>
        <DialogContent>
          <DialogDescription>no title</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    expect(error.mock.calls.flat().join(" ")).toMatch(/DialogTitle/);
    error.mockRestore();
  });

  it("composes a caller onEscapeKeyDown first; modalRequired still prevents closing", async () => {
    const user = userEvent.setup();
    const onEscapeKeyDown = vi.fn();
    render(
      <Dialog defaultOpen>
        <DialogContent modalRequired onEscapeKeyDown={onEscapeKeyDown}>
          <DialogTitle>T</DialogTitle>
          <DialogDescription>D</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    await user.keyboard("{Escape}");
    expect(onEscapeKeyDown).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("Dialog bounded layout (ALY-176)", () => {
  it("caps the panel to the viewport, pins header and footer on request, and closes with the X", async () => {
    const user = userEvent.setup();
    render(
      <Dialog>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent>
          <DialogHeader sticky data-testid="head">
            <DialogTitle>New spec</DialogTitle>
            <DialogCloseButton />
          </DialogHeader>
          <DialogFooter sticky data-testid="foot">
            <button type="button">Create</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>,
    );
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog")).toHaveClass("max-h-full", "overflow-y-auto");
    expect(screen.getByTestId("head")).toHaveClass("sticky", "top-ay-0");
    expect(screen.getByTestId("foot")).toHaveClass("sticky", "bottom-ay-0", "pb-ay-safe-bottom");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("Dialog xl, full and padding none (ALY-254.1, D-13)", () => {
  function open(props: Partial<DialogContentProps>) {
    const view = render(
      <Dialog defaultOpen>
        <DialogContent {...props}>
          <DialogTitle>T</DialogTitle>
          <DialogDescription>D</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    return { ...view, panel: screen.getByRole("dialog"), wrapper: screen.getByRole("dialog").parentElement as HTMLElement };
  }

  it("xl still traps focus and closes on Escape with focus restored", async () => {
    const user = userEvent.setup();
    render(
      <Dialog>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent size="xl" padding="none">
          <DialogTitle>Connect</DialogTitle>
          <DialogDescription>Guide</DialogDescription>
          <DialogClose>Done</DialogClose>
        </DialogContent>
      </Dialog>,
    );
    const trigger = screen.getByRole("button", { name: "Open" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Connect" });
    for (let i = 0; i < 4; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
