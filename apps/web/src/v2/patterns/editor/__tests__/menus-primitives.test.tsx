import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { MenuList, VirtualAnchorPopover, type MenuListItem } from "../menus";

// Pattern-local menu primitives (ALY-73.15; D-07): the controlled listbox with roving keyboard navigation and the
// popover positioned from editor coordinates.

const ITEMS: MenuListItem[] = [
  { id: "a", label: "Alpha", description: "First" },
  { id: "b", label: "Beta", description: "Second" },
  { id: "c", label: "Gamma" },
];

function Controlled({ onSelect }: { onSelect: (id: string) => void }) {
  const [active, setActive] = useState(0);
  return (
    <MenuList
      id="m"
      label="Pick"
      items={ITEMS}
      activeIndex={active}
      onActiveChange={setActive}
      onSelect={(item) => onSelect(item.id)}
      emptyLabel="Nothing"
      optionIdPrefix="m-"
    />
  );
}

describe("MenuList", () => {
  it("is a labelled listbox of options with the active one selected and ids for aria-activedescendant", () => {
    render(<Controlled onSelect={() => undefined} />);
    const list = screen.getByRole("listbox", { name: "Pick" });
    expect(list.id).toBe("m");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.id)).toEqual(["m-a", "m-b", "m-c"]);
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    expect(options[0].textContent).toContain("First");
  });

  it("moves with arrows (wrapping), Home and End, and selects with Enter", () => {
    const onSelect = vi.fn();
    render(<Controlled onSelect={onSelect} />);
    const list = screen.getByRole("listbox");
    const active = () => screen.getAllByRole("option").findIndex((o) => o.getAttribute("aria-selected") === "true");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(active()).toBe(1);
    fireEvent.keyDown(list, { key: "ArrowUp" });
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(active()).toBe(2);
    fireEvent.keyDown(list, { key: "Home" });
    expect(active()).toBe(0);
    fireEvent.keyDown(list, { key: "End" });
    expect(active()).toBe(2);
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("c");
  });

  it("keeps the focus where it is on a press, selects on click and activates on hover", () => {
    const onSelect = vi.fn();
    render(<Controlled onSelect={onSelect} />);
    const beta = screen.getByRole("option", { name: /Beta/ });
    expect(fireEvent.mouseDown(beta)).toBe(false);
    fireEvent.mouseEnter(beta);
    expect(beta.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(beta);
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("shows one disabled option when there are no items", () => {
    render(
      <MenuList id="e" label="Pick" items={[]} activeIndex={0} onActiveChange={() => undefined} onSelect={() => undefined} emptyLabel="Nothing" optionIdPrefix="e-" />,
    );
    const option = screen.getByRole("option");
    expect(option.textContent).toBe("Nothing");
    expect(option.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("VirtualAnchorPopover", () => {
  it("renders its content in a portal only while open, measuring the anchor from the callback", async () => {
    const rect = vi.fn(() => ({ left: 10, right: 10, top: 20, bottom: 40 }));
    const { rerender } = render(
      <VirtualAnchorPopover open={false} getRect={rect} role="toolbar" aria-label="Bar">
        <button type="button">x</button>
      </VirtualAnchorPopover>,
    );
    expect(screen.queryByRole("toolbar")).toBeNull();
    rerender(
      <VirtualAnchorPopover open getRect={rect} role="toolbar" aria-label="Bar">
        <button type="button">x</button>
      </VirtualAnchorPopover>,
    );
    expect(await screen.findByRole("toolbar", { name: "Bar" })).toBeTruthy();
    await waitFor(() => expect(rect).toHaveBeenCalled());
  });

  it("does not move the focus into the content on open and ignores outside presses (controlled)", async () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    render(
      <VirtualAnchorPopover open getRect={() => null} role="toolbar" aria-label="Bar">
        <button type="button">x</button>
      </VirtualAnchorPopover>,
    );
    await screen.findByRole("toolbar");
    expect(document.activeElement).toBe(outside);
    fireEvent.pointerDown(outside);
    expect(screen.getByRole("toolbar")).toBeTruthy();
    outside.remove();
  });
});
