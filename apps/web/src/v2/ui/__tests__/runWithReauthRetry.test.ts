import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from "axios";
import { describe, expect, it, vi } from "vitest";

import { runWithReauthRetry } from "../errors/run-with-reauth";

function axiosError(status: number, code: string | undefined) {
  const cfg = { headers: {} } as InternalAxiosRequestConfig;
  const response = {
    status,
    data: { error: { message: code ? { code } : "nope" } },
    statusText: "",
    headers: {},
    config: cfg,
  } as AxiosResponse;
  return new AxiosError("failed", "ERR_BAD_REQUEST", cfg, undefined, response);
}

describe("runWithReauthRetry", () => {
  it("returns the result without prompting when the action succeeds", async () => {
    const requestReauth = vi.fn();
    await expect(runWithReauthRetry(() => Promise.resolve(7), requestReauth)).resolves.toBe(7);
    expect(requestReauth).not.toHaveBeenCalled();
  });

  it("prompts once and retries once after a prompt that resolves true", async () => {
    const action = vi.fn().mockRejectedValueOnce(axiosError(403, "REAUTH_REQUIRED")).mockResolvedValueOnce("ok");
    const requestReauth = vi.fn().mockResolvedValue(true);
    await expect(runWithReauthRetry(action, requestReauth)).resolves.toBe("ok");
    expect(requestReauth).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("rethrows the original error when the prompt resolves false", async () => {
    const original = axiosError(403, "REAUTH_REQUIRED");
    const action = vi.fn().mockRejectedValue(original);
    await expect(runWithReauthRetry(action, vi.fn().mockResolvedValue(false))).rejects.toBe(original);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("rethrows the original error when the prompt throws", async () => {
    const original = axiosError(403, "REAUTH_REQUIRED");
    const action = vi.fn().mockRejectedValue(original);
    const requestReauth = vi.fn().mockRejectedValue(new Error("secret-code-123"));
    await expect(runWithReauthRetry(action, requestReauth)).rejects.toBe(original);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("does not prompt or retry a second time when the retry is REAUTH_REQUIRED again", async () => {
    const second = axiosError(403, "REAUTH_REQUIRED");
    const action = vi.fn().mockRejectedValueOnce(axiosError(403, "REAUTH_REQUIRED")).mockRejectedValueOnce(second);
    const requestReauth = vi.fn().mockResolvedValue(true);
    await expect(runWithReauthRetry(action, requestReauth)).rejects.toBe(second);
    expect(requestReauth).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("passes other errors through untouched without prompting", async () => {
    const requestReauth = vi.fn();
    const other = axiosError(403, "MISSING_PERMISSION");
    await expect(runWithReauthRetry(() => Promise.reject(other), requestReauth)).rejects.toBe(other);
    const plain = new Error("boom");
    await expect(runWithReauthRetry(() => Promise.reject(plain), requestReauth)).rejects.toBe(plain);
    const wrongStatus = axiosError(401, "REAUTH_REQUIRED");
    await expect(runWithReauthRetry(() => Promise.reject(wrongStatus), requestReauth)).rejects.toBe(wrongStatus);
    expect(requestReauth).not.toHaveBeenCalled();
  });

  it("shares one in-flight prompt across concurrent callers and retries each action once", async () => {
    let release!: (v: boolean) => void;
    const requestReauth = vi.fn(() => new Promise<boolean>((r) => (release = r)));
    const items = ["a", "b", "c"].map((label) => {
      const action = vi.fn().mockRejectedValueOnce(axiosError(403, "REAUTH_REQUIRED")).mockResolvedValueOnce(label);
      return action;
    });
    const all = Promise.all(items.map((a) => runWithReauthRetry(a, requestReauth)));
    await new Promise((r) => setTimeout(r, 0));
    release(true);
    await expect(all).resolves.toEqual(["a", "b", "c"]);
    expect(requestReauth).toHaveBeenCalledTimes(1);
    for (const a of items) expect(a).toHaveBeenCalledTimes(2);
  });
});
