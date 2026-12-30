import { describe, expect, it } from "vitest";

import type { BoardColumn } from "../..";
import { cardKey, columnKey, dropData, insertionIndex, parseKey, resolveDrop } from "../dnd";
import { withPinned } from "../card-window";
import { applyMove } from "../use-board-moves";

// Pure drop model of the Board (ALY-70.3, AC-04): key namespaces, drop resolution (final index, no-ops),
// slot under the dragged card and the optimistic move.

interface Card {
  id: string;
}

const COLUMNS: BoardColumn<Card>[] = [
  { id: "todo", title: "Todo", cards: [{ id: "a" }, { id: "b" }, { id: "c" }] },
  { id: "doing", title: "Doing", cards: [{ id: "d" }] },
  { id: "done", title: "Done", cards: [] },
];
const end = (column: BoardColumn<Card>) => column.cards.length;
const rect = (top: number, height = 10) => ({ top, left: 0, width: 10, height, right: 10, bottom: top + height });

describe("Board keys", () => {
  it("never mixes a card and a column with the same id", () => {
    expect(cardKey("todo")).not.toBe(columnKey("todo"));
    expect(parseKey(cardKey("todo"))).toEqual({ kind: "card", id: "todo" });
    expect(parseKey(columnKey("card:x"))).toEqual({ kind: "column", id: "card:x" });
    expect(parseKey("todo")).toBeUndefined();
  });

  it("reads only the Board's own droppable data", () => {
    expect(dropData({ kind: "card", columnId: "todo", cardId: "a" })).toEqual({ kind: "card", columnId: "todo", cardId: "a" });
    expect(dropData({ kind: "column", columnId: "todo", items: ["card:a"] })).toEqual({ kind: "column", columnId: "todo", items: ["card:a"] });
    for (const data of [undefined, null, "x", {}, { kind: "card", columnId: 1, cardId: "a" }, { kind: "card", columnId: "todo" }, { kind: "column", columnId: "todo" }]) {
      expect(dropData(data)).toBeUndefined();
    }
  });
});

describe("resolveDrop", () => {
  it("reports the final index in the own column (the hovered card's index), nothing at the same place", () => {
    expect(resolveDrop(COLUMNS, "a", { kind: "card", columnId: "todo", cardId: "c" }, end)).toEqual({ id: "a", toColumn: "todo", toIndex: 2 });
    expect(resolveDrop(COLUMNS, "c", { kind: "card", columnId: "todo", cardId: "a" }, end)).toEqual({ id: "c", toColumn: "todo", toIndex: 0 });
    expect(resolveDrop(COLUMNS, "b", { kind: "card", columnId: "todo", cardId: "b" }, end)).toBeNull();
  });

  it("over the own column itself (a very tall card, the empty area) uses the slot under the card's centre", () => {
    const own = { kind: "column", columnId: "todo", items: [] } as const;
    expect(resolveDrop(COLUMNS, "b", own, () => 1)).toBeNull();
    expect(resolveDrop(COLUMNS, "b", own, () => 0)).toEqual({ id: "b", toColumn: "todo", toIndex: 0 });
    expect(resolveDrop(COLUMNS, "b", own, () => 2)).toEqual({ id: "b", toColumn: "todo", toIndex: 2 });
  });

  it("uses the slot under the dragged card in another column, over a card or the column itself", () => {
    expect(resolveDrop(COLUMNS, "a", { kind: "card", columnId: "doing", cardId: "d" }, () => 0)).toEqual({ id: "a", toColumn: "doing", toIndex: 0 });
    expect(resolveDrop(COLUMNS, "a", { kind: "column", columnId: "done", items: [] }, end)).toEqual({ id: "a", toColumn: "done", toIndex: 0 });
    expect(resolveDrop(COLUMNS, "a", { kind: "column", columnId: "doing", items: [] }, end)).toEqual({ id: "a", toColumn: "doing", toIndex: 1 });
  });

  it("no move without a target, for an unknown card or an unknown column", () => {
    expect(resolveDrop(COLUMNS, "a", undefined, end)).toBeNull();
    expect(resolveDrop(COLUMNS, "zz", { kind: "column", columnId: "done", items: [] }, end)).toBeNull();
    expect(resolveDrop(COLUMNS, "a", { kind: "column", columnId: "gone", items: [] }, end)).toBeNull();
  });
});

