import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { roleAuth } from "@v2/access/testing";
import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";
import { renderWithProviders } from "@/test/render";
import type { TMemory } from "@/types/memory.types";

import { MemoriesReader } from "../MemoriesReader";
import { MemoryListPane } from "../MemoryListPane";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
const svc = vi.hoisted(() => ({ listPage: vi.fn(), getStats: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const NOW_ISO = () => new Date().toISOString();

const row = (n: number, over: Partial<TMemory> = {}): TMemory => ({
  id: uuid(n), title: `Memory ${n}`, content: "", tags: [], importance: "high", status: "active", accessCount: 3,
  createdAt: NOW_ISO(), updatedAt: NOW_ISO(), sector: "decisions", ...over,
});
const rowsOf = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));

function setViewport(width: number) {
  window.matchMedia = ((query: string) => {
    const min = /min-width:\s*(\d+)px/.exec(query);
    return {
      matches: min ? width >= Number(min[1]) : false, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

function Probe() {
  const location = useLocation();
  return <output data-testid="url">{location.pathname + location.search}</output>;
}
const url = () => screen.getByTestId("url").textContent ?? "";

function renderPane(entry = "/memories") {
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "T" } };
  return renderWithProviders(
    <ConfirmProvider>
      <MemoriesReader ListPane={MemoryListPane} />
      <Probe />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [entry] } },
  );
}
const items = () => within(screen.getByRole("list", { name: "Memories" })).getAllByRole("listitem");

let restore: () => void;
beforeAll(() => {
  restore = installViewport({ height: 520 });
});
afterAll(async () => {
  await drainVirtualizer();
  restore();
});
beforeEach(() => {
  localStorage.setItem("allye_current_team_id", "team-1");
  svc.getStats.mockResolvedValue({ total: 2 });
  svc.listPage.mockResolvedValue({ rows: rowsOf(1, 3), total: 3 });
  setViewport(1852);
});
afterEach(() => vi.clearAllMocks());

describe("rows (AC-07, BR-08)", () => {
  it("shows title, sector pill, importance bars, reads and age; Untitled for a missing title", async () => {
    svc.listPage.mockResolvedValue({
      rows: [row(1, { title: undefined, accessCount: 7, importance: "critical" }), row(2, { title: "   " })],
      total: 2,
    });
    renderPane();
    expect(await screen.findAllByText("Untitled")).toHaveLength(2);
    expect(screen.getAllByText("decisions")).toHaveLength(2);
    expect(screen.getByText("7 reads")).toBeInTheDocument();
    expect(screen.getAllByText("just now").length).toBeGreaterThan(0);
    const bars = screen.getAllByRole("img", { name: "Importance: critical" });
    expect(bars[0]).toHaveAttribute("data-level", "4");
  });

  it("renders hostile titles and sectors as plain text", async () => {
    const img = '<img src=x onerror="alert(1)">';
    const link = "[x](javascript:alert(1))";
    svc.listPage.mockResolvedValue({ rows: [row(1, { title: img }), row(2, { title: link, sector: "<b>x</b>" })], total: 2 });
    const { container } = renderPane();
    expect(await screen.findByText(img)).toBeInTheDocument();
    expect(screen.getByText(link)).toBeInTheDocument();
    expect(screen.getByText("<b>x</b>")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
  });

  it("marks the selected row with aria-current and selects on click and on Enter", async () => {
    const user = userEvent.setup();
    renderPane(`/memories?memory=${uuid(2)}`);
    const selected = (await screen.findByText("Memory 2")).closest("button");
    expect(selected).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("Memory 1").closest("button")).not.toHaveAttribute("aria-current");
    await user.click(screen.getByText("Memory 3"));
    await waitFor(() => expect(url()).toContain(`memory=${uuid(3)}`));
    act(() => screen.getByText("Memory 1").closest("button")?.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(url()).toContain(`memory=${uuid(1)}`));
  });

  it("every row is a focusable button with a visible focus ring (NFR-03)", async () => {
    renderPane();
    const button = (await screen.findByText("Memory 1")).closest("button") as HTMLButtonElement;
    expect(button).not.toHaveAttribute("tabindex");
    expect(button.className).toContain("focus-visible:outline");
  });
});

describe("groups and sort (AC-06, D-22)", () => {
  it("shows date headings with counts as same-height rows with a consistent set size", async () => {
    const old = new Date(2020, 0, 1).toISOString();
    svc.listPage.mockResolvedValue({ rows: [row(1), row(2), row(3, { updatedAt: old })], total: 3 });
    renderPane();
    expect(await screen.findByText("// TODAY")).toBeInTheDocument();
    expect(screen.getByText("// EARLIER")).toBeInTheDocument();
    expect(screen.queryByText("// YESTERDAY")).not.toBeInTheDocument();
    const all = items();
    expect(all).toHaveLength(5);
    for (const [i, el] of all.entries()) {
      expect(el).toHaveAttribute("aria-setsize", "5");
      expect(el).toHaveAttribute("aria-posinset", String(i + 1));
      expect(el).toHaveClass("h-ay-52");
    }
  });

  it("offers exactly three sort options, writes sort to the URL and requests the matching server sort", async () => {
    const user = userEvent.setup();
    renderPane();
    const select = await screen.findByRole("combobox", { name: "Sort memories" });
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "recently updated", "recently created", "importance",
    ]);
    await user.selectOptions(select, "created");
    await waitFor(() => expect(url()).toContain("sort=created"));
    await waitFor(() => expect(svc.listPage).toHaveBeenLastCalledWith(expect.objectContaining({ sort: "createdAt", order: "desc", offset: 0 })));
  });

  it("importance sort is one list without headings", async () => {
    renderPane("/memories?sort=importance");
    await screen.findByText("Memory 1");
    expect(screen.queryByText(/^\/\/ /)).not.toBeInTheDocument();
    expect(items()).toHaveLength(3);
    expect(svc.listPage).toHaveBeenCalledWith(expect.objectContaining({ sort: "priority" }));
  });
});

