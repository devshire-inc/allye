import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { authReturnPath } from "@/lib/auth-return-path";

import { codedError, makeAuth, networkError, reauthRequiredError } from "./harness";

const FAKE_PASSWORD = "fake-password-for-tests";
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  mfa: { getStatus: vi.fn() },
  account: { passwordReauth: vi.fn(), totpReauth: vi.fn() },
}));

const pkce = vi.hoisted(() => ({
  prepareWebSocialLogin: vi.fn(),
  takeVerifier: vi.fn(),
  takeReturnPath: vi.fn(),
}));
const assign = vi.hoisted(() => vi.fn());

vi.mock("@/lib/oauth-pkce", () => pkce);
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/mfa.service", () => ({ mfaService: svc.mfa }));
vi.mock("@/services/account.service", () => ({ accountService: svc.account }));

import { useReauth } from "../hooks/use-reauth";

function Harness({ onResult }: { onResult: (value: boolean) => void }) {
  const { requestReauth, dialog } = useReauth();
  return (
    <>
      <button type="button" onClick={() => void requestReauth().then(onResult)}>
        start
      </button>
      {dialog}
    </>
  );
}

async function open(onResult = vi.fn()) {
  const user = userEvent.setup();
  render(<Harness onResult={onResult} />);
  await user.click(screen.getByRole("button", { name: "start" }));
  return { user, onResult };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  delete (window as unknown as Record<string, unknown>).electronAPI;
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign } });
  pkce.prepareWebSocialLogin.mockResolvedValue("https://api.test/start");
  auth.current = makeAuth();
  svc.mfa.getStatus.mockResolvedValue({ enrolled: false });
});

describe("ReauthDialog password step", () => {
  it("asks for the password of the signed-in email and resolves true after success", async () => {
    svc.account.passwordReauth.mockResolvedValueOnce({ done: true });
    const { user, onResult } = await open();
    const field = await screen.findByLabelText("Password");
    expect(screen.getByText(/Confirm your password/)).toBeInTheDocument();
    await user.type(field, FAKE_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
    expect(svc.account.passwordReauth).toHaveBeenCalledWith("bento@example.com", FAKE_PASSWORD);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("desktop (Electron) shows the provider guidance under the password, and no code by e-mail", async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {};
    await open();
    expect(
      await screen.findByText(
        "Signed up with Google or GitHub and have no password? Sign in again with your provider, then retry within 5 minutes.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /code/i })).not.toBeInTheDocument();
  });

  it("shows a failed password inline as an alert and keeps the dialog open", async () => {
    svc.account.passwordReauth.mockRejectedValueOnce(codedError("Invalid credentials", 401, "INVALID_CREDENTIALS"));
    const { user, onResult } = await open();
    await user.type(await screen.findByLabelText("Password"), FAKE_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(onResult).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Password")).toHaveValue("");
  });

  it("Cancel resolves false", async () => {
    const { user, onResult } = await open();
    await screen.findByLabelText("Password");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Escape resolves false", async () => {
    const { user, onResult } = await open();
    await screen.findByLabelText("Password");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false));
  });

  it("goes to the code step when the login answers with an MFA ticket", async () => {
    svc.account.passwordReauth.mockResolvedValueOnce({ mfaTicket: "ticket-1" });
    svc.account.totpReauth.mockResolvedValueOnce({ done: true });
    const { user, onResult } = await open();
    await user.type(await screen.findByLabelText("Password"), FAKE_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    const code = await screen.findByLabelText("Authentication code");
    await user.type(code, "123456");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
    expect(svc.account.totpReauth).toHaveBeenCalledWith("123456", "ticket-1");
  });
});

describe("ReauthDialog code step", () => {
  beforeEach(() => svc.mfa.getStatus.mockResolvedValue({ enrolled: true }));

  it("starts on the code step for an enrolled account and confirms without a ticket", async () => {
    svc.account.totpReauth.mockResolvedValueOnce({ done: true });
    const { user, onResult } = await open();
    const code = await screen.findByLabelText("Authentication code");
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
    await user.type(code, "12a34b56");
    expect(code).toHaveValue("123456");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(true));
    expect(svc.account.totpReauth).toHaveBeenCalledWith("123456", undefined);
  });

  it("a wrong code shows an alert, clears the field and stays open", async () => {
    svc.account.totpReauth.mockRejectedValueOnce(codedError("Invalid code", 401, "MFA_CODE_INVALID"));
    const { user, onResult } = await open();
    const code = await screen.findByLabelText("Authentication code");
    await user.type(code, "000000");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(code).toHaveValue("");
    expect(onResult).not.toHaveBeenCalled();
  });
});

describe("ReauthDialog status failure and single flight", () => {
  it("says so and lets the person try again when the MFA status cannot be read", async () => {
    svc.mfa.getStatus.mockRejectedValueOnce(networkError());
    const { user } = await open();
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach Allye.");
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
  });

  it("a second request while one is open shares the same prompt", async () => {
    const results: boolean[] = [];
    function Twice() {
      const { requestReauth, dialog } = useReauth();
      return (
        <>
          <button
            type="button"
            onClick={() => {
              void requestReauth().then((v) => results.push(v));
              void requestReauth().then((v) => results.push(v));
            }}
          >
            twice
          </button>
          {dialog}
        </>
      );
    }
    const user = userEvent.setup();
    render(<Twice />);
    await user.click(screen.getByRole("button", { name: "twice" }));
    await screen.findByLabelText("Password");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(results).toEqual([false, false]));
  });

  it("unmounting while open resolves false", async () => {
    const onResult = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<Harness onResult={onResult} />);
    await user.click(screen.getByRole("button", { name: "start" }));
    await screen.findByLabelText("Password");
    act(() => unmount());
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false));
  });

  it("exposes the reauth error helper through the harness", () => {
    expect(reauthRequiredError().response?.status).toBe(403);
    expect(networkError().response).toBeUndefined();
  });
});

