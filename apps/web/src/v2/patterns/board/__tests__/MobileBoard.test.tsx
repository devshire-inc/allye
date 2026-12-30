import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type Ref } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UserError } from "@v2/ui";

import { Board, type BoardCanDrop, type BoardColumn, type BoardMove, type BoardProps } from "../..";
import { installLayout } from "./media";

// Board below md (ALY-70.4, AC-06, AC-13, BR-04, BR-07, D-06): one column at a time behind a column
// switcher (prototype PM-Tasks status chips) and a RowMenu per card whose "Move to" items replace drag,
// through the same move state as the desktop board (canDrop reasons, canDrag, optimistic order,
// rollback, the shared live region).

interface Task {
  id: string;
  title: string;
}

const COLUMNS: BoardColumn<Task>[] = [
  { id: "todo", title: "Todo", tone: "neutral", cards: [{ id: "t1", title: "Write the spec" }, { id: "t2", title: "Plan" }, { id: "t3", title: "Ship" }] },
  { id: "doing", title: "In progress", tone: "blue", cards: [{ id: "t4", title: "Review" }, { id: "t5", title: "Test" }] },
  { id: "done", title: "Done", tone: "green", cards: [] },
];

let restore: () => void;
beforeEach(() => {
  restore = installLayout("mobile");
});
afterEach(() => restore());

function renderBoard(props: Partial<BoardProps<Task>> & { ref?: Ref<HTMLDivElement> } = {}) {
  const onMove = vi.fn<(move: BoardMove) => void | Promise<unknown>>();
  const utils = render(
    <Board<Task>
      columns={COLUMNS}
      renderCard={(card) => <span>{card.title}</span>}
      onMove={onMove}
      cardNoun="Task"
      describeCard={(card) => card.title}
      {...props}
    />,
  );
  return { ...utils, onMove: (props.onMove as typeof onMove | undefined) ?? onMove };
}

const tab = (name: RegExp) => screen.getByRole("tab", { name });
const shownTitles = () => within(screen.getByRole("tabpanel")).queryAllByRole("listitem").map((item) => item.textContent);
const notice = () => document.querySelector('[data-part="notice"]')!;

