import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfirmProvider } from "@v2/ui";
import { roleAuth } from "@v2/access/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import ApiCatalogManageScreen from "../ApiCatalogManageScreen";
import { setViewport } from "./harness";
import { makeManageApis } from "./harness-manage";
import { LocationProbe } from "./LocationProbe";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { list: vi.fn(), delete: vi.fn(), update: vi.fn() }, teams: { listTeamsSummary: vi.fn() } }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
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

type Role = Parameters<typeof roleAuth>[0];

function renderManage(role: Role = "admin", mobile = false) {
  env.mobile = mobile;
  setViewport(!mobile);
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(
    <ConfirmProvider>
      <ApiCatalogManageScreen />
      <LocationProbe />
    </ConfirmProvider>,
  );
}

const lastRequest = () => svc.catalog.list.mock.calls.at(-1)?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  svc.catalog.list.mockResolvedValue({ specifications: makeManageApis(), total: 3, filters: {} });
  svc.catalog.delete.mockResolvedValue(undefined);
  svc.catalog.update.mockResolvedValue({});
  svc.teams.listTeamsSummary.mockResolvedValue([
    { id: "team-own", name: "Own team", prefix: "OWN" },
    { id: "team-other", name: "Other team", prefix: "OTH" },
  ]);
  sudo.requestSudo.mockResolvedValue(true);
});

afterEach(() => localStorage.clear());

describe("API Catalog manage", () => {
  it("shows the manage header and the gated Import button", async () => {
    const admin = renderManage("admin");
    await screen.findByText("Petstore");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("manage_apis");
    expect(screen.getByText("3 total")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import API" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to the catalog" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog");
    admin.unmount();

    renderManage("viewer");
    await screen.findByText("Petstore");
    expect(screen.queryByRole("button", { name: "Import API" })).not.toBeInTheDocument();
  });

  it("filters the managed APIs", async () => {
    renderManage();
    await screen.findByText("Petstore");
    expect(lastRequest()).toEqual({});
    await userEvent.type(screen.getByRole("textbox", { name: "Search APIs" }), "pet");
    await waitFor(() => expect(lastRequest()).toEqual({ query: "pet" }));
    await userEvent.click(screen.getByRole("button", { name: /^status:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Draft" }));
    await waitFor(() => expect(lastRequest()).toEqual({ query: "pet", status: ["draft"] }));
    await userEvent.click(screen.getByRole("button", { name: /^team:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Other team" }));
    await waitFor(() => expect(lastRequest()).toEqual({ query: "pet", status: ["draft"], teamId: "team-other" }));
    await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(lastRequest()).toEqual({}));
  });

  it("selects rows and shows the selection bar", async () => {
    renderManage();
    await screen.findByText("Petstore");
    expect(screen.queryByRole("toolbar", { name: "Selection" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Petstore" }));
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).getByText("1 selected")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    expect(within(bar).getByText("3 selected")).toBeInTheDocument();
    await userEvent.click(within(bar).getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("toolbar", { name: "Selection" })).not.toBeInTheDocument();
  });

  it("changes the status of the selected APIs", async () => {
    renderManage();
    await screen.findByText("Petstore");
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Petstore" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Billing" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Change status" }), "retired");
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Updated 2 APIs to Retired"));
    expect(svc.catalog.update).toHaveBeenCalledWith("a1", { lifecycle_status: "retired" });
    expect(svc.catalog.update).toHaveBeenCalledWith("a2", { lifecycle_status: "retired" });
    expect(screen.queryByRole("toolbar", { name: "Selection" })).not.toBeInTheDocument();
  });

  it("deletes the selected APIs after confirming", async () => {
    renderManage();
    await screen.findByText("Petstore");
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Petstore" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Billing" }));
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    await userEvent.click(within(bar).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete 2 APIs?")).toBeInTheDocument();
    expect(svc.catalog.delete).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Deleted 2 APIs"));
    expect(svc.catalog.delete.mock.calls.map((c) => c[0])).toEqual(["a1", "a2"]);
    expect(screen.queryByRole("toolbar", { name: "Selection" })).not.toBeInTheDocument();
  });

  it("offers the row actions per permission and owner", async () => {
    // member: update (not delete) and manage-less, so Edit only on the own-team API.
    const member = renderManage("member");
    await screen.findByText("Petstore");
    await userEvent.click(screen.getByRole("button", { name: "Actions for Petstore" }));
    expect(await screen.findByRole("menuitem", { name: "View Docs" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Delete" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Actions for Orders" }));
    expect(await screen.findByRole("menuitem", { name: "View Docs" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Edit" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    member.unmount();

    renderManage("admin");
    await screen.findByText("Orders");
    await userEvent.click(screen.getByRole("button", { name: "Actions for Orders" }));
    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/orders/edit");
  });

  it("deletes one API after confirming", async () => {
    renderManage();
    await screen.findByText("Petstore");
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Petstore" }));
    await userEvent.click(screen.getByRole("button", { name: "Actions for Petstore" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete API?")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(svc.catalog.delete).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Actions for Petstore" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Petstore deleted"));
    expect(svc.catalog.delete).toHaveBeenCalledTimes(1);
    expect(svc.catalog.delete).toHaveBeenCalledWith("a1");
    expect(screen.queryByRole("toolbar", { name: "Selection" })).not.toBeInTheDocument();
  });

  it("shows the mobile list and action bar", async () => {
    renderManage("admin", true);
    await screen.findByText("Petstore");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "APIs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import API" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Petstore" }));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Petstore" }));
    expect(await screen.findByRole("menuitem", { name: "View Docs" })).toBeInTheDocument();
  });

  it("opens the imported API", async () => {
    renderManage();
    await userEvent.click(await screen.findByRole("button", { name: "Import API" }));
    await userEvent.click(await screen.findByRole("button", { name: "finish import" }));
    expect(toasts.success).toHaveBeenCalledWith("New API v2.0.0 imported successfully");
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/new-api");
  });
});
