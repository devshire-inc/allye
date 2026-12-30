import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { BoardColumn } from "../..";
import { useBoardMoves } from "../use-board-moves";

// The Board's commit path (ALY-70.3), also used by the mobile "Move to…" action (ALY-70.4): a card the
// caller cannot drag is never committed; a rejected column never reaches onMove.

interface Card {
  id: string;
}

const COLUMNS: BoardColumn<Card>[] = [
  { id: "todo", title: "Todo", cards: [{ id: "a" }, { id: "b" }] },
  { id: "done", title: "Done", cards: [] },
];

describe("useBoardMoves commit", () => {
  it("never commits a card the caller cannot drag", () => {
    const onMove = vi.fn();
    const { result } = renderHook(() => useBoardMoves({ columns: COLUMNS, onMove, canDrag: (card) => card.id !== "b" }));
    act(() => {
      result.current.commit({ id: "b", toColumn: "done", toIndex: 0 });
    });
    expect(onMove).not.toHaveBeenCalled();
    act(() => {
      result.current.commit({ id: "a", toColumn: "done", toIndex: 0 });
    });
    expect(onMove).toHaveBeenCalledWith({ id: "a", toColumn: "done", toIndex: 0 });
  });

  it("announces a rejected column's cleaned reason without calling onMove", () => {
    const onMove = vi.fn();
    const { result } = renderHook(() =>
      useBoardMoves({ columns: COLUMNS, onMove, canDrop: (_card, column) => (column.id === "done" ? " Not\u0000yet " : true) }),
    );
    expect(result.current.rejection(COLUMNS[0].cards[0], COLUMNS[1])).toBe("Not yet");
    expect(result.current.rejection(COLUMNS[0].cards[0], COLUMNS[0])).toBeUndefined();
    act(() => {
      result.current.commit({ id: "a", toColumn: "done", toIndex: 0 });
    });
    expect(onMove).not.toHaveBeenCalled();
    expect(result.current.notice?.text).toBe("Not yet");
  });
});
