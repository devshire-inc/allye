import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UserError } from "@v2/ui";

import { Board, type BoardCanDrop, type BoardColumn, type BoardMove } from "../..";
import { installBoardGeometry } from "./board-geometry";
import { installLayout, installSwitchableLayout, installWindowFocus } from "./media";

// Board keyboard drag (ALY-70.3, AC-04, AC-13, BR-04, BR-08) with the real dnd-kit KeyboardSensor (no
// DndContext mock). jsdom has no layout: every column / card gets a fake rectangle from its place in the
// DOM (board-geometry.ts: columns side by side, cards stacked, the drag overlay over its source card).

interface Task {
  id: string;
  title: string;
  /** Fake card height (board-geometry.ts); default CARD_HEIGHT. */
  height?: number;
}

let restore: () => void;
let restoreLayout: () => void;
let restoreFocus: () => void;
beforeEach(() => {
  restore = installBoardGeometry();
  restoreLayout = installLayout("desktop");
  restoreFocus = installWindowFocus();
});
afterEach(() => {
  restore();
  restoreLayout();
  restoreFocus();
});

const task = (id: string, title: string, height?: number): Task => ({ id, title, height });
const COLUMNS: BoardColumn<Task>[] = [
  { id: "todo", title: "Todo", tone: "neutral", cards: [task("t1", "Write the spec"), task("t2", "Plan"), task("t3", "Ship")] },
  { id: "doing", title: "In progress", tone: "blue", cards: [task("t4", "Review"), task("t5", "Test")] },
  { id: "done", title: "Done", tone: "green", cards: [] },
];

interface RenderOptions {
  onMove?: (move: BoardMove) => void | Promise<unknown>;
  canDrop?: BoardCanDrop<Task>;
  canDrag?: (card: Task) => boolean;
  columns?: BoardColumn<Task>[];
}

function renderBoard({ onMove = vi.fn(), canDrop, canDrag, columns = COLUMNS }: RenderOptions = {}) {
  const onOpen = vi.fn();
  render(
    <Board<Task>
      columns={columns}
      renderCard={(card) => <span data-card-height={card.height}>{card.title}</span>}
      onMove={onMove}
      onOpen={onOpen}
      canDrop={canDrop}
      canDrag={canDrag}
      cardNoun="Task"
      describeCard={(card) => `${card.id.toUpperCase()} · ${card.title}`}
    />,
  );
  return { onMove, onOpen };
}

const cardOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-part="card"][data-state]')!;
const columnOf = (name: string) => screen.getByRole("group", { name });
const titlesIn = (name: string) => within(columnOf(name)).queryAllByRole("listitem").map((item) => item.textContent);
const notice = () => document.querySelector('[data-part="notice"]')!;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Keydown on the focused card (the sensor listens on the document, the activator on the card). */
async function press(card: HTMLElement, ...codes: string[]) {
  for (const code of codes) {
    const key = code === "Space" ? " " : code;
    act(() => {
      fireEvent.keyDown(card, { code, key });
    });
    await flush();
  }
}

/** Picks the card up with Space, then presses `codes`. */
async function drag(title: string, ...codes: string[]) {
  const card = cardOf(title);
  card.focus();
  await press(card, "Space", ...codes);
  return card;
}

