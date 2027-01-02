import { ConfirmProvider } from "@v2/ui";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real prompt, hooks, services and request client: only the server is a fake, behind the axios adapter.
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));

import { forgetConfirmCodes } from "@/lib/api/confirm-code";
import { storeReauthReturn } from "@/lib/reauth-return";
import { resetSessionTakeoverForTests } from "@/lib/session-takeover";
import api, { setAuthRecoverySuspended } from "@/services/api";
import { createMockAccessToken } from "@/test/mocks/factories";

import { SignOutEverywhereCard } from "../SignOutEverywhereCard";
import { makeAuth } from "./harness";

type Answer = { status: number; data?: unknown; code?: string };
const CODE = "01234567";
const END_ALL = "/api/auth/sessions/end-all";
const ASK = "/api/auth/code/confirm";
const VERIFY = "/api/auth/code/confirm/verify";
const NEW_TOKEN = createMockAccessToken("u1", "new");
const ORIGINAL_ADAPTER = api.defaults.adapter;

const logout = vi.fn();
let sent: { url: string; body: unknown; token: unknown; credentials: boolean }[];
let answers: Record<string, (body: Record<string, string>) => Answer>;
let asked: number;

const sentTo = (url: string) => sent.filter((request) => request.url === url);
const fresh = () => localStorage.getItem("access_token") === NEW_TOKEN;
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const codeField = () => screen.getByLabelText("8-digit code");

async function agree() {
  press("Sign out everywhere");
  const question = await screen.findByRole("alertdialog", { name: "Sign out everywhere?" });
  expect(question).toHaveTextContent(/every sign-in on every device, every personal token and every AI-tool connection/);
  fireEvent.click(within(question).getByRole("button", { name: "Sign out everywhere" }));
}
async function toMailCode() {
  await agree();
  fireEvent.click(await screen.findByRole("button", { name: /E-mail me a code/ }));
  await screen.findByLabelText("8-digit code");
}
const enter = (code = CODE) => fireEvent.change(codeField(), { target: { value: code } });
const view = () =>
  render(
    <ConfirmProvider>
      <SignOutEverywhereCard mobile={false} />
    </ConfirmProvider>,
  );

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-10-01T12:00:00Z"), shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  resetSessionTakeoverForTests();
  setAuthRecoverySuspended(false);
  forgetConfirmCodes();
  logout.mockReset();
  auth.current = { ...makeAuth(), logout };
  localStorage.setItem("access_token", "old");
  localStorage.setItem("refresh_token", "old-r");
  sent = [];
  asked = 0;
  answers = {
    [END_ALL]: () => (fresh() ? { status: 204 } : { status: 403, code: "REAUTH_REQUIRED" }),
    "/api/auth/mfa/status": () => ({ status: 200, data: { enrolled: false } }),
    [ASK]: () => ({ status: 202, data: { requestId: `r${(asked += 1)}`, expiresAt: "x" } }),
    [VERIFY]: () => ({ status: 200, data: { accessToken: NEW_TOKEN, refreshToken: "new-r" } }),
  };
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const url = config.url ?? "";
    const body = config.data ? (JSON.parse(config.data as string) as Record<string, string>) : {};
    sent.push({ url, body, token: config.headers.Authorization, credentials: config.withCredentials === true });
    const { status, data, code } = answers[url](body);
    const response = { status, statusText: "", headers: {}, config, data: code ? { error: { statusCode: status, message: { code, message: "server text" } } } : { data } };
    if (status >= 400) throw new AxiosError("Request failed", "ERR_BAD_REQUEST", config, undefined, response);
    return response;
  };
});
afterEach(() => {
  api.defaults.adapter = ORIGINAL_ADAPTER;
  setAuthRecoverySuspended(false);
  vi.useRealTimers();
});

