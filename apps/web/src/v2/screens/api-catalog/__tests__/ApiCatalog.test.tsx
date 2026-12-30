import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfirmProvider } from "@v2/ui";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { queryKeys } from "@/lib/query-keys";
import { renderWithProviders } from "@/test/render";
import type { TApiCatalogFilter } from "@/types/api-catalog.types";

import ApiCatalogScreen from "../ApiCatalogScreen";
import { makeApi, setViewport } from "./harness";
import { LocationProbe } from "./LocationProbe";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { list: vi.fn() }, teams: { listTeamsSummary: vi.fn() } }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("@/services/team.service", () => ({ teamService: svc.teams }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));
// The wizard is ALY-76.6's: here it only reports an import, the contract this screen relies on.
vi.mock("../ImportWizard", () => ({
  ImportWizard: ({ open, onImported }: { open: boolean; onImported?: (api: { slug: string; title: string; version: string }) => void }) =>
    open ? (
      <button type="button" onClick={() => onImported?.({ slug: "new-api", title: "New API", version: "2.0.0" })}>
        finish import
      </button>
    ) : null,
}));

const PAGE_GRID = 'div.pointer-events-none[data-tone="b"]';
const pageGrid = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(PAGE_GRID)).filter((el) => el.style.backgroundSize === "22px 22px");

type Role = Parameters<typeof roleAuth>[0];

function renderCatalog(role: Role = "admin", mobile = false, noTeam = false, authExtra: Record<string, unknown> = {}) {
  env.mobile = mobile;
  setViewport(!mobile);
  auth.current = { ...roleAuth(role), ...(noTeam ? { team: null, currentTeamId: null } : {}), user: { id: "u1", name: "Test User" }, ...authExtra };
  return renderWithProviders(
    <ConfirmProvider>
      <ApiCatalogScreen />
      <LocationProbe />
    </ConfirmProvider>,
  );
}

const lastRequest = () => svc.catalog.list.mock.calls.at(-1)?.[0];

const OWN = { id: "team-own", name: "Own team", role: "member" };
const SECOND = { id: "team-two", name: "Second team", role: "member" };
const THIRD = { id: "team-three", name: "Third team", role: "member" };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  svc.catalog.list.mockResolvedValue({ specifications: [makeApi()], total: 1, filters: {} });
  svc.teams.listTeamsSummary.mockResolvedValue([
    { id: "team-own", name: "Own team", prefix: "OWN" },
    { id: "team-other", name: "Other team", prefix: "OTH" },
  ]);
});

afterEach(() => localStorage.clear());

