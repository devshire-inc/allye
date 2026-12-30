import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from "axios";
import { describe, expect, it, vi } from "vitest";

import { runWithSudoRetry } from "../errors/run-with-sudo";
import { sudoRequired } from "../errors/to-user-error";

function axiosError(status: number, code: string | undefined, config: Record<string, unknown> = {}) {
  const cfg = { headers: {}, ...config } as InternalAxiosRequestConfig;
  const response = {
    status,
    data: { error: { message: code ? { code } : "nope" } },
    statusText: "",
    headers: {},
    config: cfg,
  } as AxiosResponse;
  return new AxiosError("failed", "ERR_BAD_REQUEST", cfg, undefined, response);
}

describe("runWithSudoRetry", () => {
  it("returns the result without prompting when the action succeeds", async () => {
    const requestSudo = vi.fn();
    await expect(runWithSudoRetry(() => Promise.resolve(7), requestSudo)).resolves.toBe(7);
    expect(requestSudo).not.toHaveBeenCalled();
  });

  it("prompts once and retries once on SUDO_REQUIRED", async () => {
    const action = vi.fn().mockRejectedValueOnce(axiosError(403, "SUDO_REQUIRED")).mockResolvedValueOnce("ok");
    const requestSudo = vi.fn().mockResolvedValue(true);
    await expect(runWithSudoRetry(action, requestSudo)).resolves.toBe("ok");
    expect(requestSudo).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("rethrows the original error when the prompt is cancelled (one prompt, no retry)", async () => {
    const original = axiosError(403, "SUDO_REQUIRED");
    const action = vi.fn().mockRejectedValue(original);
    const requestSudo = vi.fn().mockResolvedValue(false);
    await expect(runWithSudoRetry(action, requestSudo)).rejects.toBe(original);
    expect(requestSudo).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("rethrows the original error when requestSudo throws", async () => {
    const original = axiosError(403, "SUDO_REQUIRED");
    const action = vi.fn().mockRejectedValue(original);
    const requestSudo = vi.fn().mockRejectedValue(new Error("secret-code-123"));
    await expect(runWithSudoRetry(action, requestSudo)).rejects.toBe(original);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("does not prompt or retry a second time when the retry is SUDO_REQUIRED again", async () => {
    const second = axiosError(403, "SUDO_REQUIRED");
    const action = vi.fn().mockRejectedValueOnce(axiosError(403, "SUDO_REQUIRED")).mockRejectedValueOnce(second);
    const requestSudo = vi.fn().mockResolvedValue(true);
    await expect(runWithSudoRetry(action, requestSudo)).rejects.toBe(second);
    expect(requestSudo).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 403 with another code", async () => {
    const original = axiosError(403, "MISSING_PERMISSION");
    const requestSudo = vi.fn();
    await expect(runWithSudoRetry(() => Promise.reject(original), requestSudo)).rejects.toBe(original);
    expect(requestSudo).not.toHaveBeenCalled();
  });

  it("does not retry non-axios errors or a non-403 carrying the code", async () => {
    const requestSudo = vi.fn();
    const plain = new Error("boom");
    await expect(runWithSudoRetry(() => Promise.reject(plain), requestSudo)).rejects.toBe(plain);
    const other = axiosError(401, "SUDO_REQUIRED");
    await expect(runWithSudoRetry(() => Promise.reject(other), requestSudo)).rejects.toBe(other);
    expect(requestSudo).not.toHaveBeenCalled();
  });

  it("does not prompt when the interceptor already did (request config has _sudoPrompted)", async () => {
    const original = axiosError(403, "SUDO_REQUIRED", { _sudoPrompted: true });
    const action = vi.fn().mockRejectedValue(original);
    const requestSudo = vi.fn();
    await expect(runWithSudoRetry(action, requestSudo)).rejects.toBe(original);
    expect(requestSudo).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("prompts when the request was only repeated after a token refresh (request config has _retry)", async () => {
    const action = vi.fn().mockRejectedValueOnce(axiosError(403, "SUDO_REQUIRED", { _retry: true })).mockResolvedValueOnce("ok");
    const requestSudo = vi.fn().mockResolvedValue(true);
    await expect(runWithSudoRetry(action, requestSudo)).resolves.toBe("ok");
    expect(requestSudo).toHaveBeenCalledTimes(1);
  });
});

describe("runWithSudoRetry single flight", () => {
  function failingOnce(label: string) {
    const original = axiosError(403, "SUDO_REQUIRED");
    const action = vi.fn().mockRejectedValueOnce(original).mockResolvedValueOnce(label);
    return { original, action };
  }

  it("shares one prompt across concurrent callers and retries each action once", async () => {
    let release!: (v: boolean) => void;
    const requestSudo = vi.fn(() => new Promise<boolean>((r) => (release = r)));
    const items = ["a", "b", "c"].map(failingOnce);
    const all = Promise.all(items.map((i) => runWithSudoRetry(i.action, requestSudo)));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    release(true);
    await expect(all).resolves.toEqual(["a", "b", "c"]);
    expect(requestSudo).toHaveBeenCalledTimes(1);
    items.forEach((i) => expect(i.action).toHaveBeenCalledTimes(2));
  });

  it("rejects every caller with its own original error when the shared prompt is cancelled", async () => {
    const requestSudo = vi.fn().mockResolvedValue(false);
    const items = [1, 2, 3].map(() => {
      const original = axiosError(403, "SUDO_REQUIRED");
      return { original, action: vi.fn().mockRejectedValue(original) };
    });
    const results = await Promise.allSettled(items.map((i) => runWithSudoRetry(i.action, requestSudo)));
    expect(requestSudo).toHaveBeenCalledTimes(1);
    results.forEach((r, n) => {
      expect(r.status).toBe("rejected");
      expect((r as PromiseRejectedResult).reason).toBe(items[n].original);
      expect(items[n].action).toHaveBeenCalledTimes(1);
    });
  });

  it("rethrows originals when the prompt rejects and clears pending so a later call prompts again", async () => {
    const requestSudo = vi.fn().mockRejectedValueOnce(new Error("secret")).mockResolvedValueOnce(true);
    const items = [1, 2].map(() => {
      const original = axiosError(403, "SUDO_REQUIRED");
      return { original, action: vi.fn().mockRejectedValue(original) };
    });
    const results = await Promise.allSettled(items.map((i) => runWithSudoRetry(i.action, requestSudo)));
    expect(requestSudo).toHaveBeenCalledTimes(1);
    results.forEach((r, n) => expect((r as PromiseRejectedResult).reason).toBe(items[n].original));
    const later = failingOnce("later");
    await expect(runWithSudoRetry(later.action, requestSudo)).resolves.toBe("later");
    expect(requestSudo).toHaveBeenCalledTimes(2);
  });

  it("prompts again for a later non-overlapping call", async () => {
    const requestSudo = vi.fn().mockResolvedValue(true);
    await runWithSudoRetry(failingOnce("x").action, requestSudo);
    await runWithSudoRetry(failingOnce("y").action, requestSudo);
    expect(requestSudo).toHaveBeenCalledTimes(2);
  });
});

describe("sudoRequired", () => {
  it("reads only error.message.code of a 403", () => {
    expect(sudoRequired(axiosError(403, "SUDO_REQUIRED"))).toBe(true);
    expect(sudoRequired(axiosError(403, undefined))).toBe(false);
    expect(sudoRequired(new Error("SUDO_REQUIRED"))).toBe(false);
    expect(sudoRequired(null)).toBe(false);
  });
});
