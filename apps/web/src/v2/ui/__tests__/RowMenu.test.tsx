import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { RowMenu, type RowMenuEntry } from "../RowMenu";

function setup(extra: Partial<React.ComponentProps<typeof RowMenu>> = {}) {
  const onEdit = vi.fn();
  const onDelete = vi.fn();
  const onLocked = vi.fn();
  const items: RowMenuEntry[] = [
    { id: "edit", label: "Edit", icon: <span data-icon="edit" />, shortcut: "E", onSelect: onEdit },
    { id: "locked", label: "Archive", disabled: true, disabledReason: "Needs admin", onSelect: onLocked },
    { type: "separator" },
    { id: "delete", label: "Delete", danger: true, onSelect: onDelete },
  ];
  render(
    <div>
      <button type="button">outside</button>
      <RowMenu items={items} {...extra}>
        <span>Row content</span>
      </RowMenu>
    </div>,
  );
  return { onEdit, onDelete, onLocked };
}

describe("RowMenu", () => {
  it("has a default accessible label and a custom one", () => {
    setup();
    expect(screen.getByRole("button", { name: "More actions" })).toHaveAttribute("aria-haspopup", "menu");
  });

  it("custom label", () => {
    setup({ label: "Epic actions" });
    expect(screen.getByRole("button", { name: "Epic actions" })).toBeInTheDocument();
  });

  it("opens from the button click and lists items", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
  });

  it.each([["{Enter}"], [" "], ["{ArrowDown}"]])("opens by keyboard (%s)", async (key) => {
    const user = userEvent.setup();
    setup();
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "More actions" })).toHaveFocus();
    await user.keyboard(key);
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("opens from right-click on the row", async () => {
    setup();
    fireEvent.contextMenu(screen.getByText("Row content"), { clientX: 10, clientY: 10 });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
  });

  it("selecting an item calls the handler and closes", async () => {
    const user = userEvent.setup();
    const { onEdit } = setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("disabled with reason: focusable, exposes reason, never activates", async () => {
    const user = userEvent.setup();
    const { onLocked } = setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const item = await screen.findByRole("menuitem", { name: "Archive" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAttribute("title", "Needs admin");
    expect(item).toHaveAccessibleDescription("Needs admin");
    act(() => item.focus());
    expect(item).toHaveFocus();
    await user.click(item);
    await user.keyboard("{Enter}");
    expect(onLocked).not.toHaveBeenCalled();
  });

  it("danger item uses the red token; shortcut is a hint with aria-keyshortcuts", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toHaveClass("text-ay-red");
    const edit = screen.getByRole("menuitem", { name: "Edit" });
    expect(edit).toHaveAttribute("aria-keyshortcuts", "E");
    expect(edit).toHaveTextContent("E");
    expect(edit.querySelector("[data-icon]")).toBeInTheDocument();
  });

  it("Escape closes and restores focus to the trigger", async () => {
    const user = userEvent.setup();
    setup();
    const trigger = screen.getByRole("button", { name: "More actions" });
    await user.click(trigger);
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("mouse open: the ⋯ gets focus back without a ring; a key brings the focus-visible ring back", async () => {
    const user = userEvent.setup();
    setup();
    const trigger = screen.getByRole("button", { name: "More actions" });
    expect(trigger).toHaveClass("hover:bg-ay-r", "focus-visible:outline", "data-[input=pointer]:focus-visible:outline-none");
    expect(trigger).not.toHaveAttribute("data-input");
    await user.click(trigger);
    await screen.findByRole("menu");
    await user.click(screen.getByRole("menuitem", { name: /Edit/ }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("data-input", "pointer");
    await user.keyboard("{Shift}");
    expect(trigger).not.toHaveAttribute("data-input");
  });

  it("mouse open, keyboard inside the menu: the returned focus shows the ring", async () => {
    const user = userEvent.setup();
    setup();
    const trigger = screen.getByRole("button", { name: "More actions" });
    await user.click(trigger);
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(trigger).not.toHaveAttribute("data-input");
  });

  it("leaving the closed trigger clears the pointer mark", async () => {
    const user = userEvent.setup();
    setup();
    const trigger = screen.getByRole("button", { name: "More actions" });
    await user.click(trigger);
    await screen.findByRole("menu");
    await user.click(screen.getByRole("menuitem", { name: /Edit/ }));
    expect(trigger).toHaveAttribute("data-input", "pointer");
    act(() => trigger.blur());
    expect(trigger).not.toHaveAttribute("data-input");
  });

  it("outside click closes", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await screen.findByRole("menu");
    await user.click(screen.getByRole("button", { name: "outside", hidden: true }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("uses token surface and motion classes (AC-10)", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const cls = (await screen.findByRole("menu")).className;
    expect(cls).toContain("shadow-ay-menu");
    expect(cls).toContain("animate-ay-pop");
    expect(cls).not.toMatch(/animate-in|zoom-in|transition-/);
  });

  it("right-click on the ⋯ button opens only the dropdown, not the row context menu", async () => {
    setup();
    fireEvent.contextMenu(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findAllByRole("menu")).toHaveLength(1);
  });

  it("selects from the context menu", async () => {
    const user = userEvent.setup();
    const { onEdit } = setup();
    fireEvent.contextMenu(screen.getByText("Row content"), { clientX: 5, clientY: 5 });
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("disabled-with-reason in the context menu: reason exposed, no onSelect, stays open", async () => {
    const user = userEvent.setup();
    const { onLocked } = setup();
    fireEvent.contextMenu(screen.getByText("Row content"), { clientX: 5, clientY: 5 });
    const item = await screen.findByRole("menuitem", { name: "Archive" });
    expect(item).toHaveAccessibleDescription("Needs admin");
    await user.click(item);
    expect(onLocked).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("menu stays open after activating a disabled item", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Archive" }));
    await user.keyboard("{Enter}");
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("ArrowDown walks Edit -> Archive (aria-disabled) -> Delete", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Edit" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Archive" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Delete" })).toHaveFocus();
  });

  it("without children renders only the dropdown trigger", async () => {
    const user = userEvent.setup();
    render(<RowMenu items={[{ id: "a", label: "Alpha" }]} />);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Alpha" })).toBeInTheDocument();
  });

  it("does not bubble events from the ⋯ button or menu items to a row onClick", async () => {
    const user = userEvent.setup();
    const onRow = vi.fn();
    const onSelect = vi.fn();
    render(
      <div onClick={onRow}>
        <RowMenu items={[{ id: "a", label: "Alpha", onSelect }]}>
          <span>Row</span>
        </RowMenu>
      </div>,
    );
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Alpha" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    fireEvent.contextMenu(screen.getByText("Row"), { clientX: 1, clientY: 1 });
    fireEvent.contextMenu(await screen.findByRole("menuitem", { name: "Alpha" }));
    expect(onRow).not.toHaveBeenCalled();
  });

  it("non-menu keys still reach document listeners from the ⋯ button and from inside the menu", async () => {
    const user = userEvent.setup();
    setup();
    const seen: string[] = [];
    const listener = (e: KeyboardEvent) => seen.push(e.key);
    document.addEventListener("keydown", listener);
    try {
      const trigger = screen.getByRole("button", { name: "More actions" });
      act(() => trigger.focus());
      await user.keyboard("?");
      await user.keyboard("{Control>}k{/Control}");
      expect(seen).toEqual(expect.arrayContaining(["?", "k"]));
      await user.click(trigger);
      await screen.findByRole("menu");
      seen.length = 0;
      await user.keyboard("?");
      expect(seen).toContain("?");
    } finally {
      document.removeEventListener("keydown", listener);
    }
  });

  it("Enter and Space on the ⋯ button do not activate a parent row keydown handler", async () => {
    const user = userEvent.setup();
    const onRowKey = vi.fn();
    render(
      <div onKeyDown={onRowKey}>
        <RowMenu items={[{ id: "a", label: "Alpha" }]}>
          <span>Row</span>
        </RowMenu>
      </div>,
    );
    act(() => screen.getByRole("button", { name: "More actions" }).focus());
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    act(() => screen.getByRole("button", { name: "More actions" }).focus());
    await user.keyboard(" ");
    expect(onRowKey.mock.calls.filter(([e]) => e.key === "Enter" || e.key === " ")).toHaveLength(0);
  });

  it("opens on the requested side of the button and never shrinks the trigger (ALY-175)", async () => {
    setup({ side: "top", children: undefined });
    const trigger = screen.getByRole("button", { name: "More actions" });
    expect(trigger).toHaveClass("shrink-0");
    await userEvent.click(trigger);
    expect((await screen.findByRole("menuitem", { name: "Edit" })).closest('[role="menu"]')).toHaveAttribute("data-side", "top");
  });

  it("opens downward by default", async () => {
    setup({ children: undefined });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect((await screen.findByRole("menuitem", { name: "Edit" })).closest('[role="menu"]')).toHaveAttribute("data-side", "bottom");
  });
});
