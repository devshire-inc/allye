import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";

import { Tree } from "../Tree";
import type { TreeNode, TreeProps } from "../types";

// Multi-selection of the Tree pattern (ALY-161.1, BR-04, BR-10, AC-05, AC-19, D-08).

const node = (id: string, over: Partial<TreeNode> = {}): TreeNode => ({
  id,
  parentId: null,
  depth: 0,
  label: id.toUpperCase(),
  hasChildren: false,
  expanded: false,
  ...over,
});
const FLAT: TreeNode[] = ["a", "b", "c", "d", "e"].map((id) => node(id));

const items = () => screen.getAllByRole("treeitem");
const item = (label: string) => screen.getByRole("treeitem", { name: label });
const checkedLabels = () => items().filter((el) => el.getAttribute("aria-selected") === "true").map((el) => el.textContent);

/** Controlled host: keeps the requested selection and records every emission. */
function setup(over: Partial<TreeProps> = {}, initial: string[] = []) {
  const emitted: string[][] = [];
  const onSelect = vi.fn();
  const onToggle = vi.fn();
  function Host() {
    const [ids, setIds] = useState(initial);
    return (
      <Tree
        aria-label="Pages"
        nodes={FLAT}
        onToggle={onToggle}
        onSelect={onSelect}
        selection={ids}
        onSelectionChange={(next) => {
          emitted.push(next);
          setIds(next);
        }}
        {...over}
      />
    );
  }
  const utils = render(<Host />);
  return { emitted, onSelect, onToggle, ...utils };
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

describe("Tree without the selection prop (AC-19)", () => {
  it("keeps aria-selected as the current page and has no multiselectable or checkbox column", () => {
    render(
      <Tree
        aria-label="Pages"
        nodes={[node("a", { selected: true }), node("b")]}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByRole("tree")).not.toHaveAttribute("aria-multiselectable");
    expect(item("A")).toHaveAttribute("aria-selected", "true");
    expect(item("A")).not.toHaveAttribute("aria-current");
    expect(screen.queryByTestId("tree-check")).not.toBeInTheDocument();
    expect(screen.queryByTestId("tree-selection-live")).not.toBeInTheDocument();
  });

  it("does not prevent the default of a Shift or Cmd click and Space still selects", () => {
    const onSelect = vi.fn();
    render(
      <Tree aria-label="Pages" nodes={FLAT} onToggle={vi.fn()} onSelect={onSelect} getHref={(n) => `/kb/${n.id}`} />,
    );
    const link = within(item("B")).getByRole("link");
    // jsdom cannot navigate: record the default, then stop it.
    const seen: boolean[] = [];
    const record = (event: Event) => {
      seen.push(event.defaultPrevented);
      event.preventDefault();
    };
    document.addEventListener("click", record);
    fireEvent.click(link, { shiftKey: true });
    fireEvent.click(link, { metaKey: true });
    document.removeEventListener("click", record);
    expect(seen).toEqual([false, false]);
    expect(onSelect).not.toHaveBeenCalled();
    item("B").focus();
    fireEvent.keyDown(item("B"), { key: " " });
    expect(onSelect).toHaveBeenCalledWith("b");
  });
});

describe("Tree selection semantics (AC-05)", () => {
  it("marks the tree multiselectable, maps aria-selected to checked and the current page to aria-current", () => {
    setup({ nodes: [node("a", { selected: true }), node("b"), node("c")] }, ["b"]);
    expect(screen.getByRole("tree")).toHaveAttribute("aria-multiselectable", "true");
    expect(item("A")).toHaveAttribute("aria-selected", "false");
    expect(item("A")).toHaveAttribute("aria-current", "page");
    expect(item("B")).toHaveAttribute("aria-selected", "true");
    expect(item("B")).not.toHaveAttribute("aria-current");
  });

  it("draws a visual, hidden, untabbable checkbox column", () => {
    setup({}, ["a"]);
    const checks = screen.getAllByTestId("tree-check");
    expect(checks).toHaveLength(5);
    for (const check of checks) {
      expect(check).toHaveAttribute("aria-hidden", "true");
      expect(check.querySelector("[tabindex='-1']")).not.toBeNull();
    }
    expect(within(item("A")).getByTestId("tree-check").querySelector("[data-state='checked']")).not.toBeNull();
    expect(within(item("B")).getByTestId("tree-check").querySelector("[data-state='unchecked']")).not.toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("toggles with Cmd/Ctrl click, prevents the default and does not open", () => {
    const { emitted, onSelect } = setup({ getHref: (n) => `/kb/${n.id}` });
    const link = within(item("B")).getByRole("link");
    expect(fireEvent.click(link, { metaKey: true })).toBe(false);
    expect(emitted.at(-1)).toEqual(["b"]);
    expect(fireEvent.click(within(item("D")).getByRole("link"), { ctrlKey: true })).toBe(false);
    expect(emitted.at(-1)).toEqual(["b", "d"]);
    fireEvent.click(link, { ctrlKey: true });
    expect(emitted.at(-1)).toEqual(["d"]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("selects a range with Shift click from the anchor, in visible order", () => {
    const { emitted, onSelect } = setup({ getHref: (n) => `/kb/${n.id}` });
    fireEvent.click(item("B"), { metaKey: true });
    expect(fireEvent.click(within(item("D")).getByRole("link"), { shiftKey: true })).toBe(false);
    expect(emitted.at(-1)).toEqual(["b", "c", "d"]);
    fireEvent.click(item("A"), { shiftKey: true });
    expect(emitted.at(-1)).toEqual(["a", "b", "c", "d"]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("selects the range by node id when the rows are virtualized", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => node(`r${i}`));
    const { emitted } = setup({ nodes: rows });
    expect(items().length).toBeLessThan(150);
    fireEvent.click(item("R0"), { ctrlKey: true });
    item("R0").focus();
    fireEvent.keyDown(item("R0"), { key: "End" });
    await waitFor(() => expect(item("R149")).toHaveFocus());
    fireEvent.click(item("R149"), { shiftKey: true });
    expect(emitted.at(-1)).toEqual(rows.map((row) => row.id));
  });

  it("opens on a plain click and on Enter, and leaves Alt click alone", () => {
    const { onSelect, emitted } = setup({ getHref: (n) => `/kb/${n.id}` });
    expect(fireEvent.click(within(item("B")).getByRole("link"))).toBe(false);
    expect(onSelect).toHaveBeenLastCalledWith("b");
    item("C").focus();
    fireEvent.keyDown(item("C"), { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("c");
    const seen: boolean[] = [];
    const record = (event: Event) => {
      seen.push(event.defaultPrevented);
      event.preventDefault();
    };
    document.addEventListener("click", record);
    fireEvent.click(within(item("D")).getByRole("link"), { altKey: true });
    document.removeEventListener("click", record);
    expect(seen).toEqual([false]);
    expect(emitted).toEqual([]);
  });

  it("toggles a row from its checkbox", () => {
    const { emitted, onSelect } = setup();
    fireEvent.click(within(item("C")).getByTestId("tree-check"));
    expect(emitted.at(-1)).toEqual(["c"]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("toggles the focused row with Space and does not open it", () => {
    const { emitted, onSelect } = setup();
    item("B").focus();
    expect(fireEvent.keyDown(item("B"), { key: " " })).toBe(false);
    expect(emitted.at(-1)).toEqual(["b"]);
    fireEvent.keyDown(item("B"), { key: " " });
    expect(emitted.at(-1)).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("extends with Shift+ArrowDown/Up, moves focus and can shrink back", async () => {
    const { emitted } = setup();
    item("B").focus();
    fireEvent.keyDown(item("B"), { key: "ArrowDown", shiftKey: true });
    expect(emitted.at(-1)).toEqual(["b", "c"]);
    await waitFor(() => expect(item("C")).toHaveFocus());
    fireEvent.keyDown(item("C"), { key: "ArrowDown", shiftKey: true });
    expect(emitted.at(-1)).toEqual(["b", "c", "d"]);
    await waitFor(() => expect(item("D")).toHaveFocus());
    fireEvent.keyDown(item("D"), { key: "ArrowUp", shiftKey: true });
    expect(emitted.at(-1)).toEqual(["b", "c"]);
    await waitFor(() => expect(item("C")).toHaveFocus());
  });

  it("clears with Escape only when something is selected", () => {
    const { emitted } = setup({}, ["a", "b"]);
    item("A").focus();
    fireEvent.keyDown(item("A"), { key: "Escape" });
    expect(emitted.at(-1)).toEqual([]);
    emitted.length = 0;
    fireEvent.keyDown(item("A"), { key: "Escape" });
    expect(emitted).toEqual([]);
  });

  it("never selects disabled rows in a range", () => {
    const { emitted } = setup({ nodes: [node("a"), node("b", { disabled: true }), node("c")] });
    fireEvent.click(item("A"), { ctrlKey: true });
    fireEvent.click(item("C"), { shiftKey: true });
    expect(emitted.at(-1)).toEqual(["a", "c"]);
    expect(checkedLabels()).toEqual(["A", "C"]);
  });

  it("a node with selectable false has no checkbox and is never checked by a click, Space or a range (ALY-253.3)", () => {
    const nodes = [node("s", { selectable: false, hasChildren: true }), node("a"), node("b")];
    const { emitted, onSelect } = setup({ nodes });
    expect(within(item("S")).queryByTestId("tree-check")).toBeNull();
    expect(within(item("A")).getByTestId("tree-check")).toBeInTheDocument();
    fireEvent.click(item("S"), { ctrlKey: true });
    expect(emitted).toEqual([]);
    expect(onSelect).toHaveBeenCalledWith("s");
    item("S").focus();
    fireEvent.keyDown(item("S"), { key: " " });
    expect(emitted).toEqual([]);
    fireEvent.click(item("B"), { ctrlKey: true });
    fireEvent.click(item("S"), { shiftKey: true });
    expect(emitted.at(-1)).toEqual(["b"]);
    fireEvent.click(item("A"), { shiftKey: true });
    expect(emitted.at(-1)).toEqual(["a", "b"]);
    expect(item("S")).toHaveAttribute("aria-selected", "false");
  });

  it("leaves a middle click untouched", () => {
    const { emitted, onSelect } = setup({ getHref: (n) => `/kb/${n.id}` });
    fireEvent(
      within(item("B")).getByRole("link"),
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(emitted).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("Tree selection in drill mode", () => {
  it("does not let Shift+Arrow reach the virtualizer key handler", async () => {
    const nodes = ["a", "b", "c"].map((id) => node(id, { hasChildren: true }));
    const { emitted } = setup({ nodes, mode: "drill", onBack: vi.fn() });
    item("A").focus();
    const spy = vi.fn();
    document.addEventListener("keydown", spy);
    fireEvent.keyDown(item("A"), { key: "ArrowDown", shiftKey: true });
    document.removeEventListener("keydown", spy);
    expect(emitted.at(-1)).toEqual(["a", "b"]);
    expect(spy).not.toHaveBeenCalled();
    await waitFor(() => expect(item("B")).toHaveFocus());
    // exactly one step: the virtualizer's own ArrowDown handler did not also move focus to C
    expect(item("C")).not.toHaveFocus();
  });

  it("keeps Enter and ArrowRight going in, and Space toggling", () => {
    const nodes = ["a", "b"].map((id) => node(id, { hasChildren: true }));
    const { onToggle, emitted } = setup({ nodes, mode: "drill" });
    item("A").focus();
    fireEvent.keyDown(item("A"), { key: "Enter" });
    expect(onToggle).toHaveBeenCalledWith("a");
    fireEvent.keyDown(item("A"), { key: " " });
    expect(emitted.at(-1)).toEqual(["a"]);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe("Tree selection announcement (NFR-01)", () => {
  it("announces the count politely once per change, with an overridable label", async () => {
    setup({ labels: { selected: (count: number) => `${count} marked` } });
    const region = screen.getByTestId("tree-selection-live");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveTextContent("");
    fireEvent.click(item("A"), { ctrlKey: true });
    await waitFor(() => expect(region).toHaveTextContent("1 marked"));
    fireEvent.click(item("B"), { ctrlKey: true });
    await waitFor(() => expect(region).toHaveTextContent("2 marked"));
  });

  it("defaults to English", async () => {
    setup();
    fireEvent.click(item("A"), { ctrlKey: true });
    await waitFor(() => expect(screen.getByTestId("tree-selection-live")).toHaveTextContent("1 selected"));
  });
});
