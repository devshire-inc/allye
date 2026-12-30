import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Board, type BoardCardContext, type BoardColumn } from "../..";
import { installLayout } from "./media";

// Board rendering (ALY-70.3, AC-04, BR-03, D-06, D-07): the prototype P-Tasks board. One group per column
// (dot tone, mono title, count pill), cards in a list inside the Board's frame (status bar in the column
// tone, blocked = red border), an empty column's dashed drop zone, forwardRef on the root, open on click or
// Enter. Drag behaviour lives in Board.keyboard.test.tsx and sensors.test.ts.

interface Task {
  id: string;
  title: string;
  blocked?: boolean;
}

let restoreLayout: () => void;
beforeEach(() => {
  restoreLayout = installLayout("desktop");
});
afterEach(() => restoreLayout());

const COLUMNS: BoardColumn<Task>[] = [
  { id: "todo", title: "Todo", tone: "neutral", cards: [{ id: "t1", title: "Write the spec" }, { id: "t2", title: "Ship", blocked: true }] },
  { id: "doing", title: "In progress", tone: "blue", cards: [{ id: "t3", title: "Review" }] },
  { id: "done", title: "Done", cards: [] },
];

function renderBoard(props: Partial<Parameters<typeof Board<Task>>[0]> = {}) {
  const renderCard = vi.fn((card: Task, context: BoardCardContext) => (
    <span data-testid={`body-${card.id}`} data-context={JSON.stringify(context)}>
      {card.title}
    </span>
  ));
  const onMove = vi.fn();
  const utils = render(
    <Board<Task>
      columns={COLUMNS}
      renderCard={renderCard}
      onMove={onMove}
      cardNoun="Task"
      describeCard={(card) => card.title}
      {...props}
    />,
  );
  return { ...utils, renderCard, onMove };
}

const column = (name: string) => screen.getByRole("group", { name });
const cardOf = (id: string) => screen.getByTestId(`body-${id}`).closest<HTMLElement>('[data-part="card"]')!;

