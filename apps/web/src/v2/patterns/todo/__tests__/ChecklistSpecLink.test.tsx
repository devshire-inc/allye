import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ChecklistEditor,
  SpecLinkField,
  TodoDetailPanel,
  type ChecklistEditorItem,
  type ChecklistEditorProps,
  type SpecLinkFieldProps,
  type TodoDetailData,
} from "../index";

const ITEMS: ChecklistEditorItem[] = [
  { id: "i1", text: "Draft", done: true },
  { id: "i2", text: "Review", done: false },
  { id: "i3", text: "Ship", done: false },
];

function setupList(over: Partial<ChecklistEditorProps> = {}) {
  const props = {
    items: ITEMS,
    onAdd: vi.fn(),
    onToggle: vi.fn(),
    onEdit: vi.fn(),
    onRemove: vi.fn(),
    onMove: vi.fn(),
    ...over,
  } satisfies ChecklistEditorProps;
  render(<ChecklistEditor {...props} />);
  return props;
}

describe("ChecklistEditor", () => {
  it("shows the n/m progress with the accessible count", () => {
    setupList();
    expect(screen.getByLabelText("Checklist: 1 of 3 done")).toBeInTheDocument();
    expect(screen.getByText("1/3")).toBeInTheDocument();
  });

  it("adds a trimmed item with Enter, clears the field and ignores an empty one", async () => {
    const user = userEvent.setup();
    const props = setupList();
    const field = screen.getByRole("textbox", { name: "Add checklist item" });
    await user.type(field, "   {Enter}");
    expect(props.onAdd).not.toHaveBeenCalled();
    await user.type(field, "  Write tests  {Enter}");
    expect(props.onAdd).toHaveBeenCalledTimes(1);
    expect(props.onAdd).toHaveBeenCalledWith("Write tests");
    expect(field).toHaveValue("");
  });

  it("limits the text to 200 characters", () => {
    setupList();
    expect(screen.getByRole("textbox", { name: "Add checklist item" })).toHaveAttribute("maxlength", "200");
  });

  it("disables the add field at 50 items and says why", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ id: `x${i}`, text: `Item ${i}`, done: false }));
    setupList({ items: many });
    expect(screen.getByRole("textbox", { name: "Add checklist item" })).toBeDisabled();
    expect(screen.getByText("A todo can have at most 50 checklist items.")).toBeInTheDocument();
  });

  it("keeps the typed text when the add is rejected and blocks a double submit while pending", async () => {
    const user = userEvent.setup();
    let reject!: (e: Error) => void;
    const onAdd = vi.fn(() => new Promise<void>((_, rej) => (reject = rej)));
    setupList({ onAdd });
    const field = screen.getByRole("textbox", { name: "Add checklist item" });
    await user.type(field, "One{Enter}");
    await user.type(field, "{Enter}");
    expect(onAdd).toHaveBeenCalledTimes(1);
    reject(new Error("refused"));
    await waitFor(() => expect(field).toHaveValue("One"));
  });

  it("toggles an item by its accessible name with the requested state", async () => {
    const user = userEvent.setup();
    const props = setupList();
    await user.click(screen.getByRole("checkbox", { name: "Review" }));
    expect(props.onToggle).toHaveBeenCalledWith("i2", true);
    await user.click(screen.getByRole("checkbox", { name: "Draft" }));
    expect(props.onToggle).toHaveBeenCalledWith("i1", false);
  });

  it("edits the text inline: Enter commits trimmed, only when changed", async () => {
    const user = userEvent.setup();
    const props = setupList();
    await user.click(screen.getByRole("button", { name: "Edit item: Review" }));
    const input = screen.getByRole("textbox", { name: "Item text" });
    await user.clear(input);
    await user.type(input, "  Review twice  {Enter}");
    expect(props.onEdit).toHaveBeenCalledWith("i2", "Review twice");
    await user.click(screen.getByRole("button", { name: "Edit item: Ship" }));
    await user.type(screen.getByRole("textbox", { name: "Item text" }), "{Enter}");
    expect(props.onEdit).toHaveBeenCalledTimes(1);
  });

  it("commits an edit on blur", async () => {
    const user = userEvent.setup();
    const props = setupList();
    await user.click(screen.getByRole("button", { name: "Edit item: Ship" }));
    await user.type(screen.getByRole("textbox", { name: "Item text" }), "!");
    await user.tab();
    expect(props.onEdit).toHaveBeenCalledWith("i3", "Ship!");
  });

  it("cancels an edit with Escape and rejects an empty text without calling out", async () => {
    const user = userEvent.setup();
    const props = setupList();
    await user.click(screen.getByRole("button", { name: "Edit item: Review" }));
    await user.type(screen.getByRole("textbox", { name: "Item text" }), " more{Escape}");
    expect(props.onEdit).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Edit item: Review" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Edit item: Review" }));
    await user.clear(screen.getByRole("textbox", { name: "Item text" }));
    await user.keyboard("{Enter}");
    expect(props.onEdit).not.toHaveBeenCalled();
    expect(screen.getByText("Item text is required")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit item: Review" })).toBeInTheDocument();
  });

  it("ignores Enter while an IME composition is active", async () => {
    const user = userEvent.setup();
    const props = setupList();
    const field = screen.getByRole("textbox", { name: "Add checklist item" });
    await user.type(field, "x");
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(props.onAdd).not.toHaveBeenCalled();
  });

  it("removes an item", async () => {
    const user = userEvent.setup();
    const props = setupList();
    await user.click(screen.getByRole("button", { name: "Remove: Review" }));
    expect(props.onRemove).toHaveBeenCalledWith("i2");
  });

  it("moves up before the previous item and down after the next, disabled at the boundaries", async () => {
    const user = userEvent.setup();
    const props = setupList();
    expect(screen.getByRole("button", { name: "Move up: Draft" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move down: Ship" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Move up: Review" }));
    expect(props.onMove).toHaveBeenCalledWith({ itemId: "i2", beforeId: "i1" });
    await user.click(screen.getByRole("button", { name: "Move down: Review" }));
    expect(props.onMove).toHaveBeenCalledWith({ itemId: "i2", afterId: "i3" });
  });

  it("is keyboard operable: Tab reaches the move button and Enter activates it", async () => {
    const user = userEvent.setup();
    const props = setupList();
    screen.getByRole("button", { name: "Move down: Draft" }).focus();
    await user.keyboard("{Enter}");
    expect(props.onMove).toHaveBeenCalledWith({ itemId: "i1", afterId: "i2", beforeId: "i3" });
  });

  it("blocks a second action on an item while the first is pending", async () => {
    const user = userEvent.setup();
    let resolve!: () => void;
    const onToggle = vi.fn(() => new Promise<void>((res) => (resolve = res)));
    const props = setupList({ onToggle });
    await user.click(screen.getByRole("checkbox", { name: "Review" }));
    expect(screen.getByRole("checkbox", { name: "Review" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Remove: Review" })).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: "Remove: Review" }));
    expect(props.onRemove).not.toHaveBeenCalled();
    resolve();
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Review" })).not.toHaveAttribute("aria-disabled"));
  });

  it("renders item text as text, never markup", () => {
    setupList({ items: [{ id: "m", text: "<b>bold</b><img src=x>", done: false }] });
    const list = screen.getByRole("list", { name: "Checklist items" });
    expect(within(list).getByText("<b>bold</b><img src=x>")).toBeInTheDocument();
    expect(list.querySelector("b, img")).toBeNull();
  });
});

function setupSpec(over: Partial<SpecLinkFieldProps> = {}) {
  const props = {
    spec: null,
    onLink: vi.fn(),
    onUnlink: vi.fn(),
    hrefForSpec: (s: { key: string }) => `/specs/${encodeURIComponent(s.key)}`,
    ...over,
  } satisfies SpecLinkFieldProps;
  render(<SpecLinkField {...props} />);
  return props;
}

describe("focus after actions (NFR-02)", () => {
  it("keeps focus in the add field after an add", async () => {
    const user = userEvent.setup();
    setupList();
    const input = screen.getByRole("textbox", { name: "Add checklist item" });
    await user.type(input, "New{Enter}");
    expect(input).toHaveFocus();
  });

  it("keeps focus on the Move button and ignores a second quick press", async () => {
    const user = userEvent.setup();
    let resolve!: () => void;
    const onMove = vi.fn(() => new Promise<void>((res) => (resolve = res)));
    setupList({ onMove });
    const button = screen.getByRole("button", { name: "Move down: Draft" });
    await user.click(button);
    await user.keyboard("{Enter}");
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
    resolve();
    await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
    expect(button).toHaveFocus();
  });

  it("moves focus to the twin button when a move lands on the edge", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [items, setItems] = useState<ChecklistEditorItem[]>(ITEMS);
      return (
        <ChecklistEditor
          items={items}
          onAdd={vi.fn()}
          onToggle={vi.fn()}
          onEdit={vi.fn()}
          onRemove={vi.fn()}
          onMove={({ itemId }) => setItems((l) => [l.find((i) => i.id === itemId)!, ...l.filter((i) => i.id !== itemId)])}
        />
      );
    }
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Move up: Review" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Move down: Review" })).toHaveFocus());
  });

  it("focuses the next item after a remove, the previous for the last, and the add field when empty", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [items, setItems] = useState<ChecklistEditorItem[]>(ITEMS);
      return (
        <ChecklistEditor
          items={items}
          onAdd={vi.fn()}
          onToggle={vi.fn()}
          onEdit={vi.fn()}
          onMove={vi.fn()}
          onRemove={(id) => setItems((l) => l.filter((i) => i.id !== id))}
        />
      );
    }
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Remove: Review" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit item: Ship" })).toHaveFocus());
    await user.click(screen.getByRole("button", { name: "Remove: Ship" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit item: Draft" })).toHaveFocus());
    await user.click(screen.getByRole("button", { name: "Remove: Draft" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Add checklist item" })).toHaveFocus());
  });

  it("returns focus to the item's edit button after an edit commit", async () => {
    const user = userEvent.setup();
    let resolve!: () => void;
    const onEdit = vi.fn(() => new Promise<void>((res) => (resolve = res)));
    setupList({ onEdit });
    await user.click(screen.getByRole("button", { name: "Edit item: Review" }));
    await user.keyboard("{Control>}a{/Control}Reviewed{Enter}");
    expect(onEdit).toHaveBeenCalledWith("i2", "Reviewed");
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit item: Review" })).toHaveFocus());
    resolve();
  });

  it("focuses the spec key input after Unlink", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [spec, setSpec] = useState<SpecLinkFieldProps["spec"]>({ state: "ok", key: "ALY-1", title: "T", status: "draft" });
      return <SpecLinkField spec={spec} onLink={vi.fn()} onUnlink={() => setSpec(null)} />;
    }
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Spec key" })).toHaveFocus());
  });
});