function IntentHarness({ tab, action }: { tab: "security" | "profile"; action: "delete" | "export" }) {
  const { requestReauth, dialog } = useReauth({ tab, action });
  return (
    <>
      <button type="button" onClick={() => void requestReauth()}>
        start
      </button>
      {dialog}
    </>
  );
}

async function openIntent(tab: "security" | "profile" = "security", action: "delete" | "export" = "delete") {
  const user = userEvent.setup();
  render(<IntentHarness tab={tab} action={action} />);
  await user.click(screen.getByRole("button", { name: "start" }));
  return user;
}

describe("ReauthDialog provider branch", () => {
  it("shows the code by e-mail beside both providers and no password field when no provider is listed", async () => {
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: [] };
    await openIntent();
    expect(await screen.findByRole("button", { name: /Continue with Google/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Continue with GitHub/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "E-mail me a code" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("asks for the second factor first when the account has one", async () => {
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: ["google"] };
    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    await openIntent();
    expect(await screen.findByLabelText("Authentication code")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue with|E-mail/ })).not.toBeInTheDocument();
  });

  it("shows only the account provider", async () => {
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: ["github"] };
    await openIntent();
    expect(await screen.findByRole("button", { name: /Continue with GitHub/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue with Google/ })).not.toBeInTheDocument();
  });

  it("keeps the password step when hasPassword is true or unknown", async () => {
    for (const extra of [{ hasPassword: true, authProviders: ["google"] }, {}]) {
      auth.current = { ...makeAuth(), ...extra };
      const { unmount } = render(<IntentHarness tab="security" action="delete" />);
      await userEvent.setup().click(screen.getByRole("button", { name: "start" }));
      expect(await screen.findByLabelText("Password")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Continue with/ })).not.toBeInTheDocument();
      unmount();
    }
  });

  it("stores tab and action only, then starts the PKCE flow returning to the Settings tab", async () => {
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: ["google"] };
    const user = await openIntent("security", "delete");
    await user.click(await screen.findByRole("button", { name: /Continue with Google/ }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://api.test/start"));
    expect(pkce.prepareWebSocialLogin).toHaveBeenCalledWith("google", "/settings?tab=security");
    const stored = window.sessionStorage.getItem("allye:settings:reauth-return") ?? "";
    expect(JSON.parse(stored)).toEqual({ tab: "security", action: "delete" });
    expect(stored).not.toContain("example.com");
  });

  it("export uses the profile tab, and both return paths survive authReturnPath (AC-05)", async () => {
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: ["github"] };
    const user = await openIntent("profile", "export");
    await user.click(await screen.findByRole("button", { name: /Continue with GitHub/ }));
    await waitFor(() => expect(pkce.prepareWebSocialLogin).toHaveBeenCalledWith("github", "/settings?tab=profile"));
    expect(authReturnPath("/settings?tab=profile")).toBe("/settings?tab=profile");
    expect(authReturnPath("/settings?tab=security")).toBe("/settings?tab=security");
  });

  it("on a start error takes the verifier back, clears the intent and shows an alert", async () => {
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: ["google"] };
    pkce.prepareWebSocialLogin.mockRejectedValueOnce(new Error("Session storage is unavailable"));
    const user = await openIntent();
    await user.click(await screen.findByRole("button", { name: /Continue with Google/ }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(pkce.takeVerifier).toHaveBeenCalled();
    expect(pkce.takeReturnPath).toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("allye:settings:reauth-return")).toBeNull();
  });

  it("Cancel still resolves false", async () => {
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: [] };
    const user = await openIntent();
    await screen.findByRole("button", { name: /Continue with Google/ });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("desktop (Electron) falls back to the guidance text without provider buttons", async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {};
    auth.current = { ...makeAuth(), hasPassword: false, authProviders: [] };
    await openIntent();
    expect(await screen.findByText(/have no password\? Sign in again with your provider/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue with/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });
});
