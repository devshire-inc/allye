import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { codedError, makeAuth, networkError, reauthRequiredError } from "./harness";

const EMAIL = "bento@example.com";
const FAKE_PASSWORD = "fake-password-for-tests";
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
const svc = vi.hoisted(() => ({
  mfa: { getStatus: vi.fn() },
  account: { deleteAccount: vi.fn(), passwordReauth: vi.fn(), totpReauth: vi.fn() },
}));

vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/mfa.service", () => ({ mfaService: svc.mfa }));
vi.mock("@/services/account.service", () => ({ accountService: svc.account }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));
vi.mock("@/services/api", async (original) => {
  const real = await original<typeof import("@/services/api")>();
  return { ...real, setAuthRecoverySuspended: vi.fn(real.setAuthRecoverySuspended) };
});

import api, { setAuthRecoverySuspended } from "@/services/api";

import { DeleteAccountCard } from "../DeleteAccountCard";

const logout = vi.fn();
let queryClient: QueryClient;

function renderCard() {
  return render(
    <QueryClientProvider client={queryClient}>
      <DeleteAccountCard />
    </QueryClientProvider>,
  );
}

function unauthorized(): AxiosError {
  const config = { headers: new AxiosHeaders(), url: "/api/account", method: "delete" } as InternalAxiosRequestConfig;
  return new AxiosError("Unauthorized", "ERR_BAD_REQUEST", config, {}, {
    status: 401,
    statusText: "",
    headers: {},
    config,
    data: {},
  });
}

const openButton = () => screen.getByRole("button", { name: "Delete account" });
const confirmButton = () => within(dialog()).getByRole("button", { name: /delete account|deleting/i });
const dialog = () => screen.getByRole("dialog", { name: /delete your account/i });
const field = () => screen.getByLabelText(/type your account email/i);

async function openAndType(user: ReturnType<typeof userEvent.setup>, value = EMAIL) {
  await user.click(openButton());
  await user.type(field(), value);
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.current = { ...makeAuth(), logout };
  svc.mfa.getStatus.mockResolvedValue({ enrolled: false });
  queryClient = new QueryClient();
});