describe("Sign out everywhere", () => {
  it("does nothing until the person agrees", async () => {
    view();
    press("Sign out everywhere");
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await pass(0);
    expect(sent).toEqual([]);
  });

  it("confirms with a code by e-mail, asked for once, ends everything once and opens sign-in", async () => {
    view();
    await agree();
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(sentTo(ASK)).toEqual([]);
    press("E-mail me a code instead");
    await screen.findByLabelText("8-digit code");
    await pass(5_000);
    expect(sentTo(ASK)).toHaveLength(1);
    expect(codeField()).toHaveFocus();
    expect(screen.getByText(/We sent a code to/)).toHaveTextContent("bento@example.com");
    enter("0123 4567");
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
    expect(sentTo(VERIFY).map(({ body, credentials }) => [body, credentials])).toEqual([[{ requestId: "r1", code: CODE }, false]]);
    expect(sentTo(END_ALL).map(({ token }) => token)).toEqual(["Bearer old", `Bearer ${NEW_TOKEN}`]);
    expect(localStorage.getItem("refresh_token")).toBe("new-r");
  });

  it("a wrong code stays in the prompt and keeps the session; the code of an earlier request still works", async () => {
    answers[VERIFY] = () => ({ status: 401, code: "CODE_INVALID" });
    view();
    await toMailCode();
    enter();
    expect(await screen.findByRole("alert")).toHaveTextContent("That code is not right or has expired");
    expect(codeField()).toHaveValue("");
    expect(localStorage.getItem("access_token")).toBe("old");
    expect(screen.getByRole("button", { name: /Send again in/ })).toBeDisabled();
    await pass(60_000);
    press("Send again");
    await waitFor(() => expect(sentTo(ASK)).toHaveLength(2));
    await waitFor(() => expect(codeField()).toBeEnabled());
    answers[VERIFY] = ({ requestId }) => (requestId === "r1" ? { status: 200, data: { accessToken: NEW_TOKEN, refreshToken: "new-r" } } : { status: 401, code: "CODE_INVALID" });
    enter("11112222");
    await waitFor(() => expect(logout).toHaveBeenCalled());
    expect(sentTo(VERIFY).map(({ body }) => (body as { requestId: string }).requestId)).toEqual(["r1", "r2", "r1"]);
  });

  it("a prompt opened again within a minute goes on with the open request, kept in memory only", async () => {
    view();
    await toMailCode();
    press("Cancel");
    expect(await screen.findByText(/Confirm your password or MFA code again/)).toBeInTheDocument();
    const stored = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.getItem(sessionStorage.key(i) ?? ""));
    expect(stored.join()).not.toContain("r1");
    await toMailCode();
    expect(sentTo(ASK)).toHaveLength(1);
    enter();
    await waitFor(() => expect(logout).toHaveBeenCalled());
  });

  it("keeps the code after too many tries, and says so", async () => {
    answers[VERIFY] = () => ({ status: 429, code: "CODE_RATE_LIMITED" });
    view();
    await toMailCode();
    enter();
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many tries. Wait a minute and try again.");
    expect(codeField()).toHaveValue(CODE);
  });

  it("says so when no code can be asked for, and the password stays", async () => {
    answers[ASK] = () => ({ status: 429, code: "TOO_MANY_REQUESTS" });
    view();
    await agree();
    await screen.findByLabelText("Password");
    press("E-mail me a code instead");
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many tries. Wait a minute and try again.");
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });

  it.each([ASK, VERIFY])("changes to the second factor when %s says that the account has one", async (route) => {
    answers[route] = () => ({ status: 409, code: "SECOND_FACTOR_REQUIRED" });
    view();
    await agree();
    fireEvent.click(await screen.findByRole("button", { name: /E-mail me a code/ }));
    if (route === VERIFY) {
      await screen.findByLabelText("8-digit code");
      enter();
    }
    expect(await screen.findByLabelText("Authentication code")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /e-mail|password/i })).toBeNull();
    expect(logout).not.toHaveBeenCalled();
  });

  it("an account without a password asks for a code only when the person chooses it", async () => {
    auth.current = { ...makeAuth(), logout, hasPassword: false, authProviders: ["github"] };
    view();
    await agree();
    expect(await screen.findByRole("button", { name: "Continue with GitHub" })).toBeInTheDocument();
    expect(sentTo(ASK)).toEqual([]);
    press("E-mail me a code");
    await screen.findByLabelText("8-digit code");
    expect(screen.getByRole("button", { name: "Continue with GitHub" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use password instead" })).toBeNull();
  });

  it("stays and says that not everything ended on a 503", async () => {
    answers[END_ALL] = () => ({ status: 503, code: "AUTH_UNAVAILABLE" });
    view();
    await agree();
    expect(await screen.findByRole("alert")).toHaveTextContent("Not everything was signed out");
    expect(logout).not.toHaveBeenCalled();
    expect(localStorage.getItem("access_token")).toBe("old");
  });

  it("asks again after a provider sign-in and repeats nothing by itself", async () => {
    storeReauthReturn({ tab: "security", action: "end-all" });
    view();
    expect(await screen.findByRole("alertdialog", { name: "Sign out everywhere?" })).toBeInTheDocument();
    expect(sent).toEqual([]);
  });
});
