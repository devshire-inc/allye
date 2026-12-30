import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import ApiCatalogScreen from "../ApiCatalogScreen";
import { makeApi, setViewport } from "./harness";
import { makeImportResult, makeSpecFile } from "./harness-import";
import { LocationProbe } from "./LocationProbe";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { list: vi.fn(), importFromFile: vi.fn() }, teams: { listTeamsSummary: vi.fn() } }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("@/services/team.service", () => ({ teamService: svc.teams }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

beforeEach(() => {
  vi.clearAllMocks();
  sudo.requestSudo.mockResolvedValue(true);
  localStorage.clear();
  setViewport(true);
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  svc.catalog.list.mockResolvedValue({ specifications: [makeApi()], total: 1, filters: {} });
  svc.catalog.importFromFile.mockResolvedValue(makeImportResult({ slug: "new-api", title: "New API", version: "3.0.0" }));
  svc.teams.listTeamsSummary.mockResolvedValue([]);
});

describe("ImportWizard from the catalog list", () => {
  it("imports a spec from the catalog list and opens it", async () => {
    renderWithProviders(
      <ConfirmProvider>
        <ApiCatalogScreen />
        <LocationProbe />
      </ConfirmProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Import API" }));
    await userEvent.upload(await screen.findByLabelText("OpenAPI file"), makeSpecFile());
    const validate = screen.getByRole("button", { name: /Validate & Preview/ });
    await waitFor(() => expect(validate).toBeEnabled());
    await userEvent.click(validate);
    await userEvent.click(await screen.findByRole("button", { name: "Import API" }));
    await userEvent.click(await screen.findByRole("button", { name: "View Documentation" }));
    expect(toasts.success).toHaveBeenCalledWith("New API v3.0.0 imported successfully");
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/new-api");
    await waitFor(() => expect(screen.queryByText("Import API Specification")).not.toBeInTheDocument());
  });
});