describe("AC-07 card", () => {
  it("shows the danger copy and an entry button", () => {
    renderCard();
    expect(screen.getByText("// DANGER ZONE")).toBeInTheDocument();
    expect(screen.getByText(/permanently deletes your account/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot be undone/i)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("AC-08 typed email", () => {
  it("shows the account email, keeps the button disabled with a visible reason until an exact match", async () => {
    const user = userEvent.setup();
    renderCard();
    await user.click(openButton());
    expect(within(dialog()).getByText(EMAIL)).toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();
    expect(within(dialog()).getByText(/stays disabled until the text matches your email exactly/i)).toBeInTheDocument();
    await user.type(field(), "Bento@example.com");
    expect(confirmButton()).toBeDisabled();
    await user.clear(field());
    await user.type(field(), `${EMAIL} `);
    expect(confirmButton()).toBeDisabled();
    await user.clear(field());
    await user.type(field(), EMAIL);
    expect(confirmButton()).toBeEnabled();
    expect(svc.account.deleteAccount).not.toHaveBeenCalled();
  });

  it("submits with Enter only when it matches, and Cancel closes without a request", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockResolvedValue({ status: "completed" });
    renderCard();
    await user.click(openButton());
    await user.type(field(), "nope{Enter}");
    expect(svc.account.deleteAccount).not.toHaveBeenCalled();
    await user.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(svc.account.deleteAccount).not.toHaveBeenCalled();
    await openAndType(user);
    await user.keyboard("{Enter}");
    await screen.findByText("Your account was deleted");
    expect(svc.account.deleteAccount).toHaveBeenCalledTimes(1);
    expect(svc.account.deleteAccount).toHaveBeenCalledWith(EMAIL);
  });
});

describe("AC-09 re-authentication", () => {
  it("prompts once, then retries the deletion once and reaches the deleted state", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockRejectedValueOnce(reauthRequiredError()).mockResolvedValueOnce({ status: "completed" });
    svc.account.passwordReauth.mockResolvedValue({ done: true });
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    const reauth = await screen.findByLabelText(/password/i);
    // Nested focus trap: focus moves into the re-auth dialog and Escape closes only that one.
    await waitFor(() => expect(reauth.closest('[role="dialog"]')?.contains(document.activeElement)).toBe(true));
    await user.type(reauth, FAKE_PASSWORD);
    await user.keyboard("{Enter}");
    await screen.findByText("Your account was deleted");
    expect(svc.account.deleteAccount).toHaveBeenCalledTimes(2);
  });

  it("cancelling the prompt returns to the dialog with the reauth message and the account untouched", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockRejectedValue(reauthRequiredError());
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByLabelText(/password/i);
    await user.keyboard("{Escape}");
    expect(await screen.findByRole("alert")).toHaveTextContent(/confirm your password or mfa code again/i);
    expect(dialog()).toBeInTheDocument();
    expect(svc.account.deleteAccount).toHaveBeenCalledTimes(1);
    expect(setAuthRecoverySuspended).toHaveBeenLastCalledWith(false);
    expect(logout).not.toHaveBeenCalled();
  });
});

describe("AC-10 deleted", () => {
  it.each([["completed"], ["auth_cleanup_pending"]])("%s: clears local state, no redirect, logout only on Close", async (status) => {
    const user = userEvent.setup();
    queryClient.setQueryData(["secret"], { a: 1 });
    localStorage.setItem("allye_profile", "x");
    svc.account.deleteAccount.mockResolvedValue({ status });
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByText("Your account was deleted");
    expect(screen.queryByText(/finishing/i) !== null).toBe(status === "auth_cleanup_pending");
    expect(setAuthRecoverySuspended).toHaveBeenLastCalledWith(true);
    expect(queryClient.getQueryData(["secret"])).toBeUndefined();
    expect(localStorage.getItem("allye_profile")).toBeNull();
    expect(logout).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("Escape in the deleted state performs the same Close", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockResolvedValue({ status: "completed" });
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByText("Your account was deleted");
    await user.keyboard("{Escape}");
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("cannot be dismissed while deleting", async () => {
    const user = userEvent.setup();
    let release: (value: { status: string }) => void = () => {};
    svc.account.deleteAccount.mockReturnValue(new Promise((resolve) => (release = resolve)));
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByRole("button", { name: /deleting/i });
    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    expect(dialog()).toBeInTheDocument();
    expect(logout).not.toHaveBeenCalled();
    await act(async () => release({ status: "completed" }));
    await screen.findByText("Your account was deleted");
  });

  it("leaving the screen in the deleted state signs out once; a later Close path does not repeat it", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockResolvedValue({ status: "completed" });
    const view = renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByText("Your account was deleted");
    expect(logout).not.toHaveBeenCalled();
    view.unmount();
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("Close then unmount signs out only once", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockResolvedValue({ status: "completed" });
    const view = renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByText("Your account was deleted");
    await user.click(screen.getByRole("button", { name: "Close" }));
    view.unmount();
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("leaving while deleting signs out once when the deletion lands, and clears the client", async () => {
    const user = userEvent.setup();
    queryClient.setQueryData(["secret"], { a: 1 });
    let release: (value: { status: string }) => void = () => {};
    svc.account.deleteAccount.mockReturnValue(new Promise((resolve) => (release = resolve)));
    const view = renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByRole("button", { name: /deleting/i });
    view.unmount();
    expect(logout).not.toHaveBeenCalled();
    await act(async () => release({ status: "completed" }));
    expect(logout).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(["secret"])).toBeUndefined();
  });

  it("a late 401 after success is surfaced untouched: one request, no recovery", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockResolvedValue({ status: "completed" });
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await screen.findByText("Your account was deleted");
    const adapter = vi.fn(() => Promise.reject(unauthorized()));
    await expect(api.get("/api/late", { adapter })).rejects.toMatchObject({ response: { status: 401 } });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Your account was deleted")).toBeInTheDocument();
    setAuthRecoverySuspended(false);
  });
});

describe("AC-11 errors", () => {
  it.each([
    ["ACCOUNT_DELETE_CONFIRMATION_MISMATCH", 400, /does not match your account email/i],
    ["ACCOUNT_DELETE_SHARED_TENANT", 409, /other members or pending invitations/i],
  ])("%s stays in the dialog as an alert", async (code, status, text) => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockRejectedValue(codedError("x", status, code));
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(dialog()).toBeInTheDocument();
    expect(setAuthRecoverySuspended).toHaveBeenLastCalledWith(false);
    expect(logout).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(confirmButton()).toBeEnabled();
  });

  it("a rate limit answer stays in the dialog as an alert", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockRejectedValue(codedError("slow down", 429, "RATE_LIMITED"));
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
    expect(setAuthRecoverySuspended).toHaveBeenLastCalledWith(false);
    expect(svc.account.deleteAccount).toHaveBeenCalledTimes(1);
  });
});

describe("AC-06 AC-07 AC-08 AC-09 unconfirmed outcome", () => {
  it.each([
    ["network error", () => networkError()],
    ["timeout", () => new AxiosError("timeout of 1000ms exceeded", "ECONNABORTED", { url: "/api/x", method: "delete" } as never, {})],
    ["401", () => unauthorized()],
    ["500", () => codedError("boom", 500, "SOMETHING_ELSE")],
    ["unknown code", () => codedError("odd", 418, "UNKNOWN_CODE")],
    ["bare error", () => new Error("boom")],
  ])("%s: unconfirmed, one request, nothing cleared, no sign-out", async (_name, make) => {
    const user = userEvent.setup();
    queryClient.setQueryData(["secret"], { a: 1 });
    localStorage.setItem("allye_profile", "x");
    svc.account.deleteAccount.mockRejectedValue(make());
    const view = renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    expect(await screen.findByText(/We couldn't confirm the deletion — sign in again to check/)).toBeInTheDocument();
    expect(screen.queryByText(/deleted/i)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(svc.account.deleteAccount).toHaveBeenCalledTimes(1);
    expect(setAuthRecoverySuspended).not.toHaveBeenCalledWith(true);
    expect(queryClient.getQueryData(["secret"])).toEqual({ a: 1 });
    expect(localStorage.getItem("allye_profile")).toBe("x");
    expect(logout).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][1]).toEqual({ operation: "account-delete" });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(EMAIL);
    // Esc cannot dismiss, and unmounting does not sign out.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.unmount();
    expect(logout).not.toHaveBeenCalled();
  });

  it("Sign in again signs out through the auth context", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockRejectedValue(networkError());
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await user.click(await screen.findByRole("button", { name: "Sign in again" }));
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("403 REAUTH_REQUIRED then a successful re-auth is exactly two requests", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockRejectedValueOnce(reauthRequiredError()).mockResolvedValueOnce({ status: "completed" });
    svc.account.passwordReauth.mockResolvedValue({ done: true });
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await user.type(await screen.findByLabelText(/password/i), FAKE_PASSWORD);
    await user.keyboard("{Enter}");
    await screen.findByText("Your account was deleted");
    expect(svc.account.deleteAccount).toHaveBeenCalledTimes(2);
  });

  it("a network error after the re-auth retry is unconfirmed and is not sent a third time", async () => {
    const user = userEvent.setup();
    svc.account.deleteAccount.mockRejectedValueOnce(reauthRequiredError()).mockRejectedValueOnce(networkError());
    svc.account.passwordReauth.mockResolvedValue({ done: true });
    renderCard();
    await openAndType(user);
    await user.click(confirmButton());
    await user.type(await screen.findByLabelText(/password/i), FAKE_PASSWORD);
    await user.keyboard("{Enter}");
    await screen.findByText(/We couldn't confirm the deletion/);
    expect(svc.account.deleteAccount).toHaveBeenCalledTimes(2);
  });
});

describe("DeleteAccountCard return from a provider sign-in (ALY-250.2)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    auth.current = { ...makeAuth(), logout };
  });

  it("reopens the confirmation with an empty email and consumes the intent", async () => {
    window.sessionStorage.setItem("allye:settings:reauth-return", '{"tab":"security","action":"delete"}');
    renderCard();
    expect(dialog()).toBeInTheDocument();
    expect(field()).toHaveValue("");
    expect(window.sessionStorage.getItem("allye:settings:reauth-return")).toBeNull();
    expect(svc.account.deleteAccount).not.toHaveBeenCalled();
  });

  it("drops a stale export intent without opening the dialog", () => {
    window.sessionStorage.setItem("allye:settings:reauth-return", '{"tab":"profile","action":"export"}');
    renderCard();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem("allye:settings:reauth-return")).toBeNull();
  });
});
