import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  useAutosave,
  type AutosaveEvent,
  type AutosaveOptions,
  type DraftMirrorEventLike,
  type DraftMirrorLike,
  type SaveFailure,
  type StoredDraftLike,
} from "../autosave";

// Autosave failure classes, kill-switch, reconcile, bases and two tabs (ALY-134.3; BR-04, BR-06, AC-03, AC-05,
// AC-08, AC-09). Fake timers throughout.

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly retryAfterMs?: number,
  ) {
    super(`http ${status}`);
  }
}
class NetworkError extends Error {}

const classify = (error: unknown): SaveFailure => {
  if (error instanceof NetworkError) return { kind: "offline" };
  if (error instanceof HttpError) {
    const { status, code } = error;
    if (status === 401 || status === 403) return { kind: "access", status, code };
    if (status === 404) return { kind: "deleted", status, code };
    if (status === 409) return { kind: "conflict", status, code };
    if (status === 422) return { kind: "invalid", status, code };
    if (status === 429) return { kind: "rate-limit", status, code, retryAfterMs: error.retryAfterMs };
    return { kind: "failed", status, code };
  }
  return { kind: "failed" };
};
const isSame = (a: string, b: string) => a.trim() === b.trim();

function setup(overrides: Partial<AutosaveOptions> = {}) {
  const base: AutosaveOptions = {
    value: "start",
    enabled: true,
    epoch: "u1:t1",
    entityKey: "spec-1:content",
    save: vi.fn(async () => ({ base: "b1" })),
    classify,
    isSame,
    ...overrides,
  };
  const hook = renderHook((props: AutosaveOptions) => useAutosave(props), { initialProps: base });
  let current: Partial<AutosaveOptions> = {};
  return {
    ...hook,
    set(patch: Partial<AutosaveOptions>) {
      current = { ...current, ...patch };
      hook.rerender({ ...base, ...current });
    },
  };
}

