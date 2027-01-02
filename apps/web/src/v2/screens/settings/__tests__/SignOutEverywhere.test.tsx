import { ConfirmProvider } from "@v2/ui";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real prompt, hooks, services and request client: only the server is a fake, behind the axios adapter.
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));

const loadPageAgain = vi.hoisted(() => vi.fn());
vi.mock("@/lib/session-takeover", async (original) => ({ ...(await original<object>()), loadPageAgain }));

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
const view = (hasPasskeys?: boolean | null) =>
  render(
    <ConfirmProvider>
      <SignOutEverywhereCard mobile={false} hasPasskeys={hasPasskeys} />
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
  loadPageAgain.mockReset();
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
  vi.restoreAllMocks();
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
    expect(await screen.findByText(/Confirm that it is you to continue/)).toBeInTheDocument();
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

  /** The session is over on the server: every other request and the refresh are refused. */
  async function otherRequest() {
    answers["/api/other"] = () => ({ status: 401 });
    vi.spyOn(axios, "post").mockRejectedValue(new AxiosError("x", "ERR_BAD_REQUEST", undefined, undefined, { status: 401, data: {} } as never));
    await act(async () => void (await api.get("/api/other").catch(() => undefined)));
    expect(axios.post).toHaveBeenCalledTimes(1);
  }

  it("after a 503 the message stays although this session is over, and the person signs in again from it", async () => {
    answers[END_ALL] = () => ({ status: 503, code: "AUTH_UNAVAILABLE" });
    const { unmount } = view();
    await agree();
    expect(await screen.findByRole("alert")).toHaveTextContent("Not everything was signed outSign in again and repeat it.");
    await otherRequest();
    expect(loadPageAgain).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Not everything was signed out");
    expect(logout).not.toHaveBeenCalled();
    press("Sign in again");
    expect(logout.mock.calls).toEqual([["/login?reason=signed_out_everywhere"]]);
    expect(sentTo(END_ALL)).toHaveLength(1);
    unmount();
    vi.mocked(axios.post).mockClear();
    await otherRequest();
    expect(loadPageAgain).toHaveBeenCalledWith("/login");
  });

  it.each(["another failure", "leaving during the request"])("after %s an ended session opens sign-in as always", async (what) => {
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    const adapter = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<never>;
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      if (config.url === END_ALL) await waiting;
      return adapter(config);
    };
    answers[END_ALL] = () => ({ status: what === "another failure" ? 500 : 503 });
    const { unmount } = view();
    await agree();
    await pass(0);
    if (what !== "another failure") unmount();
    finish();
    await waitFor(() => expect(sentTo(END_ALL)).toHaveLength(1));
    await pass(0);
    await otherRequest();
    expect(loadPageAgain).toHaveBeenCalledWith("/login");
  });

  describe("and the passkeys of the person", () => {
    const REMINDER = "Your passkeys still work. Check them in Settings > Security and remove those of lost devices and any you did not add.";

    it("the question says that they stay", async () => {
      view(true);
      press("Sign out everywhere");
      expect(await screen.findByRole("alertdialog")).toHaveTextContent(REMINDER);
    });

    it("a person without any reads nothing about them", async () => {
      view(false);
      press("Sign out everywhere");
      expect(await screen.findByRole("alertdialog")).not.toHaveTextContent(/passkey/);
    });

    it("back from a provider, the question waits until it is known whether there are any", async () => {
      storeReauthReturn({ tab: "security", action: "end-all" });
      const { rerender } = view(null);
      await pass(0);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      rerender(
        <ConfirmProvider>
          <SignOutEverywhereCard mobile={false} hasPasskeys />
        </ConfirmProvider>,
      );
      expect(await screen.findByRole("alertdialog")).toHaveTextContent(REMINDER);
    });

    it("the sign-in page that follows is told where the person comes from", async () => {
      localStorage.setItem("access_token", NEW_TOKEN);
      view();
      await agree();
      await waitFor(() => expect(logout).toHaveBeenCalledWith("/login?reason=signed_out_everywhere"));
    });
  });

  it("asks again after a provider sign-in and repeats nothing by itself", async () => {
    storeReauthReturn({ tab: "security", action: "end-all" });
    view();
    expect(await screen.findByRole("alertdialog", { name: "Sign out everywhere?" })).toBeInTheDocument();
    expect(sent).toEqual([]);
  });
});