describe("API Catalog list", () => {
  it("shows Manage and Import API per permission on desktop", async () => {
    const admin = renderCatalog("admin");
    await screen.findByText("Petstore");
    expect(screen.getByRole("button", { name: "Manage" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import API" })).toBeInTheDocument();
    admin.unmount();

    const member = renderCatalog("member");
    await screen.findByText("Petstore");
    expect(screen.queryByRole("button", { name: "Manage" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import API" })).toBeInTheDocument();
    member.unmount();

    renderCatalog("viewer");
    await screen.findByText("Petstore");
    expect(screen.queryByRole("button", { name: "Manage" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import API" })).not.toBeInTheDocument();
  });

  it("opens the manage page from Manage", async () => {
    renderCatalog("admin");
    await userEvent.click(await screen.findByRole("button", { name: "Manage" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/manage");
  });

  it("sends search, status and team as filters and persists the status", async () => {
    renderCatalog("admin");
    await screen.findByText("Petstore");
    // the team filter follows the current team
    await waitFor(() => expect(lastRequest()).toMatchObject({ team_id: "team-own" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search APIs" }), "pet");
    await waitFor(() => expect(lastRequest()).toMatchObject({ query: "pet", team_id: "team-own" }));
    await userEvent.click(screen.getByRole("button", { name: /^status:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Draft" }));
    await waitFor(() => expect(lastRequest()).toEqual({ query: "pet", status: ["draft"], team_id: "team-own" }));
    expect(localStorage.getItem("allye:apicatalog:status")).toBe(JSON.stringify("draft"));
    // Clear all resets search and status and returns to the selected team (ALY-156 D-09)
    await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(lastRequest()).toEqual({ team_id: "team-own" }));
    expect(localStorage.getItem("allye:apicatalog:status")).toBe(JSON.stringify("all"));
  });

  it("restores the persisted status", async () => {
    localStorage.setItem("allye:apicatalog:status", JSON.stringify("deprecated"));
    renderCatalog("admin");
    await waitFor(() => expect(lastRequest()).toMatchObject({ status: ["deprecated"] }));
  });

  it("offers the user's own teams in the team filter", async () => {
    renderCatalog("admin", false, false, { teams: [OWN, SECOND] });
    await screen.findByText("Petstore");
    await userEvent.click(screen.getByRole("button", { name: /^team:/ }));
    const list = await screen.findByRole("listbox", { name: "team" });
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["Own team", "Second team"]);
    // The tenant summary (every team, "Other team" included) is not read by the list (ALY-156 D-09).
    expect(within(list).queryByRole("option", { name: "Other team" })).not.toBeInTheDocument();
    expect(svc.teams.listTeamsSummary).not.toHaveBeenCalled();
  });

  it("shows API cards and opens the docs of one", async () => {
    svc.catalog.list.mockResolvedValue({
      specifications: [makeApi({ tags: ["a", "b", "c", "d"] }), makeApi({ id: "a2", slug: "plain", title: "Plain", description: undefined, tags: [] })],
      total: 2,
      filters: {},
    });
    renderCatalog("admin");
    const card = await screen.findByRole("link", { name: /Petstore/ });
    expect(within(card).getByText("Pets and their owners")).toBeInTheDocument();
    expect(within(card).getByText("v1.0.0 · OpenAPI 3.0")).toBeInTheDocument();
    expect(within(card).getByText("Published")).toBeInTheDocument();
    expect(within(card).getByText("Own team")).toBeInTheDocument();
    expect(within(card).getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("No description available.")).toBeInTheDocument();
    await userEvent.click(card);
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/petstore");
  });

  it("copies the title from the card menu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderCatalog("admin");
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Petstore" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Copy title" }));
    expect(writeText).toHaveBeenCalledWith("Petstore");
    expect(toasts.success).toHaveBeenCalledWith("Title copied!");
  });

  it("shows the no-apis and no-results empty states", async () => {
    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    const writer = renderCatalog("member", false, true);
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import your first API" })).toBeInTheDocument();
    writer.unmount();

    // v1 shows the button ungated; v2 hides it without api_catalog:insert (the API rejects).
    const viewer = renderCatalog("viewer", false, true);
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import your first API" })).not.toBeInTheDocument();
    viewer.unmount();

    renderCatalog("admin", false, true);
    await screen.findByText("No APIs yet");
    await userEvent.type(screen.getByRole("textbox", { name: "Search APIs" }), "zzz");
    expect(await screen.findByText("No APIs found")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
  });

  it("shows 'No APIs yet' for an empty catalog with only the automatic team filter (AC-13)", async () => {
    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    renderCatalog("admin");
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
    await waitFor(() => expect(lastRequest()).toMatchObject({ team_id: "team-own" }));
    expect(screen.queryByText("No APIs found")).not.toBeInTheDocument();
  });

  it("shows 'No APIs found' with Clear filters for a user-chosen search, status or team (AC-14)", async () => {
    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    renderCatalog("admin", false, false, { teams: [OWN, { id: "team-other", name: "Other team", role: "member" }] });
    await screen.findByText("No APIs yet");
    await userEvent.click(screen.getByRole("button", { name: /^status:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Draft" }));
    expect(await screen.findByText("No APIs found")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /^team:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Other team" }));
    expect(await screen.findByText("No APIs found")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeInTheDocument();
  });

  it("shows 'No APIs found' for a search and Clear filters resets it (AC-14)", async () => {
    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    renderCatalog("admin");
    await screen.findByText("No APIs yet");
    const box = screen.getByRole("textbox", { name: "Search APIs" });
    await userEvent.type(box, "zzz");
    expect(await screen.findByText("No APIs found")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Search APIs" })).toHaveValue(""));
    await waitFor(() => expect(lastRequest()).toEqual({ team_id: "team-own" }));
  });

  it("shows 'No APIs yet' with no auth team once auth has loaded (edge)", async () => {
    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    renderCatalog("admin", false, true, { isLoading: false });
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
    expect(screen.queryByText("No APIs found")).not.toBeInTheDocument();
  });

  it("shows the loading state and neither empty message while the auth team loads (AC-15)", async () => {
    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    renderCatalog("admin", false, true, { isLoading: true });
    expect(screen.getByRole("status", { name: "Loading APIs" })).toBeInTheDocument();
    // Let effects and queries settle: nothing is requested without a selected team.
    await act(async () => {});
    expect(svc.catalog.list).not.toHaveBeenCalled();
    expect(screen.getByRole("status", { name: "Loading APIs" })).toBeInTheDocument();
    expect(screen.queryByText("No APIs yet")).not.toBeInTheDocument();
    expect(screen.queryByText("No APIs found")).not.toBeInTheDocument();
  });

  it("shows a loading state while the catalog loads", () => {
    svc.catalog.list.mockReturnValue(new Promise(() => {}));
    renderCatalog("admin");
    expect(screen.getByRole("status", { name: "Loading APIs" })).toBeInTheDocument();
  });

  it("draws the page grid on desktop and none on phones (ALY-130 AC-08)", async () => {
    const desktop = renderCatalog("admin", false);
    await screen.findByText("Petstore");
    expect(pageGrid(desktop.container)).toHaveLength(1);
    desktop.unmount();

    const phone = renderCatalog("member", true);
    await screen.findByText("Petstore");
    expect(pageGrid(phone.container)).toHaveLength(0);
  });

  it("offers the mobile search, filters and import action", async () => {
    const writer = renderCatalog("member", true);
    await screen.findByText("Petstore");
    expect(screen.queryByRole("button", { name: "Manage" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Search APIs" })).toHaveAttribute("placeholder", "Search APIs...");
    expect(screen.getByRole("button", { name: /^Filters/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import API" })).toBeInTheDocument();
    writer.unmount();

    renderCatalog("viewer", true);
    await screen.findByText("Petstore");
    expect(screen.queryByRole("button", { name: "Import API" })).not.toBeInTheDocument();
  });

  it("toasts and opens the imported API", async () => {
    renderCatalog("admin");
    await userEvent.click(await screen.findByRole("button", { name: "Import API" }));
    await userEvent.click(await screen.findByRole("button", { name: "finish import" }));
    expect(toasts.success).toHaveBeenCalledWith("New API v2.0.0 imported successfully");
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/new-api");
  });
});

describe("API Catalog list team scope (ALY-156 D-09)", () => {
  const tree = () => (
    <ConfirmProvider>
      <ApiCatalogScreen />
      <LocationProbe />
    </ConfirmProvider>
  );
  const sent = () => svc.catalog.list.mock.calls.map(([request]) => request as Partial<TApiCatalogFilter>);
  /** Every request carried a team in `team_id` (never the legacy `teamId`, never unscoped). */
  const everyRequestScoped = () => sent().every((request) => typeof request.team_id === "string" && !("teamId" in request));
  const switchTo = (view: ReturnType<typeof renderCatalog>, team: { id: string; name: string }) => {
    auth.current = { ...auth.current, currentTeamId: team.id, team: { id: team.id, name: team.name } };
    view.rerender(tree());
  };
  const pickTeam = async (name: string, id: string) => {
    await userEvent.click(screen.getByRole("button", { name: /^team:/ }));
    await userEvent.click(await screen.findByRole("option", { name }));
    await waitFor(() => expect(lastRequest()).toEqual({ team_id: id }));
  };
  const backToSelected = async () => {
    await waitFor(() => expect(lastRequest()).toEqual({ team_id: "team-own" }));
    expect(screen.getByRole("button", { name: "team: Own team" })).toBeInTheDocument();
  };

  it("sends the selected team from the first request, keys the list by it and re-queries on a team switch", async () => {
    const view = renderCatalog("admin", false, false, { teams: [OWN, SECOND] });
    await screen.findByText("Petstore");
    expect(svc.catalog.list.mock.calls[0]![0]).toEqual({ team_id: "team-own" });
    const teamsInKeys = () =>
      view.queryClient
        .getQueryCache()
        .findAll({ queryKey: queryKeys.apiCatalog.lists() })
        .map((q) => (q.queryKey[2] as Partial<TApiCatalogFilter>).team_id);
    expect(teamsInKeys()).toEqual(["team-own"]);

    switchTo(view, SECOND);
    await waitFor(() => expect(lastRequest()).toEqual({ team_id: "team-two" }));
    expect(teamsInKeys()).toContain("team-two");
    expect(screen.getByRole("button", { name: "team: Second team" })).toBeInTheDocument();
    expect(everyRequestScoped()).toBe(true);
  });

  it("drops a manual pick of another own team when the selected team changes", async () => {
    const view = renderCatalog("admin", false, false, { teams: [OWN, SECOND, THIRD] });
    await screen.findByText("Petstore");
    await pickTeam("Third team", "team-three");
    switchTo(view, SECOND);
    await waitFor(() => expect(lastRequest()).toEqual({ team_id: "team-two" }));
    expect(screen.getByRole("button", { name: "team: Second team" })).toBeInTheDocument();
    expect(everyRequestScoped()).toBe(true);
  });

  it("returns to the selected team from its own option, a removed pill, Clear all and Clear filters (no Any)", async () => {
    renderCatalog("admin", false, false, { teams: [OWN, SECOND] });
    await screen.findByText("Petstore");

    await pickTeam("Second team", "team-two");
    await userEvent.click(screen.getByRole("button", { name: /^team:/ }));
    expect(screen.queryByRole("option", { name: "Any" })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("option", { name: "Own team" }));
    await backToSelected();

    await pickTeam("Second team", "team-two");
    await userEvent.click(screen.getByRole("button", { name: "Remove team: Second team" }));
    await backToSelected();

    await pickTeam("Second team", "team-two");
    await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await backToSelected();

    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    await pickTeam("Second team", "team-two");
    expect(await screen.findByText("No APIs found")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await backToSelected();
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
    expect(everyRequestScoped()).toBe(true);
  });

  it("sends nothing without a selected team and shows 'No APIs yet'", async () => {
    svc.catalog.list.mockResolvedValue({ specifications: [], total: 0, filters: {} });
    renderCatalog("admin", false, true, { isLoading: false });
    expect(await screen.findByText("No APIs yet")).toBeInTheDocument();
    expect(svc.catalog.list).not.toHaveBeenCalled();
  });
});
