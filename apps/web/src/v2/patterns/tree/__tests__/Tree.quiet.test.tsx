import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";

import { Tree } from "../Tree";
import type { TreeNode, TreeProps } from "../types";

// Quiet row controls (ALY-253.3 fidelity round, KfA-Desk board: rows show no checkbox, handle or actions at rest).
// `quietControls` on a KB look: the drag handle, the checkbox and the trailing actions take no width, so the title
// keeps the whole row; each appears on hover or focus within the row, the checkbox also while the selection is
// non-empty. Without the prop every look is unchanged.

const node = (id: string, over: Partial<TreeNode> = {}): TreeNode => ({
  id,
  parentId: "root",
  depth: 1,
  label: id.toUpperCase(),
  hasChildren: false,
  expanded: false,
  ...over,
});
const NODES: TreeNode[] = [
  node("root", { parentId: null, depth: 0, hasChildren: true, expanded: true, selectable: false, draggable: false }),
  node("a", { badge: 3, hasChildren: true }),
  node("b"),
  node("c"),
];

const item = (label: string) => screen.getByRole("treeitem", { name: label });
const actions = (label: string) => within(item(label)).getByRole("button", { name: `Actions for ${label}` }).parentElement as HTMLElement;

function setup(over: Partial<TreeProps> = {}, initial: string[] = []) {
  const emitted: string[][] = [];
  const onSelect = vi.fn();
  function Host() {
    const [ids, setIds] = useState(initial);
    return (
      <Tree
        aria-label="Pages"
        variant="kb"
        quietControls
        nodes={NODES}
        onToggle={vi.fn()}
        onSelect={onSelect}
        onMove={vi.fn()}
        renderActions={(n) => <button type="button">{`Actions for ${n.label}`}</button>}
        selection={ids}
        onSelectionChange={(next) => {
          emitted.push(next);
          setIds(next);
        }}
        {...over}
      />
    );
  }
  render(<Host />);
  return { emitted, onSelect };
}

let restore: () => void;
beforeAll(() => {
  restore = installViewport({ height: 320 });
});
afterEach(cleanup);
afterAll(async () => {
  await drainVirtualizer();
  restore();
});

describe("Tree quietControls (ALY-253.3 fidelity)", () => {
  it("puts the checkbox over the row glyph, shown only on hover or focus while nothing is selected", () => {
    setup();
    const box = within(item("B")).getByTestId("tree-check");
    expect(box).toHaveAttribute("data-reveal", "hover");
    expect(box).toHaveClass("absolute", "opacity-0", "group-hover:opacity-100", "group-focus-within:opacity-100");
    // It lives in the glyph slot (no column of its own): the slot holds the page glyph and the box.
    const slot = box.parentElement as HTMLElement;
    expect(slot).toHaveClass("relative");
    expect(slot.querySelector("[data-tree-glyph]")).not.toBeNull();
    expect(within(item("ROOT")).queryByTestId("tree-check")).toBeNull();
  });

  it("shows every checkbox while the selection is non-empty, and the box, Cmd click, Shift click and Space still select", () => {
    const { emitted, onSelect } = setup();
    fireEvent.click(within(item("B")).getByTestId("tree-check"));
    expect(emitted.at(-1)).toEqual(["b"]);
    for (const label of ["A", "B", "C"]) {
      expect(within(item(label)).getByTestId("tree-check")).toHaveAttribute("data-reveal", "always");
      expect(within(item(label)).getByTestId("tree-check")).not.toHaveClass("opacity-0");
    }
    fireEvent.click(item("C"), { shiftKey: true });
    expect(emitted.at(-1)).toEqual(["b", "c"]);
    fireEvent.click(item("A"), { metaKey: true });
    expect(emitted.at(-1)).toEqual(["a", "b", "c"]);
    item("A").focus();
    fireEvent.keyDown(item("A"), { key: " " });
    expect(emitted.at(-1)).toEqual(["b", "c"]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("overlays the actions on the right edge with the raised background, shown on hover or focus, so the title keeps the row width", () => {
    setup();
    const wrap = actions("A");
    expect(wrap).toHaveAttribute("data-tree-actions", "");
    expect(wrap).toHaveClass("absolute", "bg-ay-r", "opacity-0", "group-hover:opacity-100", "group-focus-within:opacity-100");
    // The count stays in flow, as on the board.
    expect(within(item("A")).getByText("3").closest("[data-tree-actions]")).toBeNull();
  });

  it("gives the drag handle no width: it sits in the indent before the chevron, shown on hover or focus", () => {
    setup();
    const handle = within(item("B")).getByTestId("tree-handle");
    expect(handle).toHaveClass("absolute", "right-full", "opacity-0", "group-hover:opacity-100");
    expect(handle).not.toHaveClass("-ml-ay-4");
    expect(handle.parentElement?.querySelector('[data-testid="tree-spacer"]')).not.toBeNull();
  });

  it("keeps the actions in flow on the touch look (one trailing button, nothing to hover)", () => {
    setup({ variant: "kb-touch" });
    const wrap = actions("B");
    expect(wrap).not.toHaveClass("absolute");
    expect(wrap).not.toHaveAttribute("data-tree-actions");
  });

  it("keeps the in-flow checkbox column on the touch look, so the glyph is never covered", () => {
    setup({ variant: "kb-touch" });
    const box = within(item("B")).getByTestId("tree-check");
    expect(box).not.toHaveClass("absolute");
    expect(box).not.toHaveAttribute("data-reveal");
    expect(box.parentElement).toBe(item("B"));
    expect(box.querySelector("[data-tree-glyph]")).toBeNull();
    expect(item("B").querySelector("[data-tree-glyph]")?.parentElement?.contains(box)).toBe(false);
  });

  it("leaves the rows unchanged without quietControls: checkbox column, in-flow handle and actions", () => {
    setup({ quietControls: false });
    const box = within(item("B")).getByTestId("tree-check");
    expect(box).not.toHaveClass("absolute");
    expect(box).not.toHaveAttribute("data-reveal");
    expect(within(item("B")).getByTestId("tree-handle")).toHaveClass("-ml-ay-4");
    expect(actions("B")).not.toHaveClass("absolute");
  });
});
