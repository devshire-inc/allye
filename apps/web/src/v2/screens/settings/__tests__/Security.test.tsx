import { paletteStore } from "@v2/shell/palette-store";
import { ConfirmProvider } from "@v2/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PasskeyDeviceError } from "@/lib/passkeys";
import { installPasskeyDevice, type FakePasskeyDevice } from "@/test/passkey-device";
import { createTestQueryClient } from "@/test/query-client";
import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { useOAuthGrants } from "../hooks/use-oauth-grants";
import { codedError, makeAuth } from "./harness";
import { authError, cachesDump, dump, makeGrant, OTP_URI, PASSWORD, SECRET } from "./harness-security";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), message: vi.fn() }));
const svc = vi.hoisted(() => ({
  mfa: { getStatus: vi.fn(), disable: vi.fn() },
  oauth: { listGrants: vi.fn(), revokeGrant: vi.fn() },
  bridge: { setupSession: vi.fn(), enroll: vi.fn(), verifyEnrollment: vi.fn(), unenroll: vi.fn() },
  pats: { list: vi.fn() },
  account: { passkeyReauth: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/mfa.service", () => ({ mfaService: svc.mfa }));
vi.mock("@/services/account.service", () => ({ accountService: svc.account }));
vi.mock("@/lib/api/passkeys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/passkeys")>()),
  passkeysEnabled: async () => false,
}));
vi.mock("@/services/oauth.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/oauth.service")>()),
  oauthService: svc.oauth,
}));
vi.mock("@/services/pat.service", () => ({ patService: svc.pats }));
vi.mock("@/lib/api/auth-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/auth-bridge")>()),
  mfaSetupSession: svc.bridge.setupSession,
  mfaEnroll: svc.bridge.enroll,
  mfaVerifyEnrollment: svc.bridge.verifyEnrollment,
  mfaUnenroll: svc.bridge.unenroll,
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderSecurity() {
  return renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
    </ConfirmProvider>,
    { routerProps: { initialEntries: ["/settings?tab=security"] } },
  );
}