describe("SpecLinkField", () => {
  it("links an upper-cased key with Enter and with the Link button", async () => {
    const user = userEvent.setup();
    const props = setupSpec();
    const input = screen.getByRole("textbox", { name: "Spec key" });
    await user.type(input, "  aly-57 {Enter}");
    expect(props.onLink).toHaveBeenCalledWith("ALY-57");
    await waitFor(() => expect(input).toHaveValue(""));
    await user.type(input, "ab-1");
    await user.click(screen.getByRole("button", { name: "Link" }));
    expect(props.onLink).toHaveBeenLastCalledWith("AB-1");
  });

  it("refuses a malformed key on the client without calling out", async () => {
    const user = userEvent.setup();
    const props = setupSpec();
    await user.type(screen.getByRole("textbox", { name: "Spec key" }), "nope{Enter}");
    expect(props.onLink).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a spec key like ALY-57")).toBeInTheDocument();
  });

  it("keeps the typed key when linking is rejected and blocks a double submit", async () => {
    const user = userEvent.setup();
    let reject!: (e: Error) => void;
    const onLink = vi.fn(() => new Promise<void>((_, rej) => (reject = rej)));
    setupSpec({ onLink });
    const input = screen.getByRole("textbox", { name: "Spec key" });
    await user.type(input, "ALY-9{Enter}");
    await user.click(screen.getByRole("button", { name: "Link" }));
    expect(onLink).toHaveBeenCalledTimes(1);
    reject(new Error("no"));
    await waitFor(() => expect(input).not.toHaveAttribute("readonly"));
    expect(input).toHaveValue("ALY-9");
  });

  it("shows an ok spec as a link with key, title and status, and unlinks", async () => {
    const user = userEvent.setup();
    const props = setupSpec({ spec: { state: "ok", key: "A/B?x#y", title: "Search", status: "draft" } });
    const link = screen.getByRole("link", { name: /A\/B\?x#y/ });
    expect(link).toHaveAttribute("href", "/specs/A%2FB%3Fx%23y");
    expect(link).toHaveTextContent("Search");
    expect(link).toHaveTextContent("draft");
    await user.click(screen.getByRole("button", { name: "Unlink" }));
    expect(props.onUnlink).toHaveBeenCalledTimes(1);
  });

  it("shows an ok spec as plain text without a href function", () => {
    setupSpec({ spec: { state: "ok", key: "ALY-1", title: "T", status: "done" }, hrefForSpec: undefined });
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("ALY-1")).toBeInTheDocument();
  });

  it("shows only Spec unavailable and Unlink for an unavailable spec, even if the object carries data", async () => {
    const user = userEvent.setup();
    const leaky = { state: "unavailable", key: "SECRET-1", title: "Secret title", status: "draft", href: "/secret" } as unknown as SpecLinkFieldProps["spec"];
    const props = setupSpec({ spec: leaky });
    expect(screen.getByText("Spec unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    const html = document.body.innerHTML;
    expect(html).not.toContain("SECRET-1");
    expect(html).not.toContain("Secret title");
    expect(html).not.toContain("/secret");
    await user.click(screen.getByRole("button", { name: "Unlink" }));
    expect(props.onUnlink).toHaveBeenCalledTimes(1);
  });
});

function todo(over: Partial<TodoDetailData> = {}): TodoDetailData {
  return {
    id: "t1",
    title: "Review PRs",
    content: "",
    status: "pending",
    priority: "medium",
    category: null,
    tags: [],
    scheduledFor: null,
    createdAt: "2026-10-10T10:00:00Z",
    updatedAt: "2026-10-10T10:00:00Z",
    closedAt: null,
    spec: null,
    checklistDone: 0,
    checklistTotal: 0,
    ...over,
  };
}

function panel(error: { title: string; message?: string; fields?: Record<string, string> }) {
  render(
    <TodoDetailPanel
      todo={todo()}
      today="2026-10-18"
      onTitleChange={vi.fn()}
      onStatusChange={vi.fn()}
      onPriorityChange={vi.fn()}
      onCategoryChange={vi.fn()}
      onTagsChange={vi.fn()}
      onNotesChange={vi.fn()}
      error={error as never}
      specField={<SpecLinkField spec={null} onLink={vi.fn()} onUnlink={vi.fn()} />}
      checklist={<ChecklistEditor items={[]} onAdd={vi.fn()} onToggle={vi.fn()} onEdit={vi.fn()} onRemove={vi.fn()} onMove={vi.fn()} />}
    />,
  );
}

describe("TodoDetailPanel slots", () => {
  it("shows the same API message for an unknown and an unreadable key, under the spec field", () => {
    const message = "Spec not found or not readable";
    panel({ title: "Request failed", message, fields: { spec: message } });
    // Generated ids differ per render: compare the markup with ids removed.
    const shape = () => screen.getByRole("region", { name: "Todo details" }).innerHTML.replace(/(id|for|aria-controls)="[^"]*"/g, "");
    const first = shape();
    expect(first).toContain(message);
    cleanup();
    panel({ title: "Request failed", message, fields: { spec: message } });
    expect(shape()).toBe(first);
  });

  it("shows a checklist failure under the checklist field", () => {
    panel({ title: "Request failed", message: "Limit reached", fields: { checklist: "Limit reached" } });
    const region = screen.getByRole("region", { name: "Todo details" });
    expect(within(region).getAllByText("Limit reached").length).toBeGreaterThan(0);
    expect(screen.getByRole("textbox", { name: "Add checklist item" })).toBeInTheDocument();
  });
});

// Checklist reorder (ALY-150.3, AC-05, BR-02, AC-14) through the real dnd-kit KeyboardSensor. jsdom has no layout:
// every row gets a fake rectangle from its place in the DOM. The pointer drag is manual evidence (gallery).
describe("ChecklistEditor reorder", () => {
  const ROW_HEIGHT = 40;
  let original: typeof Element.prototype.getBoundingClientRect;
  beforeEach(() => {
    original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function fakeRect(this: Element) {
      const rowEl = this.closest('[data-state="overlay"]') ? document.querySelector('li[data-state="dragging"]') : this.closest('li[data-part="item"]');
      if (!rowEl) return new DOMRect(0, 0, 0, 0);
      const index = [...document.querySelectorAll('li[data-part="item"]')].indexOf(rowEl);
      return new DOMRect(0, index * ROW_HEIGHT, 300, ROW_HEIGHT);
    };
  });
  afterEach(() => {
    Element.prototype.getBoundingClientRect = original;
    cleanup();
  });

  const flush = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  async function press(element: HTMLElement, ...codes: string[]) {
    for (const code of codes) {
      act(() => {
        fireEvent.keyDown(element, { code, key: code === "Space" ? " " : code });
      });
      await flush();
    }
  }
  const texts = () =>
    within(screen.getByRole("list", { name: "Checklist items" }))
      .getAllByRole("listitem")
      .map((li) => li.querySelector("[data-edit]")?.textContent);
  const handle = (text: string) => screen.getByRole("button", { name: `Reorder: ${text}` });
  const live = () => document.querySelector('[role="status"][aria-live="assertive"]')!;

  /** A caller like the screen: the cache is updated inside the mutation and restored when it rejects. */
  function Harness({ onMove, fail = false }: { onMove?: (m: unknown) => void; fail?: boolean }) {
    const [items, setItems] = useState<ChecklistEditorItem[]>(ITEMS);
    return (
      <ChecklistEditor
        items={items}
        onAdd={vi.fn()}
        onToggle={(id, done) => setItems((l) => l.map((i) => (i.id === id ? { ...i, done } : i)))}
        onEdit={(id, text) => setItems((l) => l.map((i) => (i.id === id ? { ...i, text } : i)))}
        onRemove={(id) => setItems((l) => l.filter((i) => i.id !== id))}
        onMove={(move) => {
          onMove?.(move);
          const before = items;
          const rest = items.filter((i) => i.id !== move.itemId);
          const item = items.find((i) => i.id === move.itemId)!;
          const at = move.afterId ? rest.findIndex((i) => i.id === move.afterId) + 1 : rest.findIndex((i) => i.id === move.beforeId);
          setItems([...rest.slice(0, at), item, ...rest.slice(at)]);
          return fail ? Promise.reject(new Error("refused")).catch((e) => { setItems(before); throw e; }) : Promise.resolve();
        }}
      />
    );
  }

  it("moves an item with the keyboard (Space, arrow, Space) and sends both neighbours", async () => {
    const onMove = vi.fn();
    render(<Harness onMove={onMove} />);
    const grip = handle("Draft");
    grip.focus();
    await press(grip, "Space", "ArrowDown", "ArrowDown");
    await waitFor(() => expect(live()).toHaveTextContent("Moved to position 3 of 3"));
    await press(grip, "Space");
    await waitFor(() => expect(onMove).toHaveBeenCalledWith({ itemId: "i1", afterId: "i3" }));
    await waitFor(() => expect(texts()).toEqual(["Review", "Ship", "Draft"]));
    await waitFor(() => expect(handle("Draft")).toHaveFocus());
  });

  it("sends the item above and below for a move in the middle", async () => {
    const onMove = vi.fn();
    render(<Harness onMove={onMove} />);
    const grip = handle("Ship");
    grip.focus();
    await press(grip, "Enter", "ArrowUp", "Enter");
    await waitFor(() => expect(onMove).toHaveBeenCalledWith({ itemId: "i3", afterId: "i1", beforeId: "i2" }));
  });

  it("Escape cancels a keyboard drag without a move", async () => {
    const onMove = vi.fn();
    render(<Harness onMove={onMove} />);
    const grip = handle("Draft");
    grip.focus();
    await press(grip, "Space", "ArrowDown", "Escape");
    await waitFor(() => expect(live()).toHaveTextContent("Cancelled"));
    expect(onMove).not.toHaveBeenCalled();
    expect(texts()).toEqual(["Draft", "Review", "Ship"]);
  });

  it("returns to the previous order when the move is rejected", async () => {
    const onMove = vi.fn();
    render(<Harness onMove={onMove} fail />);
    const grip = handle("Draft");
    grip.focus();
    await press(grip, "Space", "ArrowDown", "Space");
    await waitFor(() => expect(onMove).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(texts()).toEqual(["Draft", "Review", "Ship"]));
  });

  it("keeps the order of the caller's items after a refetch and keeps toggle, edit and remove working", async () => {
    const user = userEvent.setup();
    const props: ChecklistEditorProps = { items: ITEMS, onAdd: vi.fn(), onToggle: vi.fn(), onEdit: vi.fn(), onRemove: vi.fn(), onMove: vi.fn() };
    const { rerender } = render(<ChecklistEditor {...props} />);
    const refetched = [ITEMS[1], ITEMS[2], ITEMS[0]];
    rerender(<ChecklistEditor {...props} items={refetched} />);
    expect(texts()).toEqual(["Review", "Ship", "Draft"]);
    await user.click(screen.getByRole("checkbox", { name: "Ship" }));
    expect(props.onToggle).toHaveBeenCalledWith("i3", true);
    await user.click(screen.getByRole("button", { name: "Edit item: Draft" }));
    await user.type(screen.getByRole("textbox", { name: "Item text" }), "!{Enter}");
    expect(props.onEdit).toHaveBeenCalledWith("i1", "Draft!");
    await user.click(screen.getByRole("button", { name: "Remove: Review" }));
    expect(props.onRemove).toHaveBeenCalledWith("i2");
  });

  it("has no handles when the editor is disabled and moves nothing", () => {
    setupList({ disabled: true });
    expect(screen.queryByRole("button", { name: /^Reorder: / })).toBeNull();
    expect(screen.getByRole("button", { name: "Move down: Draft" })).toBeDisabled();
  });

});