describe("paging (AC-05, D-21)", () => {
  it("the sentinel fetches the next page once when it mounts and appends without duplicates", async () => {
    svc.listPage
      .mockResolvedValueOnce({ rows: rowsOf(1, 3), total: 5 })
      .mockResolvedValueOnce({ rows: [row(3), ...rowsOf(4, 5)], total: 5 });
    renderPane();
    await waitFor(() => expect(screen.getByText("Memory 5")).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByText(/^Memory \d$/)).toHaveLength(5));
    expect(screen.getAllByText("Memory 3")).toHaveLength(1);
    expect(svc.listPage).toHaveBeenCalledTimes(2);
    expect(svc.listPage).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 3 }));
  });

  it("a failing page shows an inline retry, keeps the loaded rows and retry loads the page", async () => {
    const user = userEvent.setup();
    svc.listPage
      .mockResolvedValueOnce({ rows: rowsOf(1, 3), total: 5 })
      .mockRejectedValueOnce(new Error("page exploded"))
      .mockResolvedValueOnce({ rows: rowsOf(4, 5), total: 5 });
    renderPane();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(alert.textContent?.length).toBeGreaterThan("Retry".length);
    expect(screen.getByText("Memory 1")).toBeInTheDocument();
    expect(svc.listPage).toHaveBeenCalledTimes(2);
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Memory 5")).toBeInTheDocument();
    expect(screen.getByText("Memory 1")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("while a page retry is in flight the row says Loading and Retry is disabled", async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => {};
    svc.listPage
      .mockResolvedValueOnce({ rows: rowsOf(1, 3), total: 5 })
      .mockRejectedValueOnce(new Error("page exploded"))
      .mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    renderPane();
    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(screen.getByRole("alert")).getByRole("button", { name: "Retry" })).toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent("Loading…");
    expect(svc.listPage).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Memory 1")).toBeInTheDocument();
    await act(async () => release({ rows: rowsOf(4, 5), total: 5 }));
    expect(await screen.findByText("Memory 5")).toBeInTheDocument();
  });

  it("a virtualized list mounts the sentinel only near the end", async () => {
    svc.listPage.mockImplementation(({ offset }: { offset: number }) =>
      Promise.resolve({ rows: rowsOf(offset + 1, offset + 50), total: 100 }),
    );
    renderPane();
    await screen.findByText("Memory 1");
    expect(svc.listPage).toHaveBeenCalledTimes(1);
    const list = screen.getByRole("list", { name: "Memories" });
    list.scrollTop = 100_000;
    fireEvent.scroll(list);
    await waitFor(() => expect(svc.listPage).toHaveBeenCalledTimes(2));
    expect(svc.listPage).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 }));
  });
});