describe("Board keyboard drag", () => {
  it("Space, → and Space move the card to the top of the next column: onMove once", async () => {
    const { onMove } = renderBoard();
    await drag("Write the spec", "ArrowRight", "Space");
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "t1", toColumn: "doing", toIndex: 0 });
  });

  it("↓ steps through the slots of another column, up to after its last card; ↑ steps back", async () => {
    const { onMove } = renderBoard();
    await drag("Write the spec", "ArrowRight", "ArrowDown", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t1", toColumn: "doing", toIndex: 1 });
    // Past the last card: one more slot, then nothing.
    await drag("Write the spec", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t1", toColumn: "doing", toIndex: 2 });
    await drag("Write the spec", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowUp", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t1", toColumn: "doing", toIndex: 1 });
    expect(onMove).toHaveBeenCalledTimes(3);
  });

  it("→ twice reaches the empty column (index 0); ← comes back to the top of the previous one", async () => {
    const { onMove } = renderBoard();
    await drag("Review", "ArrowRight", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t4", toColumn: "done", toIndex: 0 });
    await drag("Plan", "ArrowRight", "ArrowRight", "ArrowLeft", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t2", toColumn: "doing", toIndex: 0 });
  });

  it("↑/↓ reorder within the card's own column (final index), Enter also drops", async () => {
    const { onMove, onOpen } = renderBoard();
    await drag("Write the spec", "ArrowDown", "ArrowDown", "Enter");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t1", toColumn: "todo", toIndex: 2 });
    // Enter dropped the card: it did not open it.
    expect(onOpen).not.toHaveBeenCalled();
    await drag("Ship", "ArrowUp", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t3", toColumn: "todo", toIndex: 1 });
    // The own column has no slot past its last card.
    await drag("Plan", "ArrowDown", "ArrowDown", "ArrowDown", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "t2", toColumn: "todo", toIndex: 2 });
    expect(onMove).toHaveBeenCalledTimes(3);
  });

  it("no call on Esc, on a drop back at the card's own place, or for a second end key", async () => {
    const { onMove } = renderBoard();
    await drag("Plan", "ArrowRight", "ArrowDown", "Escape");
    await drag("Plan", "Space");
    await drag("Plan", "ArrowDown", "ArrowUp", "Space");
    expect(onMove).not.toHaveBeenCalled();
    // One real drop, then a stray Enter: still one call.
    const card = await drag("Plan", "ArrowRight", "Space");
    await press(card, "Enter");
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it("announces pick-up, hover and drop with the caller's names (never the internal ids)", async () => {
    renderBoard();
    // dnd-kit's live region (portalled to the body): record every text written to it (one batch can hold
    // two writes, e.g. the pick-up and the first hover).
    const region = document.querySelector('[id^="DndLiveRegion"]')!;
    const said: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "characterData") said.push(record.target.textContent ?? "");
        for (const node of record.addedNodes) said.push(node.textContent ?? "");
      }
    });
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    const card = await drag("Write the spec", "ArrowRight", "Space");
    await drag("Plan", "Escape");
    observer.disconnect();
    // The hover of the card's own place right after the pick-up is not announced: it would replace
    // "Picked up …" in the same frame. Coming back to the own column later is.
    expect(said).toEqual([
      "Picked up Task T1 · Write the spec.",
      "Task T1 · Write the spec is over In progress.",
      "Task T1 · Write the spec dropped on In progress.",
      "Picked up Task T2 · Plan.",
      "Moving Task T2 · Plan was cancelled.",
    ]);
    expect(card).toBeInTheDocument();
  });

});

describe("Board keyboard drag with cards of different heights", () => {
  // Todo: Tall (160) over two short cards and Big (240); In progress: two short cards (80).
  const MIXED: BoardColumn<Task>[] = [
    { id: "todo", title: "Todo", cards: [task("tall", "Tall", 160), task("a", "Short A"), task("b", "Short B"), task("big", "Big", 240)] },
    { id: "doing", title: "In progress", cards: [task("c", "Short C"), task("d", "Short D")] },
  ];

  it("a tall card lands at slot 0 of another column and ↓/↑ visit every slot in order", async () => {
    const { onMove } = renderBoard({ columns: MIXED });
    await drag("Tall", "ArrowRight", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "tall", toColumn: "doing", toIndex: 0 });
    await drag("Tall", "ArrowRight", "ArrowDown", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "tall", toColumn: "doing", toIndex: 1 });
    await drag("Tall", "ArrowRight", "ArrowDown", "ArrowDown", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "tall", toColumn: "doing", toIndex: 2 });
    await drag("Tall", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowUp", "Space");
    expect(onMove).toHaveBeenLastCalledWith({ id: "tall", toColumn: "doing", toIndex: 1 });
    expect(onMove).toHaveBeenCalledTimes(4);
  });

});

