// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { confirmProgrammaticLeave, registerLeaveGuard, runGuarded, type LeaveGuardEntry } from "../leave-registry";

// Programmatic leave registry (ALY-292.1; AC-01..03, D-02): pure, no React, no router.
function entry(over: Partial<LeaveGuardEntry> = {}) {
  const guard = {
    isDirty: vi.fn(() => true),
    confirmLeave: vi.fn((): Promise<boolean> | null => Promise.resolve(true)),
    discard: vi.fn(),
    ...over,
  };
  return guard satisfies LeaveGuardEntry;
}

const cleanups: Array<() => void> = [];
const add = (guard: LeaveGuardEntry) => {
  const unregister = registerLeaveGuard(guard);
  cleanups.push(unregister);
  return unregister;
};

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("confirmProgrammaticLeave", () => {
  it("is true at once with no guard mounted (a caller outside any Document)", async () => {
    await expect(confirmProgrammaticLeave()).resolves.toBe(true);
  });

  it("is true without a prompt when every guard is clean", async () => {
    const clean = entry({ isDirty: vi.fn(() => false) });
    add(clean);
    await expect(confirmProgrammaticLeave()).resolves.toBe(true);
    expect(clean.confirmLeave).not.toHaveBeenCalled();
    expect(clean.discard).not.toHaveBeenCalled();
  });

  it("dirty + cancel: false, asked once, nothing discarded", async () => {
    const dirty = entry({ confirmLeave: vi.fn(() => Promise.resolve(false)) });
    add(dirty);
    await expect(confirmProgrammaticLeave()).resolves.toBe(false);
    expect(dirty.confirmLeave).toHaveBeenCalledTimes(1);
    expect(dirty.discard).not.toHaveBeenCalled();
  });

  it("dirty + confirm: true and every dirty guard is discarded, a clean one is not", async () => {
    const first = entry();
    const second = entry();
    const clean = entry({ isDirty: vi.fn(() => false) });
    add(first);
    add(clean);
    add(second);
    await expect(confirmProgrammaticLeave()).resolves.toBe(true);
    expect(first.confirmLeave).toHaveBeenCalledTimes(1);
    expect(second.confirmLeave).not.toHaveBeenCalled();
    expect(first.discard).toHaveBeenCalledTimes(1);
    expect(second.discard).toHaveBeenCalledTimes(1);
    expect(clean.discard).not.toHaveBeenCalled();
  });

  it("a prompt already open (confirmLeave null) is false and discards nothing", async () => {
    const open = entry({ confirmLeave: vi.fn(() => null) });
    add(open);
    await expect(confirmProgrammaticLeave()).resolves.toBe(false);
    expect(open.discard).not.toHaveBeenCalled();
  });

  it("a prompt that rejects keeps the user on the page", async () => {
    const broken = entry({ confirmLeave: vi.fn(() => Promise.reject(new Error("boom"))) });
    add(broken);
    await expect(confirmProgrammaticLeave()).resolves.toBe(false);
    expect(broken.discard).not.toHaveBeenCalled();
  });

  it("an unregistered guard is no longer asked", async () => {
    const gone = entry({ confirmLeave: vi.fn(() => Promise.resolve(false)) });
    const unregister = add(gone);
    unregister();
    await expect(confirmProgrammaticLeave()).resolves.toBe(true);
    expect(gone.confirmLeave).not.toHaveBeenCalled();
  });
});

describe("runGuarded", () => {
  it("runs go() synchronously when nothing is dirty and returns true", async () => {
    const go = vi.fn();
    const result = runGuarded(go);
    expect(go).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toBe(true);
  });

  it("does not run go() on cancel", async () => {
    add(entry({ confirmLeave: vi.fn(() => Promise.resolve(false)) }));
    const go = vi.fn();
    await expect(runGuarded(go)).resolves.toBe(false);
    expect(go).not.toHaveBeenCalled();
  });

  it("runs go() once after a confirm, once the dirty guards were discarded", async () => {
    const dirty = entry();
    add(dirty);
    const order: string[] = [];
    vi.mocked(dirty.discard).mockImplementation(() => order.push("discard"));
    const go = vi.fn(() => order.push("go"));
    await expect(runGuarded(go)).resolves.toBe(true);
    expect(go).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["discard", "go"]);
  });

  it("does not run go() while another prompt is open", async () => {
    add(entry({ confirmLeave: vi.fn(() => null) }));
    const go = vi.fn();
    await expect(runGuarded(go)).resolves.toBe(false);
    expect(go).not.toHaveBeenCalled();
  });
});
