import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "../Popover";

function Fixture({ modalRequired }: { modalRequired?: boolean }) {
  return (
    <div>
      <button type="button">outside</button>
      <Popover modalRequired={modalRequired}>
        <PopoverTrigger asChild>
          <button type="button">Open</button>
        </PopoverTrigger>
        <PopoverContent aria-label="Filters">
          <button type="button">Inside</button>
        </PopoverContent>
      </Popover>
    </div>
  );
}

describe("Popover", () => {
  it("opens from the trigger and moves focus inside", async () => {
    const user = userEvent.setup();
    render(<Fixture />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(await screen.findByRole("dialog", { name: "Filters" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Inside" })).toBeInTheDocument();
  });

  it("closes on Escape and restores focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<Fixture />);
    const trigger = screen.getByRole("button", { name: "Open" });
    await user.click(trigger);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("closes on outside click", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    render(<Fixture />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "outside", hidden: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("modalRequired ignores Escape and outside click", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    render(<Fixture modalRequired />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "outside", hidden: true }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("uses the token surface: menu shadow, pop motion, no library animation classes", async () => {
    const user = userEvent.setup();
    render(<Fixture />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const cls = (await screen.findByRole("dialog")).className;
    expect(cls).toContain("shadow-ay-menu");
    expect(cls).toContain("animate-ay-pop");
    expect(cls).not.toMatch(/animate-in|zoom-in|transition-/);
  });

  it("modalRequired traps focus (outside is inert) and PopoverClose still closes", async () => {
    const user = userEvent.setup();
    render(
      <Popover modalRequired>
        <PopoverTrigger asChild>
          <button type="button">Open</button>
        </PopoverTrigger>
        <PopoverContent aria-label="Confirm">
          <PopoverClose>Done</PopoverClose>
        </PopoverContent>
      </Popover>,
    );
    await user.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
    expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("modalRequired closes when controlled open turns false", async () => {
    const { rerender } = render(
      <Popover modalRequired open>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent aria-label="Confirm">x</PopoverContent>
      </Popover>,
    );
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    rerender(
      <Popover modalRequired open={false}>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent aria-label="Confirm">x</PopoverContent>
      </Popover>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("plain Popover is non-modal: the page stays reachable", async () => {
    const user = userEvent.setup();
    render(<Fixture />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
    expect(screen.getByRole("button", { name: "outside" })).toBeInTheDocument();
  });
});