describe("Board drop rejection (canDrop)", () => {
  const onlyReviewed: BoardCanDrop<Task> = (_card, column) => (column.id === "done" ? "Only reviewed tasks can be done" : true);

  it("returns the card with the caller's reason: shown on the column, announced on drop, no onMove", async () => {
    const { onMove } = renderBoard({ canDrop: onlyReviewed });
    const card = await drag("Review", "ArrowRight");
    expect(document.body.textContent).toContain("Task T4 · Review is over Done (not allowed).");
    expect(columnOf("Done")).toHaveAttribute("data-drop", "blocked");
    expect(within(columnOf("Done")).getByText("Only reviewed tasks can be done")).toBeInTheDocument();
    await press(card, "Space");
    expect(onMove).not.toHaveBeenCalled();
    expect(notice()).toHaveTextContent("Only reviewed tasks can be done");
    expect(titlesIn("In progress")).toEqual(["Review", "Test"]);
    expect(within(columnOf("Done")).queryByText("Only reviewed tasks can be done")).toBeNull();
  });

  it("cleans the reason at this seam: control characters replaced by a space, capped at 300 characters", async () => {
    renderBoard({ canDrop: (_card, column) => (column.id === "done" ? `Only\u0007reviewed ${"x".repeat(400)}` : true) });
    const card = await drag("Review", "ArrowRight");
    const shown = columnOf("Done").querySelector('[data-part="reason"]')!.textContent!;
    expect(shown).toHaveLength(300);
    expect(shown.startsWith("Only reviewed xxx")).toBe(true);
    expect(shown.endsWith("…")).toBe(true);
    await press(card, "Space");
    expect(notice().textContent).toBe(shown);
  });

});

