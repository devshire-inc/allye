import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode, type Ref } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";

import { collapseAll } from "../collapse";
import { Tree } from "../Tree";
import type { TreeMove, TreeNode, TreeProps } from "../types";

// dnd-kit's sensors need real pointer geometry, which jsdom lacks: the DndContext is wrapped to capture its
// handlers, and the tests call them with the events dnd-kit would pass (manual evidence: the gallery).
const captured: { props: Record<string, (event: unknown) => void> | null } = { props: null };
vi.mock("@dnd-kit/core", async () => {
  const actual = await vi.importActual<typeof import("@dnd-kit/core")>("@dnd-kit/core");
  return {
    ...actual,
    DndContext: (props: Record<string, unknown> & { children?: ReactNode }) => {
      captured.props = props as unknown as Record<string, (event: unknown) => void>;
      return <actual.DndContext {...(props as object)} />;
    },
  };
});

const node = (id: string, over: Partial<TreeNode> = {}): TreeNode => ({
  id,
  parentId: null,
  depth: 0,
  label: id.toUpperCase(),
  hasChildren: false,
  expanded: false,
  ...over,
});

/** a (open) > a1, a2 ; b (closed, has children) ; c */
const NODES: TreeNode[] = [
  node("a", { hasChildren: true, expanded: true, selected: true }),
  node("a1", { parentId: "a", depth: 1 }),
  node("a2", { parentId: "a", depth: 1 }),
  node("b", { hasChildren: true }),
  node("c"),
];

function setup(over: Partial<TreeProps> & { ref?: Ref<HTMLDivElement> } = {}) {
  const onToggle = vi.fn();
  const onSelect = vi.fn();
  const onMove = vi.fn<(move: TreeMove) => Promise<void>>(() => Promise.resolve());
  const utils = render(
    <Tree aria-label="Pages" nodes={NODES} onToggle={onToggle} onSelect={onSelect} onMove={onMove} {...over} />,
  );
  return { onToggle, onSelect, onMove, ...utils };
}
const items = () => screen.getAllByRole("treeitem");
const item = (label: string) => screen.getByRole("treeitem", { name: label });
const live = () => screen.getByTestId("tree-live");

let restore: () => void;
beforeAll(() => {
  restore = installViewport({ height: 320 });
});
afterAll(async () => {
  await drainVirtualizer();
  restore();
});
beforeEach(() => {
  captured.props = null;
});

