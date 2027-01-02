import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import OrganizationScreen from "../OrganizationScreen";
import { makeTenant } from "./harness";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const svc = vi.hoisted(() => ({ getTenant: vi.fn(), updateTenant: vi.fn(), updateMfa: vi.fn() }));

const passkeys = vi.hoisted(() => ({ enabled: vi.fn() }));
vi.mock("@/lib/api/passkeys", () => ({ passkeysEnabled: passkeys.enabled }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn().mockResolvedValue(true) }) }));
vi.mock("@/services/organization.service", () => ({ organizationService: svc }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

const PAGE_GRID = 'div.pointer-events-none[data-tone="b"]';
const pageGrid = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(PAGE_GRID)).filter((el) => el.style.backgroundSize === "22px 22px");

function renderOrg() {
  return renderWithProviders(
    <ConfirmProvider>
      <OrganizationScreen />
    </ConfirmProvider>,
  );
}

describe("Organization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    passkeys.enabled.mockResolvedValue(false);
    env.mobile = false;
    auth.current = roleAuth("admin");
    svc.getTenant.mockResolvedValue(makeTenant());
  });

  it("shows Access Denied naming organization:manage without the permission", async () => {
    auth.current = roleAuth("viewer");
    renderOrg();
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("data-access-outcome", "access-denied");
    expect(status).toHaveTextContent("Access Denied");
    expect(status).toHaveTextContent("organization:manage");
    expect(screen.queryByRole("heading", { name: /organization_/ })).not.toBeInTheDocument();
    await Promise.resolve();
    expect(svc.getTenant).not.toHaveBeenCalled();
  });

  it("draws the page grid inside the inner scroll wrapper on desktop and none on phones (ALY-130 AC-09)", async () => {
    const view = renderOrg();
    await screen.findByRole("region", { name: "Organization Info" });
    const grids = pageGrid(view.container);
    expect(grids).toHaveLength(1);
    expect(grids[0]).toHaveClass("-z-10");
    expect(grids[0].parentElement).toHaveClass("relative", "isolate", "min-h-full");
    view.unmount();

    env.mobile = true;
    const phone = renderOrg();
    await screen.findByRole("region", { name: "Organization Info" });
    expect(pageGrid(phone.container)).toHaveLength(0);
  });

  it("renders the Organization Info and Security cards", async () => {
    renderOrg();
    expect(await screen.findByRole("region", { name: "Organization Info" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Security" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("organization_");
    expect(screen.getByText("$ org / organization")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Edit name" })).toHaveTextContent("Acme Dev");
    expect(screen.getByRole("button", { name: "Edit description" })).toHaveTextContent("Organization teste");
  });

  it("shows skeletons while the tenant loads", async () => {
    svc.getTenant.mockReturnValue(new Promise(() => {}));
    renderOrg();
    expect(await screen.findByRole("status", { name: "Loading organization" })).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit name" })).not.toBeInTheDocument();
  });

  it("edits the name inline and saves on Enter", async () => {
    svc.updateTenant.mockResolvedValue(makeTenant({ name: "Acme" }));
    renderOrg();
    await userEvent.click(await screen.findByRole("button", { name: "Edit name" }));
    const input = screen.getByRole("textbox", { name: "Name" });
    expect(input).toHaveValue("Acme Dev");
    await userEvent.clear(input);
    await userEvent.type(input, "Acme{Enter}");
    await waitFor(() => expect(svc.updateTenant).toHaveBeenCalledWith({ name: "Acme" }));
    expect(await screen.findByRole("button", { name: "Edit name" })).toHaveTextContent("Acme");
  });

  it("cancels an inline edit on Escape", async () => {
    renderOrg();
    await userEvent.click(await screen.findByRole("button", { name: "Edit name" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "xx{Escape}");
    expect(screen.getByRole("button", { name: "Edit name" })).toHaveTextContent("Acme Dev");
    expect(svc.updateTenant).not.toHaveBeenCalled();
  });

  it("edits the description inline and shows No description when empty", async () => {
    svc.getTenant.mockResolvedValue(makeTenant({ description: undefined }));
    svc.updateTenant.mockResolvedValue(makeTenant({ description: "Hello" }));
    renderOrg();
    const row = await screen.findByRole("button", { name: "Edit description" });
    expect(row).toHaveTextContent("No description");
    await userEvent.click(row);
    await userEvent.type(screen.getByRole("textbox", { name: "Description" }), "Hello");
    await userEvent.click(screen.getByRole("button", { name: "Save description" }));
    await waitFor(() => expect(svc.updateTenant).toHaveBeenCalledWith({ description: "Hello" }));
  });

  it("shows the saved value immediately and clears the override when data catches up", async () => {
    let resolve!: (t: ReturnType<typeof makeTenant>) => void;
    svc.updateTenant.mockReturnValue(new Promise((r) => (resolve = r)));
    renderOrg();
    await userEvent.click(await screen.findByRole("button", { name: "Edit name" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Name" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Acme{Enter}");
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit name" })).toHaveTextContent("Acme");
    resolve(makeTenant({ name: "Acme Inc" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit name" })).toHaveTextContent("Acme Inc"));
  });

  it("shows a saving spinner and the success toast", async () => {
    let resolve!: (t: ReturnType<typeof makeTenant>) => void;
    svc.updateTenant.mockReturnValue(new Promise((r) => (resolve = r)));
    renderOrg();
    await userEvent.click(await screen.findByRole("button", { name: "Edit name" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "!{Enter}");
    expect(await screen.findByRole("status", { name: "Saving name" })).toBeInTheDocument();
    resolve(makeTenant({ name: "Acme Dev!" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Organization info updated"));
    expect(screen.queryByRole("status", { name: "Saving name" })).not.toBeInTheDocument();
  });

  it("toggles the MFA requirement and disables the switch while pending", async () => {
    let resolve!: (t: ReturnType<typeof makeTenant>) => void;
    svc.updateMfa.mockReturnValue(new Promise((r) => (resolve = r)));
    renderOrg();
    const toggle = await screen.findByRole("switch", { name: "Require two-factor authentication" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await userEvent.click(toggle);
    await waitFor(() => expect(svc.updateMfa).toHaveBeenCalledWith({ mfa_required: true }));
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "true");
    resolve(makeTenant({ mfaRequired: true }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("MFA settings updated"));
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  it("asks before turning MFA off on phones and keeps a touch-sized switch", async () => {
    env.mobile = true;
    svc.getTenant.mockResolvedValue(makeTenant({ mfaRequired: true }));
    svc.updateMfa.mockResolvedValue(makeTenant({ mfaRequired: false }));
    renderOrg();
    const toggle = await screen.findByRole("switch", { name: "Require two-factor authentication" });
    expect(toggle.parentElement).toHaveClass("min-h-ay-52");
    await userEvent.click(toggle);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(svc.updateMfa).not.toHaveBeenCalled();
    await userEvent.click(toggle);
    await userEvent.click(await screen.findByRole("button", { name: "Stop requiring 2FA" }));
    await waitFor(() => expect(svc.updateMfa).toHaveBeenCalledWith({ mfa_required: false }));
  });

  it("says that a passkey is enough where the server has them", async () => {
    passkeys.enabled.mockResolvedValue(true);
    renderOrg();
    expect(
      await screen.findByText("When enabled, all users must set up MFA to access the workspace. An authenticator app or a passkey is enough."),
    ).toBeInTheDocument();
  });

  it("shows the card descriptions", async () => {
    renderOrg();
    expect(await screen.findByText("Basic information about your organization")).toBeInTheDocument();
    expect(screen.getByText("Authentication and security settings")).toBeInTheDocument();
    expect(screen.getByText("When enabled, all users must set up MFA to access the workspace.")).toBeInTheDocument();
  });
});
