import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import ApiCatalogManageScreen from "../ApiCatalogManageScreen";
import { codedError, setViewport } from "./harness";
import { makeManageApis } from "./harness-manage";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { list: vi.fn(), delete: vi.fn(), update: vi.fn() }, teams: { listTeamsSummary: vi.fn() } }));
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("@/services/team.service", () => ({ teamService: svc.teams }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));
vi.mock("../ImportWizard", () => ({ ImportWizard: () => null }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderManage() {
  setViewport(true);
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(
    <ConfirmProvider>
      <ApiCatalogManageScreen />
    </ConfirmProvider>,
  );
}

async function select(...titles: string[]) {
  await screen.findByText("Petstore");
  for (const title of titles) await userEvent.click(screen.getByRole("checkbox", { name: `Select ${title}` }));
}

async function bulkDelete() {
  await userEvent.click(within(screen.getByRole("toolbar", { name: "Selection" })).getByRole("button", { name: "Delete" }));
  await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
}

const changeStatus = () => userEvent.selectOptions(screen.getByRole("combobox", { name: "Change status" }), "retired");

async function deleteRow() {
  await userEvent.click(screen.getByRole("button", { name: "Actions for Petstore" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  svc.catalog.list.mockResolvedValue({ specifications: makeManageApis(), total: 3, filters: {} });
  svc.catalog.delete.mockResolvedValue(undefined);
  svc.catalog.update.mockResolvedValue({});
  svc.teams.listTeamsSummary.mockResolvedValue([]);
  sudo.requestSudo.mockResolvedValue(true);
});

describe("API Catalog manage errors", () => {
  it("shows the real outcome of a partial bulk status change", async () => {
    svc.catalog.update.mockImplementation(async (id: string) => {
      if (id === "a2") throw codedError("Billing is locked");
      return {};
    });
    renderManage();
    await select("Petstore", "Billing");
    await changeStatus();
    await waitFor(() => expect(toasts.warning).toHaveBeenCalledWith("1 of 2 APIs done, 1 failed"));
    expect(toasts.success).not.toHaveBeenCalled();
    // Only the failed row stays selected.
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select Billing" })).toBeChecked();
  });

  it("shows the server message when every bulk status change fails", async () => {
    svc.catalog.update.mockRejectedValue(codedError("Status change not allowed"));
    renderManage();
    await select("Petstore", "Billing");
    await changeStatus();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Status change not allowed", expect.anything()));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(screen.getByText("2 selected")).toBeInTheDocument();
  });

  it("shows the server message for a failed delete and the real outcome of a partial bulk delete", async () => {
    svc.catalog.delete.mockRejectedValueOnce(codedError("API is in use"));
    const row = renderManage();
    await screen.findByText("Petstore");
    await deleteRow();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("API is in use", expect.anything()));
    expect(toasts.success).not.toHaveBeenCalled();
    row.unmount();

    vi.clearAllMocks();
    svc.catalog.list.mockResolvedValue({ specifications: makeManageApis(), total: 3, filters: {} });
    svc.teams.listTeamsSummary.mockResolvedValue([]);
    svc.catalog.delete.mockImplementation(async (id: string) => {
      if (id === "a1") throw codedError("Petstore is in use");
    });
    renderManage();
    await select("Petstore", "Billing");
    await bulkDelete();
    await waitFor(() => expect(toasts.warning).toHaveBeenCalledWith("1 of 2 APIs done, 1 failed"));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select Petstore" })).toBeChecked();
  });

  it("names the missing permission when deleting is forbidden", async () => {
    const message = "Missing permission api_catalog:delete";
    svc.catalog.delete.mockRejectedValue(codedError(message, 403, "MISSING_PERMISSION"));
    renderManage();
    await select("Petstore");
    await bulkDelete();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ description: message })));
    expect(toasts.error).toHaveBeenCalledTimes(1);
  });

  it("shows the server message when the catalog list rejects", async () => {
    svc.catalog.list.mockRejectedValue(codedError("Catalog unavailable"));
    renderManage();
    expect(await screen.findByText("Catalog unavailable")).toBeInTheDocument();
  });

  it("shows the generic message and logs an unexpected error", async () => {
    svc.catalog.delete.mockRejectedValue(new Error("boom"));
    renderManage();
    await screen.findByText("Petstore");
    await deleteRow();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(toasts.error.mock.calls[0]![0]).not.toContain("boom");
    expect(logger.error).toHaveBeenCalled();
  });

  describe("SUDO_REQUIRED", () => {
    const sudoError = () => codedError("Re-verify your identity", 403, "SUDO_REQUIRED");
    const cases = [
      { name: "delete", mock: () => svc.catalog.delete, act: async () => { await screen.findByText("Petstore"); await deleteRow(); } },
      { name: "bulk delete", mock: () => svc.catalog.delete, act: async () => { await select("Petstore"); await bulkDelete(); } },
      { name: "bulk status", mock: () => svc.catalog.update, act: async () => { await select("Petstore"); await changeStatus(); } },
    ];

    it.each(cases)("re-verifies and retries the API Catalog mutation once on SUDO_REQUIRED ($name)", async (c) => {
      const mutation = c.mock();
      mutation.mockRejectedValueOnce(sudoError());
      mutation.mockResolvedValueOnce(undefined);
      renderManage();
      await c.act();
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(toasts.success).toHaveBeenCalled());
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it.each(cases)("shows the server message when sudo is cancelled ($name)", async (c) => {
      const mutation = c.mock();
      mutation.mockRejectedValue(sudoError());
      sudo.requestSudo.mockResolvedValue(false);
      renderManage();
      await c.act();
      await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Re-verify your identity", expect.anything()));
      expect(mutation).toHaveBeenCalledTimes(1);
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    });
  });

  it("asks for sudo once for a whole batch that is refused", async () => {
    svc.catalog.delete.mockRejectedValue(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
    sudo.requestSudo.mockResolvedValue(false);
    renderManage();
    await select("Petstore", "Billing", "Orders");
    await bulkDelete();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    expect(svc.catalog.delete).toHaveBeenCalledTimes(3);
  });
});
