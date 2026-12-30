import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import { FilterBar, type FilterBarValue, type FilterDefinition } from "..";

// FilterBar (ALY-70.7, AC-09, D-05, D-07): controlled value/onChange, removable active-filter Pills,
// "Clear all" and a search input; desktop dropdown chips at md+, a filters Sheet below md.

const FILTERS: FilterDefinition[] = [
  {
    id: "spec",
    label: "spec",
    options: [
      { value: "57", label: "ALY-57" },
      { value: "48", label: "ALY-48" },
    ],
  },
  {
    id: "priority",
    label: "priority",
    options: [
      { value: "high", label: "High" },
      { value: "low", label: "Low" },
    ],
  },
];
const NO_ANY: FilterDefinition[] = [{ ...FILTERS[0], hideAny: true }, FILTERS[1]];
const EMPTY: FilterBarValue = { search: "", filters: {} };

const original = window.matchMedia;
/** jsdom has no layout: answer the md breakpoint query explicitly (desktop = md and up). */
function setViewport(desktop: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktop : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
afterEach(() => {
  window.matchMedia = original;
});

/** vaul waits for its CSS exit animation, which jsdom never ends: end it (as the ui Sheet test does). */
async function expectSheetClosed() {
  await waitFor(() => {
    const dialog = screen.queryByRole("dialog");
    if (dialog && dialog.getAttribute("data-state") === "closed") {
      const end = new Event("animationend", { bubbles: true });
      Object.defineProperty(end, "animationName", { value: getComputedStyle(dialog).animationName });
      act(() => {
        dialog.dispatchEvent(end);
      });
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
}

function Harness({
  initial = EMPTY,
  onChange,
  resultsLabel,
  filters = FILTERS,
}: {
  filters?: FilterDefinition[];
  initial?: FilterBarValue;
  onChange?: (next: FilterBarValue) => void;
  resultsLabel?: string;
}) {
  const [value, setValue] = useState(initial);
  return (
    <FilterBar
      filters={filters}
      resultsLabel={resultsLabel}
      value={value}
      searchLabel="Search tasks"
      searchPlaceholder="search tasks…"
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
    />
  );
}

describe("FilterBar search", () => {
  it("reports typing through onChange and stays controlled by value", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(<FilterBar filters={FILTERS} value={EMPTY} searchLabel="Search tasks" onChange={onChange} />);
    const search = screen.getByRole("textbox", { name: "Search tasks" });
    await user.type(search, "a");
    expect(onChange).toHaveBeenLastCalledWith({ search: "a", filters: {} });
    expect(search).toHaveValue("");
    rerender(<FilterBar filters={FILTERS} value={{ search: "dag", filters: { spec: "57" } }} searchLabel="Search tasks" onChange={onChange} />);
    expect(search).toHaveValue("dag");
    await user.type(search, "s");
    expect(onChange).toHaveBeenLastCalledWith({ search: "dags", filters: { spec: "57" } });
  });

  it("is a search landmark and forwards its ref to the root", () => {
    setViewport(true);
    const ref = createRef<HTMLDivElement>();
    render(<FilterBar ref={ref} aria-label="Task filters" filters={FILTERS} value={EMPTY} searchLabel="Search tasks" onChange={() => {}} />);
    expect(screen.getByRole("search", { name: "Task filters" })).toBe(ref.current);
  });
});

describe("FilterBar active filters", () => {
  it.each([
    ["desktop", true],
    ["mobile", false],
  ])("lists them as removable Pills on %s", async (_layout, desktop) => {
    setViewport(desktop);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={{ search: "", filters: { spec: "57", priority: "high" } }} onChange={onChange} />);
    const active = screen.getByRole("group", { name: "Active filters" });
    expect(within(active).getByText("spec: ALY-57")).toBeInTheDocument();
    expect(within(active).getByText("priority: High")).toBeInTheDocument();
    await user.click(within(active).getByRole("button", { name: "Remove spec: ALY-57" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "", filters: { priority: "high" } });
    expect(within(active).queryByText("spec: ALY-57")).not.toBeInTheDocument();
  });

  it("Clear all resets the search and every filter, moves focus to the search and hides when nothing is active", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={{ search: "dag", filters: { spec: "57" } }} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "", filters: {} });
    expect(screen.getByRole("textbox", { name: "Search tasks" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Clear all" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Active filters" })).not.toBeInTheDocument();
  });

  it("moves focus to the next Pill's remove button, and to the search after the last Pill", async () => {
    setViewport(true);
    const user = userEvent.setup();
    render(<Harness initial={{ search: "", filters: { spec: "57", priority: "high" } }} />);
    await user.click(screen.getByRole("button", { name: "Remove spec: ALY-57" }));
    expect(screen.getByRole("button", { name: "Remove priority: High" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Remove priority: High" }));
    expect(screen.getByRole("textbox", { name: "Search tasks" })).toHaveFocus();
  });

  it("on mobile moves focus to the Filters button (not the search, which would pop the keyboard)", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const first = render(<Harness initial={{ search: "", filters: { spec: "57", priority: "high" } }} />);
    await user.click(screen.getByRole("button", { name: "Remove spec: ALY-57" }));
    expect(screen.getByRole("button", { name: "Remove priority: High" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Remove priority: High" }));
    expect(screen.getByRole("button", { name: "Filters" })).toHaveFocus();
    first.unmount();
    render(<Harness initial={{ search: "dag", filters: { spec: "57" } }} />);
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(screen.getByRole("button", { name: "Filters" })).toHaveFocus();
  });

  it("treats keys without a definition as active: a raw removable Pill, counted on mobile, with Clear all", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { unmount } = render(<Harness initial={{ search: "", filters: { spec: "57", stale: "x" } }} onChange={onChange} />);
    const active = screen.getByRole("group", { name: "Active filters" });
    expect(within(active).getByText("spec: ALY-57")).toBeInTheDocument();
    expect(within(active).getByText("stale: x")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filters, 2 active" })).toBeInTheDocument();
    await user.click(within(active).getByRole("button", { name: "Remove stale: x" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "", filters: { spec: "57" } });
    unmount();
    render(<Harness initial={{ search: "", filters: { stale: "x" } }} />);
    expect(screen.getByRole("button", { name: "Clear all" })).toBeInTheDocument();
  });

  it("never reads inherited keys: constructor and __proto__ ids start unset and are stored as own keys", async () => {
    const filters: FilterDefinition[] = [
      { id: "constructor", label: "ctor", options: [{ value: "a", label: "A" }] },
      { id: "__proto__", label: "proto", options: [{ value: "b", label: "B" }] },
    ];
    setViewport(false);
    const mobile = render(<FilterBar filters={filters} value={EMPTY} searchLabel="Search" onChange={() => {}} />);
    expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument();
    mobile.unmount();
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<FilterBar filters={filters} value={EMPTY} searchLabel="Search" onChange={onChange} />);
    expect(screen.getByRole("button", { name: "ctor: Any" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Active filters" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "proto: Any" }));
    await user.click(within(await screen.findByRole("listbox", { name: "proto" })).getByRole("option", { name: "B" }));
    const next = onChange.mock.lastCall?.[0] as FilterBarValue;
    expect(Object.prototype.hasOwnProperty.call(next.filters, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(next.filters)).toBe(Object.prototype);
  });

  it("cleans raw caller text (unknown keys and values, values missing from the options) like any caller string", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={{ search: "", filters: { spec: "5\u{202E}7x", "st\u{202E}ale": "o\u{200B}ld\u{2028}one" } }} onChange={onChange} />);
    // The override and the zero-width space are removed, the line separator is one space.
    expect(screen.getByRole("button", { name: "spec: 57x" })).toBeInTheDocument();
    const active = screen.getByRole("group", { name: "Active filters" });
    expect(within(active).getByText("spec: 57x")).toBeInTheDocument();
    expect(within(active).getByText("stale: old one")).toBeInTheDocument();
    // Removing it still removes the caller's own (raw) key.
    await user.click(within(active).getByRole("button", { name: "Remove stale: old one" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "", filters: { spec: "5\u{202E}7x" } });
  });

  it("caps the label of a value missing from the options", () => {
    setViewport(true);
    render(<Harness initial={{ search: "", filters: { spec: "9".repeat(500), [`k${"y".repeat(500)}`]: "z" } }} />);
    const chip = screen.getByRole("button", { name: /^spec: 9+…$/ });
    expect(chip.getAttribute("aria-label")?.length).toBeLessThan(80);
    for (const pill of within(screen.getByRole("group", { name: "Active filters" })).getAllByText(/…$/)) {
      expect(pill.textContent?.length).toBeLessThan(80);
    }
  });

  it("keys option lists uniquely: duplicate and empty option values raise no React key warning", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const filters: FilterDefinition[] = [
      {
        id: "dup",
        label: "dup",
        options: [
          { value: "", label: "Empty" },
          { value: "a", label: "A" },
          { value: "a", label: "A again" },
        ],
      },
    ];
    setViewport(true);
    const user = userEvent.setup();
    const desktop = render(<FilterBar filters={filters} value={EMPTY} searchLabel="Search" onChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: "dup: Any" }));
    expect(await screen.findByRole("listbox", { name: "dup" })).toBeInTheDocument();
    desktop.unmount();
    setViewport(false);
    render(<FilterBar filters={filters} value={EMPTY} searchLabel="Search" onChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Filters" }));
    expect(await screen.findByRole("dialog", { name: "filters" })).toBeInTheDocument();
    expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key/);
    errors.mockRestore();
  });
});

// Inside the vaul sheet, clicks use fireEvent: vaul's pointer-up handler reads a computed transform jsdom
// does not have (the ui Sheet test does the same).
describe("FilterBar on mobile (below md)", () => {
  it("replaces the chips with a Filters button that counts active filters and opens a filters Sheet", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={{ search: "dag", filters: { spec: "57" } }} onChange={onChange} />);
    expect(screen.queryByRole("button", { name: /^spec:/ })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Search tasks" })).toHaveValue("dag");
    await user.click(screen.getByRole("button", { name: "Filters, 1 active" }));
    const sheet = await screen.findByRole("dialog", { name: "filters" });
    const spec = within(sheet).getByRole("group", { name: "spec" });
    expect(within(spec).getByRole("button", { name: "ALY-57" })).toHaveAttribute("aria-pressed", "true");
    expect(within(spec).getByRole("button", { name: "Any" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(within(within(sheet).getByRole("group", { name: "priority" })).getByRole("button", { name: "High" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "dag", filters: { spec: "57", priority: "high" } });
    fireEvent.click(within(spec).getByRole("button", { name: "Any" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "dag", filters: { priority: "high" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Reset" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "dag", filters: {} });
    // The open sheet is modal: the rest of the page is out of the accessibility tree meanwhile.
    expect(screen.queryByRole("button", { name: "Filters" })).toBeNull();
    expect(screen.getByRole("button", { name: "Filters", hidden: true })).toBeInTheDocument();
  });

  it("closes the Sheet from the caller's results action", async () => {
    setViewport(false);
    const user = userEvent.setup();
    render(<Harness resultsLabel="Show 12 tasks" />);
    const trigger = screen.getByRole("button", { name: "Filters" });
    await user.click(trigger);
    const sheet = await screen.findByRole("dialog", { name: "filters" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Show 12 tasks" }));
    await expectSheetClosed();
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});

describe("FilterBar on desktop (md and up)", () => {
  it("shows one 'label: value' chip per filter; picking an option reports it, closes and refocuses the chip", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    expect(screen.getByRole("button", { name: "priority: Any" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "spec: Any" }));
    const list = await screen.findByRole("listbox", { name: "spec" });
    expect(within(list).getAllByRole("option").map((option) => option.textContent)).toEqual(["Any", "ALY-57", "ALY-48"]);
    expect(within(list).getByRole("option", { name: "Any" })).toHaveAttribute("aria-selected", "true");
    await user.click(within(list).getByRole("option", { name: "ALY-48" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "", filters: { spec: "48" } });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "spec: ALY-48" })).toHaveFocus();
  });

  it("picking Any clears only that filter", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={{ search: "x", filters: { spec: "57", priority: "high" } }} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "priority: High" }));
    const list = await screen.findByRole("listbox", { name: "priority" });
    expect(within(list).getByRole("option", { name: "High" })).toHaveAttribute("aria-selected", "true");
    await user.click(within(list).getByRole("option", { name: "Any" }));
    expect(onChange).toHaveBeenLastCalledWith({ search: "x", filters: { spec: "57" } });
  });

  it("shows a value missing from the options as it is, with no option selected", async () => {
    setViewport(true);
    const user = userEvent.setup();
    render(<Harness initial={{ search: "", filters: { spec: "99" } }} />);
    await user.click(screen.getByRole("button", { name: "spec: 99" }));
    const list = await screen.findByRole("listbox", { name: "spec" });
    expect(within(list).queryByRole("option", { selected: true })).not.toBeInTheDocument();
    expect(within(list).getByRole("option", { name: "Any" })).toHaveFocus();
  });

  it("moves through the options with the arrow keys, Home and End, and picks with Enter", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={{ search: "", filters: { spec: "57" } }} onChange={onChange} />);
    screen.getByRole("button", { name: "spec: ALY-57" }).focus();
    await user.keyboard("{Enter}");
    const list = await screen.findByRole("listbox", { name: "spec" });
    expect(within(list).getByRole("option", { name: "ALY-57" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(within(list).getByRole("option", { name: "ALY-48" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(within(list).getByRole("option", { name: "ALY-48" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(within(list).getByRole("option", { name: "Any" })).toHaveFocus();
    await user.keyboard("{End}{ArrowUp}");
    expect(within(list).getByRole("option", { name: "ALY-57" })).toHaveFocus();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onChange).toHaveBeenLastCalledWith({ search: "", filters: { spec: "48" } });
  });
});

// Exact prototype sizes (ALY-70.9 tokens, D-06, D-08): P-Tasks toolbar search 230 x 36 and h36 chips,
// listbox min-width 220 / max-height 300; PM-Tasks Filters pill and sheet chips h36; M-Memories search h46.
describe("FilterBar hideAny (ALY-165.2: AC-02, AC-03)", () => {
  it("leaves Any out of a facet that sets hideAny on desktop; other facets keep it", async () => {
    setViewport(true);
    const user = userEvent.setup();
    render(<Harness filters={NO_ANY} initial={{ search: "", filters: { spec: "57" } }} />);
    await user.click(screen.getByRole("button", { name: "spec: ALY-57" }));
    const list = await screen.findByRole("listbox", { name: "spec" });
    expect(within(list).getAllByRole("option").map((option) => option.textContent)).toEqual(["ALY-57", "ALY-48"]);
    expect(within(list).getByRole("option", { name: "ALY-57" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "priority: Any" }));
    const other = await screen.findByRole("listbox", { name: "priority" });
    expect(within(other).getAllByRole("option").map((option) => option.textContent)).toEqual(["Any", "High", "Low"]);
  });

  it("leaves Any out of the facet's group in the mobile sheet; other groups keep it", async () => {
    setViewport(false);
    const user = userEvent.setup();
    render(<Harness filters={NO_ANY} />);
    await user.click(screen.getByRole("button", { name: "Filters" }));
    const sheet = await screen.findByRole("dialog", { name: "filters" });
    const spec = within(sheet).getByRole("group", { name: "spec" });
    expect(within(spec).queryByRole("button", { name: "Any" })).toBeNull();
    expect(within(spec).getAllByRole("button").map((button) => button.textContent)).toEqual(["ALY-57", "ALY-48"]);
    expect(within(within(sheet).getByRole("group", { name: "priority" })).getByRole("button", { name: "Any" })).toBeInTheDocument();
  });
});