function stubMirror() {
  const flushers = new Set<() => Promise<void> | void>();
  const listeners = new Set<(event: DraftMirrorEventLike) => void>();
  const writes: string[] = [];
  const mirror: DraftMirrorLike & { writes: string[]; flushers: typeof flushers; emit: (e: DraftMirrorEventLike) => void; dead: boolean } = {
    writes,
    flushers,
    dead: false,
    emit: (event) => listeners.forEach((listener) => listener(event)),
    write(text) {
      if (mirror.dead || text.length > 500_000) return false;
      writes.push(text);
      return true;
    },
    clear: () => true,
    registerFlush(flush) {
      flushers.add(flush);
      return () => void flushers.delete(flush);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return mirror;
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("failure classification (AC-03, BR-04)", () => {
  it("network error -> offline; retries on `online` and on the next change", async () => {
    let online = false;
    const save = vi.fn(async () => {
      if (!online) throw new NetworkError();
      return { base: "b2" };
    });
    const h = setup({ save });
    h.set({ value: "a" });
    await advance(1500);
    expect(h.result.current.state).toBe("offline");
    expect(h.result.current.dirty).toBe(true);
    await advance(120_000);
    expect(save).toHaveBeenCalledTimes(1); // no timer retry while offline

    online = true;
    act(() => void window.dispatchEvent(new Event("online")));
    await advance(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(h.result.current.state).toBe("saved");

    online = false;
    h.set({ value: "ab" });
    await advance(1500);
    expect(h.result.current.state).toBe("offline");
    online = true;
    h.set({ value: "abc" }); // the next change retries too
    await advance(1500);
    expect(h.result.current.state).toBe("saved");
  });

  it.each([401, 403])("%i -> lost access: terminal, no retry, the text stays", async (status) => {
    const save = vi.fn(async () => {
      throw new HttpError(status);
    });
    const h = setup({ save });
    h.set({ value: "mine" });
    await advance(1500);
    expect(h.result.current.state).toBe("lost-access");
    expect(h.result.current.retryable).toBe(false);
    act(() => h.result.current.retry());
    h.set({ value: "mine more" });
    await advance(120_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(h.result.current.dirty).toBe(true);
  });

  it("404 -> deleted: terminal", async () => {
    const save = vi.fn(async () => {
      throw new HttpError(404);
    });
    const h = setup({ save });
    h.set({ value: "x" });
    await advance(1500);
    expect(h.result.current.state).toBe("deleted");
    await advance(120_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("422 -> failed, not retryable; the next change tries again", async () => {
    const save = vi.fn(async (value: string) => {
      if (value === "bad") throw new HttpError(422, "VALIDATION");
      return { base: "ok" };
    });
    const h = setup({ save });
    h.set({ value: "bad" });
    await advance(1500);
    expect(h.result.current.state).toBe("failed");
    expect(h.result.current.retryable).toBe(false);
    await advance(120_000);
    expect(save).toHaveBeenCalledTimes(1);
    h.set({ value: "good" });
    await advance(1500);
    expect(h.result.current.state).toBe("saved");
  });

  it("429 -> backoff that honours Retry-After", async () => {
    let calls = 0;
    const save = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new HttpError(429, undefined, 30_000);
      return { base: "b" };
    });
    const h = setup({ save });
    h.set({ value: "x" });
    await advance(1500);
    expect(h.result.current.state).toBe("failed");
    await advance(29_000);
    expect(save).toHaveBeenCalledTimes(1);
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(2);
    expect(h.result.current.state).toBe("saved");
  });

  it("other errors back off exponentially up to 60 s and Retry skips the wait", async () => {
    const save = vi.fn(async () => {
      throw new HttpError(500, "BOOM");
    });
    const h = setup({ save });
    h.set({ value: "x" });
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(h.result.current.retryable).toBe(true);
    await advance(2000); // 2 s
    expect(save).toHaveBeenCalledTimes(2);
    await advance(4000); // 4 s
    expect(save).toHaveBeenCalledTimes(3);
    await advance(8000);
    expect(save).toHaveBeenCalledTimes(4);
    await advance(16_000);
    await advance(32_000);
    expect(save).toHaveBeenCalledTimes(6);
    await advance(59_000); // capped at 60 s: not yet
    expect(save).toHaveBeenCalledTimes(6);
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(7);

    act(() => h.result.current.retry());
    await advance(0);
    expect(save).toHaveBeenCalledTimes(8);
  });

  it("emits only state, status and code (BR-06): never the value", async () => {
    const events: AutosaveEvent[] = [];
    const secret = "pasted-secret-value";
    const save = vi.fn(async () => {
      throw new HttpError(500, "BOOM");
    });
    const h = setup({ save, onEvent: (event) => events.push(event) });
    h.set({ value: secret });
    await advance(1500);
    expect(events.map((e) => e.state)).toEqual(["dirty", "saving", "failed"]);
    expect(events.at(-1)).toEqual({ state: "failed", status: 500, code: "BOOM" });
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("a mirror that refuses 500,001 characters shows not-kept and keeps the field dirty", async () => {
    const mirror = stubMirror();
    const h = setup({ mirror });
    h.set({ value: "x".repeat(500_001) });
    expect(h.result.current.state).toBe("not-kept");
    expect(h.result.current.dirty).toBe(true);
  });
});

describe("kill-switch (AC-05)", () => {
  it("enabled true -> false with a pending value sends nothing and writes no mirror entry", async () => {
    const mirror = stubMirror();
    const save = vi.fn(async () => ({ base: "b" }));
    const h = setup({ save, mirror });
    h.set({ value: "pending" });
    const writesBefore = mirror.writes.length;
    h.set({ enabled: false });
    await advance(20_000);
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await advance(0);
    expect(save).not.toHaveBeenCalled();
    expect(mirror.writes.length).toBe(writesBefore);
    expect(mirror.flushers.size).toBe(0);
    expect(h.result.current.state).toBe("read-only");
  });

  it("a session epoch change drops the queue, aborts the request and stops the timers and the online listener", async () => {
    const calls: { signal: AbortSignal }[] = [];
    const save = vi.fn((_value: string, signal: AbortSignal) => {
      calls.push({ signal });
      return new Promise<void>(() => undefined);
    });
    const mirror = stubMirror();
    const h = setup({ save, mirror });
    h.set({ value: "one" });
    await advance(1500);
    h.set({ value: "two" }); // queued behind the in-flight request
    const writes = mirror.writes.length;
    h.set({ epoch: "u2:t1" });
    expect(calls[0]?.signal.aborted).toBe(true);
    await advance(30_000);
    act(() => void window.dispatchEvent(new Event("online")));
    await advance(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(mirror.writes.length).toBe(writes);
  });

  it("logout (the mirror reports the wipe) kills the engine: a later flush sends nothing and writes nothing", async () => {
    const mirror = stubMirror();
    const save = vi.fn(async () => ({ base: "b" }));
    const h = setup({ save, mirror });
    h.set({ value: "typed" });
    const writes = mirror.writes.length;
    act(() => mirror.emit({ type: "invalidated" }));
    await act(async () => void (await h.result.current.flush()));
    act(() => void window.dispatchEvent(new Event("pagehide")));
    h.set({ value: "typed again" });
    await advance(20_000);
    expect(save).not.toHaveBeenCalled();
    expect(mirror.writes.length).toBe(writes);
  });

  it("flushAll through the registered flush sends once with the captured entity", async () => {
    const mirror = stubMirror();
    const first = vi.fn(async (_value: string) => ({ base: "b" }));
    const h = setup({ save: first, mirror, entityKey: "spec-1:content" });
    h.set({ value: "dirty" });
    expect(mirror.flushers.size).toBe(1);
    await act(async () => void (await Promise.all([...mirror.flushers].map((flush) => flush()))));
    expect(first).toHaveBeenCalledTimes(1);
    expect(first.mock.calls[0]?.[0]).toBe("dirty");
    await advance(20_000);
    expect(first).toHaveBeenCalledTimes(1);
  });
});

describe("bases and conflicts (AC-09, BR-05)", () => {
  it("takes the base from each response: a second save uses the first's, our echo while dirty is no conflict", async () => {
    const calls: { value: string; base: string | null; resolve: (r: { base: string }) => void }[] = [];
    const save = vi.fn(
      (value: string, _signal: AbortSignal, base: string | null) =>
        new Promise<{ base: string }>((resolve) => calls.push({ value, base, resolve })),
    );
    const h = setup({ save, base: "b0" });
    h.set({ value: "one" });
    await advance(1500);
    h.set({ value: "one two" }); // typed while the first is in flight
    await act(async () => calls[0]?.resolve({ base: "b1" }));
    await advance(1500);
    expect(calls[0]?.base).toBe("b0");
    expect(calls[1]?.base).toBe("b1");
    expect(calls[1]?.value).toBe("one two");
    await act(async () => calls[1]?.resolve({ base: "b2" }));
    expect(h.result.current.state).toBe("saved");
  });

  it("a real remote change gives a conflict that pauses autosave; Keep mine resends on the fresh base", async () => {
    let conflicting = true;
    const bases: (string | null)[] = [];
    const save = vi.fn(async (_value: string, _signal: AbortSignal, base: string | null) => {
      bases.push(base);
      if (conflicting) throw new HttpError(409, "CONFLICT");
      return { base: "b9" };
    });
    const h = setup({ save, base: "b0" });
    h.set({ value: "mine" });
    await advance(1500);
    expect(h.result.current.state).toBe("conflict");
    h.set({ value: "mine more" });
    await advance(120_000);
    expect(save).toHaveBeenCalledTimes(1); // paused

    conflicting = false;
    await act(async () => h.result.current.keepMine("b-remote"));
    await advance(0);
    expect(bases).toEqual(["b0", "b-remote"]);
    expect(h.result.current.state).toBe("saved");
  });

  it("Take theirs adopts the remote text and base and clears the mirror", async () => {
    const mirror = stubMirror();
    const clear = vi.spyOn(mirror, "clear");
    const save = vi.fn(async () => {
      throw new HttpError(409);
    });
    const h = setup({ save, mirror });
    h.set({ value: "mine" });
    await advance(1500);
    expect(h.result.current.state).toBe("conflict");
    act(() => h.result.current.takeTheirs("theirs", "b-theirs"));
    h.set({ value: "theirs" }); // the screen re-seeds the editor
    expect(clear).toHaveBeenCalledWith("theirs");
    expect(h.result.current.state).toBe("idle");
    expect(h.result.current.dirty).toBe(false);
  });

  it("after a network error, a later 409 whose fresh read equals our value counts as saved", async () => {
    let attempt = 0;
    const save = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new NetworkError();
      throw new HttpError(409);
    });
    const reconcile = vi.fn(async () => ({ value: "landed\n", base: "b-landed" }));
    const h = setup({ save, reconcile });
    h.set({ value: "landed" });
    await advance(1500);
    expect(h.result.current.state).toBe("offline");
    act(() => void window.dispatchEvent(new Event("online")));
    await advance(0);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(h.result.current.state).toBe("saved");
  });

  it("after a network error, a 409 whose fresh read differs stays a conflict", async () => {
    let attempt = 0;
    const save = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new NetworkError();
      throw new HttpError(409);
    });
    const reconcile = vi.fn(async () => ({ value: "someone else", base: "b-other" }));
    const h = setup({ save, reconcile });
    h.set({ value: "mine" });
    await advance(1500);
    act(() => void window.dispatchEvent(new Event("online")));
    await advance(0);
    expect(h.result.current.state).toBe("conflict");
  });
});

describe("two tabs over one store (AC-08)", () => {
  it("shows the newer copy of another tab without touching the editor value, and dismiss clears it", async () => {
    const mirrorA = stubMirror();
    const save = vi.fn(async () => ({ base: "b" }));
    const h = setup({ save, mirror: mirrorA, value: "shared" });
    const fromTabB: StoredDraftLike = { text: "typed in tab B", base: "b0", savedAt: Date.now(), tabId: "tab-b", seq: Date.now() + 5 };
    act(() => mirrorA.emit({ type: "remote", draft: fromTabB }));
    expect(h.result.current.remote).toEqual(fromTabB);
    expect(h.result.current.dirty).toBe(false);
    await advance(20_000);
    expect(save).not.toHaveBeenCalled(); // nothing is saved or overwritten silently
    act(() => h.result.current.dismissRemote());
    expect(h.result.current.remote).toBeNull();
  });
});

describe("review regressions (ALY-134.2/.3)", () => {
  it("typing through a long outage does not send a request per keystroke", async () => {
    const save = vi.fn(async () => {
      throw new NetworkError();
    });
    const h = setup({ save });
    h.set({ value: "a" });
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 30; i += 1) {
      h.set({ value: `a${"b".repeat(i + 1)}` });
      await advance(500); // 15 s of typing, past the 10 s max-wait
    }
    expect(save.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("does not hammer the server while a backoff is pending", async () => {
    const save = vi.fn(async () => {
      throw new HttpError(500);
    });
    const h = setup({ save });
    h.set({ value: "x" });
    await advance(1500);
    for (let i = 0; i < 5; i += 1) {
      h.set({ value: `x${i}` });
      await advance(300);
    }
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => void h.result.current.onBlur()); // a blur respects the backoff
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("resends the final text when the person reverted while a request was in flight and then left", async () => {
    const calls: { value: string; resolve: () => void }[] = [];
    const save = vi.fn(
      (value: string) =>
        new Promise<{ base: string }>((resolve) => calls.push({ value, resolve: () => resolve({ base: `b${calls.length}` }) })),
    );
    const h = setup({ save, value: "a" });
    h.set({ value: "ab" });
    await advance(1500);
    h.set({ value: "a" }); // reverted: clean as far as the baseline is concerned
    h.unmount();
    await act(async () => calls[0]?.resolve());
    await advance(0);
    expect(calls.map((c) => c.value)).toEqual(["ab", "a"]);
  });

  it("clears the mirror when the text returns to the saved text", async () => {
    const mirror = stubMirror();
    const clear = vi.spyOn(mirror, "clear");
    const h = setup({ mirror });
    h.set({ value: "edited" });
    h.set({ value: "start" });
    expect(clear).toHaveBeenCalledWith("start");
  });

  it("Take theirs ignores the response of a request that was in flight", async () => {
    const calls: { resolve: (r: { base: string }) => void }[] = [];
    const save = vi.fn((_v: string) => new Promise<{ base: string }>((resolve) => calls.push({ resolve })));
    const h = setup({ save });
    h.set({ value: "mine" });
    await advance(1500);
    act(() => h.result.current.takeTheirs("theirs", "bt"));
    h.set({ value: "theirs" });
    await act(async () => calls[0]?.resolve({ base: "late" }));
    await advance(10_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(h.result.current.dirty).toBe(false);
  });
});

describe("logging (BR-06)", () => {
  it("never writes the value to the console, even across failures", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const secret = "very-secret-pasted-token";
    const save = vi.fn(async () => {
      throw new HttpError(500, "BOOM");
    });
    const h = setup({ save });
    h.set({ value: secret });
    await advance(1500);
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  });
});
