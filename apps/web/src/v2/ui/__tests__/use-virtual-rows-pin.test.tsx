import { render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assignScrollRef, useVirtualRows } from "../use-virtual-rows";
import { drainVirtualizer, installViewport } from "./virtual-viewport";

const ROWS = Array.from({ length: 150 }, (_, i) => String(i));

function Harness({ pin }: { pin?: number }) {
  const { scrollRef, indexes, totalSize, getRowProps, activeIndex } = useVirtualRows({
    rows: ROWS,
    getRowKey: (row) => row,
    rowHeight: 40,
    keyboardNav: true,
    pinnedIndex: pin,
  });
  return (
    <div ref={(node) => assignScrollRef(scrollRef, null, node)} data-testid="scroller" data-active={activeIndex} style={{ overflow: "auto" }}>
      <div style={{ height: totalSize }}>
        {indexes.map((i) => (
          <div key={i} data-testid="row" data-i={i} {...getRowProps(i)} />
        ))}
      </div>
    </div>
  );
}
const mounted = () => screen.queryAllByTestId("row").map((el) => Number(el.getAttribute("data-i")));

let restore: () => void;
beforeAll(() => {
  restore = installViewport({ height: 320 });
});
afterAll(async () => {
  await drainVirtualizer();
  restore();
});

describe("useVirtualRows pinnedIndex (ALY-159.2)", () => {
  it("does not mount an off-window row without a pin", () => {
    render(<Harness />);
    expect(mounted()).not.toContain(120);
    expect(screen.getByTestId("scroller")).toHaveAttribute("data-active", "0");
  });

  it("keeps the pinned row mounted at its offset, holds the tab stop and follows a new pin", () => {
    const { rerender } = render(<Harness pin={120} />);
    expect(mounted()).toContain(120);
    const row = screen.getAllByTestId("row").find((el) => el.getAttribute("data-i") === "120")!;
    expect(row).toHaveAttribute("tabindex", "0");
    expect(row.style.transform).toBe("translateY(4800px)");
    expect(screen.getAllByTestId("row").filter((el) => el.getAttribute("tabindex") === "0")).toHaveLength(1);
    rerender(<Harness pin={30} />);
    expect(screen.getByTestId("scroller")).toHaveAttribute("data-active", "30");
  });
});