async function moveVia(user: ReturnType<typeof userEvent.setup>, cardTitle: string, item: string) {
  await user.click(screen.getByRole("button", { name: `Actions ${cardTitle}` }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

describe("Board below md", () => {
  it("shows one column at a time behind a switcher that keeps every column's count", async () => {
    const user = userEvent.setup();
    renderBoard();
    const switcher = screen.getByRole("tablist", { name: "Columns" });
    // Visually "Todo 3"; the hidden separator makes the name "Todo, 3".
    expect(within(switcher).getAllByRole("tab").map((item) => item.textContent)).toEqual(["Todo, 3", "In progress, 2", "Done, 0"]);
    expect(tab(/^Todo/).querySelector(".sr-only")).toHaveTextContent(",");
    // The name has the separator (jsdom spaces it as "Todo , 3"; a browser reads "Todo, 3").
    expect(screen.getByRole("tab", { name: /^Todo\s*,\s*3$/ })).toBe(tab(/^Todo/));
    expect(tab(/^Todo/)).toHaveAttribute("aria-selected", "true");
    expect(shownTitles()).toEqual(["Write the spec", "Plan", "Ship"]);
    expect(screen.queryByText("Review")).toBeNull();
    await user.click(tab(/^In progress/));
    expect(shownTitles()).toEqual(["Review", "Test"]);
    // No drag on mobile (BR-04): the cards are not dnd-kit sortables.
    expect(document.querySelector('[aria-roledescription="sortable"]')).toBeNull();
  });

  it("draws the prototype status chips: switcher height, pill, active a/ai/600, 8px dot (ai when active)", () => {
    renderBoard({ columnSwitcherLabel: "Status" });
    const active = tab(/^Todo/);
    expect(screen.getByRole("tablist", { name: "Status" })).toBeInTheDocument();
    expect(active).toHaveClass("h-ay-switcher-mobile", "rounded-ay-pill", "gap-ay-8");
    expect(active.querySelector('[data-part="dot"]')).toHaveClass("size-ay-8", "bg-ay-ai");
    expect(tab(/^In progress/).querySelector('[data-part="dot"]')).toHaveClass("bg-ay-blue");
    expect(tab(/^Todo/).querySelector('[data-part="count"]')).toHaveClass("font-mono", "text-ay-xs");
    const card = screen.getByText("Plan").closest('[data-part="card"]');
    expect(card).toHaveClass("rounded-ay-16", "bg-ay-p", "px-ay-16", "py-ay-14", "gap-ay-10");
    expect(card?.querySelector('[data-part="status-bar"]')).toHaveClass("bg-ay-m");
  });

  it("offers Move to per other column in each card's RowMenu: the card goes to the end of that column", async () => {
    const user = userEvent.setup();
    const { onMove } = renderBoard({ cardMenuLabel: (card) => `Actions ${card.title}` });
    await user.click(screen.getByRole("button", { name: "Actions Plan" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Move to In progress", "Move to Done"]);
    await user.click(screen.getByRole("menuitem", { name: "Move to In progress" }));
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ id: "t2", toColumn: "doing", toIndex: 2 });
  });

  it("after a move the focus goes to the target column's tab; the view stays on the current column", async () => {
    const user = userEvent.setup();
    const pending = new Promise<void>(() => {});
    renderBoard({ onMove: () => pending, cardMenuLabel: (card) => `Actions ${card.title}` });
    await moveVia(user, "Plan", "Move to Done");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // Optimistic: the card left the shown column, the counts follow.
    expect(shownTitles()).toEqual(["Write the spec", "Ship"]);
    expect(tab(/^Done/)).toHaveTextContent("Done, 1");
    expect(tab(/^Todo/)).toHaveTextContent("Todo, 2");
    expect(document.activeElement).toBe(tab(/^Done/));
    expect(tab(/^Todo/)).toHaveAttribute("aria-selected", "true");
  });

  it("uses the caller's labels for the items; a column the card cannot enter is disabled with the reason", async () => {
    const user = userEvent.setup();
    const canDrop: BoardCanDrop<Task> = (_card, column) => (column.id === "done" ? "Only reviewed tasks can be done" : true);
    const { onMove } = renderBoard({
      canDrop,
      moveToLabel: (column) => `Mover para ${column.title}`,
      cardMenuLabel: (card) => `Actions ${card.title}`,
    });
    await user.click(screen.getByRole("button", { name: "Actions Plan" }));
    const blocked = screen.getByRole("menuitem", { name: "Mover para Done" });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveAttribute("title", "Only reviewed tasks can be done");
    await user.click(blocked);
    expect(onMove).not.toHaveBeenCalled();
    await user.click(screen.getByRole("menuitem", { name: "Mover para In progress" }));
    expect(onMove).toHaveBeenCalledWith({ id: "t2", toColumn: "doing", toIndex: 2 });
  });

  it("a card the caller cannot move has no RowMenu", () => {
    renderBoard({ canDrag: (card) => card.id !== "t2", cardMenuLabel: (card) => `Actions ${card.title}` });
    expect(screen.queryByRole("button", { name: "Actions Plan" })).toBeNull();
    expect(screen.getByRole("button", { name: "Actions Ship" })).toBeInTheDocument();
  });

  it("a rejected move returns the card and announces the caller's title in the shared live region", async () => {
    const user = userEvent.setup();
    let reject!: (error: unknown) => void;
    const request = new Promise<void>((_, rej) => {
      reject = rej;
    });
    const failed: UserError = { title: "Could not move the task", isUnexpected: false };
    renderBoard({ onMove: () => request, cardMenuLabel: (card) => `Actions ${card.title}` });
    await moveVia(user, "Plan", "Move to In progress");
    expect(shownTitles()).toEqual(["Write the spec", "Ship"]);
    await act(async () => {
      reject(failed);
      await request.catch(() => undefined);
    });
    expect(shownTitles()).toEqual(["Write the spec", "Plan", "Ship"]);
    expect(notice()).toHaveTextContent("Could not move the task");
    expect(notice()).toHaveAttribute("role", "status");
  });

  it("an empty column shows the caller's mobile empty text, or a neutral default", async () => {
    const user = userEvent.setup();
    const { rerender } = renderBoard();
    await user.click(tab(/^Done/));
    expect(screen.getByText("No cards in this column")).toHaveClass("text-ay-m");
    rerender(
      <Board<Task>
        columns={COLUMNS}
        renderCard={(card) => card.title}
        onMove={vi.fn()}
        cardNoun="Task"
        describeCard={(card) => card.title}
        mobileEmptyLabel="No tasks in this column."
      />,
    );
    expect(screen.getByText("No tasks in this column.")).toBeInTheDocument();
  });

  it("opens a card on tap or Enter, never from its RowMenu; forwards the ref to the root", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const ref = createRef<HTMLDivElement>();
    renderBoard({ onOpen, ref, cardMenuLabel: (card) => `Actions ${card.title}` });
    const card = screen.getByText("Plan").closest<HTMLElement>('[data-part="card"]')!;
    await user.click(card);
    expect(onOpen).toHaveBeenCalledWith(COLUMNS[0].cards[1]);
    fireEvent.keyDown(card, { key: "Enter", code: "Enter" });
    expect(onOpen).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "Actions Plan" }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(onOpen).toHaveBeenCalledTimes(2);
    await user.keyboard("{Escape}");
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(ref.current).toContainElement(screen.getByRole("tablist"));
  });

  it("falls back to the first column when the shown one disappears from the caller's columns", () => {
    const { rerender } = renderBoard();
    fireEvent.mouseDown(tab(/^In progress/));
    rerender(
      <Board<Task>
        columns={[COLUMNS[0], COLUMNS[2]]}
        renderCard={(card) => card.title}
        onMove={vi.fn()}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    expect(tab(/^Todo/)).toHaveAttribute("aria-selected", "true");
    expect(shownTitles()).toEqual(["Write the spec", "Plan", "Ship"]);
  });

  it("tablist keyboard: ←/→ move the focus between tabs (manual activation), Enter or Space shows the column", async () => {
    const user = userEvent.setup();
    renderBoard();
    act(() => tab(/^Todo/).focus());
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(tab(/^In progress/));
    expect(tab(/^Todo/)).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");
    expect(tab(/^In progress/)).toHaveAttribute("aria-selected", "true");
    expect(shownTitles()).toEqual(["Review", "Test"]);
    await user.keyboard("{ArrowRight}");
    await user.keyboard(" ");
    expect(tab(/^Done/)).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(document.activeElement).toBe(tab(/^Todo/));
    expect(tab(/^Done/)).toHaveAttribute("aria-selected", "true");
  });

  it("a move onMove throws on synchronously keeps the card and does not send the focus to the target tab", async () => {
    const user = userEvent.setup();
    renderBoard({
      onMove: () => {
        throw new Error("boom");
      },
      cardMenuLabel: (card) => `Actions ${card.title}`,
    });
    // The menu's own focus return lands on the (still mounted) ⋯ anyway: watch the tab's focus() itself.
    const focus = vi.spyOn(tab(/^Done/), "focus");
    await moveVia(user, "Plan", "Move to Done");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(shownTitles()).toEqual(["Write the spec", "Plan", "Ship"]);
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(tab(/^Done/));
    expect(tab(/^Done/)).toHaveTextContent("Done, 0");
  });

  it("canDrop false or an empty reason disables the item without a reason", async () => {
    const user = userEvent.setup();
    const canDrop: BoardCanDrop<Task> = (_card, column) => {
      if (column.id === "done") return "";
      if (column.id === "doing") return false as unknown as string;
      return true;
    };
    renderBoard({ canDrop, cardMenuLabel: (card) => `Actions ${card.title}` });
    await user.click(screen.getByRole("button", { name: "Actions Plan" }));
    for (const name of ["Move to Done", "Move to In progress"]) {
      const item = screen.getByRole("menuitem", { name });
      expect(item, name).toHaveAttribute("aria-disabled", "true");
      expect(item, name).not.toHaveAttribute("title");
      expect(item, name).not.toHaveAttribute("aria-describedby");
    }
  });

  it("announces a successful Move to with the caller's movedAnnouncement only (nothing without it)", async () => {
    const user = userEvent.setup();
    const { unmount } = renderBoard({ cardMenuLabel: (card) => `Actions ${card.title}` });
    await moveVia(user, "Plan", "Move to Done");
    expect(notice()).toHaveTextContent("");
    unmount();
    renderBoard({
      cardMenuLabel: (card) => `Actions ${card.title}`,
      movedAnnouncement: (card, column) => `${card.title} moved to ${column.title}`,
    });
    await moveVia(user, "Plan", "Move to Done");
    expect(notice()).toHaveTextContent("Plan moved to Done");
  });

  it("an async Move to is announced when its promise resolves; a rejected one only says the error title", async () => {
    const user = userEvent.setup();
    const requests: { resolve: () => void; reject: (error: unknown) => void }[] = [];
    renderBoard({
      onMove: () =>
        new Promise<void>((resolve, reject) => {
          requests.push({ resolve, reject });
        }),
      cardMenuLabel: (card) => `Actions ${card.title}`,
      movedAnnouncement: (card, column) => `${card.title} moved to ${column.title}`,
    });
    await moveVia(user, "Plan", "Move to Done");
    expect(notice()).toHaveTextContent("");
    await act(async () => {
      requests[0].resolve();
    });
    expect(notice()).toHaveTextContent("Plan moved to Done");
    await moveVia(user, "Ship", "Move to Done");
    await act(async () => {
      requests[1].reject({ title: "Could not move Ship", isUnexpected: false });
    });
    expect(notice()).toHaveTextContent("Could not move Ship");
    expect(notice()).not.toHaveTextContent("moved to");
  });

  it("a movedAnnouncement that throws or is not a string announces nothing", async () => {
    const user = userEvent.setup();
    const onMove = vi.fn(() => Promise.resolve());
    const { unmount } = renderBoard({
      onMove,
      cardMenuLabel: (card) => `Actions ${card.title}`,
      movedAnnouncement: () => {
        throw new Error("say");
      },
    });
    await moveVia(user, "Plan", "Move to Done");
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(notice()).toHaveTextContent("");
    unmount();
    renderBoard({ onMove, cardMenuLabel: (card) => `Actions ${card.title}`, movedAnnouncement: () => 7 as unknown as string });
    await moveVia(user, "Plan", "Move to Done");
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMove).toHaveBeenCalledTimes(2);
    expect(notice()).toHaveTextContent("");
  });

  it("two pending Move to in a row: the second sees the first's optimistic column (Plan -> 0, then Ship -> 1)", async () => {
    const user = userEvent.setup();
    const onMove = vi.fn(() => new Promise<void>(() => {}));
    renderBoard({ onMove, cardMenuLabel: (card) => `Actions ${card.title}` });
    await moveVia(user, "Plan", "Move to Done");
    await moveVia(user, "Ship", "Move to Done");
    expect(onMove).toHaveBeenNthCalledWith(1, { id: "t2", toColumn: "done", toIndex: 0 });
    expect(onMove).toHaveBeenNthCalledWith(2, { id: "t3", toColumn: "done", toIndex: 1 });
    expect(tab(/^Done/)).toHaveTextContent("Done, 2");
  });

  it("a hostile column title (not a string, a throwing toString) never breaks the render: neutral tab and Move to label", async () => {
    const user = userEvent.setup();
    const hostile = {
      toString() {
        throw new Error("title");
      },
    } as unknown as string;
    const { onMove } = renderBoard({
      columns: [COLUMNS[0], { ...COLUMNS[1], title: hostile }, COLUMNS[2]],
      cardMenuLabel: (card) => `Actions ${card.title}`,
    });
    expect(screen.getByRole("tab", { name: /^Column\s*,\s*2$/ })).toBeInTheDocument();
    await moveVia(user, "Plan", "Move to column");
    expect(onMove).toHaveBeenCalledWith({ id: "t2", toColumn: "doing", toIndex: 2 });
  });

  it("a throwing renderCard keeps the mobile frame and its menu", async () => {
    const user = userEvent.setup();
    const onMove = vi.fn();
    renderBoard({
      renderCard: (card) => {
        if (card.id === "t2") throw new Error("render");
        return <span>{card.title}</span>;
      },
      onMove,
      cardMenuLabel: (card) => `Actions ${card.title}`,
    });
    expect(shownTitles()).toEqual(["Write the spec", "", "Ship"]);
    await moveVia(user, "Plan", "Move to Done");
    expect(onMove).toHaveBeenCalledWith({ id: "t2", toColumn: "done", toIndex: 0 });
  });

  it("caller callbacks that throw or return junk never break the mobile render (neutral defaults, rejected, not draggable)", async () => {
    const user = userEvent.setup();
    const { onMove } = renderBoard({
      canDrop: (_card, column) => {
        if (column.id === "done") throw new Error("canDrop");
        return true;
      },
      canDrag: (card) => {
        if (card.id === "t3") throw new Error("canDrag");
        return true;
      },
      moveToLabel: (column) => (column.id === "doing" ? (undefined as unknown as string) : ({} as unknown as string)),
      cardMenuLabel: (card) => {
        if (card.id === "t1") throw new Error("label");
        return `Actions ${card.title}`;
      },
      columnSwitcherLabel: 42 as unknown as string,
      mobileEmptyLabel: { text: "x" } as unknown as string,
    });
    expect(screen.getByRole("tablist", { name: "Columns" })).toBeInTheDocument();
    // canDrag threw: Ship cannot move (no menu); cardMenuLabel threw: the RowMenu's own name.
    expect(screen.queryByRole("button", { name: "Actions Ship" })).toBeNull();
    expect(screen.getByRole("button", { name: "More actions" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Actions Plan" }));
    // moveToLabel junk: the neutral default; canDrop threw: rejected without a reason.
    expect(screen.getByRole("menuitem", { name: "Move to In progress" })).not.toHaveAttribute("aria-disabled");
    const done = screen.getByRole("menuitem", { name: "Move to Done" });
    expect(done).toHaveAttribute("aria-disabled", "true");
    await user.click(done);
    expect(onMove).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    await user.click(tab(/^Done/));
    await user.keyboard("{Enter}");
    expect(screen.getByText("No cards in this column")).toBeInTheDocument();
  });
});
