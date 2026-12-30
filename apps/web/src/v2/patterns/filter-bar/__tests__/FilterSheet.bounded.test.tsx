import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import { FilterBar, type FilterBarValue, type FilterDefinition } from "..";

// Bounded Filters sheet (ALY-176, AC-01..AC-05, AC-07, BR-01..BR-05, NFR-02): capped and scrolling body,
// pinned header and footer, close X, truncating chips, searchable and capped long groups.

const EPICS = Array.from({ length: 120 }, (_, i) => ({
  value: `e${i}`,
  label: i === 3 ? "ALY-13 · A very long epic title that would overflow a four hundred pixel phone screen" : `ALY-${i + 1} · Epic ${i + 1}`,
}));
const FILTERS: FilterDefinition[] = [
  { id: "epic", label: "epic", options: EPICS },
  { id: "priority", label: "priority", options: [{ value: "high", label: "High" }, { value: "low", label: "Low" }] },
];
const EMPTY: FilterBarValue = { search: "", filters: {} };

const original = window.matchMedia;
afterEach(() => {
  window.matchMedia = original;
});
function phone() {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? false : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function Harness({ initial = EMPTY }: { initial?: FilterBarValue }) {
  const [value, setValue] = useState(initial);
  return <FilterBar filters={FILTERS} value={value} onChange={setValue} searchLabel="Search specs" resultsLabel="Show 290 specs" />;
}

async function openSheet() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Filters/ }));
  return { user, sheet: await screen.findByRole("dialog", { name: "filters" }) };
}

describe("FilterSheet bounded layout", () => {
  it("caps the sheet, scrolls its body and pins header and the results footer (AC-01, AC-05)", async () => {
    phone();
    render(<Harness />);
    const { sheet } = await openSheet();
    expect(sheet).toHaveClass("max-h-ay-sheet", "overflow-y-auto");
    const results = within(sheet).getByRole("button", { name: "Show 290 specs" });
    expect(results.parentElement).toHaveClass("sticky", "bottom-ay-0");
    const close = within(sheet).getByRole("button", { name: "Close" });
    expect(close.parentElement).toHaveClass("sticky", "top-ay-0");
  });

  it("closes with the X (AC-02)", async () => {
    phone();
    render(<Harness />);
    const { sheet } = await openSheet();
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    // vaul keeps the closed sheet until animationend; the dialog is flagged closed meanwhile.
    expect(screen.queryByRole("dialog", { name: "filters" })?.getAttribute("data-state") ?? "closed").toBe("closed");
  });

  it("renders a bounded chip count for 120 epics, with Show all (AC-03)", async () => {
    phone();
    render(<Harness />);
    const { sheet } = await openSheet();
    const group = within(sheet).getByRole("group", { name: "epic" });
    // 8 chips: the cap includes "Any".
    expect(within(group).getAllByRole("button", { pressed: false }).length).toBeLessThanOrEqual(8 + 1);
    expect(within(group).queryByRole("button", { name: /ALY-100 / })).toBeNull();
    fireEvent.click(within(group).getByRole("button", { name: "Show all 121" }));
    expect(within(group).getByRole("button", { name: /ALY-100 / })).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("button", { name: "Show fewer" }));
    expect(within(group).queryByRole("button", { name: /ALY-100 / })).toBeNull();
  });

  it("filters as you type, shows an empty line with a clear action (AC-03, edge)", async () => {
    phone();
    render(<Harness />);
    const { sheet } = await openSheet();
    const group = within(sheet).getByRole("group", { name: "epic" });
    fireEvent.change(within(group).getByRole("textbox", { name: "Search epic" }), { target: { value: "epic 77" } });
    expect(within(group).getByRole("button", { name: "ALY-77 · Epic 77" })).toBeInTheDocument();
    expect(within(group).queryByRole("button", { name: "ALY-1 · Epic 1" })).toBeNull();
    fireEvent.change(within(group).getByRole("textbox", { name: "Search epic" }), { target: { value: "zzz" } });
    expect(within(group).getByText("No matches")).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("button", { name: "Clear search" }));
    expect(within(group).getByRole("textbox", { name: "Search epic" })).toHaveValue("");
  });

  it("keeps the selection visible and counted while collapsed or searching (states)", async () => {
    phone();
    render(<Harness initial={{ search: "", filters: { epic: "e99" } }} />);
    const { sheet } = await openSheet();
    const group = within(sheet).getByRole("group", { name: "epic" });
    expect(within(group).getByRole("button", { name: "ALY-100 · Epic 100" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(within(group).getByRole("textbox", { name: "Search epic" }), { target: { value: "epic 5" } });
    expect(screen.getByRole("button", { name: "Filters, 1 active", hidden: true })).toBeInTheDocument();
  });

  it("truncates a long label inside the chip and exposes it as a title (AC-04, BR-04)", async () => {
    phone();
    render(<Harness />);
    const { sheet } = await openSheet();
    const group = within(sheet).getByRole("group", { name: "epic" });
    const chip = within(group).getByRole("button", { name: /ALY-13 · A very long/ });
    expect(chip).toHaveClass("min-w-ay-0", "max-w-full");
    const pill = chip.firstElementChild as HTMLElement;
    expect(pill).toHaveClass("min-w-ay-0", "max-w-full", "shrink");
    expect(pill).toHaveAttribute("title", expect.stringContaining("A very long epic title"));
    expect(pill.querySelector("span.truncate")).not.toBeNull();
  });

  it("offers no search for a short group", async () => {
    phone();
    render(<Harness />);
    const { sheet } = await openSheet();
    const group = within(sheet).getByRole("group", { name: "priority" });
    expect(within(group).queryByRole("textbox")).toBeNull();
    expect(within(group).queryByRole("button", { name: /Show all/ })).toBeNull();
  });
});

describe("FilterSheet search keeps the selection", () => {
  it("keeps the selected chip visible when the search excludes it", async () => {
    phone();
    render(<Harness initial={{ search: "", filters: { epic: "e99" } }} />);
    const { sheet } = await openSheet();
    const group = within(sheet).getByRole("group", { name: "epic" });
    fireEvent.change(within(group).getByRole("textbox", { name: "Search epic" }), { target: { value: "epic 5" } });
    expect(within(group).getByRole("button", { name: "ALY-100 · Epic 100" })).toHaveAttribute("aria-pressed", "true");
  });
});