describe("insertionIndex", () => {
  it("counts the cards whose centre lies strictly above the dragged card's centre", () => {
    const rects = new Map([
      ["card:a", rect(0)],
      ["card:b", rect(20)],
    ]);
    expect(insertionIndex(["card:a", "card:b"], rects, rect(-5))).toBe(0);
    expect(insertionIndex(["card:a", "card:b"], rects, rect(0))).toBe(0);
    expect(insertionIndex(["card:a", "card:b"], rects, rect(1))).toBe(1);
    expect(insertionIndex(["card:a", "card:b"], rects, rect(21))).toBe(2);
    // A trailing unmeasured card (nothing measured after it) counts as below.
    expect(insertionIndex(["card:a", "card:x"], rects, rect(50))).toBe(1);
  });

  it("counts the unrendered cards of a virtualized list from the next measured card", () => {
    // Cards 0..9; only 5, 6 and 7 are rendered (scrolled window), 5 at top 0.
    const keys = Array.from({ length: 10 }, (_, index) => `card:${index}`);
    const rects = new Map([
      ["card:5", rect(0)],
      ["card:6", rect(20)],
      ["card:7", rect(40)],
    ]);
    // Between 6 and 7: 0..4 (above 5), 5 and 6.
    expect(insertionIndex(keys, rects, rect(25))).toBe(7);
    // Above the window: 0..4 are above 5 but 5 is below the card, so they count as below.
    expect(insertionIndex(keys, rects, rect(-20))).toBe(0);
    // Below the window: 0..7; 8 and 9 have no measured card after them.
    expect(insertionIndex(keys, rects, rect(60))).toBe(8);
    // A pinned card far above the window (2) splits the unrendered run.
    rects.set("card:2", rect(-200));
    expect(insertionIndex(keys, rects, rect(-150))).toBe(3);
  });
});

describe("withPinned (virtualized window)", () => {
  it("adds the pinned indexes in range to the window, sorted and unique", () => {
    expect(withPinned([4, 5, 6], [9, 5, 0, 99, -1], 20)).toEqual([0, 4, 5, 6, 9]);
    expect(withPinned([0, 1], [], 2)).toEqual([0, 1]);
  });
});

describe("applyMove (optimistic order)", () => {
  it("moves the card to its final index across or within columns and keeps untouched columns", () => {
    const across = applyMove(COLUMNS, { id: "a", toColumn: "doing", toIndex: 1 });
    expect(across.map((column) => column.cards.map((card) => card.id))).toEqual([["b", "c"], ["d", "a"], []]);
    expect(across[2]).toBe(COLUMNS[2]);
    const within = applyMove(COLUMNS, { id: "a", toColumn: "todo", toIndex: 2 });
    expect(within[0].cards.map((card) => card.id)).toEqual(["b", "c", "a"]);
    expect(within[1]).toBe(COLUMNS[1]);
  });

  it("clamps the index and ignores unknown cards or columns", () => {
    expect(applyMove(COLUMNS, { id: "a", toColumn: "done", toIndex: 9 })[2].cards.map((card) => card.id)).toEqual(["a"]);
    expect(applyMove(COLUMNS, { id: "a", toColumn: "doing", toIndex: -3 })[1].cards.map((card) => card.id)).toEqual(["a", "d"]);
    expect(applyMove(COLUMNS, { id: "zz", toColumn: "done", toIndex: 0 })).toBe(COLUMNS);
    expect(applyMove(COLUMNS, { id: "a", toColumn: "gone", toIndex: 0 })).toBe(COLUMNS);
  });
});
