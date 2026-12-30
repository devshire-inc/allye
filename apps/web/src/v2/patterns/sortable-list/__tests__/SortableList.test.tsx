import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SortableList, type SortableItem, type SortableMove } from "../..";

// SortableList (ALY-150.1, AC-01, AC-02, AC-14, BR-02, NFR-02) with the real dnd-kit KeyboardSensor (no
// DndContext mock). jsdom has no layout: every row gets a fake rectangle from its place in the DOM
// (ROW_HEIGHT each, stacked; the drag overlay takes its source row's). The pointer drag is manual evidence (gallery section).

interface Todo extends SortableItem {
  title: string;
}

const ROW_HEIGHT = 40;
const TODOS: Todo[] = [
  { id: "a", title: "Alpha" },
  { id: "b", title: "Bravo" },
  { id: "c", title: "Charlie" },
];

let original: typeof Element.prototype.getBoundingClientRect;
beforeEach(() => {
  original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
    // The drag overlay sits over its (dimmed) source row, as in a browser.
    const rowEl = this.closest('[data-state="overlay"]')
      ? document.querySelector('li[data-state="dragging"]')
      : this.closest('li[data-part="item"]');
    if (!rowEl) return new DOMRect(0, 0, 0, 0);
    const index = [...document.querySelectorAll('li[data-part="item"]')].indexOf(rowEl);
    return new DOMRect(0, index * ROW_HEIGHT, 300, ROW_HEIGHT);
  };
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = original;
  cleanup();
});

function List({
  items = TODOS,
  onMove,
  disabledReason,
}: {
  items?: Todo[];
  onMove: (move: SortableMove) => void | Promise<unknown>;
  disabledReason?: string;
}) {
  return (
    <SortableList
      items={items}
      label="Todos"
      onMove={onMove}
      disabledReason={disabledReason}
      handleLabel={(todo) => `Reorder ${todo.title}`}
      renderItem={(todo, context) => (
        <div>
          <span>{todo.title}</span>
          <button type="button" disabled={!context.moveUp} onClick={() => context.moveUp?.()}>
            {`Up ${todo.title}`}
          </button>
          <button type="button" disabled={!context.moveDown} onClick={() => context.moveDown?.()}>
            {`Down ${todo.title}`}
          </button>
        </div>
      )}
    />
  );
}

const titles = () => within(screen.getByRole("list", { name: "Todos" })).getAllByRole("listitem").map((item) => item.querySelector("span")?.textContent);
const handle = (title: string) => screen.getByRole("button", { name: `Reorder ${title}` });
const live = () => document.querySelector('[role="status"][aria-live="assertive"]')!;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function press(element: HTMLElement, ...codes: string[]) {
  for (const code of codes) {
    act(() => {
      fireEvent.keyDown(element, { code, key: code === "Space" ? " " : code });
    });
    await flush();
  }
}