describe("virtualization threshold (AC-27): the sentinel never counts", () => {
  // total > rows keeps hasNextPage true, so a pending sentinel row sits after the data rows.
  const fill = (n: number, more: boolean) =>
    svc.listPage.mockImplementation(({ offset }: { offset: number }) =>
      offset === 0
        ? Promise.resolve({ rows: rowsOf(1, n), total: more ? n + 1000 : n })
        : new Promise(() => {}), // the next page stays pending: the sentinel row stays mounted
    );

  it("mobile: 149 data rows (148 items + 1 heading) render in full, without or with a pending sentinel", async () => {
    setViewport(390);
    fill(148, false);
    const first = renderPane();
    await screen.findByText("Memory 1");
    expect(items()).toHaveLength(149);
    first.unmount();
    fill(148, true);
    renderPane();
    await screen.findByText("Memory 1");
    // 149 data rows + the sentinel, none virtualized.
    expect(items()).toHaveLength(150);
    expect(items()[149]).toHaveAttribute("aria-setsize", "150");
  });

  it("mobile: 150 data rows (149 items + 1 heading) virtualize, without or with a pending sentinel", async () => {
    setViewport(390);
    fill(149, false);
    const first = renderPane();
    await screen.findByText("Memory 1");
    expect(items().length).toBeLessThan(150);
    expect(items()[0]).toHaveAttribute("aria-setsize", "150");
    expect(items()[0]).toHaveClass("h-ay-52");
    first.unmount();
    fill(149, true);
    renderPane();
    await screen.findByText("Memory 1");
    expect(items().length).toBeLessThan(151);
    expect(items()[0]).toHaveAttribute("aria-setsize", "151");
  });

  it("desktop virtualizes long lists too", async () => {
    fill(100, false);
    renderPane();
    await screen.findByText("Memory 1");
    expect(items().length).toBeLessThan(101);
  });
});

describe("states (AC-18)", () => {
  it("shows loading skeleton rows while the first page loads", async () => {
    svc.listPage.mockReturnValue(new Promise(() => {}));
    renderPane();
    expect(await screen.findByRole("status", { name: "Loading memories" })).toBeInTheDocument();
  });

  it("shows the list failure with its message and Retry that refetches", async () => {
    const user = userEvent.setup();
    svc.listPage.mockRejectedValueOnce(new Error("server exploded")).mockResolvedValue({ rows: rowsOf(1, 3), total: 3 });
    renderPane();
    const retry = await screen.findByRole("button", { name: /retry/i });
    await user.click(retry);
    expect(await screen.findByText("Memory 1")).toBeInTheDocument();
  });

  it("shows No matches with Clear filters when a search yields nothing", async () => {
    const user = userEvent.setup();
    svc.listPage.mockResolvedValue({ rows: [], total: 0 });
    renderPane("/memories?q=zzz&sectors=plans");
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(url()).toBe("/memories"));
  });

  it("shows No matches with Clear filters for a search-only and a filter-only empty result", async () => {
    const user = userEvent.setup();
    svc.listPage.mockResolvedValue({ rows: [], total: 0 });
    const first = renderPane("/memories?q=zzz");
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(url()).toBe("/memories"));
    first.unmount();
    renderPane("/memories?imp=high");
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(url()).toBe("/memories"));
  });

  it("renders the active-filter tokens from the URL; removing one rewrites the URL and Clear all drops them", async () => {
    const user = userEvent.setup();
    renderPane("/memories?sectors=plans,incidents&tags=a,b&imp=high&scope=team&q=x");
    const strip = await screen.findByRole("group", { name: "Active filters" });
    expect(within(strip).getByText("sector: plans, incidents")).toBeInTheDocument();
    expect(within(strip).getByText("importance ≥ high")).toBeInTheDocument();
    expect(within(strip).getByText("scope: team")).toBeInTheDocument();
    await user.click(within(strip).getByRole("button", { name: "Remove #a" }));
    await waitFor(() => expect(url()).toContain("tags=b"));
    await user.click(screen.getByRole("button", { name: "Remove importance ≥ high" }));
    await waitFor(() => expect(url()).not.toContain("imp="));
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(url()).not.toMatch(/sectors|tags|imp=|scope|q=/));
    expect(screen.queryByRole("group", { name: "Active filters" })).not.toBeInTheDocument();
  });

  it("shows no token strip without active filters", async () => {
    renderPane("/memories?q=x");
    await screen.findByText("Memory 1");
    expect(screen.queryByRole("group", { name: "Active filters" })).not.toBeInTheDocument();
  });
});