describe("Tree ARIA and roving tabindex", () => {
  it("renders role tree with flat treeitems carrying level, set size, position, expanded and selected", () => {
    setup();
    const tree = screen.getByRole("tree", { name: "Pages" });
    expect(within(tree).getAllByRole("treeitem")).toHaveLength(5);
    expect(item("A")).toHaveAttribute("aria-level", "1");
    expect(item("A")).toHaveAttribute("aria-expanded", "true");
    expect(item("A")).toHaveAttribute("aria-selected", "true");
    expect(item("A1")).toHaveAttribute("aria-level", "2");
    expect(item("A1")).toHaveAttribute("aria-setsize", "2");
    expect(item("A2")).toHaveAttribute("aria-posinset", "2");
    expect(item("A1")).not.toHaveAttribute("aria-expanded");
    expect(item("B")).toHaveAttribute("aria-expanded", "false");
    expect(item("B")).toHaveAttribute("aria-setsize", "3");
    expect(item("C")).toHaveAttribute("aria-posinset", "3");
    expect(item("C")).toHaveAttribute("aria-selected", "false");
    expect(item("A")).toHaveAttribute("data-node-id", "a");
  });

  it("keeps one tab stop that follows ArrowDown/ArrowUp/Home/End", () => {
    setup();
    expect(items().map((el) => el.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1", "-1"]);
    item("A").focus();
    fireEvent.keyDown(item("A"), { key: "ArrowDown" });
    expect(item("A1")).toHaveFocus();
    expect(item("A1")).toHaveAttribute("tabindex", "0");
    expect(item("A")).toHaveAttribute("tabindex", "-1");
    fireEvent.keyDown(item("A1"), { key: "End" });
    expect(item("C")).toHaveFocus();
    fireEvent.keyDown(item("C"), { key: "ArrowUp" });
    expect(item("B")).toHaveFocus();
    fireEvent.keyDown(item("B"), { key: "Home" });
    expect(item("A")).toHaveFocus();
  });

  it("Enter and Space select the focused row", () => {
    const { onSelect } = setup();
    item("A1").focus();
    fireEvent.keyDown(item("A1"), { key: "Enter" });
    fireEvent.keyDown(item("A1"), { key: " " });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith("a1");
  });

  it("ArrowRight expands a collapsed node, enters an open one; ArrowLeft collapses, then goes to the parent", () => {
    const { onToggle } = setup();
    fireEvent.keyDown(item("B"), { key: "ArrowRight" });
    expect(onToggle).toHaveBeenLastCalledWith("b");
    fireEvent.keyDown(item("A"), { key: "ArrowRight" });
    expect(item("A1")).toHaveFocus();
    fireEvent.keyDown(item("A1"), { key: "ArrowLeft" });
    expect(item("A")).toHaveFocus();
    fireEvent.keyDown(item("A"), { key: "ArrowLeft" });
    expect(onToggle).toHaveBeenLastCalledWith("a");
    onToggle.mockClear();
    fireEvent.keyDown(item("C"), { key: "ArrowLeft" });
    fireEvent.keyDown(item("C"), { key: "ArrowRight" });
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("ignores keys typed in a control inside the row", () => {
    const { onSelect } = setup({ renderActions: (n) => <button type="button">act {n.id}</button> });
    const button = screen.getByRole("button", { name: "act a1" });
    button.focus();
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyDown(button, { key: "ArrowDown" });
    expect(onSelect).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
  });

  it("a click selects the row; the chevron toggles without selecting", () => {
    const { onSelect, onToggle } = setup();
    fireEvent.click(item("C"));
    expect(onSelect).toHaveBeenCalledWith("c");
    onSelect.mockClear();
    fireEvent.click(within(item("B")).getByTestId("tree-chevron"));
    expect(onToggle).toHaveBeenCalledWith("b");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("a disabled node is announced as disabled and neither selects nor toggles", () => {
    const { onSelect, onToggle } = setup({ nodes: [node("x", { disabled: true, hasChildren: true })] });
    expect(item("X")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(item("X"));
    fireEvent.keyDown(item("X"), { key: "Enter" });
    fireEvent.keyDown(item("X"), { key: "ArrowRight" });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("renders icon, badge, favourite marker and the actions slot per node", () => {
    setup({
      nodes: [node("p", { icon: <i data-testid="ico" />, badge: "3", favourite: true })],
      renderActions: (n) => <span data-testid="acts">{n.id}</span>,
    });
    expect(screen.getByTestId("ico")).toBeInTheDocument();
    expect(within(item("P")).getByText("3")).toBeInTheDocument();
    expect(item("P")).toHaveAttribute("data-favourite", "true");
    expect(screen.getByTestId("acts")).toHaveTextContent("p");
  });
});

describe("Tree keyboard move (Alt+Arrow)", () => {
  it("emits before/after/inside/outdent intents with the target and mode", async () => {
    const { onMove } = setup();
    const press = async (label: string, key: string, calls: number) => {
      fireEvent.keyDown(item(label), { key, altKey: true });
      await waitFor(() => expect(onMove).toHaveBeenCalledTimes(calls));
      await waitFor(() => expect(screen.getByRole("tree")).not.toHaveAttribute("aria-busy"));
    };
    await press("A2", "ArrowUp", 1);
    await press("A1", "ArrowDown", 2);
    await press("A2", "ArrowRight", 3);
    await press("A2", "ArrowLeft", 4);
    expect(onMove.mock.calls.map((c) => c[0])).toEqual([
      { id: "a2", targetId: "a1", mode: "before" },
      { id: "a1", targetId: "a2", mode: "after" },
      { id: "a2", targetId: "a1", mode: "inside" },
      { id: "a2", targetId: "a", mode: "after" },
    ]);
  });

  it("skips moves past the ends and nodes that are not draggable", async () => {
    const { onMove } = setup({ nodes: [node("a"), node("b", { draggable: false })] });
    fireEvent.keyDown(item("A"), { key: "ArrowUp", altKey: true });
    fireEvent.keyDown(item("B"), { key: "ArrowUp", altKey: true });
    await Promise.resolve();
    expect(onMove).not.toHaveBeenCalled();
  });

  it("does not emit a forbidden move and announces it", async () => {
    const canDrop = vi.fn(() => false);
    const { onMove } = setup({ canDrop });
    fireEvent.keyDown(item("A2"), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(live()).toHaveTextContent(/can.?t be moved/i));
    expect(canDrop).toHaveBeenCalledWith("a2", "a1", "before");
    expect(onMove).not.toHaveBeenCalled();
  });

  it("is busy while the move is pending and announces success", async () => {
    let resolve!: () => void;
    const pending = new Promise<void>((r) => {
      resolve = r;
    });
    setup({ onMove: () => pending });
    fireEvent.keyDown(item("A2"), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(screen.getByRole("tree")).toHaveAttribute("aria-busy", "true"));
    resolve();
    await waitFor(() => expect(screen.getByRole("tree")).not.toHaveAttribute("aria-busy", "true"));
    expect(live()).toHaveTextContent(/A2 moved/);
  });

  it("clears the busy state on rejection and shows the caller's UserError", async () => {
    const onMove = vi.fn(() => Promise.reject(new Error("nope")));
    const { rerender } = setup({ onMove });
    fireEvent.keyDown(item("A2"), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(live()).toHaveTextContent(/could not be moved/i));
    expect(screen.getByRole("tree")).not.toHaveAttribute("aria-busy", "true");
    rerender(
      <Tree
        aria-label="Pages"
        nodes={NODES}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onMove={onMove}
        error={{ title: "Move failed", message: "Try again", isUnexpected: false }}
      />,
    );
    expect(screen.getByText("Move failed")).toBeInTheDocument();
    expect(screen.getAllByRole("treeitem")).toHaveLength(5);
  });

  it("survives onMove throwing synchronously", async () => {
    setup({
      onMove: () => {
        throw new Error("sync");
      },
    });
    fireEvent.keyDown(item("A2"), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(live()).toHaveTextContent(/could not be moved/i));
    expect(screen.getByRole("tree")).not.toHaveAttribute("aria-busy", "true");
  });
});

describe("Tree pointer drag (dnd-kit handlers)", () => {
  const over = (id: string) => ({ id, rect: { top: 100, height: 40 } });
  const start = (id: string) => act(() => captured.props?.onDragStart({ active: { id } }));
  const move = (id: string, y: number) =>
    act(() => captured.props?.onDragMove({ active: { id: "c" }, over: over(id), delta: { y: 0 }, activatorEvent: { clientY: y } }));
  const end = async (id: string | null) => {
    await act(async () => {
      captured.props?.onDragEnd({ active: { id: "c" }, over: id ? over(id) : null });
    });
  };

  it("exposes a labelled drag handle only on draggable rows when onMove is given", () => {
    setup({ nodes: [node("p"), node("q", { draggable: false })] });
    expect(within(item("P")).getByTestId("tree-handle")).toBeInTheDocument();
    expect(within(item("Q")).queryByTestId("tree-handle")).toBeNull();
  });

  it("has no handles without onMove", () => {
    setup({ onMove: undefined });
    expect(screen.queryAllByTestId("tree-handle")).toHaveLength(0);
  });

  it("marks the drop mode from the pointer position and emits the intent on drop", async () => {
    const { onMove } = setup();
    start("c");
    move("a2", 101);
    expect(item("A2")).toHaveAttribute("data-drop", "before");
    move("a2", 120);
    expect(item("A2")).toHaveAttribute("data-drop", "inside");
    move("a2", 139);
    expect(item("A2")).toHaveAttribute("data-drop", "after");
    expect(item("C")).toHaveAttribute("data-dragging", "true");
    await end("a2");
    await waitFor(() => expect(onMove).toHaveBeenCalledWith({ id: "c", targetId: "a2", mode: "after" }));
    expect(item("A2")).not.toHaveAttribute("data-drop");
    expect(item("C")).not.toHaveAttribute("data-dragging");
  });

  it("marks a forbidden target and never calls onMove for it", async () => {
    const canDrop = vi.fn((_id: string, target: string) => target !== "a2");
    const { onMove } = setup({ canDrop });
    start("c");
    move("a2", 120);
    expect(item("A2")).toHaveAttribute("data-drop", "forbidden");
    await end("a2");
    await Promise.resolve();
    expect(onMove).not.toHaveBeenCalled();
  });

  it("ignores a drop on itself, outside any row, and a cancelled drag", async () => {
    const { onMove } = setup();
    start("c");
    await end("c");
    start("c");
    await end(null);
    start("c");
    move("a1", 120);
    act(() => captured.props?.onDragCancel({}));
    expect(item("A1")).not.toHaveAttribute("data-drop");
    await Promise.resolve();
    expect(onMove).not.toHaveBeenCalled();
  });

  it("clears the drag state when the move rejects", async () => {
    const { onMove } = setup({ onMove: vi.fn(() => Promise.reject(new Error("x"))) });
    start("c");
    move("a2", 120);
    await end("a2");
    await waitFor(() => expect(live()).toHaveTextContent(/could not be moved/i));
    expect(onMove).toBeDefined();
    expect(item("C")).not.toHaveAttribute("data-dragging");
    expect(screen.getByRole("tree")).not.toHaveAttribute("aria-busy", "true");
  });

  it("announces drag start, over and end without internal ids", () => {
    setup();
    const a = captured.props as unknown as {
      accessibility: { announcements: Record<string, (e: unknown) => string> };
    };
    const { announcements } = a.accessibility;
    expect(announcements.onDragStart({ active: { id: "c" } })).toBe("Picked up C.");
    expect(announcements.onDragOver({ active: { id: "c" }, over: { id: "a2" } })).toContain("A2");
    expect(announcements.onDragEnd({ active: { id: "c" }, over: null })).toBe("C dropped.");
  });
});

describe("Tree virtualization", () => {
  const big: TreeNode[] = Array.from({ length: 600 }, (_, i) => node(`n${i}`));

  it("renders only the visible window above the threshold (default 100)", () => {
    setup({ nodes: big });
    expect(items().length).toBeLessThan(40);
    expect(items()[0]).toHaveAttribute("aria-setsize", "600");
    expect(screen.queryByText("N599")).toBeNull();
  });

  it("renders every row at or below the threshold", () => {
    setup({ nodes: big.slice(0, 100) });
    expect(items()).toHaveLength(100);
  });

  it("End scrolls the last row into the window and focuses it", async () => {
    setup({ nodes: big });
    item("N0").focus();
    fireEvent.keyDown(item("N0"), { key: "End" });
    await waitFor(() => expect(item("N599")).toHaveFocus());
  });

  it("jumping to a far parent mounts and focuses it", async () => {
    const nodes = [node("root", { hasChildren: true, expanded: true }), ...big.map((n) => ({ ...n, parentId: "root", depth: 1 }))];
    setup({ nodes });
    item("N0").focus();
    fireEvent.keyDown(item("N0"), { key: "End" });
    await waitFor(() => expect(item("N599")).toHaveFocus());
    fireEvent.keyDown(item("N599"), { key: "ArrowLeft" });
    await waitFor(() => expect(item("ROOT")).toHaveFocus());
  });
});

describe("Tree states and variants", () => {
  it("shows the loading skeleton busy and no tree", () => {
    setup({ nodes: [], loading: true });
    expect(screen.getByTestId("tree-loading")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it("shows an EmptyState for no nodes, with the caller's copy", () => {
    setup({ nodes: [], empty: { title: "No pages yet", description: "Create one" } });
    expect(screen.getByText("No pages yet")).toBeInTheDocument();
    expect(screen.getByText("Create one")).toBeInTheDocument();
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it("shows an ErrorState with Retry instead of an empty tree", () => {
    const onRetry = vi.fn();
    setup({ nodes: [], error: { title: "Could not load pages", isUnexpected: false }, onRetry });
    expect(screen.getByText("Could not load pages")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("uses the compact density by default", () => {
    setup();
    expect(item("A")).toHaveClass("h-ay-32");
    expect(item("A")).toHaveAttribute("data-v2-row", "0");
  });

  it("indents by depth with token padding and forwards ref and className", () => {
    const ref = { current: null as HTMLDivElement | null };
    setup({ ref, className: "extra" });
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(screen.getByRole("tree")).toHaveClass("extra");
    expect(item("A1").className).toMatch(/pl-ay-/);
  });
});

describe("Tree busy guard", () => {
  it("ignores a second move while one is in flight", async () => {
    let resolve!: () => void;
    const pending = new Promise<void>((r) => {
      resolve = r;
    });
    const onMove = vi.fn(() => pending);
    setup({ onMove });
    fireEvent.keyDown(item("A2"), { key: "ArrowUp", altKey: true });
    fireEvent.keyDown(item("A1"), { key: "ArrowDown", altKey: true });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByTestId("tree-handle")).toHaveLength(0);
    resolve();
    await waitFor(() => expect(screen.getByRole("tree")).not.toHaveAttribute("aria-busy"));
  });
});

describe("Tree getHref links", () => {
  const getHref = (n: TreeNode) => (n.id === "c" ? undefined : `/kb/${n.id}`);
  const anchorOf = (label: string) => within(item(label)).queryByRole("link");

  it("renders the label as a real anchor only when getHref returns a string", () => {
    setup({ getHref });
    expect(anchorOf("A1")).toHaveAttribute("href", "/kb/a1");
    expect(anchorOf("A1")).toHaveTextContent("A1");
    expect(anchorOf("C")).toBeNull();
  });

  it("renders no anchor without getHref and for a disabled node", () => {
    setup({ nodes: [node("a"), node("d", { disabled: true })] });
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    cleanup();
    setup({ nodes: [node("d", { disabled: true })], getHref });
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("keeps the row as the only tab stop", () => {
    setup({ getHref });
    expect(anchorOf("A1")).toHaveAttribute("tabindex", "-1");
    expect(screen.getAllByRole("treeitem").filter((el) => el.getAttribute("tabindex") === "0")).toHaveLength(1);
  });

  it("selects once and prevents the navigation on a plain click", () => {
    const { onSelect } = setup({ getHref });
    const notPrevented = fireEvent.click(anchorOf("A1")!);
    expect(notPrevented).toBe(false);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("a1");
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }])(
    "leaves the default and does not select on a modified click %o",
    (init) => {
      const { onSelect } = setup({ getHref });
      // Observe the row's verdict at the document, then cancel so jsdom does not attempt a navigation.
      let preventedByRow = true;
      const probe = (event: Event) => {
        preventedByRow = event.defaultPrevented;
        event.preventDefault();
      };
      document.addEventListener("click", probe);
      fireEvent.click(anchorOf("A1")!, init);
      document.removeEventListener("click", probe);
      expect(preventedByRow).toBe(false);
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  it("never emits target=_blank without rel noopener noreferrer", () => {
    setup({ getHref });
    for (const link of screen.getAllByRole("link")) {
      if (link.getAttribute("target") === "_blank") expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("keeps renderActions clicks isolated from the link and the row", () => {
    const { onSelect } = setup({ getHref, renderActions: (n) => (
        <button type="button" onClick={(event) => event.stopPropagation()}>
          act-{n.id}
        </button>
      ),
    });
    fireEvent.click(screen.getByRole("button", { name: "act-a1" }));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("moves the roving tab stop to the row when the label is pressed", () => {
    setup({ getHref });
    const link = anchorOf("A2")!;
    const notPrevented = fireEvent.mouseDown(link);
    expect(notPrevented).toBe(false);
    expect(document.activeElement).toBe(item("A2"));
    expect(item("A2")).toHaveAttribute("tabindex", "0");
  });

  it("renders no anchor when getHref returns null or throws", () => {
    setup({ getHref: () => null });
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    cleanup();
    setup({
      getHref: () => {
        throw new Error("boom");
      },
    });
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(items()).toHaveLength(5);
  });

  it("does not select from Enter or Space typed on the focused anchor", () => {
    const { onSelect } = setup({ getHref });
    fireEvent.keyDown(anchorOf("A1")!, { key: "Enter" });
    fireEvent.keyDown(anchorOf("A1")!, { key: " " });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("ignores hrefs that are not in-app absolute paths", () => {
    setup({ getHref: (n) => (n.id === "a" ? "//evil.test/x" : n.id === "a1" ? "https://evil.test" : n.id === "a2" ? "javascript:alert(1)" : "/ok") });
    expect(anchorOf("A")).toBeNull();
    expect(anchorOf("A1")).toBeNull();
    expect(anchorOf("A2")).toBeNull();
    expect(anchorOf("B")).toHaveAttribute("href", "/ok");
  });

  it("accepts the hash-router form and rejects control characters, tabs and backslashes", () => {
    const hrefs: Record<string, string> = { a: "#/kb/x", a1: "/kb/\tx", a2: "/kb\\x", b: "/kb/\u0000x", c: "#//evil" };
    setup({ getHref: (n) => hrefs[n.id] });
    expect(anchorOf("A")).toHaveAttribute("href", "#/kb/x");
    expect(anchorOf("A1")).toBeNull();
    expect(anchorOf("A2")).toBeNull();
    expect(anchorOf("B")).toBeNull();
    expect(anchorOf("C")).toBeNull();
  });
});

describe("Tree wrapLabel (ALY-159.2, AC-07)", () => {
  const long = "Quarterly planning notes for the whole platform team and every contributor";
  const wrapped = [node("w1", { label: long }), node("w2", { label: `${long} two` }), node("w3", { label: "مرحبا بالعالم 🎉" })];

  it("clamps labels to two lines instead of truncating, with full title as name and tooltip", () => {
    setup({ nodes: wrapped, wrapLabel: true });
    const row = item(long);
    expect(row).toHaveAttribute("title", long);
    const label = within(row).getByText(long);
    expect(label).toHaveClass("line-clamp-2", "break-words");
    expect(label).not.toHaveClass("truncate");
    expect(label).toHaveAttribute("dir", "auto");
    expect(row).toHaveClass("h-ay-52");
    expect(item("مرحبا بالعالم 🎉")).toBeInTheDocument();
  });

  it("wraps the anchor label too", () => {
    setup({ nodes: wrapped, wrapLabel: true, getHref: (n) => `/kb/${n.id}` });
    const anchor = within(item(long)).getByRole("link");
    expect(anchor).toHaveClass("line-clamp-2");
    expect(anchor).not.toHaveClass("truncate");
    expect(anchor).toHaveAttribute("dir", "auto");
  });

  it("uses the two-line height in a 150-row virtualized list and renders the selected row", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => node(`r${i}`, { label: `${long} ${i}`, selected: i === 120 }));
    const plain = setup({ nodes: rows, wrapLabel: true });
    // Without the drill pin the selected row is outside the default window.
    expect(items().some((el) => el.getAttribute("data-node-id") === "r120")).toBe(false);
    plain.unmount();
    setup({ nodes: rows, wrapLabel: true, mode: "drill" });
    expect(items().length).toBeLessThan(60);
    for (const el of items()) {
      expect(el).toHaveClass("h-ay-52");
      expect(within(el).getByText(/Quarterly/)).not.toHaveClass("truncate");
    }
    const selected = items().find((el) => el.getAttribute("aria-selected") === "true");
    expect(selected).toBeDefined();
    expect(selected).toHaveAttribute("data-node-id", "r120");
    expect(selected!.style.transform).toBe(`translateY(${120 * 52}px)`);
    item(`${long} 0`).focus();
    fireEvent.keyDown(item(`${long} 0`), { key: "End" });
    await waitFor(() => expect(item(`${long} 149`)).toHaveFocus());
  });
});

describe("Tree drill mode (ALY-159.2, AC-12, BR-11)", () => {
  const FLAT: TreeNode[] = [
    node("f1", { hasChildren: true }),
    node("f2", { hasChildren: true, selected: true }),
    node("l1"),
  ];

  it("keeps tree semantics but no aria-expanded and no chevron on folders", () => {
    setup({ nodes: FLAT, mode: "drill", onMove: undefined });
    expect(screen.getByRole("tree")).toBeInTheDocument();
    for (const el of items()) expect(el).not.toHaveAttribute("aria-expanded");
    expect(item("F1")).toHaveAttribute("aria-level", "1");
    expect(item("F1")).toHaveAttribute("aria-setsize", "3");
    expect(item("L1")).toHaveAttribute("aria-posinset", "3");
    expect(screen.queryAllByTestId("tree-chevron")).toHaveLength(0);
    expect(items().filter((el) => el.getAttribute("tabindex") === "0")).toHaveLength(1);
  });

  it("ArrowRight, Enter and Space go in on a folder and select a leaf", () => {
    const { onToggle, onSelect } = setup({ nodes: FLAT, mode: "drill" });
    for (const key of ["ArrowRight", "Enter", " "]) fireEvent.keyDown(item("F1"), { key });
    expect(onToggle).toHaveBeenCalledTimes(3);
    expect(onToggle).toHaveBeenLastCalledWith("f1");
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(item("L1"), { key: "ArrowRight" });
    expect(onSelect).toHaveBeenCalledWith("l1");
    expect(onToggle).toHaveBeenCalledTimes(3);
  });

  it("ArrowLeft and Backspace call onBack once each, even at depth 0, and keep focus", () => {
    const onBack = vi.fn();
    setup({ nodes: FLAT, mode: "drill", onBack });
    item("F2").focus();
    fireEvent.keyDown(item("F2"), { key: "ArrowLeft" });
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(item("F2"), { key: "Backspace" });
    expect(onBack).toHaveBeenCalledTimes(2);
    expect(item("F2")).toHaveFocus();
  });

  it("does not move focus to a parent on ArrowLeft in a deeper row", () => {
    const onBack = vi.fn();
    const nodes = [node("p", { hasChildren: true, expanded: true }), node("k", { parentId: "p", depth: 1 })];
    setup({ nodes, mode: "drill", onBack });
    item("K").focus();
    fireEvent.keyDown(item("K"), { key: "ArrowLeft" });
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(item("K")).toHaveFocus();
  });

  it("ignores auto-repeat of ArrowLeft and Backspace", () => {
    const onBack = vi.fn();
    setup({ nodes: FLAT, mode: "drill", onBack });
    fireEvent.keyDown(item("F2"), { key: "ArrowLeft", repeat: true });
    fireEvent.keyDown(item("F2"), { key: "Backspace", repeat: true });
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(item("F2"), { key: "ArrowLeft" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("puts the single tab stop on the selected row and follows it when the level changes", () => {
    const level = (selected: string) => ["x0", "x1", "x2", "x3"].map((id) => node(id, { selected: id === selected }));
    const props = { "aria-label": "Pages", mode: "drill" as const, onToggle: vi.fn(), onSelect: vi.fn() };
    const { rerender } = render(<Tree {...props} nodes={level("x2")} />);
    const stops = () => items().filter((el) => el.getAttribute("tabindex") === "0").map((el) => el.dataset.nodeId);
    expect(stops()).toEqual(["x2"]);
    rerender(<Tree {...props} nodes={level("x1")} />);
    expect(stops()).toEqual(["x1"]);
  });

  it("Cmd/Ctrl+ArrowUp calls onRoot", () => {
    const onRoot = vi.fn();
    setup({ nodes: FLAT, mode: "drill", onRoot });
    fireEvent.keyDown(item("F1"), { key: "ArrowUp", ctrlKey: true });
    fireEvent.keyDown(item("F1"), { key: "ArrowUp", metaKey: true });
    expect(onRoot).toHaveBeenCalledTimes(2);
  });

  it("ignores pane keys typed in a control inside the row", () => {
    const onBack = vi.fn();
    setup({ nodes: FLAT, mode: "drill", onBack, renderActions: () => <button type="button">act</button> });
    fireEvent.keyDown(screen.getAllByRole("button", { name: "act" })[0], { key: "Backspace" });
    expect(onBack).not.toHaveBeenCalled();
  });

  it("keeps Up, Down, Home and End navigation", () => {
    setup({ nodes: FLAT, mode: "drill" });
    item("F2").focus();
    fireEvent.keyDown(item("F2"), { key: "ArrowDown" });
    expect(item("L1")).toHaveFocus();
    fireEvent.keyDown(item("L1"), { key: "ArrowUp" });
    expect(item("F2")).toHaveFocus();
    fireEvent.keyDown(item("F2"), { key: "End" });
    expect(item("L1")).toHaveFocus();
    fireEvent.keyDown(item("L1"), { key: "Home" });
    expect(item("F1")).toHaveFocus();
  });

  it("a click on a folder goes in, also through the anchor", () => {
    const { onToggle, onSelect } = setup({ nodes: FLAT, mode: "drill", getHref: (n) => `/kb/${n.id}` });
    fireEvent.click(within(item("F1")).getByRole("link"));
    expect(onToggle).toHaveBeenCalledWith("f1");
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(within(item("L1")).getByRole("link"));
    expect(onSelect).toHaveBeenCalledWith("l1");
  });

  it("still emits Alt+Arrow keyboard moves when onMove is given", async () => {
    const { onMove } = setup({ nodes: FLAT, mode: "drill" });
    fireEvent.keyDown(item("F2"), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(onMove).toHaveBeenCalledWith({ id: "f2", targetId: "f1", mode: "before" }));
  });

  it("End reaches the last of 150 rows and renders the selected one", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => node(`d${i}`, { hasChildren: i % 2 === 0, selected: i === 100 }));
    const { onToggle } = setup({ nodes: rows, mode: "drill", wrapLabel: true });
    expect(items().length).toBeLessThan(60);
    expect(items().some((el) => el.getAttribute("data-node-id") === "d100")).toBe(true);
    item("D0").focus();
    fireEvent.keyDown(item("D0"), { key: "End" });
    await waitFor(() => expect(item("D149")).toHaveFocus());
    expect(onToggle).not.toHaveBeenCalled();
  });
});

describe("Tree KB variant (ALY-253.1, D-25, D-27)", () => {
  const DESK_INDENT = [
    "pl-ay-4",
    "pl-ay-tree-indent-1",
    "pl-ay-32",
    "pl-ay-tree-indent-3",
    "pl-ay-tree-indent-4",
    "pl-ay-tree-indent-5",
    "pl-ay-tree-indent-6",
    "pl-ay-tree-indent-7",
    "pl-ay-tree-indent-8",
  ];
  const TOUCH_INDENT = [
    "pl-ay-10",
    "pl-ay-28",
    "pl-ay-tree-indent-touch-2",
    "pl-ay-tree-indent-touch-3",
    "pl-ay-tree-indent-touch-4",
    "pl-ay-tree-indent-touch-5",
    "pl-ay-tree-indent-touch-6",
    "pl-ay-tree-indent-touch-7",
    "pl-ay-tree-indent-touch-8",
  ];
  /** One row per depth 0..9 (9 clamps to 8), each the folder parent of the next. */
  const DEEP: TreeNode[] = Array.from({ length: 10 }, (_, d) =>
    node(`d${d}`, { depth: d, parentId: d === 0 ? null : `d${d - 1}`, hasChildren: d < 9, expanded: d < 9 }),
  );
  const glyph = (label: string) => item(label).querySelector("[data-tree-glyph] svg");

  it("renders a folder with chevron and folderopen glyph and a page with an 18 px spacer and docs glyph (AC-04)", () => {
    setup({
      variant: "kb",
      nodes: [node("f", { hasChildren: true }), node("o", { hasChildren: true, expanded: true }), node("p")],
    });
    expect(item("F")).toHaveAttribute("data-kind", "folder");
    expect(glyph("F")).toHaveAttribute("data-glyph", "folderopen");
    expect(item("F").querySelector("[data-tree-glyph]")).toHaveClass("text-ay-t2");
    const chevron = within(item("F")).getByTestId("tree-chevron");
    expect(chevron).toHaveClass("w-ay-tree-chevron", "h-ay-tree-chevron-h");
    expect(chevron.querySelector("svg")).toHaveAttribute("data-glyph", "chevronright");
    expect(within(item("O")).getByTestId("tree-chevron").querySelector("svg")).toHaveAttribute("data-glyph", "chevrondown");
    expect(item("P")).toHaveAttribute("data-kind", "page");
    expect(glyph("P")).toHaveAttribute("data-glyph", "docs");
    expect(item("P").querySelector("[data-tree-glyph]")).toHaveClass("text-ay-m");
    expect(within(item("P")).queryByTestId("tree-chevron")).toBeNull();
    expect(within(item("P")).getByTestId("tree-spacer")).toHaveClass("w-ay-tree-chevron");
  });

  it("lets a node icon replace the kind glyph (space tile)", () => {
    setup({ variant: "kb", nodes: [node("s", { hasChildren: true, icon: <i data-testid="tile" /> })] });
    expect(screen.getByTestId("tile")).toBeInTheDocument();
    expect(glyph("S")).toBeNull();
  });

  it.each(["default", "kb", "kb-touch"] as const)(
    "%s look: selected is the nav current style, never an accent ring; focus ring only on focus-visible",
    (variant) => {
      setup({ variant });
      const selected = item("A");
      const idle = item("B");
      const classes = (el: HTMLElement) => el.className.split(/\s+/);
      expect(selected).toHaveClass("border-ay-b", "bg-ay-as", "text-ay-a");
      // No outline or ring at rest: neither a ring utility nor an unprefixed outline color.
      for (const el of [selected, idle]) {
        expect(classes(el).filter((c) => /^ring-|^outline-ay-|^outline-2$/.test(c))).toEqual([]);
        expect(el).toHaveClass("focus-visible:outline", "focus-visible:outline-ay-a", "outline-none");
      }
      // Hover only lights idle rows; the selected fill stays.
      expect(idle).toHaveClass("border-transparent", "hover:bg-ay-r");
      expect(idle).not.toHaveClass("bg-ay-as");
      expect(selected).not.toHaveClass("hover:bg-ay-r");
    },
  );

  it("shows one-line ellipsis titles with the native tooltip, the subtitle, markers and the count", () => {
    setup({
      variant: "kb",
      nodes: [
        node("s", {
          hasChildren: true,
          label: "Company handbook with a very long title",
          description: "company · 12 pages",
          markers: <span data-testid="lock" />,
          badge: 4,
        }),
      ],
    });
    const row = item("Company handbook with a very long title");
    expect(row).toHaveAttribute("title", "Company handbook with a very long title");
    expect(within(row).getByText("Company handbook with a very long title")).toHaveClass("truncate");
    expect(within(row).getByText("company · 12 pages")).toHaveClass("truncate", "font-mono", "text-ay-2xs", "text-ay-m");
    expect(within(row).getByTestId("lock")).toBeInTheDocument();
    expect(within(row).getByText("4")).toHaveClass("font-mono", "text-ay-2xs", "text-ay-m");
  });

  it("virtualizes against a bounded scrollParent: the window follows the parent's scroll (ALY-253.3, NFR-03)", async () => {
    const many = Array.from({ length: 150 }, (_, i) => node(`v${i}`));
    function Host() {
      const [parent, setParent] = useState<HTMLDivElement | null>(null);
      return (
        <div ref={setParent} data-testid="scroller" className="relative overflow-y-auto">
          {parent ? (
            <Tree aria-label="Pages" variant="kb" className="overflow-visible" nodes={many} onToggle={vi.fn()} onSelect={vi.fn()} scrollParent={parent} />
          ) : null}
        </div>
      );
    }
    render(<Host />);
    expect(items().length).toBeLessThan(many.length);
    expect(screen.queryByRole("treeitem", { name: "V140" })).toBeNull();
    const scroller = screen.getByTestId("scroller");
    act(() => {
      scroller.scrollTop = 140 * 32;
      fireEvent.scroll(scroller);
    });
    await waitFor(() => expect(screen.getByRole("treeitem", { name: "V140" })).toBeInTheDocument());
    expect(items().length).toBeLessThan(many.length);
    expect(item("V140").style.transform).toBe(`translateY(${140 * 32}px)`);
  });

  it("describes a KB row by its subtitle and its markers' label (aria-description, AC-21), with no generated ids", () => {
    setup({
      variant: "kb",
      nodes: [
        node("s", { description: "project · read only · 3 pages", markers: <i />, markersLabel: "read only" }),
        node("p", { markers: <i />, markersLabel: "private" }),
        node("q", { markersLabel: "ignored without markers" }),
      ],
    });
    expect(item("S")).toHaveAccessibleName("S");
    expect(item("S")).toHaveAccessibleDescription("project · read only · 3 pages, read only");
    expect(item("P")).toHaveAccessibleDescription("private");
    expect(item("Q")).not.toHaveAttribute("aria-description");
    expect(screen.getByRole("tree").querySelector("[id]")).toBeNull();
  });

  it("toggles only on a chevron click and keeps the tree keys and ARIA (AC-05, AC-20)", () => {
    const { onToggle, onSelect } = setup({ variant: "kb" });
    fireEvent.click(within(item("B")).getByTestId("tree-chevron"));
    expect(onToggle).toHaveBeenCalledWith("b");
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole("tree")).toBeInTheDocument();
    expect(item("A")).toHaveAttribute("aria-expanded", "true");
    expect(item("A")).toHaveAttribute("aria-selected", "true");
    expect(item("A1")).toHaveAttribute("aria-level", "2");
    expect(item("A1")).not.toHaveAttribute("aria-expanded");
    onToggle.mockClear();
    item("B").focus();
    fireEvent.keyDown(item("B"), { key: "ArrowRight" });
    expect(onToggle).toHaveBeenCalledWith("b");
    fireEvent.keyDown(item("A"), { key: "ArrowRight" });
    expect(item("A1")).toHaveFocus();
    fireEvent.keyDown(item("A1"), { key: "ArrowLeft" });
    expect(item("A")).toHaveFocus();
    fireEvent.keyDown(item("C"), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("c");
  });

  it("renders the default variant exactly as before", () => {
    setup();
    expect(item("A1")).toHaveClass("h-ay-32", "rounded-ay-8", "text-ay-t2", "pl-ay-20");
    expect(item("A1")).not.toHaveAttribute("data-kind");
    expect(item("A1").querySelector("[data-tree-glyph]")).toBeNull();
    expect(within(item("C")).getByTestId("tree-chevron")).toHaveClass("invisible");
    expect(item("A1").parentElement).not.toHaveClass("gap-ay-tree-gap");
  });
});

describe("collapseAll (ALY-253.1, AC-11)", () => {
  it("returns a new, empty expansion set every call", () => {
    const first = collapseAll();
    expect(first.size).toBe(0);
    first.add("x");
    expect(collapseAll().size).toBe(0);
  });
});