describe("SortableList keyboard drag", () => {
  it("Space, arrow and Space move the row: one intent with its new neighbours, announced", async () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} />);
    const grip = handle("Alpha");
    grip.focus();
    await press(grip, "Space");
    await waitFor(() => expect(live()).toHaveTextContent("Picked up"));
    await press(grip, "ArrowDown");
    await waitFor(() => expect(live()).toHaveTextContent("Moved to position 2 of 3"));
    await press(grip, "ArrowDown");
    await waitFor(() => expect(live()).toHaveTextContent("Moved to position 3 of 3"));
    await press(grip, "Space");
    await waitFor(() => expect(live()).toHaveTextContent("Dropped"));
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "a", beforeId: null, afterId: "c" });
  });

  it("Enter picks up and drops too; the intent has the neighbours among the shown rows", async () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} />);
    const grip = handle("Charlie");
    grip.focus();
    await press(grip, "Enter", "ArrowUp", "Enter");
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "c", beforeId: "b", afterId: "a" });
  });

  it("Escape cancels: no intent, announced", async () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} />);
    const grip = handle("Alpha");
    grip.focus();
    await press(grip, "Space", "ArrowDown", "Escape");
    await waitFor(() => expect(live()).toHaveTextContent("Cancelled"));
    expect(onMove).not.toHaveBeenCalled();
    expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("a drop back at the row's own place sends nothing", async () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} />);
    const grip = handle("Bravo");
    grip.focus();
    await press(grip, "Space", "Space");
    await waitFor(() => expect(live()).toHaveTextContent("Dropped"));
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe("SortableList pending moves", () => {
  it("shows the dropped order while the intent is pending and keeps the caller's order after it resolves", async () => {
    let resolve!: () => void;
    const onMove = vi.fn(() => new Promise<void>((done) => (resolve = done)));
    render(<List onMove={onMove} />);
    const grip = handle("Alpha");
    grip.focus();
    await press(grip, "Space", "ArrowDown", "Space");
    expect(titles()).toEqual(["Bravo", "Alpha", "Charlie"]);
    await act(async () => resolve());
    // The caller has not applied the move: the list shows the caller's items again.
    await waitFor(() => expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]));
  });

  it("returns to the previous order when the intent rejects", async () => {
    const onMove = vi.fn(() => Promise.reject(new Error("nope")));
    render(<List onMove={onMove} />);
    const grip = handle("Alpha");
    grip.focus();
    await press(grip, "Space", "ArrowDown", "Space");
    await waitFor(() => expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]));
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it("applies several pending moves in order and settles them independently (each leaves on its own settle)", async () => {
    const settles: Array<(ok: boolean) => void> = [];
    const onMove = vi.fn(() => new Promise<void>((done, fail) => settles.push((ok) => (ok ? done() : fail(new Error("x"))))));
    render(<List onMove={onMove} />);
    fireEvent.click(screen.getByRole("button", { name: "Down Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "Down Alpha" }));
    expect(titles()).toEqual(["Bravo", "Charlie", "Alpha"]);
    await act(async () => settles[0](true));
    // The first resolved but this caller has not applied it: the second (made on its result) is dropped too.
    await waitFor(() => expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]));
    await act(async () => settles[1](false));
    await waitFor(() => expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]));
  });

  it("an earlier rejection drops the later pending move made on its result (no mis-replay)", async () => {
    const four: Todo[] = [...TODOS, { id: "d", title: "Delta" }];
    const settles: Array<(ok: boolean) => void> = [];
    const onMove = vi.fn(() => new Promise<void>((done, fail) => settles.push((ok) => (ok ? done() : fail(new Error("x"))))));
    render(<List items={four} onMove={onMove} />);
    const delta = handle("Delta");
    delta.focus();
    await press(delta, "Space", "ArrowUp", "ArrowUp", "ArrowUp", "Space");
    expect(titles()).toEqual(["Delta", "Alpha", "Bravo", "Charlie"]);
    const charlie = handle("Charlie");
    charlie.focus();
    await press(charlie, "Space", "ArrowUp", "ArrowUp", "ArrowUp", "Space");
    expect(titles()).toEqual(["Charlie", "Delta", "Alpha", "Bravo"]);
    await act(async () => settles[0](false));
    await waitFor(() => expect(titles()).toEqual(["Alpha", "Bravo", "Charlie", "Delta"]));
    await act(async () => settles[1](false));
    await waitFor(() => expect(titles()).toEqual(["Alpha", "Bravo", "Charlie", "Delta"]));
  });

  it("a caller that updates its items in the same tick as it returns the promise: no doubled move", async () => {
    let resolve!: () => void;
    function Optimistic() {
      const [items, setItems] = useState(TODOS);
      return (
        <SortableList
          items={items}
          label="Todos"
          onMove={(move) => {
            const rest = items.filter((todo) => todo.id !== move.id);
            const at = move.afterId === null ? 0 : rest.findIndex((todo) => todo.id === move.afterId) + 1;
            setItems([...rest.slice(0, at), items.find((todo) => todo.id === move.id)!, ...rest.slice(at)]);
            return new Promise<void>((done) => (resolve = done));
          }}
          renderItem={(todo, context) => {
            return (
              <div>
                <span>{todo.title}</span>
                <button type="button" onClick={() => context.moveDown?.()}>{`Down ${todo.title}`}</button>
              </div>
            );
          }}
        />
      );
    }
    render(<Optimistic />);
    fireEvent.click(screen.getByRole("button", { name: "Down Alpha" }));
    expect(titles()).toEqual(["Bravo", "Alpha", "Charlie"]);
    await act(async () => resolve());
    expect(titles()).toEqual(["Bravo", "Alpha", "Charlie"]);
  });

  it("an optimistic caller that reverts when the intent rejects shows its previous order", async () => {
    let reject!: (error: Error) => void;
    function Optimistic() {
      const [items, setItems] = useState(TODOS);
      return (
        <List
          items={items}
          onMove={(move) => {
            const rest = items.filter((todo) => todo.id !== move.id);
            const at = move.afterId === null ? 0 : rest.findIndex((todo) => todo.id === move.afterId) + 1;
            setItems([...rest.slice(0, at), items.find((todo) => todo.id === move.id)!, ...rest.slice(at)]);
            return new Promise<void>((_, fail) => {
              reject = (error) => {
                setItems(items);
                fail(error);
              };
            });
          }}
        />
      );
    }
    render(<Optimistic />);
    fireEvent.click(screen.getByRole("button", { name: "Down Alpha" }));
    expect(titles()).toEqual(["Bravo", "Alpha", "Charlie"]);
    await act(async () => reject(new Error("nope")));
    expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("an intent that throws sends nothing and keeps the order", async () => {
    const onMove = vi.fn(() => {
      throw new Error("boom");
    });
    render(<List onMove={onMove} />);
    fireEvent.click(screen.getByRole("button", { name: "Down Alpha" }));
    expect(titles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("lets a controlled parent own the order when onMove returns nothing", async () => {
    function Controlled() {
      const [items, setItems] = useState(TODOS);
      return (
        <List
          items={items}
          onMove={(move) => {
            const rest = items.filter((todo) => todo.id !== move.id);
            const at = move.afterId === null ? 0 : rest.findIndex((todo) => todo.id === move.afterId) + 1;
            setItems([...rest.slice(0, at), items.find((todo) => todo.id === move.id)!, ...rest.slice(at)]);
          }}
        />
      );
    }
    render(<Controlled />);
    fireEvent.click(screen.getByRole("button", { name: "Down Alpha" }));
    expect(titles()).toEqual(["Bravo", "Alpha", "Charlie"]);
  });
});

describe("SortableList row menu moves and states", () => {
  it("Move up / Move down send the intent and announce the position", async () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} />);
    fireEvent.click(screen.getByRole("button", { name: "Down Alpha" }));
    expect(onMove).toHaveBeenLastCalledWith({ id: "a", beforeId: "c", afterId: "b" });
    await waitFor(() => expect(document.querySelector('[data-part="notice"]')).toHaveTextContent("Moved to position 2 of 3"));
    fireEvent.click(screen.getByRole("button", { name: "Up Charlie" }));
    expect(onMove).toHaveBeenLastCalledWith({ id: "c", beforeId: "b", afterId: "a" });
    expect(onMove).toHaveBeenCalledTimes(2);
  });

  it("the ends have no move up / move down", () => {
    render(<List onMove={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Up Alpha" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Down Charlie" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Down Alpha" })).toBeEnabled();
  });

  it("a row that is not reorderable has no handle and no menu moves", () => {
    const items: Todo[] = [TODOS[0], { ...TODOS[1], reorderable: false }, TODOS[2]];
    render(<List items={items} onMove={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Reorder Bravo" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reorder Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Up Bravo" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Down Bravo" })).toBeDisabled();
  });

  it("disabledReason hides every handle, disables moves and describes the list", () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} disabledReason="Clear filters and sort by Manual to reorder" />);
    expect(screen.queryByRole("button", { name: /^Reorder/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Down Alpha" })).toBeDisabled();
    expect(screen.getByRole("list", { name: "Todos" })).toHaveAccessibleDescription("Clear filters and sort by Manual to reorder");
  });

  it("forwards its ref to the root element", () => {
    let element: HTMLDivElement | null = null;
    render(<SortableList ref={(node) => {
          element = node;
        }} items={TODOS} label="Todos" onMove={vi.fn()} renderItem={(todo) => todo.title} />);
    expect(element).toBeInstanceOf(HTMLDivElement);
  });
});

describe("SortableList reduced motion (AC-14)", () => {
  const original = window.matchMedia;
  afterEach(() => {
    window.matchMedia = original;
  });

  it("positive control: without reduced motion the same drag animates the rows", async () => {
    render(<List onMove={vi.fn()} />);
    const grip = handle("Alpha");
    grip.focus();
    await press(grip, "Space", "ArrowDown");
    const rows = [...document.querySelectorAll<HTMLElement>('li[data-part="item"]')];
    expect(rows.some((row) => row.style.transition.includes("transform") && row.style.transform !== "")).toBe(true);
    await press(grip, "Escape");
  });

  it("does not animate the rows under reduced motion; moving a row only dims it", async () => {
    window.matchMedia = ((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    render(<List onMove={vi.fn()} />);
    const grip = handle("Alpha");
    grip.focus();
    await press(grip, "Space", "ArrowDown");
    for (const row of document.querySelectorAll<HTMLElement>('li[data-part="item"]')) {
      expect(row.style.transition).toBe("");
      expect(row.style.transform).toBe("");
    }
    expect(document.querySelector('li[data-state="dragging"]')).toHaveClass("opacity-45");
    await press(grip, "Escape");
  });
});

// Grid layout: two columns, rows A B / C D / E, in reading order. The keyboard sensor moves in two dimensions and
// the intent carries the visual predecessor and successor.
describe("SortableList grid", () => {
  const COLUMNS = 2;
  const CELL = { width: 200, height: 40 };
  const GRID: Todo[] = ["a", "b", "c", "d", "e"].map((id) => ({ id, title: id.toUpperCase() }));

  beforeEach(() => {
    Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
      const rowEl = this.closest('[data-state="overlay"]')
        ? document.querySelector('li[data-state="dragging"]')
        : this.closest('li[data-part="item"]');
      if (!rowEl) return new DOMRect(0, 0, 0, 0);
      const index = [...document.querySelectorAll('li[data-part="item"]')].indexOf(rowEl);
      return new DOMRect((index % COLUMNS) * CELL.width, Math.floor(index / COLUMNS) * CELL.height, CELL.width, CELL.height);
    };
  });

  function Grid({ onMove }: { onMove: (move: SortableMove) => void }) {
    return (
      <SortableList
        items={GRID}
        label="Todos"
        layout="grid"
        onMove={onMove}
        handleLabel={(todo) => `Reorder ${todo.title}`}
        renderItem={(todo) => <span>{todo.title}</span>}
      />
    );
  }

  it("lays the rows out as a responsive grid", () => {
    render(<Grid onMove={vi.fn()} />);
    expect(screen.getByRole("list", { name: "Todos" })).toHaveClass("grid", "md:grid-cols-2", "xl:grid-cols-3");
  });

  it("moves right along the row and sends the visual neighbours, announced", async () => {
    const onMove = vi.fn();
    render(<Grid onMove={onMove} />);
    const grip = handle("A");
    grip.focus();
    await press(grip, "Space");
    await waitFor(() => expect(live()).toHaveTextContent("Picked up"));
    await press(grip, "ArrowRight");
    await waitFor(() => expect(live()).toHaveTextContent("Moved to position 2 of 5"));
    await press(grip, "Space");
    await waitFor(() => expect(live()).toHaveTextContent("Dropped"));
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "a", beforeId: "c", afterId: "b" });
  });

  it("moves down a row (two places in reading order)", async () => {
    const onMove = vi.fn();
    render(<Grid onMove={onMove} />);
    const grip = handle("A");
    grip.focus();
    await press(grip, "Space", "ArrowDown");
    await waitFor(() => expect(live()).toHaveTextContent("Moved to position 3 of 5"));
    await press(grip, "Space");
    expect(onMove).toHaveBeenCalledWith({ id: "a", beforeId: "d", afterId: "c" });
  });

  it("moves up from the first cell of the last row", async () => {
    const onMove = vi.fn();
    render(<Grid onMove={onMove} />);
    const grip = handle("E");
    grip.focus();
    await press(grip, "Space", "ArrowUp");
    await waitFor(() => expect(live()).toHaveTextContent("Moved to position 3 of 5"));
    await press(grip, "Space");
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "e", beforeId: "c", afterId: "b" });
  });

  it("cancels with Escape and sends nothing", async () => {
    const onMove = vi.fn();
    render(<Grid onMove={onMove} />);
    const grip = handle("A");
    grip.focus();
    await press(grip, "Space", "ArrowRight", "Escape");
    await waitFor(() => expect(live()).toHaveTextContent("Cancelled"));
    expect(onMove).not.toHaveBeenCalled();
  });
});
