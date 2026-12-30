import { act, fireEvent, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Board, type BoardColumn } from "../..";
import { CARD_HEIGHT, COLUMN_WIDTH, cardTop, columnLeft, installBoardGeometry } from "./board-geometry";
import { installLayout } from "./media";

// Board mouse and touch drags (ALY-70.3, AC-04, BR-04) through the real dnd-kit sensors. jsdom has no
// layout (board-geometry.ts fakes it) and no PointerEvent: the pointer events are MouseEvents carrying
// the pointer fields dnd-kit reads (isPrimary, pointerType, button, clientX/Y). What jsdom cannot show:
// real scrolling during a touch press, auto-scroll and the overlay following the finger.

interface Task {
  id: string;
  title: string;
}

const COLUMNS: BoardColumn<Task>[] = [
  { id: "todo", title: "Todo", cards: [{ id: "t1", title: "Write the spec" }, { id: "t2", title: "Plan" }, { id: "t3", title: "Ship" }] },
  { id: "doing", title: "In progress", cards: [{ id: "t4", title: "Review" }, { id: "t5", title: "Test" }] },
];

let restore: () => void;
let restoreLayout: () => void;
beforeEach(() => {
  restore = installBoardGeometry();
  restoreLayout = installLayout("desktop");
});
afterEach(() => {
  restore();
  restoreLayout();
});

function renderBoard(canDrag?: (card: Task) => boolean) {
  const onMove = vi.fn();
  const onOpen = vi.fn();
  render(
    <Board<Task>
      columns={COLUMNS}
      renderCard={(card) => <span>{card.title}</span>}
      onMove={onMove}
      onOpen={onOpen}
      canDrag={canDrag}
      cardNoun="Task"
      describeCard={(card) => card.title}
    />,
  );
  return { onMove, onOpen };
}

const cardOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-part="card"]')!;
/** Centre of card `index` of column `column` in the fake layout. */
const cardCenter = (column: number, index: number) => ({ x: columnLeft(column) + COLUMN_WIDTH / 2, y: cardTop(index) + CARD_HEIGHT / 2 });

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function pointer(type: "pointerdown" | "pointermove" | "pointerup", target: EventTarget, at: { x: number; y: number }) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 0 });
  Object.defineProperties(event, { isPrimary: { value: true }, pointerType: { value: "mouse" }, pointerId: { value: 1 } });
  act(() => {
    target.dispatchEvent(event);
  });
  await flush();
}

/** Presses on `from`, moves past the 8px threshold, then to each point, and releases on the last one. */
async function mouseDrag(card: HTMLElement, from: { x: number; y: number }, ...path: { x: number; y: number }[]) {
  await pointer("pointerdown", card, from);
  await pointer("pointermove", document, { x: from.x + 10, y: from.y });
  for (const at of path) await pointer("pointermove", document, at);
  await pointer("pointerup", document, path[path.length - 1]);
}

