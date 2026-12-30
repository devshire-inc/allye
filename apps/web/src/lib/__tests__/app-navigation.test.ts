import { afterEach, describe, expect, it, vi } from "vitest";

import { appNavigate, registerAppNavigate, registerAppNavigateGuard } from "../app-navigation";

// appNavigate (toast actions outside the Router) and its optional leave guard (ALY-292.1; AC-01, AC-02, D-02).
// The guard is a hook point installed by the v2 bridge: lib never imports v2.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  registerAppNavigate(null);
  registerAppNavigateGuard(null);
});

describe("appNavigate", () => {
  it("returns false and does nothing without a registered navigate", () => {
    const guard = vi.fn(() => Promise.resolve(true));
    registerAppNavigateGuard(guard);
    expect(appNavigate("/x")).toBe(false);
    expect(guard).not.toHaveBeenCalled();
  });

  it("navigates at once without a guard (unchanged)", () => {
    const navigate = vi.fn();
    registerAppNavigate(navigate);
    expect(appNavigate("/x")).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/x");
  });

  it("with a guard: returns true, waits for the answer and navigates on true", async () => {
    const navigate = vi.fn();
    let answer: (ok: boolean) => void = () => undefined;
    registerAppNavigate(navigate);
    registerAppNavigateGuard(() => new Promise<boolean>((resolve) => (answer = resolve)));
    expect(appNavigate("/x")).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    answer(true);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/x");
  });

  it("with a guard: stays on false", async () => {
    const navigate = vi.fn();
    registerAppNavigate(navigate);
    registerAppNavigateGuard(() => Promise.resolve(false));
    expect(appNavigate("/x")).toBe(true);
    await flush();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("with a guard that rejects: stays and never throws unhandled", async () => {
    const navigate = vi.fn();
    registerAppNavigate(navigate);
    registerAppNavigateGuard(() => Promise.reject(new Error("boom")));
    expect(appNavigate("/x")).toBe(true);
    await flush();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("a cleared guard navigates at once again", () => {
    const navigate = vi.fn();
    registerAppNavigate(navigate);
    registerAppNavigateGuard(() => Promise.resolve(false));
    registerAppNavigateGuard(null);
    appNavigate("/x");
    expect(navigate).toHaveBeenCalledWith("/x");
  });
});
