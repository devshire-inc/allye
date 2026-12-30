import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import ApiCatalogScreen from "../ApiCatalogScreen";
import ApiCatalogViewScreen from "../ApiCatalogViewScreen";
import { codedError, makeApi, makeDetail, makeEnvironment, makeVersion, PETSTORE_SPEC, setViewport } from "./harness";

/** Read failures of the list and the view (AC-14): the server's message, never a generic one. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  catalog: { list: vi.fn(), getBySlug: vi.fn(), getVersions: vi.fn(), getEnvironments: vi.fn(), getOpenApiSpec: vi.fn() },
  teams: { listTeamsSummary: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("@/services/team.service", () => ({ teamService: svc.teams }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));

function renderList() {
  return renderWithProviders(
    <ConfirmProvider>
      <ApiCatalogScreen />
    </ConfirmProvider>,
  );
}

function renderView() {
  return renderWithProviders(
    <ConfirmProvider>
      <Routes>
        <Route path="/api-catalog/:slug" element={<ApiCatalogViewScreen />} />
      </Routes>
    </ConfirmProvider>,
    { routerProps: { initialEntries: ["/api-catalog/petstore"] } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setViewport(true);
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  svc.catalog.list.mockResolvedValue({ specifications: [makeApi()], total: 1, filters: {} });
  svc.teams.listTeamsSummary.mockResolvedValue([{ id: "team-own", name: "Own team", prefix: "OWN" }]);
  svc.catalog.getBySlug.mockResolvedValue(makeDetail());
  svc.catalog.getVersions.mockResolvedValue([makeVersion()]);
  svc.catalog.getEnvironments.mockResolvedValue([makeEnvironment()]);
  svc.catalog.getOpenApiSpec.mockResolvedValue(PETSTORE_SPEC);
});

describe("API Catalog read errors", () => {
  it("shows the server message when the catalog list rejects", async () => {
    svc.catalog.list.mockRejectedValue(codedError("The catalog is locked for this team"));
    renderList();
    expect(await screen.findByText("The catalog is locked for this team")).toBeInTheDocument();
    expect(screen.queryByText("No APIs yet")).not.toBeInTheDocument();
    svc.catalog.list.mockResolvedValue({ specifications: [makeApi({ title: "Back again" })], total: 1, filters: {} });
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Back again")).toBeInTheDocument();
  });

  it("shows the empty versions state until the list services surface the failure", async () => {
    svc.catalog.getVersions.mockResolvedValue([]);
    svc.catalog.getEnvironments.mockResolvedValue([]);
    renderView();
    expect(await screen.findByRole("article", { name: "OpenAPI specification" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Version" })).not.toBeInTheDocument();
    expect(screen.getByText("No environments configured.")).toBeInTheDocument();
    await waitFor(() => expect(svc.catalog.getOpenApiSpec).toHaveBeenCalledWith("a1", undefined));
  });

  it("keeps the catalog usable when the team list fails", async () => {
    svc.teams.listTeamsSummary.mockRejectedValue(codedError("Teams are unavailable"));
    renderList();
    expect(await screen.findByText("Petstore")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^team:/ }));
    const list = await screen.findByRole("listbox", { name: "team" });
    // The list offers the user's own teams and no longer reads the tenant summary (ALY-156 D-09).
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(["Own team"]);
    expect(svc.teams.listTeamsSummary).not.toHaveBeenCalled();
  });

  it("shows the server message when the API or its spec cannot be read", async () => {
    svc.catalog.getBySlug.mockRejectedValue(codedError("You cannot read this API", 403));
    const api = renderView();
    expect(await screen.findByText("You cannot read this API")).toBeInTheDocument();
    expect(screen.queryByText("API not found")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to Catalog" })).toBeInTheDocument();
    api.unmount();

    svc.catalog.getBySlug.mockResolvedValue(makeDetail());
    svc.catalog.getOpenApiSpec.mockRejectedValue(codedError("The specification is not available"));
    renderView();
    expect(await screen.findByText("The specification is not available")).toBeInTheDocument();
  });
});
