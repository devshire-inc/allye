import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OAuthGrantsError } from "@/services/oauth.service";
import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { codedError, makeAuth, sudoRequiredError } from "./harness";
import { authError, makeGrant, OTP_URI, PASSWORD, SECRET } from "./harness-security";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), message: vi.fn() }));
const svc = vi.hoisted(() => ({
  mfa: { getStatus: vi.fn(), disable: vi.fn() },
  oauth: { listGrants: vi.fn(), revokeGrant: vi.fn() },
  bridge: { setupSession: vi.fn(), enroll: vi.fn(), verifyEnrollment: vi.fn(), unenroll: vi.fn() },
  pats: { list: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/mfa.service", () => ({ mfaService: svc.mfa }));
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

async function submitEnablePassword(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Enable" }));
  await user.type(await screen.findByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

async function toCodeStep(user: ReturnType<typeof userEvent.setup>) {
  await submitEnablePassword(user);
  await user.click(await screen.findByRole("button", { name: "I've scanned the QR code" }));
}

async function submitDisable(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Disable" }));
  const dialog = await screen.findByRole("dialog", { name: "Disable Two-Factor Authentication?" });
  await user.type(within(dialog).getByLabelText("Password"), PASSWORD);
  await user.click(within(dialog).getByRole("button", { name: "Disable" }));
  return dialog;
}

async function revokeFirstGrant(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /Revoke Claude Desktop/ }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke connection" }));
}

function setDefaults() {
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
}

describe("Security errors", () => {
  beforeEach(() => {
    setDefaults();
  });

  it("shows the server message when enabling MFA fails", async () => {
    const user = userEvent.setup();
    svc.mfa.getStatus.mockRejectedValue(codedError("Status unavailable"));
    renderSecurity();
    // a failed status read falls back to not enrolled (v1 swallows it)
    expect(await screen.findByText("Not configured")).toBeInTheDocument();

    svc.bridge.setupSession.mockRejectedValueOnce(codedError("Incorrect password", 401));
    await submitEnablePassword(user);
    expect(await screen.findByText("Incorrect password")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();

    svc.bridge.verifyEnrollment.mockRejectedValueOnce(authError("Invalid TOTP code entered"));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(await screen.findByRole("button", { name: "I've scanned the QR code" }));
    const input = screen.getByLabelText("6-digit code");
    await user.type(input, "111111");
    expect(await screen.findByText("Invalid TOTP code entered")).toBeInTheDocument();
    await waitFor(() => expect(input).toHaveValue(""));
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("shows the server message when disabling MFA fails", async () => {
    const user = userEvent.setup();
    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    svc.mfa.disable.mockRejectedValue(codedError("Incorrect password", 401));
    renderSecurity();
    const dialog = await submitDisable(user);
    expect(await within(dialog).findByText("Incorrect password")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("re-verifies and retries each Security mutation once on SUDO_REQUIRED", async () => {
    const cases = [
      {
        mock: () => svc.bridge.setupSession,
        ok: "setup-ticket",
        setup: () => {},
        run: async (user: ReturnType<typeof userEvent.setup>) => {
          await submitEnablePassword(user);
          await screen.findByTestId("mfa-secret");
        },
      },
      {
        mock: () => svc.mfa.disable,
        ok: undefined,
        setup: () => svc.mfa.getStatus.mockResolvedValue({ enrolled: true }),
        run: async (user: ReturnType<typeof userEvent.setup>) => {
          await submitDisable(user);
          await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Two-factor authentication disabled"));
        },
      },
      {
        mock: () => svc.oauth.revokeGrant,
        ok: undefined,
        setup: () => svc.oauth.listGrants.mockResolvedValue({ items: [makeGrant()], nextCursor: null }),
        run: async (user: ReturnType<typeof userEvent.setup>) => {
          await revokeFirstGrant(user);
          await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("MCP connection revoked"));
        },
      },
    ];
    for (const { mock, ok, setup, run } of cases) {
      setDefaults();
      const user = userEvent.setup();
      setup();
      mock().mockRejectedValueOnce(sudoRequiredError()).mockResolvedValue(ok);
      const view = renderSecurity();
      await run(user);
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
      expect(mock()).toHaveBeenCalledTimes(2);
      view.unmount();
    }
  });

  it.each([
    { name: "MFA disable", run: async (user: ReturnType<typeof userEvent.setup>) => void (await submitDisable(user)), setup: () => svc.mfa.getStatus.mockResolvedValue({ enrolled: true }), mock: () => svc.mfa.disable },
    { name: "grant revoke", run: revokeFirstGrant, setup: () => svc.oauth.listGrants.mockResolvedValue({ items: [makeGrant()], nextCursor: null }), mock: () => svc.oauth.revokeGrant },
  ])("shows the server message and does not retry when sudo is cancelled: $name", async ({ run, setup, mock }) => {
    const user = userEvent.setup();
    setup();
    sudo.requestSudo.mockResolvedValue(false);
    mock().mockRejectedValue(sudoRequiredError());
    renderSecurity();
    await run(user);
    expect(await screen.findByText("Re-verify your identity")).toBeInTheDocument();
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    expect(mock()).toHaveBeenCalledTimes(1);
  });

  it("shows the server message for grant load, pagination and revoke failures", async () => {
    const user = userEvent.setup();
    svc.oauth.listGrants.mockRejectedValueOnce(codedError("Grants are down", 503 - 100));
    renderSecurity();
    expect(await screen.findByText("Connections could not be loaded")).toBeInTheDocument();
    expect(screen.getByText("Grants are down")).toBeInTheDocument();

    svc.oauth.listGrants.mockResolvedValueOnce({ items: [makeGrant()], nextCursor: "c1" });
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByTestId("oauth-grant-grant-1");

    svc.oauth.listGrants.mockRejectedValueOnce(new OAuthGrantsError("Connected applications are temporarily unavailable. Try again."));
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("More connections could not be loaded")).toBeInTheDocument();
    expect(screen.getByText("Connected applications are temporarily unavailable. Try again.")).toBeInTheDocument();
    expect(screen.getByTestId("oauth-grant-grant-1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry loading more" })).toBeInTheDocument();

    svc.oauth.revokeGrant.mockRejectedValue(codedError("Grant already gone", 404));
    await revokeFirstGrant(user);
    expect(await screen.findByText("Revocation could not be confirmed")).toBeInTheDocument();
    expect(screen.getByText("Grant already gone")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Revoke Claude Desktop/ })).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });
});