describe("Board caller callbacks at the safe seam (desktop)", () => {
  it("a throwing canDrop rejects without a reason; a throwing canDrag makes the card unmovable; nothing crashes", async () => {
    const { onMove } = renderBoard({
      canDrop: (_card, column) => {
        if (column.id === "done") throw new Error("canDrop");
        return true;
      },
      canDrag: (card) => {
        if (card.id === "t2") throw new Error("canDrag");
        return true;
      },
    });
    const card = await drag("Review", "ArrowRight");
    expect(columnOf("Done")).toHaveAttribute("data-drop", "blocked");
    expect(columnOf("Done").querySelector('[data-part="reason"]')).toBeNull();
    await press(card, "Space");
    expect(onMove).not.toHaveBeenCalled();
    expect(notice()).toHaveTextContent("");
    const plan = await drag("Plan", "ArrowRight", "Space");
    expect(plan).toHaveAttribute("aria-disabled", "true");
    expect(onMove).not.toHaveBeenCalled();
  });

  it("a throwing renderCard keeps the frame: the card still drags, its overlay renders, it still opens", async () => {
    const onMove = vi.fn();
    const onOpen = vi.fn();
    render(
      <Board<Task>
        columns={COLUMNS}
        renderCard={(card, context) => {
          if (card.id === "t2") throw new Error(`render ${context.state}`);
          return <span>{card.title}</span>;
        }}
        onMove={onMove}
        onOpen={onOpen}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    const frames = screen.getByRole("group", { name: "Todo" }).querySelectorAll<HTMLElement>('[data-part="card"]');
    const broken = frames[1];
    // Only the frame's own status bar: no body.
    expect(broken.textContent).toBe("");
    expect(broken.querySelector('[data-part="status-bar"]')).not.toBeNull();
    fireEvent.click(broken);
    expect(onOpen).toHaveBeenCalledWith(COLUMNS[0].cards[1]);
    act(() => broken.focus());
    await press(broken, "Space");
    expect(document.querySelector('[data-state="overlay"]')).not.toBeNull();
    await press(broken, "ArrowRight", "Space");
    expect(onMove).toHaveBeenCalledWith({ id: "t2", toColumn: "doing", toIndex: 0 });
  });

});

describe("Board canDrag (permission parity: v1 cards do not drag without update rights)", () => {
  it("a card the caller cannot move does not pick up with Space nor move with the arrows", async () => {
    const { onMove, onOpen } = renderBoard({ canDrag: (card) => card.id !== "t2" });
    const card = await drag("Plan", "ArrowRight", "Space");
    expect(card).toHaveAttribute("data-state", "idle");
    expect(card).toHaveAttribute("aria-disabled", "true");
    expect(card).not.toHaveClass("cursor-grab");
    expect(onMove).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Picked up Task T2");
    // It still opens and still takes drops around it.
    await press(card, "Enter");
    expect(onOpen).toHaveBeenCalledWith(COLUMNS[0].cards[1]);
    await drag("Write the spec", "ArrowDown", "Space");
    expect(onMove).toHaveBeenCalledWith({ id: "t1", toColumn: "todo", toIndex: 1 });
  });
});

describe("Board move rejection (onMove promise)", () => {
  function deferred() {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function settle(pending: ReturnType<typeof deferred>, outcome: { reject: unknown } | "resolve") {
    await act(async () => {
      if (outcome === "resolve") pending.resolve();
      else pending.reject(outcome.reject);
      await pending.promise.catch(() => undefined);
    });
  }

  /** dnd-kit gives the focus back to the dropped card on the next frame. */
  async function nextFrame() {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  }

  const MOVE_FAILED: UserError = { title: "Could not move ALY-7.1", message: "The task changed.", isUnexpected: false };

  it("shows the dropped order while pending, then returns the card to its origin and announces the error title", async () => {
    const pending = deferred();
    const onMove = vi.fn(() => pending.promise);
    renderBoard({ onMove });
    await drag("Plan", "ArrowRight", "ArrowDown", "Space");
    expect(onMove).toHaveBeenCalledWith({ id: "t2", toColumn: "doing", toIndex: 1 });
    expect(titlesIn("In progress")).toEqual(["Review", "Plan", "Test"]);
    expect(titlesIn("Todo")).toEqual(["Write the spec", "Ship"]);
    await settle(pending, { reject: MOVE_FAILED });
    expect(titlesIn("Todo")).toEqual(["Write the spec", "Plan", "Ship"]);
    expect(titlesIn("In progress")).toEqual(["Review", "Test"]);
    expect(notice()).toHaveTextContent("Could not move ALY-7.1");
    expect(notice()).not.toHaveTextContent("The task changed.");
  });

  it("a non-UserError rejection returns the card and announces nothing", async () => {
    for (const reason of [new Error("Request failed with status code 409"), "409", { title: "Could not move ALY-7.1" }]) {
      const pending = deferred();
      renderBoard({ onMove: () => pending.promise });
      await drag("Plan", "ArrowRight", "Space");
      expect(titlesIn("In progress")).toEqual(["Plan", "Review", "Test"]);
      await settle(pending, { reject: reason });
      expect(titlesIn("Todo")).toEqual(["Write the spec", "Plan", "Ship"]);
      // `{ title }` without a boolean isUnexpected is not a UserError either.
      expect(notice(), String(reason)).toHaveTextContent("");
      cleanup();
    }
  });

  it("two pending moves of one card: rejecting the first leaves it at the second's target (latest intent wins)", async () => {
    const first = deferred();
    const second = deferred();
    const onMove = vi.fn<(move: BoardMove) => Promise<void>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    renderBoard({ onMove });
    await drag("Plan", "ArrowRight", "Space");
    await nextFrame();
    await drag("Plan", "ArrowRight", "Space");
    expect(onMove).toHaveBeenNthCalledWith(1, { id: "t2", toColumn: "doing", toIndex: 0 });
    expect(onMove).toHaveBeenNthCalledWith(2, { id: "t2", toColumn: "done", toIndex: 0 });
    expect(titlesIn("Done")).toEqual(["Plan"]);
    await settle(first, { reject: MOVE_FAILED });
    expect(titlesIn("Done")).toEqual(["Plan"]);
    expect(titlesIn("In progress")).toEqual(["Review", "Test"]);
    const announced = notice().firstElementChild;
    expect(announced).toHaveTextContent("Could not move ALY-7.1");
    await settle(second, { reject: MOVE_FAILED });
    expect(titlesIn("Todo")).toEqual(["Write the spec", "Plan", "Ship"]);
    // The same title again is a new announcement (a new node in the live region).
    expect(notice().firstElementChild).not.toBe(announced);
    expect(notice()).toHaveTextContent("Could not move ALY-7.1");
  });

  it("keeps keyboard focus on the moved card: after the drop and after the card returns", async () => {
    const pending = deferred();
    renderBoard({ onMove: () => pending.promise });
    await drag("Plan", "ArrowRight", "Space");
    await nextFrame();
    expect(document.activeElement).toBe(cardOf("Plan"));
    expect(columnOf("In progress")).toContainElement(cardOf("Plan"));
    await settle(pending, { reject: MOVE_FAILED });
    expect(columnOf("Todo")).toContainElement(cardOf("Plan"));
    expect(document.activeElement).toBe(cardOf("Plan"));
  });

  it("a resolved move leaves the order to the caller's columns", async () => {
    const pending = deferred();
    renderBoard({ onMove: () => pending.promise });
    await drag("Plan", "ArrowRight", "Space");
    expect(titlesIn("In progress")).toEqual(["Plan", "Review", "Test"]);
    await settle(pending, "resolve");
    // The caller (this test) did not apply the move: its columns win once nothing is pending.
    expect(titlesIn("Todo")).toEqual(["Write the spec", "Plan", "Ship"]);
    expect(notice()).toHaveTextContent("");
  });

  describe("with the caller's own optimistic update (BR-03)", () => {
    /** A screen: applies the move to its own state at once, rolls it back when the request fails. */
    function CallerBoard({ request }: { request: () => Promise<void> }) {
      const [columns, setColumns] = useState(COLUMNS);
      const onMove = ({ id, toColumn, toIndex }: BoardMove) => {
        const before = columns;
        const card = columns.flatMap((column) => column.cards).find((item) => item.id === id)!;
        setColumns(
          columns.map((column) => {
            const cards = column.cards.filter((item) => item.id !== id);
            if (column.id === toColumn) cards.splice(toIndex, 0, card);
            return { ...column, cards };
          }),
        );
        return request().catch((error: unknown) => {
          setColumns(before);
          throw error;
        });
      };
      return (
        <Board<Task>
          columns={columns}
          renderCard={(card) => <span>{card.title}</span>}
          onMove={onMove}
          cardNoun="Task"
          describeCard={(card) => card.title}
        />
      );
    }

    it("shows the move once while pending, then follows the caller's rollback on rejection", async () => {
      const pending = deferred();
      render(<CallerBoard request={() => pending.promise} />);
      await drag("Plan", "ArrowRight", "ArrowDown", "Space");
      expect(titlesIn("In progress")).toEqual(["Review", "Plan", "Test"]);
      expect(titlesIn("Todo")).toEqual(["Write the spec", "Ship"]);
      await settle(pending, { reject: MOVE_FAILED });
      expect(titlesIn("Todo")).toEqual(["Write the spec", "Plan", "Ship"]);
      expect(titlesIn("In progress")).toEqual(["Review", "Test"]);
      expect(notice()).toHaveTextContent("Could not move ALY-7.1");
    });

    it("keeps the caller's order after a resolved move (no jump back)", async () => {
      const pending = deferred();
      render(<CallerBoard request={() => pending.promise} />);
      await drag("Plan", "ArrowRight", "Space");
      await settle(pending, "resolve");
      expect(titlesIn("In progress")).toEqual(["Plan", "Review", "Test"]);
      expect(titlesIn("Todo")).toEqual(["Write the spec", "Ship"]);
    });
  });
});

describe("Board across the md breakpoint", () => {
  it("a pending desktop move survives the switch to mobile: optimistic counts, then the rollback and its notice", async () => {
    restoreLayout();
    const media = installSwitchableLayout("desktop");
    restoreLayout = media.restore;
    let reject!: (error: unknown) => void;
    const request = new Promise<void>((_, rej) => {
      reject = rej;
    });
    renderBoard({ onMove: () => request });
    await drag("Plan", "ArrowRight", "Space");
    expect(titlesIn("In progress")).toEqual(["Plan", "Review", "Test"]);
    act(() => media.set("mobile"));
    expect(screen.getByRole("tab", { name: /^Todo/ })).toHaveTextContent("Todo, 2");
    expect(screen.getByRole("tab", { name: /^In progress/ })).toHaveTextContent("In progress, 3");
    await act(async () => {
      reject({ title: "Could not move ALY-7.2", isUnexpected: false });
      await request.catch(() => undefined);
    });
    expect(screen.getByRole("tab", { name: /^Todo/ })).toHaveTextContent("Todo, 3");
    expect(within(screen.getByRole("tabpanel")).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Write the spec",
      "Plan",
      "Ship",
    ]);
    expect(notice()).toHaveTextContent("Could not move ALY-7.2");
  });
});
