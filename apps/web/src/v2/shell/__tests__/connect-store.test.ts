import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONNECT_HARNESS_KEY,
  autoOpenedKey,
  hasAutoOpened,
  markAutoOpened,
  readLastHarness,
  writeLastHarness,
} from "../connect/connect-prefs";
import { connectEntryState, connectStore, useConnectStore, type ConnectState } from "../connect-store";

// connect-store + connect-prefs (ALY-254.3, AC-07, AC-16, AC-22, BR-06, BR-07, BR-08, BR-10): one open store for every
// entry point, the last harness persisted, waiting session-only, focus returned to the opener on close.

const state = (over: Partial<ConnectState> = {}): ConnectState => ({
  open: false,
  harness: "claude-code",
  waiting: null,
  grants: { status: "success", count: 0 },
  ...over,
});

beforeEach(() => {
  window.localStorage.clear();
  connectStore.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("connect-prefs", () => {
  it("stores the last harness under allye:connect:harness and falls back to claude-code on junk", () => {
    expect(CONNECT_HARNESS_KEY).toBe("allye:connect:harness");
    expect(readLastHarness()).toBe("claude-code");
    writeLastHarness("codex");
    expect(window.localStorage.getItem("allye:connect:harness")).toBe("codex");
    expect(readLastHarness()).toBe("codex");
    window.localStorage.setItem("allye:connect:harness", "<script>");
    expect(readLastHarness()).toBe("claude-code");
  });

  it("keeps the auto-open flag per user outside the allye:kb: prefix", () => {
    expect(autoOpenedKey("u1")).toBe("allye:connect:auto-opened:u1");
    expect(autoOpenedKey("u1").startsWith("allye:kb:")).toBe(false);
    expect(hasAutoOpened("u1")).toBe(false);
    markAutoOpened("u1");
    expect(hasAutoOpened("u1")).toBe(true);
    expect(hasAutoOpened("u2")).toBe(false);
  });

  it("swallows storage errors (read, write)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readLastHarness()).toBe("claude-code");
    expect(hasAutoOpened("u1")).toBe(false);
    expect(() => writeLastHarness("pi")).not.toThrow();
    expect(() => markAutoOpened("u1")).not.toThrow();
  });
});

describe("connectEntryState", () => {
  it("is unknown until the grants read succeeded, then connected > waiting > setup", () => {
    expect(connectEntryState(state({ grants: { status: "pending", count: 0 } }))).toBe("unknown");
    expect(connectEntryState(state({ grants: { status: "error", count: 3 } }))).toBe("unknown");
    expect(connectEntryState(state({ grants: { status: "success", count: 0 } }))).toBe("setup");
    expect(connectEntryState(state({ waiting: "codex" }))).toBe("waiting");
    expect(connectEntryState(state({ grants: { status: "success", count: 2 }, waiting: "codex" }))).toBe("connected");
  });
});

describe("connectStore", () => {
  it("starts closed on claude-code with pending grants", () => {
    const s = connectStore.getState();
    expect([s.open, s.harness, s.waiting, s.grants]).toEqual([false, "claude-code", null, { status: "pending", count: 0 }]);
  });

  it("opens on the last selected harness (AC-07, BR-08)", () => {
    writeLastHarness("opencode");
    connectStore.openConnect();
    expect(connectStore.getState().open).toBe(true);
    expect(connectStore.getState().harness).toBe("opencode");
  });

  it("a deep link harness opens it and becomes the last selected one (BR-08)", () => {
    connectStore.openConnect({ harness: "pi" });
    expect(connectStore.getState().harness).toBe("pi");
    expect(readLastHarness()).toBe("pi");
  });

  it("selectHarness updates the harness and persists it (AC-09, BR-08)", () => {
    connectStore.openConnect();
    connectStore.selectHarness("omp");
    expect(connectStore.getState().harness).toBe("omp");
    expect(readLastHarness()).toBe("omp");
  });

  it("markWaiting marks the selected harness, only while no grant exists, and never persists it (BR-06)", () => {
    connectStore.setGrants({ status: "success", count: 0 });
    connectStore.selectHarness("codex");
    connectStore.markWaiting();
    expect(connectStore.getState().waiting).toBe("codex");
    const stored = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i));
    expect(stored).toEqual(["allye:connect:harness"]);

    connectStore.reset();
    connectStore.setGrants({ status: "success", count: 1 });
    connectStore.markWaiting();
    expect(connectStore.getState().waiting).toBeNull();
  });

  it("a grant ends waiting (BR-06)", () => {
    connectStore.setGrants({ status: "success", count: 0 });
    connectStore.markWaiting();
    expect(connectStore.getState().waiting).toBe("claude-code");
    connectStore.setGrants({ status: "success", count: 1 });
    expect(connectStore.getState().waiting).toBeNull();
    expect(connectEntryState(connectStore.getState())).toBe("connected");
  });

  it("keeps waiting while the dialog is closed and reset clears everything", () => {
    connectStore.openConnect();
    connectStore.markWaiting();
    connectStore.close();
    expect(connectStore.getState().open).toBe(false);
    expect(connectStore.getState().waiting).toBe("claude-code");
    connectStore.reset();
    expect(connectStore.getState().waiting).toBeNull();
    expect(connectStore.getState().grants).toEqual({ status: "pending", count: 0 });
  });

  it("close returns focus to the control that opened it (AC-22)", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    connectStore.openConnect({ opener });
    expect(opener).not.toHaveFocus();
    connectStore.close();
    await vi.waitFor(() => expect(opener).toHaveFocus());
  });

  it("close without an opener, or with a detached one, does not throw", async () => {
    connectStore.openConnect();
    expect(() => connectStore.close()).not.toThrow();
    const gone = document.createElement("button");
    connectStore.openConnect({ opener: gone });
    expect(() => connectStore.close()).not.toThrow();
    await new Promise((r) => setTimeout(r, 5));
  });

  it("is observable through useConnectStore", () => {
    const { result } = renderHook(() => useConnectStore());
    expect(result.current.open).toBe(false);
    act(() => result.current.openConnect({ harness: "codex" }));
    expect(result.current.open).toBe(true);
    expect(result.current.harness).toBe("codex");
    act(() => result.current.setGrants({ status: "success", count: 2 }));
    expect(result.current.grants).toEqual({ status: "success", count: 2 });
  });
});
