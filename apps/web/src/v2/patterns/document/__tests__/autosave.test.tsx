import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAutosave, type AutosaveOptions, type DraftMirrorLike, type SaveFailure } from "../autosave";

// Autosave engine core (ALY-134.2; BR-01, BR-03, AC-01, AC-04, AC-10). Fake timers throughout.

const classify = (): SaveFailure => ({ kind: "failed" });
const isSame = (a: string, b: string) => a.trim() === b.trim();

interface Deferred {
  resolve: (value?: { base?: string | null }) => void;
  reject: (error: unknown) => void;
}

function deferredSave() {
  const calls: { value: string; signal: AbortSignal; base: string | null; deferred: Deferred }[] = [];
  const save = vi.fn((value: string, signal: AbortSignal, base: string | null) => {
    return new Promise<{ base?: string | null } | void>((resolve, reject) => {
      calls.push({ value, signal, base, deferred: { resolve, reject } });
    });
  });
  return { save, calls };
}

function memoryMirror(options: { failWrites?: boolean } = {}) {
  const entries = new Map<string, { text: string; base: string | null }>();
  const mirror: DraftMirrorLike & { writes: string[]; entries: typeof entries; failWrites: boolean } = {
    writes: [],
    entries,
    failWrites: options.failWrites ?? false,
    write(text, base) {
      this.writes.push(text);
      if (this.failWrites) return false;
      entries.set("k", { text, base });
      return true;
    },
    clear() {
      return entries.delete("k");
    },
  };
  return mirror;
}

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

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useAutosave core (ALY-134.2)", () => {
  it("never saves on mount or for an unchanged value", async () => {
    const save = vi.fn(async () => undefined);
    const h = setup({ save });
    await advance(20_000);
    expect(save).not.toHaveBeenCalled();
    h.set({ value: "start\n" }); // trimmed: the same text, server normalization
    await advance(20_000);
    expect(save).not.toHaveBeenCalled();
    expect(h.result.current.dirty).toBe(false);
    expect(h.result.current.state).toBe("idle");
  });

  it("saves 1.5 s after the last change, not before", async () => {
    const save = vi.fn(async (_value: string) => ({ base: "b2" }));
    const h = setup({ save });
    h.set({ value: "a" });
    await advance(1000);
    h.set({ value: "ab" });
    await advance(1499);
    expect(save).not.toHaveBeenCalled();
    expect(h.result.current.state).toBe("dirty");
    await advance(2);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toBe("ab");
    expect(h.result.current.state).toBe("saved");
    expect(h.result.current.dirty).toBe(false);
  });

  it("saves at most 10 s after the first unsaved change while typing", async () => {
    const { save, calls } = deferredSave();
    const h = setup({ save });
    for (let i = 1; i <= 12; i += 1) {
      h.set({ value: `v${i}` });
      await advance(1000);
    }
    // 12 s of typing with a change every second: the first save fired at 10 s with the value of that moment
    expect(save).toHaveBeenCalledTimes(1);
    expect(calls[0]?.value).toBe("v10");
  });

  it("keeps one call in flight and queues only the latest value", async () => {
    const { save, calls } = deferredSave();
    const h = setup({ save });
    h.set({ value: "one" });
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(h.result.current.state).toBe("saving");

    h.set({ value: "two" });
    await advance(1500);
    h.set({ value: "three" });
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(1); // still the first one in flight

    await act(async () => calls[0]?.deferred.resolve({ base: "b1" }));
    await advance(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(calls[1]?.value).toBe("three");
    expect(calls[1]?.base).toBe("b1");
    await act(async () => calls[1]?.deferred.resolve({ base: "b2" }));
    await advance(5000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(h.result.current.state).toBe("saved");
  });

  it("flushes on Cmd/Ctrl+S (and prevents the browser save), on blur, on pagehide and on unmount", async () => {
    const save = vi.fn(async (_value: string) => ({ base: "b" }));
    const h = setup({ save });

    h.set({ value: "s1" });
    const event = new KeyboardEvent("keydown", { key: "s", metaKey: true, cancelable: true });
    act(() => void window.dispatchEvent(event));
    await advance(0);
    expect(event.defaultPrevented).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);

    h.set({ value: "s2" });
    await act(async () => void h.result.current.onBlur());
    expect(save).toHaveBeenCalledTimes(2);

    h.set({ value: "s3" });
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await advance(0);
    expect(save).toHaveBeenCalledTimes(3);

    h.set({ value: "s4" });
    h.unmount();
    await advance(0);
    expect(save).toHaveBeenCalledTimes(4);
    expect(save.mock.calls.map((call) => call[0])).toEqual(["s1", "s2", "s3", "s4"]);
  });

  it("leaves Cmd/Ctrl+S alone when nothing is dirty", async () => {
    setup();
    const event = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true });
    act(() => void window.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
  });

  it("mirrors every change synchronously with the base and clears the mirror only after a successful save", async () => {
    const mirror = memoryMirror();
    const { save, calls } = deferredSave();
    const h = setup({ save, mirror, base: "b0" });
    h.set({ value: "m1" });
    expect(mirror.writes).toEqual(["m1"]); // before any timer
    h.set({ value: "m12" });
    expect(mirror.entries.get("k")).toEqual({ text: "m12", base: "b0" });
    await advance(1500);
    expect(mirror.entries.has("k")).toBe(true); // still in flight
    await act(async () => calls[0]?.deferred.resolve({ base: "b1" }));
    expect(mirror.entries.has("k")).toBe(false);
  });

  it("does not clear the mirror when newer text was typed during the save", async () => {
    const mirror = memoryMirror();
    const { save, calls } = deferredSave();
    const h = setup({ save, mirror });
    h.set({ value: "first" });
    await advance(1500);
    h.set({ value: "first and more" });
    await act(async () => calls[0]?.deferred.resolve({ base: "b1" }));
    expect(mirror.entries.get("k")?.text).toBe("first and more");
    expect(h.result.current.dirty).toBe(true);
  });

  it("shows not-kept and keeps the field dirty when the mirror write fails, and saves anyway", async () => {
    const mirror = memoryMirror({ failWrites: true });
    const save = vi.fn(async () => ({ base: "b" }));
    const h = setup({ save, mirror });
    h.set({ value: "x".repeat(70_000) });
    expect(h.result.current.state).toBe("not-kept");
    expect(h.result.current.dirty).toBe(true);
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(h.result.current.state).toBe("saved");
  });

  it("binds the save to the entity of the change: an entity switch flushes the old one once and ignores its late response", async () => {
    const first = deferredSave();
    const second = deferredSave();
    const h = setup({ save: first.save, entityKey: "spec-1:content", value: "doc one" });
    h.set({ value: "doc one edited" });
    // switch to another document before the idle timer fires
    h.set({ save: second.save, entityKey: "spec-2:content", value: "doc two" });
    await advance(0);
    expect(first.save).toHaveBeenCalledTimes(1);
    expect(first.calls[0]?.value).toBe("doc one edited");
    expect(first.calls[0]?.signal.aborted).toBe(false);
    expect(second.save).not.toHaveBeenCalled();
    expect(h.result.current.dirty).toBe(false);

    await act(async () => first.calls[0]?.deferred.resolve({ base: "late" }));
    await advance(5000);
    expect(h.result.current.state).toBe("idle"); // the new entity's state is untouched
    expect(second.save).not.toHaveBeenCalled();
  });

  it("never aborts the flush on unmount", async () => {
    const { save, calls } = deferredSave();
    const h = setup({ save });
    h.set({ value: "bye" });
    h.unmount();
    await advance(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal.aborted).toBe(false);
    await act(async () => calls[0]?.deferred.resolve({ base: "b" }));
    expect(calls[0]?.signal.aborted).toBe(false);
  });

  it("does not save while composing (IME) and saves once composition ends", async () => {
    const save = vi.fn(async (_value: string) => ({ base: "b" }));
    let composing = true;
    const h = setup({ save, isComposing: () => composing });
    h.set({ value: "にほん" });
    await advance(6000);
    expect(save).not.toHaveBeenCalled();
    composing = false;
    await advance(1500);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toBe("にほん");
  });

  it("never touches the value: a response does not re-seed the editor", async () => {
    const save = vi.fn(async () => ({ base: "b" }));
    const h = setup({ save });
    h.set({ value: "typing" });
    await advance(1500);
    // the hook owns no value; the only inputs are the props
    expect(save).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.result.current)).not.toContain("value");
  });

  it("is read-only without work while disabled", async () => {
    const save = vi.fn(async () => undefined);
    const mirror = memoryMirror();
    const h = setup({ save, mirror, enabled: false });
    expect(h.result.current.state).toBe("read-only");
    h.set({ value: "edited" });
    await advance(20_000);
    expect(save).not.toHaveBeenCalled();
    expect(mirror.writes).toEqual([]);
  });
});
