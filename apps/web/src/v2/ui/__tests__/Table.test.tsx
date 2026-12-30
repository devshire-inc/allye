import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Table, type TableColumn } from "../Table";
import { drainVirtualizer, installViewport } from "./virtual-viewport";

const VIEWPORT = 400;
const OVERSCAN = 3;
let restore: () => void;
beforeAll(() => {
  restore = installViewport({ height: VIEWPORT });
});
afterAll(async () => {
  await drainVirtualizer();
  restore();
});

interface Item {
  id: string;
  name: string;
}
const make = (n: number): Item[] => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, name: `Row ${i}` }));
const columns: TableColumn<Item>[] = [
  { id: "id", header: "key", cell: (r) => r.id, width: "sm" },
  { id: "name", header: "title", cell: (r) => r.name },
];
const dataRows = () => screen.getAllByRole("row").slice(1);

describe("Table", () => {
  it("renders a sticky header with column headers and token-scale column widths", () => {
    render(<Table columns={columns} rows={make(3)} getRowKey={(r) => r.id} />);
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["key", "title"]);
    const group = screen.getAllByRole("columnheader")[0].closest('[role="rowgroup"]');
    expect(group).toHaveClass("sticky", "top-0", "z-10");
    expect(screen.getAllByRole("row")[0].style.gridTemplateColumns).toBe("96px minmax(0, 1fr)");
    expect(dataRows()).toHaveLength(3);
  });

  it("renders 100 rows whole and virtualizes at 101 (D-04)", () => {
    const { unmount } = render(<Table columns={columns} rows={make(100)} getRowKey={(r) => r.id} />);
    expect(dataRows()).toHaveLength(100);
    unmount();
    render(<Table columns={columns} rows={make(101)} getRowKey={(r) => r.id} />);
    expect(dataRows().length).toBeLessThan(101);
  });

  it("virtualizes 1,000 rows with exact window and aria-rowcount/rowindex (AC-08)", () => {
    render(<Table columns={columns} rows={make(1000)} getRowKey={(r) => r.id} overscan={OVERSCAN} />);
    expect(screen.getByRole("table")).toHaveAttribute("aria-rowcount", "1001");
    expect(screen.getAllByRole("row")[0]).toHaveAttribute("aria-rowindex", "1");
    const rows = dataRows();
    // Rows start below the 40px sticky header: 9 visible in a 400px viewport, plus overscan.
    expect(rows).toHaveLength(9 + OVERSCAN);
    expect(rows[0]).toHaveAttribute("aria-rowindex", "2");
    expect(rows.at(-1)).toHaveAttribute("aria-rowindex", String(9 + OVERSCAN + 1));
    expect(screen.queryByText("Row 999")).toBeNull();
  });

  it("navigates and activates rows by keyboard only when enabled", () => {
    const onRowActivate = vi.fn();
    const { rerender } = render(
      <Table keyboardNav columns={columns} rows={make(4)} getRowKey={(r) => r.id} onRowActivate={onRowActivate} />,
    );
    dataRows()[0].focus();
    fireEvent.keyDown(dataRows()[0], { key: "ArrowDown" });
    expect(dataRows()[1]).toHaveFocus();
    fireEvent.keyDown(dataRows()[1], { key: "End" });
    expect(dataRows()[3]).toHaveFocus();
    fireEvent.keyDown(dataRows()[3], { key: "Enter" });
    expect(onRowActivate).toHaveBeenCalledWith({ id: "r3", name: "Row 3" }, 3);
    expect(dataRows()[3]).toHaveClass("focus-visible:outline-ay-a");

    rerender(<Table columns={columns} rows={make(4)} getRowKey={(r) => r.id} onRowActivate={onRowActivate} />);
    expect(dataRows()[0]).not.toHaveAttribute("tabindex");
  });

  it("keeps the tab stop mounted after scrolling away", () => {
    render(<Table keyboardNav columns={columns} rows={make(1000)} getRowKey={(r) => r.id} />);
    const table = screen.getByRole("table");
    table.scrollTop = 20000;
    fireEvent.scroll(table);
    const stop = dataRows().find((el) => el.getAttribute("tabindex") === "0");
    expect(stop).toHaveAttribute("aria-rowindex", "2");
  });

  it("warns about duplicate column ids in dev", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(
      <Table
        columns={[columns[0], { ...columns[1], id: "id" }]}
        rows={make(1)}
        getRowKey={(r) => r.id}
      />,
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate key "id"'));
    warn.mockRestore();
  });

  it("renders the empty slot under the header", () => {
    render(<Table columns={columns} rows={[]} getRowKey={(r) => r.id} empty={<p>No tasks</p>} />);
    expect(screen.getByText("No tasks")).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(1);
    expect(screen.getByRole("table")).toHaveAttribute("aria-rowcount", "1");
    expect(screen.getAllByRole("rowgroup")).toHaveLength(1);
  });
});
