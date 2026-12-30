import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { roleAuth } from "@v2/access/testing";
import { drainVirtualizer, installViewport } from "@v2/ui/__tests__/virtual-viewport";
import { renderWithProviders } from "@/test/render";
import type { TMemory } from "@/types/memory.types";

import { MemoriesReader } from "../MemoriesReader";
import { MemoryFilters } from "../MemoryFilters";
import { MemoryListPane } from "../MemoryListPane";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
const svc = vi.hoisted(() => ({ listPage: vi.fn(), getStats: vi.fn(), getTags: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));

const row = (n: number): TMemory => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, title: `Memory ${n}`, content: "", tags: [],
  importance: "high", status: "active", accessCount: 1, createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(), sector: "decisions",
});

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
const NO_FILTERS = /sectors|tags|imp=|scope|q=/;
const url = () => screen.getByTestId("url").textContent ?? "";

function renderFilters(entry = "/memories") {
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "T" } };
  return renderWithProviders(
    <ConfirmProvider>
      <MemoriesReader ListPane={MemoryListPane} Filters={MemoryFilters} />
      <Probe />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [entry] } },
  );
}
const openPopover = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: /^filters/ }));
  return screen.findByRole("dialog");
};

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
  svc.getStats.mockResolvedValue({ total: 3 });
  svc.listPage.mockResolvedValue({ rows: [row(1), row(2), row(3)], total: 3 });
  svc.getTags.mockResolvedValue(["bridge", "deploy"]);
  setViewport(1852);
});
afterEach(() => vi.clearAllMocks());

describe("filters popover (AC-09)", () => {
  it("opens, closes with Esc and returns focus to the button", async () => {
    const user = userEvent.setup();
    renderFilters();
    const button = await screen.findByRole("button", { name: "filters" });
    const dialog = await openPopover(user);
    expect(within(dialog).getByRole("group", { name: "sector" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(button).toHaveFocus();
  });

  it("toggles several sectors into the URL and off again", async () => {
    const user = userEvent.setup();
    renderFilters();
    const dialog = await openPopover(user);
    expect(within(within(dialog).getByRole("group", { name: "sector" })).getAllByRole("button")).toHaveLength(7);
    await user.click(within(dialog).getByRole("button", { name: "plans" }));
    await user.click(within(dialog).getByRole("button", { name: "incidents" }));
    await waitFor(() => expect(url()).toContain("sectors=plans%2Cincidents"));
    expect(within(dialog).getByRole("button", { name: "plans" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(dialog).getByRole("button", { name: "plans" }));
    await waitFor(() => expect(url()).toContain("sectors=incidents"));
    expect(url()).not.toContain("plans");
  });

  it("sets importance (at least) and scope, and a second click clears them", async () => {
    const user = userEvent.setup();
    renderFilters();
    const dialog = await openPopover(user);
    await user.click(within(dialog).getByRole("button", { name: "high" }));
    await user.click(within(dialog).getByRole("button", { name: "team" }));
    await waitFor(() => expect(url()).toMatch(/imp=high/));
    expect(url()).toMatch(/scope=team/);
    await user.click(within(dialog).getByRole("button", { name: "high" }));
    await user.click(within(dialog).getByRole("button", { name: "team" }));
    await waitFor(() => expect(url()).not.toMatch(NO_FILTERS));
  });

  it("selects tags from the tags request", async () => {
    const user = userEvent.setup();
    renderFilters();
    const dialog = await openPopover(user);
    await user.click(await within(dialog).findByRole("button", { name: "#bridge" }));
    await waitFor(() => expect(url()).toContain("tags=bridge"));
  });

  it("caps the selected tags at 20 with a visible message", async () => {
    const user = userEvent.setup();
    const names = Array.from({ length: 22 }, (_, i) => `t${i}`);
    svc.getTags.mockResolvedValue(names);
    renderFilters(`/memories?tags=${names.slice(0, 20).join(",")}`);
    const dialog = await openPopover(user);
    expect(await within(dialog).findByText("You can select up to 20 tags.")).toBeInTheDocument();
    const extra = within(dialog).getByRole("button", { name: "#t21" });
    expect(extra).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "#t0" })).toBeEnabled();
    await user.click(within(dialog).getByRole("button", { name: "#t0" }));
    await waitFor(() => expect(extra).toBeEnabled());
  });

  it("shows the count badge from the URL filters", async () => {
    renderFilters("/memories?sectors=plans&imp=low&scope=team");
    const button = await screen.findByRole("button", { name: "filters, 3 active" });
    expect(button.parentElement).toHaveTextContent("3");
  });

  it("clears every filter from the popover", async () => {
    const user = userEvent.setup();
    renderFilters("/memories?sectors=plans&imp=low&q=hello");
    const dialog = await openPopover(user);
    await user.click(within(dialog).getByRole("button", { name: "clear all" }));
    await waitFor(() => expect(url()).not.toMatch(NO_FILTERS));
  });

  it("shows the tags failure with a retry inside the popover while other filters keep working", async () => {
    const user = userEvent.setup();
    svc.getTags.mockRejectedValueOnce(new Error("tags exploded")).mockResolvedValue(["bridge"]);
    renderFilters();
    const dialog = await openPopover(user);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(/\S/);
    await user.click(within(dialog).getByRole("button", { name: "plans" }));
    await waitFor(() => expect(url()).toContain("sectors=plans"));
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByRole("button", { name: "#bridge" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders hostile tag names as inert text", async () => {
    const user = userEvent.setup();
    const img = '<img src=x onerror="alert(1)">';
    const link = "[x](javascript:alert(1))";
    svc.getTags.mockResolvedValue([img, link]);
    const { container } = renderFilters();
    const dialog = await openPopover(user);
    expect(await within(dialog).findByRole("button", { name: `#${img}` })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: `#${link}` })).toBeInTheDocument();
    expect(document.body.querySelector("img")).toBeNull();
    expect(document.body.querySelector("a")).toBeNull();
    expect(container).toBeTruthy();
  });

  it("is operable with the keyboard", async () => {
    const user = userEvent.setup();
    renderFilters();
    await screen.findByRole("button", { name: "filters" });
    const trigger = screen.getByRole("button", { name: "filters" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog");
    const plans = within(dialog).getByRole("button", { name: "plans" });
    plans.focus();
    await user.keyboard(" ");
    await waitFor(() => expect(url()).toContain("sectors=plans"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });
});
