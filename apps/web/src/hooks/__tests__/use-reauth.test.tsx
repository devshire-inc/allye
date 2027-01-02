import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FAKE_PASSWORD = "fake-password-for-tests";
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  mfa: { getStatus: vi.fn() },
  account: { passwordReauth: vi.fn(), totpReauth: vi.fn(), passkeyReauth: vi.fn() },
}));
const failLoad = vi.hoisted(() => ({ on: false }));
const pkce = vi.hoisted(() => ({
  prepareWebSocialLogin: vi.fn(),
  takeVerifier: vi.fn(),
  takeReturnPath: vi.fn(),
}));

vi.mock("@/lib/oauth-pkce", () => pkce);
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/mfa.service", () => ({ mfaService: svc.mfa }));
vi.mock("@/services/account.service", () => ({
  get accountService() {
    if (failLoad.on) throw new Error("chunk failed");
    return svc.account;
  },
}));

import { PasskeyDeviceError } from "@/lib/passkeys";
import type { ReauthIntent } from "@/lib/reauth-return";

import { installPasskeyDevice, type FakePasskeyDevice } from "@/test/passkey-device";

import { useReauth, type UseReauthResult } from "../use-reauth";

/** A coded 401 whose request config and response config both carry the body, as axios does. */
function rejection(secretBody: string): AxiosError {
  const config = { url: "/api/x", method: "post", data: secretBody } as never;
  const response = {
    status: 401,
    data: { requestId: "req-1", error: { statusCode: 401, message: { code: "INVALID_CREDENTIALS", message: "Invalid credentials" } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

let latest: UseReauthResult;
const settled: boolean[] = [];

function Harness({ intent, providerRedirect }: { intent?: ReauthIntent; providerRedirect?: boolean }) {
  const hook = useReauth(intent, providerRedirect === undefined ? undefined : { providerRedirect });
  latest = hook;
  const p = hook.promptProps;
  return (
    <div>
      <button type="button" onClick={() => void hook.requestReauth().then((v) => settled.push(v))}>
        start
      </button>
      <button type="button" onClick={() => hook.cancelReauth()}>
        cancel
      </button>
      <output data-testid="state">{`${p.open}:${p.step}:${p.offerProviderRedirect}:${p.busy}`}</output>
      <output data-testid="error">{p.error === undefined ? "" : "error"}</output>
      <button type="button" onClick={() => void p.submitPassword(FAKE_PASSWORD)}>
        password
      </button>
      <button type="button" onClick={() => void p.submitCode("123456")}>
        code
      </button>
      <button type="button" onClick={() => void p.signInWithProvider("google")}>
        google
      </button>
    </div>
  );
}

const state = () => screen.getByTestId("state").textContent;
const start = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "start" }));

beforeEach(() => {
  vi.clearAllMocks();
  settled.length = 0;
  failLoad.on = false;
  window.sessionStorage.clear();
  delete (window as unknown as Record<string, unknown>).electronAPI;
  auth.current = { user: { email: "bento@example.com" } };
  svc.mfa.getStatus.mockResolvedValue({ enrolled: false });
  pkce.prepareWebSocialLogin.mockResolvedValue("https://api.test/start");
});

describe("useReauth", () => {
  it("opens on the password step and resolves true after a password success", async () => {
    svc.account.passwordReauth.mockResolvedValueOnce({ done: true });
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toBe("true:password:false:false"));
    await user.click(screen.getByRole("button", { name: "password" }));
    await waitFor(() => expect(settled).toEqual([true]));
    expect(svc.account.passwordReauth).toHaveBeenCalledWith("bento@example.com", FAKE_PASSWORD);
    expect(state().startsWith("false")).toBe(true);
  });

  it("a failed submit keeps the prompt open with the raw error", async () => {
    svc.account.passwordReauth.mockRejectedValueOnce(new Error("nope"));
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toContain("password"));
    await user.click(screen.getByRole("button", { name: "password" }));
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent("error"));
    expect(settled).toEqual([]);
    expect(state()).toBe("true:password:false:false");
  });

  it("hands the prompt an error without the request body and keeps the status and coded body", async () => {
    const body = JSON.stringify({ email: "bento@example.com", password: FAKE_PASSWORD, code: "123456" });
    const failure = rejection(body);
    svc.account.passwordReauth.mockRejectedValueOnce(failure);
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toContain("password"));
    await user.click(screen.getByRole("button", { name: "password" }));
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent("error"));
    const handed = latest.promptProps.error as AxiosError;
    expect(handed.config?.data).toBeUndefined();
    expect(handed.response?.config.data).toBeUndefined();
    const seen = new Set<unknown>();
    const walk = (value: unknown): string => {
      if (typeof value === "string") return value;
      if (typeof value !== "object" || value === null || seen.has(value)) return "";
      seen.add(value);
      return Object.values(value).map(walk).join("|");
    };
    expect(walk(handed)).not.toContain(FAKE_PASSWORD);
    expect(JSON.stringify(handed.toJSON())).not.toContain(FAKE_PASSWORD);
    // What toUserError maps from is untouched: the same object, status and coded response body.
    expect(handed).toBe(failure);
    expect(handed.response?.status).toBe(401);
    expect(handed.response?.data).toEqual(rejection(body).response?.data);
  });

  it("requestReauth after unmount resolves false at once", async () => {
    const { unmount } = render(<Harness />);
    const request = latest.requestReauth;
    unmount();
    await expect(request()).resolves.toBe(false);
  });

  it("an MFA ticket moves to the code step and the code call carries it, then it is cleared on close", async () => {
    svc.account.passwordReauth.mockResolvedValueOnce({ mfaTicket: "ticket-1" });
    svc.account.totpReauth.mockResolvedValue({ done: true });
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toContain("password"));
    await user.click(screen.getByRole("button", { name: "password" }));
    await waitFor(() => expect(state()).toContain("code"));
    await user.click(screen.getByRole("button", { name: "code" }));
    await waitFor(() => expect(settled).toEqual([true]));
    expect(svc.account.totpReauth).toHaveBeenLastCalledWith("123456", "ticket-1");

    // A new session starts without the old ticket.
    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    await start(user);
    await waitFor(() => expect(state()).toBe("true:code:false:false"));
    await user.click(screen.getByRole("button", { name: "code" }));
    await waitFor(() => expect(settled).toEqual([true, true]));
    expect(svc.account.totpReauth).toHaveBeenLastCalledWith("123456", undefined);
  });

  it("clears the ticket when the prompt is cancelled", async () => {
    svc.account.passwordReauth.mockResolvedValueOnce({ mfaTicket: "ticket-2" });
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toContain("password"));
    await user.click(screen.getByRole("button", { name: "password" }));
    await waitFor(() => expect(state()).toContain("code"));
    await user.click(screen.getByRole("button", { name: "cancel" }));
    await waitFor(() => expect(settled).toEqual([false]));
    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    svc.account.totpReauth.mockResolvedValue({ done: true });
    await start(user);
    await waitFor(() => expect(state()).toBe("true:code:false:false"));
    await user.click(screen.getByRole("button", { name: "code" }));
    await waitFor(() => expect(svc.account.totpReauth).toHaveBeenCalledWith("123456", undefined));
  });

  it("cancelReauth resolves a pending prompt with false and closes it", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toContain("password"));
    await user.click(screen.getByRole("button", { name: "cancel" }));
    await waitFor(() => expect(settled).toEqual([false]));
    expect(state().startsWith("false")).toBe(true);
  });

  it("concurrent callers share one prompt and one result", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = latest.requestReauth();
      second = latest.requestReauth();
    });
    expect(first).toBe(second);
    await waitFor(() => expect(state()).toContain("password"));
    expect(svc.mfa.getStatus).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "cancel" }));
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
  });

  it("resolves false on unmount while open", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toContain("password"));
    unmount();
    await waitFor(() => expect(settled).toEqual([false]));
  });

  it("a failing dynamic import resolves false and never rejects", async () => {
    failLoad.on = true;
    const user = userEvent.setup();
    render(<Harness />);
    let outcome: boolean | undefined;
    await act(async () => {
      outcome = await latest.requestReauth();
    });
    expect(outcome).toBe(false);
    expect(latest.promptProps.open).toBe(false);
    expect(user).toBeTruthy();
  });
});