async function openEnable(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Enable" }));
  await user.type(await screen.findByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

describe("Security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sudo.requestSudo.mockResolvedValue(true);
    auth.current = makeAuth();
    svc.mfa.getStatus.mockResolvedValue({ enrolled: false });
    svc.bridge.setupSession.mockResolvedValue("setup-ticket");
    svc.mfa.disable.mockResolvedValue(undefined);
    svc.bridge.enroll.mockResolvedValue({ factorId: "factor-1", uri: OTP_URI, secret: SECRET });
    svc.bridge.verifyEnrollment.mockResolvedValue(undefined);
    svc.bridge.unenroll.mockResolvedValue(undefined);
    svc.oauth.listGrants.mockResolvedValue({ items: [], nextCursor: null });
    svc.oauth.revokeGrant.mockResolvedValue(undefined);
    svc.pats.list.mockResolvedValue([]);
    svc.account.passkeyReauth.mockResolvedValue({ done: true });
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enables MFA through the password, QR and code steps", async () => {
    const user = userEvent.setup();
    const refreshUser = vi.fn().mockResolvedValue(undefined);
    auth.current = { ...makeAuth(), refreshUser };
    renderSecurity();
    expect(await screen.findByText("Not configured")).toBeInTheDocument();

    await openEnable(user);
    await waitFor(() => expect(svc.bridge.setupSession).toHaveBeenCalledWith(PASSWORD));
    expect(svc.bridge.enroll).toHaveBeenCalledWith("setup-ticket");
    const dialog = await screen.findByRole("dialog", { name: "Enable Two-Factor Authentication" });
    expect(within(dialog).getByRole("img", { name: "QR code" })).toBeInTheDocument();
    expect(within(dialog).getByTestId("mfa-secret")).toHaveTextContent(SECRET);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();

    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    await user.click(within(dialog).getByRole("button", { name: "I've scanned the QR code" }));
    await user.type(await within(dialog).findByLabelText("6-digit code"), "123456");
    await waitFor(() => expect(svc.bridge.verifyEnrollment).toHaveBeenCalledWith("setup-ticket", "factor-1", "123456"));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Two-factor authentication enabled!"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("Active")).toBeInTheDocument();
    expect(refreshUser).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it("disables MFA with the password and blocks it when the organization requires it", async () => {
    const user = userEvent.setup();
    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    const view = renderSecurity();
    await user.click(await screen.findByRole("button", { name: "Disable" }));
    const dialog = await screen.findByRole("dialog", { name: "Disable Two-Factor Authentication?" });
    await user.type(within(dialog).getByLabelText("Password"), PASSWORD);
    svc.mfa.getStatus.mockResolvedValue({ enrolled: false });
    await user.click(within(dialog).getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(svc.mfa.disable).toHaveBeenCalledWith(PASSWORD));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Two-factor authentication disabled"));
    expect(await screen.findByText("Not configured")).toBeInTheDocument();
    view.unmount();

    auth.current = { ...makeAuth(), tenant: { ...makeAuth().tenant, mfaRequired: true } };
    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    renderSecurity();
    const blocked = await screen.findByRole("button", { name: "Disable" });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveAttribute("title", "Required by your organization");
    expect(screen.getByText("Two-factor authentication is required by your organization.")).toBeInTheDocument();
    await user.click(blocked);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("lists, paginates and revokes connected MCP applications", async () => {
    const user = userEvent.setup();
    svc.oauth.listGrants.mockImplementation((options: { cursor?: string }) =>
      Promise.resolve(
        options.cursor
          ? { items: [makeGrant({ id: "grant-2", clientName: "Cursor", revokedAt: "2026-09-05T10:00:00.000Z" })], nextCursor: null }
          : { items: [makeGrant()], nextCursor: "c1" },
      ),
    );
    renderSecurity();
    const first = await screen.findByTestId("oauth-grant-grant-1");
    expect(within(first).getByText("Claude Desktop")).toBeInTheDocument();
    expect(within(first).getByText("client-1")).toBeInTheDocument();
    expect(within(first).getByText("tasks:read")).toBeInTheDocument();
    expect(within(first).getByText("Active")).toBeInTheDocument();
    expect(svc.oauth.listGrants).toHaveBeenCalledWith({ limit: 50 });

    await user.click(screen.getByRole("button", { name: "Load more" }));
    const second = await screen.findByTestId("oauth-grant-grant-2");
    expect(svc.oauth.listGrants).toHaveBeenCalledWith({ cursor: "c1", limit: 50 });
    expect(within(second).getAllByText("Revoked")).toHaveLength(2); // the status pill and the date row
    expect(within(second).queryByRole("button", { name: /Revoke/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();

    await user.click(within(first).getByRole("button", { name: "Revoke Claude Desktop connection grant-1" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("Revoke MCP connection?");
    await user.click(within(confirm).getByRole("button", { name: "Revoke connection" }));
    await waitFor(() => expect(svc.oauth.revokeGrant).toHaveBeenCalledWith("grant-1"));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("MCP connection revoked"));
    await waitFor(() => expect(within(first).queryByRole("button", { name: /Revoke/ })).not.toBeInTheDocument());
  });

  it("shows the empty state when there are no connected MCP applications", async () => {
    renderSecurity();
    expect(await screen.findByText("No connected MCP applications")).toBeInTheDocument();
  });

  it("does not revoke when the confirmation is cancelled", async () => {
    const user = userEvent.setup();
    svc.oauth.listGrants.mockResolvedValue({ items: [makeGrant()], nextCursor: null });
    renderSecurity();
    await user.click(await screen.findByRole("button", { name: /Revoke Claude Desktop/ }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(svc.oauth.revokeGrant).not.toHaveBeenCalled();
  });

  it("drops a stale grants response that arrives after a newer load", async () => {
    const first = Promise.withResolvers<unknown>();
    svc.oauth.listGrants
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ items: [makeGrant({ id: "grant-new", clientName: "Fresh" })], nextCursor: null });
    const queryClient = createTestQueryClient();
    const { result } = renderHook(() => useOAuthGrants(), {
      wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
    });
    await act(async () => {
      await result.current.loadInitial(); // the newer load
    });
    expect(result.current.grants.map((grant) => grant.clientName)).toEqual(["Fresh"]);
    await act(async () => {
      first.resolve({ items: [makeGrant({ id: "grant-old", clientName: "Stale" })], nextCursor: "old" });
      await first.promise;
    });
    expect(result.current.grants.map((grant) => grant.clientName)).toEqual(["Fresh"]);
    expect(result.current.nextCursor).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("keeps the MFA secret out of toasts, confirms, console and palette recents", async () => {
    const user = userEvent.setup();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    svc.oauth.listGrants.mockResolvedValue({ items: [makeGrant()], nextCursor: null });
    svc.oauth.revokeGrant.mockRejectedValue(codedError("Revoke is offline"));
    svc.bridge.verifyEnrollment.mockRejectedValueOnce(authError("Invalid TOTP code entered"));
    const view = renderSecurity();

    await openEnable(user);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByTestId("mfa-secret")).toHaveTextContent(SECRET);
    expect(document.body.textContent?.split(SECRET).length).toBe(2); // exactly one occurrence, the reveal
    await user.click(within(dialog).getByRole("button", { name: "I've scanned the QR code" }));
    // a bad code: the failure path
    await user.type(within(dialog).getByLabelText("6-digit code"), "000000");
    expect(await within(dialog).findByText("Invalid TOTP code entered")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("6-digit code")).toHaveValue("");
    // back to the QR still shows the secret, only inside the dialog
    await user.click(within(dialog).getByRole("button", { name: "Back to QR code" }));
    expect(within(dialog).getByTestId("mfa-secret")).toHaveTextContent(SECRET);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.textContent).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(PASSWORD);

    // a later step fails and goes through confirm + error surfaces
    await user.click(await screen.findByRole("button", { name: /Revoke Claude Desktop/ }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).not.toContain(SECRET);
    await user.click(within(confirm).getByRole("button", { name: "Revoke connection" }));
    expect(await screen.findByText("Revoke is offline")).toBeInTheDocument();

    // the clipboard path is never used for the secret; a failing copy elsewhere must not leak either
    for (const surface of [
      dump(Object.values(toasts).map((fn) => fn.mock.calls)),
      dump(consoleSpies.map((spy) => spy.mock.calls)),
      JSON.stringify(setItem.mock.calls),
      JSON.stringify(paletteStore.getState()),
      JSON.stringify({ ...localStorage, ...sessionStorage }),
      cachesDump(view.queryClient),
      window.location.href,
    ]) {
      expect(surface).not.toContain(SECRET);
      expect(surface).not.toContain("JBSWY3DP");
      expect(surface).not.toContain(PASSWORD);
    }
  });

  it("keeps the secret and password out of every surface when enrolling fails or sudo is denied", async () => {
    const user = userEvent.setup();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    svc.bridge.enroll.mockRejectedValueOnce(authError("Enroll failed"));
    const view = renderSecurity();
    await openEnable(user);
    expect(await screen.findByText("Enroll failed")).toBeInTheDocument();

    svc.bridge.setupSession.mockRejectedValue(codedError("Re-verify your identity", 403, "SUDO_REQUIRED"));
    sudo.requestSudo.mockResolvedValue(false);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Re-verify your identity")).toBeInTheDocument();
    for (const surface of [
      dump(Object.values(toasts).map((fn) => fn.mock.calls)),
      dump(consoleSpies.map((spy) => spy.mock.calls)),
      cachesDump(view.queryClient),
    ]) {
      expect(surface).not.toContain(SECRET);
      expect(surface).not.toContain(PASSWORD);
    }
  });

  it("locks the setup dialog while the secret is shown and drops it on close", async () => {
    const user = userEvent.setup();
    renderSecurity();
    await openEnable(user);
    await screen.findByTestId("mfa-secret");
    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    expect(screen.getByTestId("mfa-secret")).toHaveTextContent(SECRET);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.textContent).not.toContain(SECRET);
    await user.click(screen.getByRole("button", { name: "Enable" }));
    expect(await screen.findByLabelText("Password")).toHaveValue("");
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it("ignores Esc and outside click while the setup session is being requested", async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => {};
    svc.bridge.setupSession.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderSecurity();
    await openEnable(user);
    await waitFor(() => expect(screen.getByRole("button", { name: "Verifying..." })).toHaveAttribute("aria-disabled", "true"));
    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    finish("setup-ticket");
    expect(await screen.findByTestId("mfa-secret")).toHaveTextContent(SECRET);
  });

  it("removes the unverified factor when the setup is cancelled", async () => {
    const user = userEvent.setup();
    renderSecurity();
    await openEnable(user);
    await screen.findByTestId("mfa-secret");
    expect(svc.bridge.unenroll).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(svc.bridge.unenroll).toHaveBeenCalledWith("setup-ticket", "factor-1"));
    expect(svc.bridge.unenroll).toHaveBeenCalledTimes(1);
  });

  it("removes the unverified factor when the setup is cancelled after bad codes", async () => {
    const user = userEvent.setup();
    svc.bridge.verifyEnrollment.mockRejectedValue(authError("Invalid TOTP code entered"));
    renderSecurity();
    await openEnable(user);
    await user.click(await screen.findByRole("button", { name: "I've scanned the QR code" }));
    await user.type(screen.getByLabelText("6-digit code"), "000000");
    await screen.findByText("Invalid TOTP code entered");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(svc.bridge.unenroll).toHaveBeenCalledWith("setup-ticket", "factor-1"));
    expect(svc.bridge.unenroll).toHaveBeenCalledTimes(1);
  });

  it("keeps the factor after a successful verify and when enrolling itself failed", async () => {
    const user = userEvent.setup();
    const first = renderSecurity();
    await openEnable(user);
    await user.click(await screen.findByRole("button", { name: "I've scanned the QR code" }));
    await user.type(screen.getByLabelText("6-digit code"), "123456");
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Two-factor authentication enabled!"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    first.unmount();
    expect(svc.bridge.unenroll).not.toHaveBeenCalled();

    svc.bridge.enroll.mockRejectedValue(authError("Enroll failed"));
    renderSecurity();
    await openEnable(user);
    await screen.findByText("Enroll failed");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(svc.bridge.unenroll).not.toHaveBeenCalled();
  });

  it("swallows a failing factor cleanup without a toast or console output and still closes", async () => {
    const user = userEvent.setup();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    svc.bridge.unenroll.mockRejectedValue(authError("Cleanup boom"));
    renderSecurity();
    await openEnable(user);
    await screen.findByTestId("mfa-secret");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(svc.bridge.unenroll).toHaveBeenCalledTimes(1));
    expect(dump(Object.values(toasts).map((fn) => fn.mock.calls))).not.toContain("Cleanup boom");
    expect(toasts.error).not.toHaveBeenCalled();
    expect(dump(consoleSpies.map((spy) => spy.mock.calls))).not.toContain(SECRET);
    expect(dump(consoleSpies.map((spy) => spy.mock.calls))).not.toContain("Cleanup boom");
  });

  it("a wrong enrollment code keeps the ticket and factor, and the next code reuses them", async () => {
    const user = userEvent.setup();
    svc.bridge.verifyEnrollment.mockRejectedValueOnce(codedError("x", 401, "MFA_CODE_INVALID"));
    renderSecurity();
    await openEnable(user);
    await user.click(await screen.findByRole("button", { name: "I've scanned the QR code" }));
    await user.type(screen.getByLabelText("6-digit code"), "000000");
    expect(await screen.findByText("Invalid code. Please try again.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("6-digit code")).toHaveValue(""));

    await user.type(screen.getByLabelText("6-digit code"), "123456");
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Two-factor authentication enabled!"));
    expect(svc.bridge.setupSession).toHaveBeenCalledTimes(1);
    expect(svc.bridge.enroll).toHaveBeenCalledTimes(1);
    expect(svc.bridge.verifyEnrollment).toHaveBeenNthCalledWith(2, "setup-ticket", "factor-1", "123456");
  });

  it("an expired ticket returns to the password step with the expired message and no cleanup call", async () => {
    const user = userEvent.setup();
    svc.bridge.verifyEnrollment.mockRejectedValueOnce(codedError("x", 401, "MFA_TICKET_INVALID"));
    renderSecurity();
    await openEnable(user);
    await user.click(await screen.findByRole("button", { name: "I've scanned the QR code" }));
    await user.type(screen.getByLabelText("6-digit code"), "000000");
    expect(await screen.findByText("Your verification session expired. Sign in again.")).toBeInTheDocument();
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SECRET);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(svc.bridge.unenroll).not.toHaveBeenCalled();
  });

  it("never stores a Supabase token or the setup ticket in web storage", async () => {
    const user = userEvent.setup();
    renderSecurity();
    await openEnable(user);
    await screen.findByTestId("mfa-secret");
    expect(dump([Object.entries(sessionStorage), Object.entries(localStorage)])).not.toMatch(/supabase|setup-ticket/);
  });

  describe("with a passkey", () => {
    const REMINDER = "Your passkeys still work. Check them in Settings > Security and remove those of lost devices and any you did not add.";
    const passkey = (dialog: HTMLElement) => within(dialog).findByRole("button", { name: "Use your passkey" });
    let device: FakePasskeyDevice;
    beforeEach(() => {
      device = installPasskeyDevice();
    });
    afterEach(() => {
      device.remove();
      Reflect.deleteProperty(window, "electronAPI");
    });
    const required = () => ({ ...makeAuth(), tenant: { ...makeAuth().tenant, mfaRequired: true } });

    it("turns the authenticator off after a confirmation with it, without a password", async () => {
      const user = userEvent.setup();
      svc.mfa.getStatus.mockResolvedValue({ enrolled: true, passkeys: 1 });
      renderSecurity();
      await user.click(await screen.findByRole("button", { name: "Disable" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByLabelText("Password")).toBeInTheDocument();
      await user.click(await passkey(dialog));
      await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Two-factor authentication disabled"));
      expect(svc.mfa.disable.mock.calls).toEqual([[]]);
      expect(svc.account.passkeyReauth.mock.invocationCallOrder[0]).toBeLessThan(svc.mfa.disable.mock.invocationCallOrder[0]);
    });

    it("a cancelled one turns nothing off, and the password still does", async () => {
      const user = userEvent.setup();
      svc.mfa.getStatus.mockResolvedValue({ enrolled: true, passkeys: 1 });
      svc.account.passkeyReauth.mockRejectedValueOnce(new PasskeyDeviceError("cancelled"));
      renderSecurity();
      await user.click(await screen.findByRole("button", { name: "Disable" }));
      const dialog = await screen.findByRole("dialog");
      await user.click(await passkey(dialog));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("No passkey was used.");
      expect(await passkey(dialog)).toHaveFocus();
      expect(svc.mfa.disable).not.toHaveBeenCalled();
      await user.type(within(dialog).getByLabelText("Password"), PASSWORD);
      await user.click(within(dialog).getByRole("button", { name: "Disable" }));
      await waitFor(() => expect(svc.mfa.disable).toHaveBeenCalledWith(PASSWORD));
    });

    it("in an organization that requires two steps the authenticator can be turned off while a passkey stays", async () => {
      auth.current = required();
      svc.mfa.getStatus.mockResolvedValue({ enrolled: true, passkeys: 1 });
      renderSecurity();
      const disable = await screen.findByRole("button", { name: "Disable" });
      expect(disable).not.toHaveAttribute("aria-disabled", "true");
      expect(disable).toBeEnabled();
    });

    it("starts the set-up of an authenticator after a confirmation with it, and reminds of the passkeys at the end", async () => {
      const user = userEvent.setup();
      svc.mfa.getStatus.mockResolvedValue({ enrolled: false, passkeys: 2 });
      renderSecurity();
      await user.click(await screen.findByRole("button", { name: "Enable" }));
      const dialog = await screen.findByRole("dialog");
      await user.click(await passkey(dialog));
      await user.click(await screen.findByRole("button", { name: "I've scanned the QR code" }));
      expect(svc.bridge.setupSession.mock.calls).toEqual([[]]);
      await user.type(screen.getByLabelText("6-digit code"), "123456");
      await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Two-factor authentication enabled!"));
      expect(await screen.findByText(new RegExp(REMINDER.replace(/[.]/g, "\\.")))).toBeInTheDocument();
      expect(document.body.textContent).not.toContain(SECRET);
      await user.click(screen.getByRole("button", { name: "Done" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(svc.bridge.unenroll).not.toHaveBeenCalled();
    });

    it("the set-up asks for nothing else when the passkey is the only proof", async () => {
      const user = userEvent.setup();
      auth.current = required();
      svc.mfa.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1, passkeyOnly: true });
      renderSecurity();
      await user.click(await screen.findByRole("button", { name: "Enable" }));
      const dialog = await screen.findByRole("dialog");
      expect(await passkey(dialog)).toBeInTheDocument();
      expect(within(dialog).queryByLabelText("Password")).not.toBeInTheDocument();
    });

    it.each(["the desktop app", "a browser without passkeys"])("in %s the set-up says where to do it when the passkey is the only proof", async (where) => {
      if (where === "the desktop app") Object.assign(window, { electronAPI: {} });
      else device.remove();
      const user = userEvent.setup();
      svc.mfa.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1, passkeyOnly: true });
      renderSecurity();
      await user.click(await screen.findByRole("button", { name: "Enable" }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveAccessibleDescription(
        "Your organization requires two-step verification. Do this in a browser where you can use your passkey, or add an authenticator app there first.",
      );
      expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
      expect(within(dialog).queryByLabelText("Password")).not.toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: /Continue|Cancel|passkey/ })).not.toBeInTheDocument();
    });

    it("the desktop app keeps the password only", async () => {
      Object.assign(window, { electronAPI: {} });
      const user = userEvent.setup();
      svc.mfa.getStatus.mockResolvedValue({ enrolled: true, passkeys: 1 });
      renderSecurity();
      await user.click(await screen.findByRole("button", { name: "Disable" }));
      expect(within(await screen.findByRole("dialog")).queryByRole("button", { name: "Use your passkey" })).not.toBeInTheDocument();
    });
  });
});
