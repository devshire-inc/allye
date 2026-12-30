import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { List } from "../List";
import { drainVirtualizer, installViewport } from "./virtual-viewport";

// Viewport 400 high, 40 per row -> 10 visible rows.
const VIEWPORT = 400;
const ROW = 40;
const OVERSCAN = 3;
let restore: () => void;
beforeAll(() => {
  restore = installViewport({ height: VIEWPORT });
});
afterAll(async () => {
  await drainVirtualizer();
  restore();
});

const make = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, name: `Row ${i}` }));
const items = () => screen.getAllByRole("listitem");
const posinsets = () => items().map((el) => Number(el.getAttribute("aria-posinset")) - 1);

describe("List", () => {
  it("renders every row at the threshold (100) and virtualizes at 101 (D-04)", () => {
    const { unmount } = render(<List rows={make(100)} getRowKey={(r) => r.id} renderRow={(r) => r.name} />);
    expect(items()).toHaveLength(100);
    unmount();
    render(<List rows={make(101)} getRowKey={(r) => r.id} renderRow={(r) => r.name} />);
    expect(items().length).toBeLessThan(101);
  });

  it("virtualizes 1,000 rows: exactly the visible window plus overscan (AC-08)", () => {
    render(<List rows={make(1000)} getRowKey={(r) => r.id} renderRow={(r) => r.name} overscan={OVERSCAN} />);
    const visible = VIEWPORT / ROW;
    expect(items()).toHaveLength(visible + OVERSCAN);
    expect(posinsets()[0]).toBe(0);
    expect(posinsets().at(-1)).toBe(visible + OVERSCAN - 1);
    expect(items()[0]).toHaveAttribute("aria-setsize", "1000");
    expect(screen.queryByText("Row 999")).toBeNull();
  });

  it("falls back to the default threshold for NaN/Infinity", () => {
    render(<List rows={make(150)} virtualizeAbove={Number.NaN} getRowKey={(r) => r.id} renderRow={(r) => r.name} />);
    expect(items().length).toBeLessThan(150);
  });

  it("has no keyboard handling and no tab stops when keyboardNav is off", () => {
    const onRowActivate = vi.fn();
    render(<List rows={make(3)} getRowKey={(r) => r.id} renderRow={(r) => r.name} onRowActivate={onRowActivate} />);
    expect(items()[0]).not.toHaveAttribute("tabindex");
    fireEvent.keyDown(items()[0], { key: "Enter" });
    expect(onRowActivate).not.toHaveBeenCalled();
  });

  it("moves focus with arrows, Home and End and activates with Enter and Space", () => {
    const onRowActivate = vi.fn();
    render(
      <List keyboardNav rows={make(5)} getRowKey={(r) => r.id} renderRow={(r) => r.name} onRowActivate={onRowActivate} />,
    );
    expect(items()[0]).toHaveAttribute("tabindex", "0");
    expect(items()[1]).toHaveAttribute("tabindex", "-1");
    expect(items()[1]).toHaveAttribute("aria-posinset", "2");
    expect(items()[1]).toHaveAttribute("aria-setsize", "5");
    items()[0].focus();
    fireEvent.keyDown(items()[0], { key: "ArrowDown" });
    expect(items()[1]).toHaveFocus();
    fireEvent.keyDown(items()[1], { key: "ArrowUp" });
    expect(items()[0]).toHaveFocus();
    fireEvent.keyDown(items()[0], { key: "End" });
    expect(items()[4]).toHaveFocus();
    fireEvent.keyDown(items()[4], { key: "Home" });
    expect(items()[0]).toHaveFocus();
    fireEvent.keyDown(items()[0], { key: "Enter" });
    expect(onRowActivate).toHaveBeenLastCalledWith({ id: "r0", name: "Row 0" }, 0);
    fireEvent.keyDown(items()[0], { key: " " });
    expect(onRowActivate).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(items()[0], { key: "Enter", repeat: true });
    expect(onRowActivate).toHaveBeenCalledTimes(2);
  });

  it("leaves keys typed in an inner input alone and ignores chords", () => {
    const onRowActivate = vi.fn();
    render(
      <List
        keyboardNav
        rows={make(3)}
        getRowKey={(r) => r.id}
        renderRow={() => <input aria-label="inner" />}
        onRowActivate={onRowActivate}
      />,
    );
    const input = screen.getAllByLabelText("inner")[0];
    input.focus();
    const down = fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(down).toBe(true); // not default-prevented
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRowActivate).not.toHaveBeenCalled();
    items()[0].focus();
    fireEvent.keyDown(items()[0], { key: "ArrowDown", ctrlKey: true });
    expect(items()[0]).toHaveFocus();
  });

  it("End on 1,000 rows activates the last row and scrolls to it", () => {
    const scrollTo = vi.fn();
    const original = HTMLElement.prototype.scrollTo;
    HTMLElement.prototype.scrollTo = scrollTo as unknown as typeof original;
    try {
      render(<List keyboardNav rows={make(1000)} getRowKey={(r) => r.id} renderRow={(r) => r.name} />);
      items()[0].focus();
      fireEvent.keyDown(items()[0], { key: "End" });
      expect(scrollTo).toHaveBeenCalled();
      const last = items().find((el) => el.getAttribute("aria-posinset") === "1000");
      expect(last).toHaveAttribute("tabindex", "0");
      expect(last).toHaveFocus();
    } finally {
      HTMLElement.prototype.scrollTo = original;
    }
  });

  it("keeps the tab stop mounted after the active row scrolls out of view", () => {
    render(<List keyboardNav rows={make(1000)} getRowKey={(r) => r.id} renderRow={(r) => r.name} />);
    const list = screen.getByRole("list");
    list.scrollTop = 20000;
    fireEvent.scroll(list);
    expect(posinsets()).toContain(500);
    const stop = items().find((el) => el.getAttribute("tabindex") === "0");
    expect(stop).toHaveAttribute("aria-posinset", "1");
  });

  it("rerendering with another rowHeight re-measures the window", () => {
    const { rerender } = render(
      <List rows={make(1000)} rowHeight={32} overscan={0} getRowKey={(r) => r.id} renderRow={(r) => r.name} />,
    );
    const at32 = items().length;
    rerender(<List rows={make(1000)} rowHeight={52} overscan={0} getRowKey={(r) => r.id} renderRow={(r) => r.name} />);
    expect(items().length).toBeLessThan(at32);
    expect(items()[0]).toHaveClass("h-ay-52");
  });

  it("warns about duplicate row keys in dev", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<List rows={[{ id: "a" }, { id: "a" }]} getRowKey={(r) => r.id} renderRow={(r) => r.id} />);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate key "a"'));
    warn.mockRestore();
  });

  it("renders the empty slot when there are no rows", () => {
    render(<List rows={[]} getRowKey={() => "x"} renderRow={() => null} empty={<p>Nothing here</p>} />);
    expect(screen.getByText("Nothing here")).toBeInTheDocument();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.queryByRole("list")).toBeNull();
  });
});