describe("useReauth without a provider redirect (Live)", () => {
  beforeEach(() => {
    auth.current = { user: { email: "bento@example.com" }, hasPassword: false, authProviders: ["google"] };
  });
  const intent: ReauthIntent = { tab: "security", action: "delete" };

  it("a social-only account with MFA enrolled goes to the code step", async () => {
    svc.mfa.getStatus.mockResolvedValue({ enrolled: true });
    const user = userEvent.setup();
    render(<Harness intent={intent} providerRedirect={false} />);
    await start(user);
    await waitFor(() => expect(state()).toBe("true:code:false:false"));
  });

  it("a social-only account without MFA gets the provider step without a redirect, and no password step", async () => {
    const user = userEvent.setup();
    render(<Harness intent={intent} providerRedirect={false} />);
    await start(user);
    await waitFor(() => expect(state()).toBe("true:provider:false:false"));
    await user.click(screen.getByRole("button", { name: "google" }));
    expect(pkce.prepareWebSocialLogin).not.toHaveBeenCalled();
  });


  it("an account with a password keeps the password step", async () => {
    auth.current = { user: { email: "bento@example.com" }, hasPassword: true };
    const user = userEvent.setup();
    render(<Harness providerRedirect={false} />);
    await start(user);
    await waitFor(() => expect(state()).toBe("true:password:false:false"));
  });

  it("with the redirect (Settings) the social-only account is offered the provider", async () => {
    const user = userEvent.setup();
    render(<Harness intent={intent} />);
    await start(user);
    await waitFor(() => expect(state()).toBe("true:provider:true:false"));
  });
});