describe("Board rendering", () => {
  it("renders one named group per column with its tone dot, mono title and card count", () => {
    renderBoard();
    expect(screen.getAllByRole("group")).toHaveLength(3);
    const todo = column("Todo");
    expect(within(todo).getByText("Todo")).toHaveClass("font-mono", "font-bold");
    expect(todo.querySelector('[data-part="count"]')).toHaveTextContent("2");
    expect(todo.querySelector('[data-part="dot"]')).toHaveClass("bg-ay-m");
    expect(column("In progress").querySelector('[data-part="dot"]')).toHaveClass("bg-ay-blue");
    // No tone: no dot, and no status bar on its cards.
    expect(column("Done").querySelector('[data-part="dot"]')).toBeNull();
    expect(column("Done").querySelector('[data-part="count"]')).toHaveTextContent("0");
  });

  it("lists the cards in order inside the Board's frame and passes the card context to renderCard", () => {
    const { renderCard } = renderBoard();
    const items = within(column("Todo")).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual(["Write the spec", "Ship"]);
    expect(JSON.parse(screen.getByTestId("body-t2").dataset.context!)).toEqual({ columnId: "todo", index: 1, state: "idle" });
    expect(renderCard).toHaveBeenCalledWith(COLUMNS[1].cards[0], { columnId: "doing", index: 0, state: "idle" });
    const frame = cardOf("t3");
    expect(frame).toHaveClass("rounded-ay-12", "bg-ay-r", "p-ay-12", "gap-ay-8", "border-ay-b", "overflow-hidden");
    expect(frame.querySelector('[data-part="status-bar"]')).toHaveClass("w-ay-status-bar", "bg-ay-blue");
    expect(frame).toHaveAttribute("data-state", "idle");
  });

  it("shows the empty column drop zone with the caller's label, or the neutral default", () => {
    const { rerender, renderCard, onMove } = renderBoard();
    expect(within(column("Done")).getByText("Drop cards here")).toHaveClass("border-dashed", "border-ay-b2", "rounded-ay-12");
    expect(within(column("Todo")).queryByText("Drop cards here")).toBeNull();
    rerender(
      <Board<Task>
        columns={COLUMNS}
        renderCard={renderCard}
        onMove={onMove}
        cardNoun="Task"
        describeCard={(card) => card.title}
        emptyLabel="Drop tasks here"
      />,
    );
    expect(within(column("Done")).getByText("Drop tasks here")).toBeInTheDocument();
  });

  it("a hostile column title (not a string, a throwing toString) never breaks the render", () => {
    const hostile = {
      toString() {
        throw new Error("title");
      },
    } as unknown as string;
    renderBoard({ columns: [COLUMNS[0], { ...COLUMNS[1], title: hostile }, { ...COLUMNS[2], title: "  Done\u0000now  " }] });
    expect(screen.getAllByRole("group")).toHaveLength(3);
    // Not a string: the neutral title; a string is cleaned like every caller text.
    expect(column("Column")).toContainElement(cardOf("t3"));
    expect(column("Done now")).toBeInTheDocument();
  });

  it("a non-string emptyLabel falls back to the neutral default", () => {
    renderBoard({ emptyLabel: { label: "x" } as unknown as string });
    expect(within(column("Done")).getByText("Drop cards here")).toBeInTheDocument();
  });

  it("forwards the ref to the root grid and merges className", () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <Board<Task>
        ref={ref}
        className="w-full"
        columns={COLUMNS}
        renderCard={(card) => card.title}
        onMove={vi.fn()}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(ref.current).toHaveClass("grid", "grid-flow-col", "auto-cols-fr", "gap-ay-12", "w-full");
    expect(ref.current).toContainElement(column("Todo"));
  });

  it("opens a card on click and on Enter, never on Space (Space picks it up)", async () => {
    const onOpen = vi.fn();
    renderBoard({ onOpen });
    const card = cardOf("t1");
    expect(card).toHaveAttribute("tabindex", "0");
    fireEvent.click(card);
    expect(onOpen).toHaveBeenLastCalledWith(COLUMNS[0].cards[0]);
    fireEvent.click(screen.getByTestId("body-t1"));
    expect(onOpen).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(card, { code: "Enter", key: "Enter" });
    expect(onOpen).toHaveBeenCalledTimes(3);
    card.focus();
    const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    act(() => {
      fireEvent.keyDown(card, { code: "Space", key: " " });
    });
    expect(card).toHaveAttribute("data-state", "dragging");
    expect(onOpen).toHaveBeenCalledTimes(3);
    await flush();
    act(() => {
      fireEvent.keyDown(card, { code: "Escape", key: "Escape" });
    });
    await flush();
    expect(card).toHaveAttribute("data-state", "idle");
  });

  it("leaves the controls inside a card alone: Space, Enter and clicks there neither drag nor open it", async () => {
    const onOpen = vi.fn();
    const onMenu = vi.fn();
    render(
      <Board<Task>
        columns={COLUMNS}
        renderCard={(card) => (
          <>
            <span>{card.title}</span>
            <button type="button" onClick={() => onMenu(card.id)}>
              Menu {card.id}
            </button>
            <input aria-label={`Note ${card.id}`} />
          </>
        )}
        onMove={vi.fn()}
        onOpen={onOpen}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    const frame = screen.getByText("Write the spec").closest<HTMLElement>('[data-part="card"]')!;
    const input = screen.getByRole("textbox", { name: "Note t1" });
    input.focus();
    // Space types into the input: not prevented, no pick-up.
    expect(fireEvent.keyDown(input, { code: "Space", key: " " })).toBe(true);
    expect(frame).toHaveAttribute("data-state", "idle");
    fireEvent.keyDown(input, { code: "Enter", key: "Enter" });
    fireEvent.click(input);
    const menu = screen.getByRole("button", { name: "Menu t1" });
    fireEvent.keyDown(menu, { code: "Enter", key: "Enter" });
    fireEvent.click(menu);
    expect(onMenu).toHaveBeenCalledWith("t1");
    expect(onOpen).not.toHaveBeenCalled();
    expect(frame).toHaveAttribute("data-state", "idle");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("renders each column's cards as a list; an empty column has no list items", () => {
    renderBoard();
    expect(within(column("In progress")).getByRole("list")).toBeInTheDocument();
    expect(within(column("Done")).queryByRole("listitem")).toBeNull();
  });

  it("compact forces the column switcher where the md query matches; omitted keeps the desktop columns", () => {
    const { unmount } = renderBoard({ compact: true });
    expect(screen.getByRole("tablist")).toBeInTheDocument();
    unmount();
    renderBoard();
    expect(screen.queryByRole("tablist")).toBeNull();
  });
});
