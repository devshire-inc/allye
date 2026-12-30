import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { roleAuth } from "@v2/access/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { codedError, makeDetail, makeVersion, PETSTORE_SPEC } from "./harness";
import { renderEdit } from "./harness-edit";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { getBySlug: vi.fn(), getVersions: vi.fn(), getOpenApiSpec: vi.fn(), update: vi.fn() } }));
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

async function save() {
  renderEdit();
  await userEvent.click(await screen.findByRole("button", { name: "Save Changes" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "Test User" } };
  sudo.requestSudo.mockResolvedValue(true);
  svc.catalog.getBySlug.mockResolvedValue(makeDetail());
  svc.catalog.getVersions.mockResolvedValue([makeVersion()]);
  svc.catalog.getOpenApiSpec.mockResolvedValue(PETSTORE_SPEC);
});

describe("API Catalog edit errors", () => {
  it("names the missing permission when saving an API is forbidden", async () => {
    const message = "Missing permission api_catalog:update";
    svc.catalog.update.mockRejectedValue(codedError(message, 403, "MISSING_PERMISSION"));
    await save();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ description: message })));
    expect(toasts.error).toHaveBeenCalledTimes(1);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("shows the server message when saving an API fails", async () => {
    svc.catalog.update.mockRejectedValue(codedError("Title already in use"));
    await save();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Title already in use", expect.anything()));
    expect(toasts.error).toHaveBeenCalledTimes(1);
  });

  it("shows the server message when the API cannot be read", async () => {
    svc.catalog.getBySlug.mockRejectedValue(codedError("API is archived", 410));
    renderEdit();
    expect(await screen.findByText("API is archived")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to Catalog" })).toBeInTheDocument();
  });

  it("shows the generic message and logs an unexpected error", async () => {
    svc.catalog.update.mockRejectedValue(new Error("boom"));
    await save();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(toasts.error.mock.calls[0]![0]).not.toContain("boom");
    expect(logger.error).toHaveBeenCalled();
  });

  it("re-verifies and retries the update once on SUDO_REQUIRED", async () => {
    svc.catalog.update.mockRejectedValueOnce(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
    svc.catalog.update.mockResolvedValueOnce(makeDetail());
    await save();
    await waitFor(() => expect(svc.catalog.update).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("API updated successfully"));
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("shows the server message when sudo is cancelled", async () => {
    svc.catalog.update.mockRejectedValue(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
    sudo.requestSudo.mockResolvedValue(false);
    await save();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Re-verify your identity", expect.anything()));
    expect(svc.catalog.update).toHaveBeenCalledTimes(1);
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
  });
});
