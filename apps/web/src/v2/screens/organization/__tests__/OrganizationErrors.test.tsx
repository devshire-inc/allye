import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import OrganizationScreen from "../OrganizationScreen";
import { codedError, makeTenant } from "./harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({ getTenant: vi.fn(), updateTenant: vi.fn(), updateMfa: vi.fn() }));
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/organization.service", () => ({ organizationService: svc }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderOrg() {
  return renderWithProviders(
    <ConfirmProvider>
      <OrganizationScreen />
    </ConfirmProvider>,
  );
}

async function editName(value: string) {
  await userEvent.click(await screen.findByRole("button", { name: "Edit name" }));
  await userEvent.clear(screen.getByRole("textbox", { name: "Name" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), `${value}{Enter}`);
}

describe("Organization errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.current = roleAuth("admin");
    sudo.requestSudo.mockResolvedValue(true);
    svc.getTenant.mockResolvedValue(makeTenant());
  });

  it("shows the server message when the tenant query rejects", async () => {
    svc.getTenant.mockRejectedValue(codedError("Tenant store is offline"));
    renderOrg();
    expect(await screen.findByText("Tenant store is offline")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    svc.getTenant.mockResolvedValue(makeTenant());
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Edit name" })).toBeInTheDocument();
  });

  it("rolls back and shows the server message once when the tenant update fails", async () => {
    let reject!: (e: unknown) => void;
    svc.updateTenant.mockReturnValue(new Promise((_, r) => (reject = r)));
    renderOrg();
    await editName("Acme");
    // The optimistic value is on screen before the failure arrives.
    expect(screen.getByRole("button", { name: "Edit name" })).toHaveTextContent("Acme");
    reject(codedError("Name already taken"));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Name already taken", expect.anything()));
    expect(toasts.error).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit name" })).toHaveTextContent("Acme Dev"));
  });

  it("shows the server message when the MFA update fails", async () => {
    svc.updateMfa.mockRejectedValue(codedError("MFA cannot be enforced yet"));
    renderOrg();
    const toggle = await screen.findByRole("switch", { name: "Require two-factor authentication" });
    await userEvent.click(toggle);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("MFA cannot be enforced yet", expect.anything()));
    await waitFor(() => expect(toggle).toBeEnabled());
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
  });

  it("names the missing permission on a 403", async () => {
    const message = "Only owners with organization:manage can edit the organization";
    svc.updateTenant.mockRejectedValue(codedError(message, 403, "MISSING_PERMISSION"));
    renderOrg();
    await editName("Acme");
    // toUserError shows the server's own 403 text verbatim as the detail (it does not read `details.required`
    // when the server sends a message): the mechanism is OE2's, with the 403 text asserted exactly.
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ description: message })));
    expect(toasts.error).toHaveBeenCalledTimes(1);
  });

  it("shows the generic message and logs an unexpected error", async () => {
    svc.updateTenant.mockRejectedValue(new Error("boom"));
    renderOrg();
    await editName("Acme");
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(toasts.error.mock.calls[0]![0]).not.toContain("boom");
    expect(logger.error).toHaveBeenCalled();
  });

  describe("SUDO_REQUIRED", () => {
    const cases = [
      {
        name: "the tenant update",
        mock: () => svc.updateTenant,
        ok: () => makeTenant({ name: "Acme" }),
        act: async () => editName("Acme"),
      },
      {
        name: "the MFA toggle",
        mock: () => svc.updateMfa,
        ok: () => makeTenant({ mfaRequired: true }),
        act: async () => userEvent.click(await screen.findByRole("switch", { name: "Require two-factor authentication" })),
      },
    ];

    it.each(cases)("re-verifies and retries each Organization mutation once on SUDO_REQUIRED", async (c) => {
      const mutation = c.mock();
      mutation.mockRejectedValueOnce(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
      mutation.mockResolvedValueOnce(c.ok());
      renderOrg();
      await c.act();
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(toasts.success).toHaveBeenCalled());
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it.each(cases)("shows the server message and rolls back when sudo is cancelled ($name)", async (c) => {
      const mutation = c.mock();
      mutation.mockRejectedValue(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
      sudo.requestSudo.mockResolvedValue(false);
      renderOrg();
      await c.act();
      await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Re-verify your identity", expect.anything()));
      expect(mutation).toHaveBeenCalledTimes(1);
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Edit name" })).toHaveTextContent("Acme Dev");
        expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      });
    });
  });
});
