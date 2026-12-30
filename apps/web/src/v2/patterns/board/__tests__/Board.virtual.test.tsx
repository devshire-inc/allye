import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";

import { Board, type BoardColumn, type BoardMove } from "../..";
import { installBoardGeometry } from "./board-geometry";
import { installLayout, installWindowFocus } from "./media";

// Board virtualization (ALY-70.4, AC-05, D-05): a column with more than 50 cards renders a bounded number
// of card nodes (desktop and mobile); 50 or fewer render all. installViewport gives every element a fixed
// 400px size (so each card measures 400 tall): the window is the visible card plus the overscan.

interface Task {
  id: string;
  title: string;
}

const tasks = (prefix: string, count: number): Task[] =>
  Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}`, title: `${prefix} task ${index}` }));

const columns = (count: number): BoardColumn<Task>[] => [
  { id: "big", title: "Backlog", cards: tasks("b", count) },
  { id: "small", title: "Done", cards: tasks("s", 3) },
];

let restores: (() => void)[] = [];
beforeEach(() => {
  restores.push(installWindowFocus());
});
afterEach(() => {
  for (const restore of restores.reverse()) restore();
  restores = [];
});
// A scroll leaves the virtualizer's 150 ms debounce pending; let it fire before the environment is torn down.
afterAll(async () => {
  await drainVirtualizer();
});

function renderBoard(layout: "desktop" | "mobile", count: number) {
  restores.push(installViewport({ height: 400 }), installLayout(layout));
  render(
    <Board<Task>
      columns={columns(count)}
      renderCard={(card) => <span>{card.title}</span>}
      onMove={vi.fn()}
      cardNoun="Task"
      describeCard={(card) => card.title}
    />,
  );
}

const cardsIn = (element: HTMLElement) => element.querySelectorAll('[data-part="card"]');

describe("Board virtualization", () => {
  it("desktop: a 200-card column renders a small, bounded window; the others render every card", () => {
    renderBoard("desktop", 200);
    const big = screen.getByRole("group", { name: "Backlog" });
    const rendered = cardsIn(big).length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(12);
    expect(within(big).getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "200");
    expect(within(big).getByText("b task 0")).toBeInTheDocument();
    expect(within(big).queryByText("b task 199")).toBeNull();
    // The count is the whole column.
    expect(big.querySelector('[data-part="count"]')).toHaveTextContent("200");
    expect(cardsIn(screen.getByRole("group", { name: "Done" }))).toHaveLength(3);
  });

  it("desktop: 51 cards (more than 50) are virtualized: bounded nodes, the whole set announced", () => {
    renderBoard("desktop", 51);
    const big = screen.getByRole("group", { name: "Backlog" });
    expect(cardsIn(big).length).toBeGreaterThan(0);
    expect(cardsIn(big).length).toBeLessThan(12);
    expect(within(big).getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "51");
  });

  it("mobile: 51 cards are virtualized", () => {
    renderBoard("mobile", 51);
    const panel = screen.getByRole("tabpanel");
    expect(cardsIn(panel).length).toBeLessThan(12);
    expect(within(panel).getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "51");
  });

  it("mobile: the card whose RowMenu is open stays mounted while the list scrolls away", async () => {
    restores.push(installViewport({ height: 400 }), installLayout("mobile"));
    const user = userEvent.setup();
    render(
      <Board<Task>
        columns={columns(200)}
        renderCard={(card) => <span>{card.title}</span>}
        onMove={vi.fn()}
        cardNoun="Task"
        describeCard={(card) => card.title}
        cardMenuLabel={(card) => `Actions ${card.title}`}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Actions b task 2" }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    const list = document.querySelector<HTMLElement>('[role="tabpanel"] [data-part="cards"]')!;
    act(() => {
      list.scrollTop = 40000;
      fireEvent.scroll(list);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(list.querySelector('[aria-posinset="2"]')).toBeNull();
    expect(list.querySelector('[aria-posinset="3"]')).not.toBeNull();
    await user.keyboard("{Escape}");
  });

  it("a focused control inside a card pins that card, not an index read from the card's own nested list", () => {
    restores.push(installViewport({ height: 400 }), installLayout("mobile"));
    render(
      <Board<Task>
        columns={columns(200)}
        renderCard={(card) => (
          <>
            <span>{card.title}</span>
            <ul>
              <li data-index="150">
                <button type="button">{`Inner ${card.id}`}</button>
              </li>
            </ul>
          </>
        )}
        onMove={vi.fn()}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    act(() => screen.getByRole("button", { name: "Inner b1" }).focus());
    const list = document.querySelector<HTMLElement>('[role="tabpanel"] [data-part="cards"]')!;
    act(() => {
      list.scrollTop = 40000;
      fireEvent.scroll(list);
    });
    expect(list.querySelector('[aria-posinset="2"]')).not.toBeNull();
    expect(list.querySelector('[aria-posinset="151"]')).toBeNull();
  });

  it("the focus pin ends when the focus lands outside the list", () => {
    restores.push(installViewport({ height: 400 }), installLayout("mobile"));
    render(
      <>
        <button type="button">Outside</button>
        <Board<Task>
          columns={columns(200)}
          renderCard={(card) => <button type="button">{`Open ${card.id}`}</button>}
          onMove={vi.fn()}
          cardNoun="Task"
          describeCard={(card) => card.title}
        />
      </>,
    );
    act(() => screen.getByRole("button", { name: "Open b1" }).focus());
    act(() => screen.getByRole("button", { name: "Outside" }).focus());
    const list = document.querySelector<HTMLElement>('[role="tabpanel"] [data-part="cards"]')!;
    act(() => {
      list.scrollTop = 40000;
      fireEvent.scroll(list);
    });
    expect(list.querySelector('[aria-posinset="2"]')).toBeNull();
  });

  it("desktop: 50 cards are not virtualized", () => {
    renderBoard("desktop", 50);
    expect(cardsIn(screen.getByRole("group", { name: "Backlog" }))).toHaveLength(50);
  });

  it("mobile: the shown 200-card column is virtualized too (its cards without the rise entry)", () => {
    renderBoard("mobile", 200);
    const panel = screen.getByRole("tabpanel");
    expect(cardsIn(panel)[0]).toHaveClass("animate-none");
    expect(cardsIn(panel)[0]).not.toHaveClass("animate-ay-rise");
    expect(cardsIn(panel).length).toBeGreaterThan(0);
    expect(cardsIn(panel).length).toBeLessThan(12);
    expect(screen.getByRole("tab", { name: /^Backlog/ })).toHaveTextContent("Backlog, 200");
  });

  it("mobile: 50 cards are not virtualized (and rise on entry)", () => {
    renderBoard("mobile", 50);
    expect(cardsIn(screen.getByRole("tabpanel"))).toHaveLength(50);
    expect(cardsIn(screen.getByRole("tabpanel"))[0]).toHaveClass("animate-ay-rise");
  });

  it("mobile: crossing 51 -> 50 does not replay the rise of cards mounted in the window; cards mounted in flow rise", () => {
    restores.push(installViewport({ height: 400 }), installLayout("mobile"));
    const props = {
      renderCard: (card: Task) => <span>{card.title}</span>,
      onMove: vi.fn(),
      cardNoun: "Task",
      describeCard: (card: Task) => card.title,
    };
    const { rerender } = render(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 51) }]} {...props} />);
    const first = cardsIn(screen.getByRole("tabpanel"))[0];
    expect(first).toHaveClass("animate-none");
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 50) }]} {...props} />);
    expect(cardsIn(screen.getByRole("tabpanel"))[0]).toBe(first);
    expect(first).toHaveClass("animate-none");
    const later = screen.getByText("b task 30").closest('[data-part="card"]');
    expect(later).toHaveClass("animate-ay-rise");
    expect(later).not.toHaveClass("animate-none");
    // And back to 51: the flow-mounted card keeps its (already played) rise, nothing is re-added.
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 51) }]} {...props} />);
    expect(first).toHaveClass("animate-none");
  });

  it("mobile: each column's list starts at its top: a tab switch mounts a fresh list", async () => {
    restores.push(installViewport({ height: 400 }), installLayout("mobile"));
    const user = userEvent.setup();
    render(
      <Board<Task>
        columns={columns(60)}
        renderCard={(card) => <span>{card.title}</span>}
        onMove={vi.fn()}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    const list = () => document.querySelector<HTMLElement>('[role="tabpanel"] [data-part="cards"]')!;
    const backlog = list();
    act(() => {
      backlog.scrollTop = 1200;
      fireEvent.scroll(backlog);
    });
    await user.click(screen.getByRole("tab", { name: /^Done/ }));
    expect(list()).not.toBe(backlog);
    expect(list().scrollTop).toBe(0);
    await user.click(screen.getByRole("tab", { name: /^Backlog/ }));
    expect(list().scrollTop).toBe(0);
    expect(within(screen.getByRole("tabpanel")).getByText("b task 0")).toBeInTheDocument();
  });
});

describe("Board keyboard drag through a virtualized column", () => {
  // A 400px list of 80px cards: about 5 visible plus the overscan; 60 cards in the backlog.
  function renderDragBoard(onMove: (move: BoardMove) => void | Promise<unknown> = vi.fn()) {
    restores.push(installBoardGeometry({ viewport: 400 }), installLayout("desktop"));
    render(
      <Board<Task>
        columns={[
          { id: "todo", title: "Todo", cards: [{ id: "w", title: "Walker" }] },
          { id: "big", title: "Backlog", cards: tasks("b", 60) },
        ]}
        renderCard={(card) => <span>{card.title}</span>}
        onMove={onMove}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    return onMove;
  }

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function press(card: HTMLElement, ...codes: string[]) {
    for (const code of codes) {
      act(() => {
        fireEvent.keyDown(card, { code, key: code === "Space" ? " " : code });
      });
      await flush();
    }
  }

  const frameOf = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-part="card"][data-state]')!;
  const down = (count: number) => Array.from({ length: count }, () => "ArrowDown");

  it("↓ reaches slots far below the rendered window: the slots around the hovered card stay mounted", async () => {
    const onMove = renderDragBoard();
    const card = frameOf("Walker");
    card.focus();
    await press(card, "Space", "ArrowRight", ...down(12), "Space");
    expect(onMove).toHaveBeenCalledWith({ id: "w", toColumn: "big", toIndex: 12 });
  });

  it("the dragged card of a virtualized column stays mounted while its list scrolls away from it", async () => {
    const onMove = renderDragBoard();
    const card = frameOf("b task 0");
    // Focus inside a virtualized list is state (the focused card stays mounted).
    act(() => card.focus());
    await press(card, "Space", ...down(6));
    const list = screen.getByRole("group", { name: "Backlog" }).querySelector<HTMLElement>('[data-part="cards"]')!;
    // The virtualizer resets its "scrolling" state 150ms after the last scroll: wait for it inside act.
    const scroll = async (top: number) => {
      act(() => {
        list.scrollTop = top;
        fireEvent.scroll(list);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
    };
    await scroll(3000);
    expect(screen.getByText("b task 30")).toBeInTheDocument();
    expect(screen.queryByText("b task 3")).toBeNull();
    expect(card.isConnected).toBe(true);
    expect(card).toHaveAttribute("data-state", "dragging");
    await scroll(0);
    await press(card, "Space");
    expect(onMove).toHaveBeenCalledWith({ id: "b0", toColumn: "big", toIndex: 6 });
  });

  it("a rejected move returns the card into its virtualized column, mounted and focused, wherever the list scrolled", async () => {
    let reject!: (error: unknown) => void;
    const request = new Promise<void>((_, rej) => {
      reject = rej;
    });
    renderDragBoard(() => request);
    const card = frameOf("b task 0");
    act(() => card.focus());
    await press(card, "Space", "ArrowLeft", "Space");
    // dnd-kit gives the focus back to the card, now (optimistically) in Todo.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(screen.getByRole("group", { name: "Todo" })).toContainElement(frameOf("b task 0"));
    expect(document.activeElement).toBe(frameOf("b task 0"));
    const list = screen.getByRole("group", { name: "Backlog" }).querySelector<HTMLElement>('[data-part="cards"]')!;
    act(() => {
      list.scrollTop = 3000;
      fireEvent.scroll(list);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(within(list).queryByText("b task 1")).toBeNull();
    await act(async () => {
      reject({ title: "Could not move", isUnexpected: false });
      await request.catch(() => undefined);
    });
    const back = frameOf("b task 0");
    expect(list).toContainElement(back);
    expect(document.activeElement).toBe(back);
  });

  it("a pointer drag keeps its (unfocused) card mounted while the virtualized list scrolls away", async () => {
    renderDragBoard();
    const card = frameOf("b task 0");
    const at = { x: 150, y: 80 };
    const pointer = (type: string, target: EventTarget, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
      Object.defineProperties(event, { isPrimary: { value: true }, pointerType: { value: "mouse" }, pointerId: { value: 1 } });
      act(() => {
        target.dispatchEvent(event);
      });
    };
    pointer("pointerdown", card, at.x + 300, at.y);
    pointer("pointermove", document, at.x + 300, at.y + 12);
    await flush();
    expect(card).toHaveAttribute("data-state", "dragging");
    expect(document.activeElement).not.toBe(card);
    const list = screen.getByRole("group", { name: "Backlog" }).querySelector<HTMLElement>('[data-part="cards"]')!;
    act(() => {
      list.scrollTop = 3000;
      fireEvent.scroll(list);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(screen.queryByText("b task 3")).toBeNull();
    expect(card.isConnected).toBe(true);
    act(() => {
      fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
    });
    pointer("pointerup", document, at.x + 300, at.y + 12);
    await flush();
  });

  it("a card that left its virtualized list is not kept mounted there when it comes back unfocused", async () => {
    let reject!: (error: unknown) => void;
    const request = new Promise<void>((_, rej) => {
      reject = rej;
    });
    renderDragBoard(() => request);
    const card = frameOf("b task 0");
    act(() => card.focus());
    await press(card, "Space", "ArrowLeft", "Space");
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    // The user moves on: the focus is elsewhere when the move fails.
    act(() => frameOf("Walker").focus());
    const list = screen.getByRole("group", { name: "Backlog" }).querySelector<HTMLElement>('[data-part="cards"]')!;
    act(() => {
      list.scrollTop = 3000;
      fireEvent.scroll(list);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await act(async () => {
      reject(new Error("409"));
      await request.catch(() => undefined);
    });
    expect(screen.queryByText("b task 0")).toBeNull();
    expect(document.activeElement).toBe(frameOf("Walker"));
  });

  it("a keyboard drop into a 50-card column (now 51) keeps the list element and gives the dropped card its focus", async () => {
    restores.push(installBoardGeometry({ viewport: 400 }), installLayout("desktop"));
    render(
      <Board<Task>
        columns={[
          { id: "todo", title: "Todo", cards: [{ id: "w", title: "Walker" }] },
          { id: "big", title: "Backlog", cards: tasks("b", 50) },
        ]}
        renderCard={(card) => <span>{card.title}</span>}
        onMove={() => new Promise(() => {})}
        cardNoun="Task"
        describeCard={(card) => card.title}
      />,
    );
    const backlog = screen.getByRole("group", { name: "Backlog" });
    const scroller = backlog.querySelector('[data-part="cards"]');
    const card = frameOf("Walker");
    act(() => card.focus());
    await press(card, "Space", "ArrowRight", ...down(20), "Space");
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(backlog.querySelector('[data-part="cards"]')).toBe(scroller);
    expect(backlog).toContainElement(frameOf("Walker"));
    expect(document.activeElement).toBe(frameOf("Walker"));
  });

  it("the list keeps its element and scroll position across the 50 / 51 crossing", () => {
    restores.push(installBoardGeometry({ viewport: 400 }), installLayout("desktop"));
    const props = {
      renderCard: (card: Task) => <span>{card.title}</span>,
      onMove: vi.fn(),
      cardNoun: "Task",
      describeCard: (card: Task) => card.title,
    };
    const { rerender } = render(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 51) }]} {...props} />);
    const scroller = document.querySelector<HTMLElement>('[data-part="cards"]')!;
    act(() => {
      scroller.scrollTop = 600;
      fireEvent.scroll(scroller);
    });
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 50) }]} {...props} />);
    expect(document.querySelector('[data-part="cards"]')).toBe(scroller);
    expect(scroller.scrollTop).toBe(600);
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 51) }]} {...props} />);
    expect(document.querySelector('[data-part="cards"]')).toBe(scroller);
    // The window starts from the flow sizes: no measurement correction scrolls the list (D2).
    expect(scroller.scrollTop).toBe(600);
  });

  it("a focused card outside the seeded window stays focused and connected across 50 -> 51 and back", () => {
    restores.push(installBoardGeometry({ viewport: 400 }), installLayout("desktop"));
    const props = {
      renderCard: (card: Task) => <span>{card.title}</span>,
      onMove: vi.fn(),
      cardNoun: "Task",
      describeCard: (card: Task) => card.title,
    };
    const { rerender } = render(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 50) }]} {...props} />);
    const card = frameOf("b task 30");
    act(() => card.focus());
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 51) }]} {...props} />);
    // Virtualized at the top of the list: b30 is far below the window, kept mounted by the focus.
    expect(screen.queryByText("b task 20")).toBeNull();
    expect(card.isConnected).toBe(true);
    expect(document.activeElement).toBe(card);
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 50) }]} {...props} />);
    expect(card.isConnected).toBe(true);
    expect(document.activeElement).toBe(card);
  });

  it("crossing 50 -> 51 keeps every card where it was: the window starts from the measured flow sizes (no jump)", () => {
    restores.push(installBoardGeometry({ viewport: 400 }), installLayout("desktop"));
    const sized = (count: number): Task[] => Array.from({ length: count }, (_, index) => ({ id: `m${index}`, title: `m task ${index}` }));
    const props = {
      renderCard: (card: Task) => <span data-card-height={card.id === "m1" ? 160 : undefined}>{card.title}</span>,
      onMove: vi.fn(),
      cardNoun: "Task",
      describeCard: (card: Task) => card.title,
    };
    const { rerender } = render(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: sized(50) }]} {...props} />);
    const scroller = document.querySelector<HTMLElement>('[data-part="cards"]')!;
    act(() => {
      scroller.scrollTop = 1500;
      fireEvent.scroll(scroller);
    });
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: sized(51) }]} {...props} />);
    // m20 starts where the flow put it: 4 + 19 x (80 + 8) + (160 + 8) (m1 is the tall one).
    expect(screen.getByText("m task 20").closest<HTMLElement>("li")!.style.transform).toBe("translateY(1844px)");
    expect(scroller.scrollTop).toBe(1500);
    // Cards above the window were never mounted by the virtualizer: their sizes come from the flow list.
    expect(screen.queryByText("m task 1")).toBeNull();
  });

  it("a list in flow (50 or fewer) reads no layout size of its scroller on render (no forced layout)", () => {
    restores.push(installBoardGeometry({ viewport: 400 }), installLayout("desktop"));
    const props = {
      renderCard: (card: Task) => <span>{card.title}</span>,
      onMove: vi.fn(),
      cardNoun: "Task",
      describeCard: (card: Task) => card.title,
    };
    const { rerender } = render(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 10) }]} {...props} />);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get");
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get");
    restores.push(() => height.mockRestore(), () => width.mockRestore());
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 11) }]} {...props} />);
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: tasks("b", 12) }]} {...props} />);
    const scrollerReads = [...height.mock.contexts, ...width.mock.contexts].filter(
      (element) => element instanceof HTMLElement && element.matches('[data-part="cards"]'),
    );
    expect(scrollerReads).toHaveLength(0);
  });

  it("mobile: Move to out of a 51-card shown column keeps its scroller", async () => {
    restores.push(installViewport({ height: 400 }), installLayout("mobile"));
    const user = userEvent.setup();
    render(
      <Board<Task>
        columns={columns(51)}
        renderCard={(card) => <span>{card.title}</span>}
        onMove={() => new Promise(() => {})}
        cardNoun="Task"
        describeCard={(card) => card.title}
        cardMenuLabel={(card) => `Actions ${card.title}`}
      />,
    );
    const scroller = document.querySelector('[role="tabpanel"] [data-part="cards"]');
    await user.click(screen.getByRole("button", { name: "Actions b task 0" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to Done" }));
    expect(screen.getByRole("tab", { name: /^Backlog/ })).toHaveTextContent("Backlog, 50");
    expect(document.querySelector('[role="tabpanel"] [data-part="cards"]')).toBe(scroller);
  });

  it("measured heights follow the cards, not their indexes, when a card leaves the list", () => {
    restores.push(installBoardGeometry({ viewport: 400 }), installLayout("desktop"));
    const sized = (count: number, offset = 0): Task[] =>
      Array.from({ length: count }, (_, index) => ({ id: `m${index + offset}`, title: `m task ${index + offset}` }));
    const props = {
      renderCard: (card: Task) => <span data-card-height={card.id === "m1" ? 160 : undefined}>{card.title}</span>,
      onMove: vi.fn(),
      cardNoun: "Task",
      describeCard: (card: Task) => card.title,
    };
    const { rerender } = render(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: sized(60) }]} {...props} />);
    const itemOf = (title: string) => screen.getByText(title).closest<HTMLElement>("li")!;
    // m0 (80) then the tall m1 (160): m2 starts at 4 + 80 + 8 + 160 + 8.
    expect(itemOf("m task 2").style.transform).toBe("translateY(260px)");
    rerender(<Board<Task> columns={[{ id: "big", title: "Backlog", cards: sized(59, 1) }]} {...props} />);
    // m0 left: m1 (160) is first, m2 starts at 4 + 160 + 8.
    expect(itemOf("m task 2").style.transform).toBe("translateY(172px)");
  });
});