describe("useReauth and the second factor", () => {
  it.each([
    ["an account with a password", { hasPassword: true }],
    ["a social-only account", { hasPassword: false, authProviders: ["google"] }],
  ])("%s: a status that cannot be read is an error with another try, never another way to confirm", async (_who, profile) => {
    auth.current = { user: { email: "bento@example.com" }, ...profile };
    svc.mfa.getStatus.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce({}).mockResolvedValueOnce({ enrolled: true });
    const user = userEvent.setup();
    render(<Harness intent={{ tab: "security", action: "delete" }} />);
    await start(user);
    for (const _ of [1, 2]) {
      await waitFor(() => expect(state()).toBe("true:failed:false:false"));
      expect(latest.promptProps.offerMailCode).toBe(false);
      expect(screen.getByTestId("error")).toHaveTextContent("error");
      act(() => latest.promptProps.retry());
    }
    await waitFor(() => expect(state()).toBe("true:code:false:false"));
    expect(latest.promptProps.offerMailCode).toBe(false);
  });

  it("the desktop build offers no code by e-mail", async () => {
    Object.assign(window, { electronAPI: {} });
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toContain("password"));
    expect(latest.promptProps.offerMailCode).toBe(false);
  });
});

describe("useReauth with a passkey", () => {
  const PASSKEY_ONLY = { enrolled: false, passkeys: 1, passkeyOnly: true };
  const coded = (status: number, code: string) => {
    const error = rejection("{}");
    Object.assign(error.response as AxiosResponse, { status, data: { error: { statusCode: status, message: { code, message: "x" } } } });
    return error;
  };
  let device: FakePasskeyDevice;
  beforeEach(() => {
    device = installPasskeyDevice();
    auth.current = { user: { id: "u1", email: "bento@example.com" }, hasPassword: true };
    svc.account.passkeyReauth.mockResolvedValue({ done: true });
  });
  afterEach(() => device.remove());

  async function opened(status: object, step: string) {
    svc.mfa.getStatus.mockResolvedValue(status);
    const user = userEvent.setup();
    render(<Harness />);
    await start(user);
    await waitFor(() => expect(state()).toBe(`true:${step}:false:false`));
    return user;
  }

  it.each([
    ["the password", { enrolled: false, passkeys: 1, passkeyOnly: false }, "password"],
    ["the code of the authenticator app", { enrolled: true, passkeys: 2, passkeyOnly: false }, "code"],
  ])("is offered beside %s and confirms", async (_what, status, step) => {
    await opened(status, step);
    expect(latest.promptProps.offerPasskey).toBe(true);
    await act(() => latest.promptProps.submitPasskey());
    expect(settled).toEqual([true]);
    expect(svc.account.passkeyReauth).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a person without one", { enrolled: false, passkeys: 0, passkeyOnly: false }],
    ["an API that does not know passkeys", { enrolled: false }],
  ])("is not offered to %s", async (_who, status) => {
    await opened(status, "password");
    expect(latest.promptProps.offerPasskey).toBe(false);
  });

  it("is not offered in a browser that cannot use one; the other ways stay", async () => {
    device.remove();
    await opened({ enrolled: false, passkeys: 1, passkeyOnly: false }, "password");
    expect(latest.promptProps).toMatchObject({ offerPasskey: false, offerMailCode: true });
  });

  it("is the only way when it is the only proof", async () => {
    await opened(PASSKEY_ONLY, "passkey");
    expect(latest.promptProps).toMatchObject({ offerMailCode: false, offerProviderRedirect: false });
  });

  it.each(["the desktop app", "a browser without passkeys"])("there is no way in %s when it is the only proof", async (where) => {
    if (where === "the desktop app") Object.assign(window, { electronAPI: {} });
    else device.remove();
    const user = await opened(PASSKEY_ONLY, "elsewhere");
    expect(latest.promptProps).toMatchObject({ offerPasskey: false, offerMailCode: false });
    await user.click(screen.getByRole("button", { name: "cancel" }));
    await waitFor(() => expect(settled).toEqual([false]));
    expect(svc.account.passkeyReauth).not.toHaveBeenCalled();
  });

  it("a cancelled one keeps the step, and the password still confirms", async () => {
    svc.account.passkeyReauth.mockRejectedValueOnce(new PasskeyDeviceError("cancelled"));
    svc.account.passwordReauth.mockResolvedValueOnce({ done: true });
    const user = await opened({ enrolled: false, passkeys: 1, passkeyOnly: false }, "password");
    await act(() => latest.promptProps.submitPasskey());
    expect(latest.promptProps).toMatchObject({ passkeyFailed: true, passkeyBusy: false, busy: false, step: "password" });
    expect(settled).toEqual([]);
    await user.click(screen.getByRole("button", { name: "password" }));
    await waitFor(() => expect(settled).toEqual([true]));
  });

  it("one press asks the device once, and a prompt that was closed wants no answer any more", async () => {
    const answer = Promise.withResolvers<{ done: true }>();
    svc.account.passkeyReauth.mockReturnValue(answer.promise);
    const user = await opened({ enrolled: false, passkeys: 1, passkeyOnly: false }, "password");
    act(() => void latest.promptProps.submitPasskey());
    await waitFor(() => expect(latest.promptProps.passkeyBusy).toBe(true));
    await act(() => latest.promptProps.submitPasskey());
    expect(svc.account.passkeyReauth).toHaveBeenCalledTimes(1);
    const wanted = svc.account.passkeyReauth.mock.calls[0][0] as () => boolean;
    expect(wanted()).toBe(true);
    await user.click(screen.getByRole("button", { name: "cancel" }));
    expect(wanted()).toBe(false);
  });

  it("a password that is not enough any more goes on with the passkey", async () => {
    svc.account.passwordReauth.mockRejectedValueOnce(coded(401, "PASSKEY_REQUIRED"));
    const user = await opened({ enrolled: false, passkeys: 1, passkeyOnly: false }, "password");
    await user.click(screen.getByRole("button", { name: "password" }));
    await waitFor(() => expect(state()).toBe("true:passkey:false:false"));
    expect(latest.promptProps.offerMailCode).toBe(false);
  });

  it.each([
    [PASSKEY_ONLY, "passkey"],
    [{ enrolled: true, passkeys: 1, passkeyOnly: false }, "code"],
  ])("a refused code by e-mail goes on with the second step that the person has: %j", async (now, step) => {
    vi.spyOn(await import("@/lib/api/confirm-code"), "askConfirmCode").mockRejectedValueOnce(coded(409, "SECOND_FACTOR_REQUIRED"));
    await opened({ enrolled: false, passkeys: 1, passkeyOnly: false }, "password");
    svc.mfa.getStatus.mockResolvedValue(now);
    await act(() => latest.promptProps.askMailCode());
    await waitFor(() => expect(state()).toBe(`true:${step}:false:false`));
  });
});