describe("Board mouse drag", () => {
  it("drops on another column's empty area: onMove once, after its last card", async () => {
    const { onMove } = renderBoard();
    await mouseDrag(cardOf("Write the spec"), cardCenter(0, 0), { x: columnLeft(1) + COLUMN_WIDTH / 2, y: 700 });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "t1", toColumn: "doing", toIndex: 2 });
  });

  it("drops over a card of another column: before it when the dragged centre is above its centre", async () => {
    const { onMove } = renderBoard();
    const target = cardCenter(1, 1);
    await mouseDrag(cardOf("Ship"), cardCenter(0, 2), { x: target.x, y: target.y - 10 });
    expect(onMove).toHaveBeenLastCalledWith({ id: "t3", toColumn: "doing", toIndex: 1 });
    await mouseDrag(cardOf("Ship"), cardCenter(0, 2), { x: target.x, y: target.y + 10 });
    expect(onMove).toHaveBeenLastCalledWith({ id: "t3", toColumn: "doing", toIndex: 2 });
  });

  it("reorders within the own column (final index of the hovered card)", async () => {
    const { onMove } = renderBoard();
    await mouseDrag(cardOf("Write the spec"), cardCenter(0, 0), cardCenter(0, 2));
    expect(onMove).toHaveBeenCalledWith({ id: "t1", toColumn: "todo", toIndex: 2 });
  });

  it("a drop below the last card of the own column moves the card to the end (the column is under it)", async () => {
    const { onMove } = renderBoard();
    await mouseDrag(cardOf("Write the spec"), cardCenter(0, 0), { x: cardCenter(0, 0).x, y: 700 });
    expect(onMove).toHaveBeenCalledWith({ id: "t1", toColumn: "todo", toIndex: 2 });
  });

  it("a press without 8px of movement is a click: it opens the card and moves nothing", async () => {
    const { onMove, onOpen } = renderBoard();
    const card = cardOf("Plan");
    await pointer("pointerdown", card, cardCenter(0, 1));
    await pointer("pointermove", document, { x: cardCenter(0, 1).x + 3, y: cardCenter(0, 1).y });
    await pointer("pointerup", document, cardCenter(0, 1));
    fireEvent.click(card);
    expect(onOpen).toHaveBeenCalledWith(COLUMNS[0].cards[1]);
    expect(onMove).not.toHaveBeenCalled();
    expect(card).toHaveAttribute("data-state", "idle");
  });

  it("a card the caller cannot move does not start a mouse drag", async () => {
    const { onMove } = renderBoard((card) => card.id !== "t1");
    const card = cardOf("Write the spec");
    await pointer("pointerdown", card, cardCenter(0, 0));
    await pointer("pointermove", document, { x: cardCenter(0, 0).x + 20, y: cardCenter(0, 0).y });
    expect(card).toHaveAttribute("data-state", "idle");
    await pointer("pointermove", document, { x: columnLeft(1) + COLUMN_WIDTH / 2, y: 700 });
    await pointer("pointerup", document, { x: columnLeft(1) + COLUMN_WIDTH / 2, y: 700 });
    expect(onMove).not.toHaveBeenCalled();
  });

  it("a control portalled out of the card (a menu) neither drags nor opens it", async () => {
    const onMove = vi.fn();
    const onOpen = vi.fn();
    const onPortal = vi.fn();
    render(
      <Board<Task>
        columns={COLUMNS}
        renderCard={(card) => (
          <>
            <span>{card.title}</span>
            {card.id === "t1"
              ? createPortal(
                  <button type="button" onClick={onPortal}>
                    Portalled menu item
                  </button>,
                  document.body,
                )
              : null}
          </>
        )}
        onMove={onMove}
        onOpen={onOpen}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    const item = screen.getByRole("button", { name: "Portalled menu item" });
    await pointer("pointerdown", item, cardCenter(0, 0));
    await pointer("pointermove", document, { x: cardCenter(0, 0).x + 10, y: cardCenter(0, 0).y });
    await pointer("pointermove", document, { x: columnLeft(1) + COLUMN_WIDTH / 2, y: 700 });
    // No drag started: no dimmed source, no overlay copy.
    expect(document.querySelector('[data-state="dragging"], [data-state="overlay"]')).toBeNull();
    await pointer("pointerup", document, { x: columnLeft(1) + COLUMN_WIDTH / 2, y: 700 });
    fireEvent.click(item);
    expect(onPortal).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onMove).not.toHaveBeenCalled();
  });

  it("ignores touch pointers (the TouchSensor owns touch)", async () => {
    const { onMove } = renderBoard();
    const card = cardOf("Plan");
    const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 150, clientY: 128, button: 0 });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerType: { value: "touch" } });
    act(() => {
      card.dispatchEvent(event);
    });
    await pointer("pointermove", document, { x: 500, y: 700 });
    await pointer("pointerup", document, { x: 500, y: 700 });
    expect(card).toHaveAttribute("data-state", "idle");
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe("Board touch drag", () => {
  async function touch(type: "touchStart" | "touchMove" | "touchEnd", target: HTMLElement, at: { x: number; y: number }) {
    const touches = type === "touchEnd" ? [] : [{ clientX: at.x, clientY: at.y }];
    act(() => {
      fireEvent[type](target, { touches, changedTouches: [{ clientX: at.x, clientY: at.y }] });
    });
    await flush();
  }

  it("a quick swipe scrolls (no drag); a 250ms press then a move drops the card: onMove once", async () => {
    const { onMove } = renderBoard();
    const card = cardOf("Write the spec");
    const from = cardCenter(0, 0);
    const to = { x: columnLeft(1) + COLUMN_WIDTH / 2, y: 700 };
    // A quick swipe across to the next column: a scroll, so no drag starts and nothing moves.
    await touch("touchStart", card, from);
    await touch("touchMove", card, to);
    expect(card).toHaveAttribute("data-state", "idle");
    await touch("touchEnd", card, to);
    expect(onMove).not.toHaveBeenCalled();

    await touch("touchStart", card, from);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(card).toHaveAttribute("data-state", "dragging");
    await touch("touchMove", card, to);
    await touch("touchEnd", card, to);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "t1", toColumn: "doing", toIndex: 2 });
  });
});
