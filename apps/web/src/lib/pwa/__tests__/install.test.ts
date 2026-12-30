import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InstallEnv, InstallState } from "../install";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

interface FakePromptEvent extends Event {
  prompt: ReturnType<typeof vi.fn>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makePromptEvent(
  userChoice: FakePromptEvent["userChoice"] = Promise.resolve({ outcome: "accepted", platform: "web" }),
): FakePromptEvent {
  const event = new Event("beforeinstallprompt", { cancelable: true }) as FakePromptEvent;
  event.prompt = vi.fn(() => Promise.resolve());
  event.userChoice = userChoice;
  return event;
}

function stubMatchMedia(standalone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: standalone && query === "(display-mode: standalone)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function stubNavigator(opts: { userAgent?: string; maxTouchPoints?: number; standalone?: boolean }) {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(opts.userAgent ?? WINDOWS_UA);
  // jsdom has no maxTouchPoints: define it on the instance (removed in afterEach).
  Object.defineProperty(window.navigator, "maxTouchPoints", {
    value: opts.maxTouchPoints ?? 0,
    configurable: true,
  });
  if (opts.standalone === undefined) {
    delete (window.navigator as { standalone?: boolean }).standalone;
  } else {
    Object.defineProperty(window.navigator, "standalone", { value: opts.standalone, configurable: true });
  }
}

async function loadStores() {
  vi.resetModules();
  await import("../install-capture");
  return import("../install");
}

beforeEach(() => {
  stubMatchMedia(false);
  stubNavigator({});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as { electronAPI?: unknown }).electronAPI;
  delete (window.navigator as { standalone?: boolean }).standalone;
  delete (window.navigator as { maxTouchPoints?: number }).maxTouchPoints;
});

describe("computeInstallState (AC-15)", () => {
  // Independent oracle, written plainly from the spec: hidden > installed > prompt > ios > manual.
  function expectedState(env: InstallEnv): InstallState {
    if (env.isElectron) return "hidden";
    if (env.displayModeStandalone || env.navigatorStandalone || env.appInstalled) return "installed";
    if (env.hasPromptEvent) return "prompt";
    const iPhoneLike = /iPhone|iPad|iPod/.test(env.userAgent);
    const iPadOsAsMac = env.userAgent.includes("Macintosh") && env.maxTouchPoints > 1;
    if (iPhoneLike || iPadOsAsMac) return "ios";
    return "manual";
  }

  const devices: Array<{ name: string; userAgent: string; maxTouchPoints: number }> = [
    { name: "iPhone", userAgent: IPHONE_UA, maxTouchPoints: 5 },
    { name: "iPadOS reporting a Macintosh UA", userAgent: MAC_UA, maxTouchPoints: 5 },
    { name: "desktop Safari", userAgent: MAC_UA, maxTouchPoints: 0 },
    { name: "Mac with one touch point", userAgent: MAC_UA, maxTouchPoints: 1 },
    { name: "Android Chrome", userAgent: ANDROID_UA, maxTouchPoints: 5 },
    { name: "Windows desktop", userAgent: WINDOWS_UA, maxTouchPoints: 0 },
  ];
  const flags = [false, true];

  const cases: InstallEnv[] = [];
  for (const isElectron of flags)
    for (const displayModeStandalone of flags)
      for (const navigatorStandalone of flags)
        for (const appInstalled of flags)
          for (const hasPromptEvent of flags)
            for (const device of devices)
              cases.push({
                isElectron,
                displayModeStandalone,
                navigatorStandalone,
                appInstalled,
                hasPromptEvent,
                userAgent: device.userAgent,
                maxTouchPoints: device.maxTouchPoints,
              });

  it("returns the state of the precedence table for every combination", async () => {
    const { computeInstallState } = await loadStores();
    expect(cases).toHaveLength(2 ** 5 * devices.length);
    for (const env of cases) {
      expect(computeInstallState(env), JSON.stringify(env)).toBe(expectedState(env));
    }
  });

  it("covers every state at least once", async () => {
    const { computeInstallState } = await loadStores();
    const seen = new Set(cases.map((env) => computeInstallState(env)));
    expect([...seen].sort()).toEqual(["hidden", "installed", "ios", "manual", "prompt"]);
  });

  it("does not treat desktop Safari or a one-touch Mac as ios", async () => {
    const { computeInstallState } = await loadStores();
    const base = {
      isElectron: false,
      displayModeStandalone: false,
      navigatorStandalone: false,
      appInstalled: false,
      hasPromptEvent: false,
    };
    expect(computeInstallState({ ...base, userAgent: MAC_UA, maxTouchPoints: 0 })).toBe("manual");
    expect(computeInstallState({ ...base, userAgent: MAC_UA, maxTouchPoints: 1 })).toBe("manual");
    expect(computeInstallState({ ...base, userAgent: MAC_UA, maxTouchPoints: 5 })).toBe("ios");
  });
});

describe("isStandaloneDisplay", () => {
  it("is false in a browser tab, true in display-mode standalone or with navigator.standalone", async () => {
    expect((await loadStores()).isStandaloneDisplay()).toBe(false);
    stubMatchMedia(true);
    expect((await loadStores()).isStandaloneDisplay()).toBe(true);
    stubMatchMedia(false);
    stubNavigator({ userAgent: IPHONE_UA, maxTouchPoints: 5, standalone: true });
    expect((await loadStores()).isStandaloneDisplay()).toBe(true);
  });

  it("is false with no window", async () => {
    const { isStandaloneDisplay } = await loadStores();
    vi.stubGlobal("window", undefined);
    expect(isStandaloneDisplay()).toBe(false);
  });
});

describe("getInstallState reads the live environment", () => {
  it("is hidden in Electron even with a captured event", async () => {
    (window as { electronAPI?: unknown }).electronAPI = {};
    const { getInstallState } = await loadStores();
    window.dispatchEvent(makePromptEvent());
    expect(getInstallState()).toBe("hidden");
  });

  it("is installed in display-mode standalone", async () => {
    stubMatchMedia(true);
    const { getInstallState } = await loadStores();
    expect(getInstallState()).toBe("installed");
  });

  it("is installed with navigator.standalone", async () => {
    stubNavigator({ userAgent: IPHONE_UA, maxTouchPoints: 5, standalone: true });
    const { getInstallState } = await loadStores();
    expect(getInstallState()).toBe("installed");
  });

  it("is ios on an iPhone browser tab and manual on a plain desktop", async () => {
    stubNavigator({ userAgent: IPHONE_UA, maxTouchPoints: 5, standalone: false });
    expect((await loadStores()).getInstallState()).toBe("ios");
    stubNavigator({});
    expect((await loadStores()).getInstallState()).toBe("manual");
  });

  it("is hidden with no window", async () => {
    const { getInstallState } = await loadStores();
    vi.stubGlobal("window", undefined);
    expect(getInstallState()).toBe("hidden");
  });
});

describe("beforeinstallprompt capture (AC-16, AC-19)", () => {
  it("keeps an event fired before the store module loads and reads prompt", async () => {
    vi.resetModules();
    await import("../install-capture");
    const event = makePromptEvent();
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);

    const { getInstallState } = await import("../install");
    expect(getInstallState()).toBe("prompt");
  });

  it("never calls prompt() on import, subscribe or mount", async () => {
    vi.resetModules();
    await import("../install-capture");
    const event = makePromptEvent();
    window.dispatchEvent(event);

    const { getInstallState, subscribeInstallState, useInstallState } = await import("../install");
    const unsubscribe = subscribeInstallState(() => {});
    getInstallState();
    const { result, unmount } = renderHook(() => useInstallState());
    expect(result.current).toBe("prompt");
    unmount();
    unsubscribe();
    expect(event.prompt).not.toHaveBeenCalled();
  });

  it("moves the hook from manual to prompt without a reload, and to installed on appinstalled", async () => {
    const { useInstallState } = await loadStores();
    const { result } = renderHook(() => useInstallState());
    expect(result.current).toBe("manual");

    act(() => {
      window.dispatchEvent(makePromptEvent());
    });
    expect(result.current).toBe("prompt");

    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(result.current).toBe("installed");
  });

  it("appinstalled wins over a captured event and drops it", async () => {
    const { getInstallState, promptInstall } = await loadStores();
    const event = makePromptEvent();
    window.dispatchEvent(event);
    window.dispatchEvent(new Event("appinstalled"));
    expect(getInstallState()).toBe("installed");
    expect(await promptInstall()).toBe("unavailable");
    expect(event.prompt).not.toHaveBeenCalled();
  });
});

describe("promptInstall (AC-19)", () => {
  it("is unavailable when nothing was captured", async () => {
    const { promptInstall } = await loadStores();
    expect(await promptInstall()).toBe("unavailable");
  });

  it("calls prompt() once and clears the event before userChoice settles", async () => {
    const { getInstallState, promptInstall } = await loadStores();
    const choice = deferred<{ outcome: "accepted" | "dismissed"; platform: string }>();
    const event = makePromptEvent(choice.promise);
    window.dispatchEvent(event);
    expect(getInstallState()).toBe("prompt");

    const first = promptInstall();
    expect(event.prompt).toHaveBeenCalledTimes(1);
    // userChoice is still pending: the stored event is already gone.
    expect(getInstallState()).toBe("manual");

    // A double press is a no-op.
    expect(await promptInstall()).toBe("unavailable");
    expect(event.prompt).toHaveBeenCalledTimes(1);

    choice.resolve({ outcome: "accepted", platform: "web" });
    expect(await first).toBe("accepted");
    expect(event.prompt).toHaveBeenCalledTimes(1);
  });

  it("returns dismissed, stays manual, and prompts again only after a new browser event", async () => {
    const { getInstallState, promptInstall } = await loadStores();
    const first = makePromptEvent(Promise.resolve({ outcome: "dismissed", platform: "web" }));
    window.dispatchEvent(first);

    expect(await promptInstall()).toBe("dismissed");
    expect(getInstallState()).toBe("manual");
    expect(await promptInstall()).toBe("unavailable");

    const second = makePromptEvent();
    window.dispatchEvent(second);
    expect(getInstallState()).toBe("prompt");
    expect(first.prompt).toHaveBeenCalledTimes(1);
  });

  it("returns unavailable when prompt() throws", async () => {
    const { getInstallState, promptInstall } = await loadStores();
    const event = makePromptEvent();
    event.prompt.mockImplementation(() => {
      throw new DOMException("already used", "InvalidStateError");
    });
    window.dispatchEvent(event);
    expect(await promptInstall()).toBe("unavailable");
    expect(getInstallState()).toBe("manual");
  });
});

describe("detectPlatform", () => {
  it("names the platform from the user agent and touch points", async () => {
    const { detectPlatform } = await loadStores();
    expect(detectPlatform({ userAgent: IPHONE_UA, maxTouchPoints: 5 })).toBe("ios");
    expect(detectPlatform({ userAgent: MAC_UA, maxTouchPoints: 5 })).toBe("ios");
    expect(detectPlatform({ userAgent: MAC_UA, maxTouchPoints: 0 })).toBe("desktop");
    expect(detectPlatform({ userAgent: WINDOWS_UA, maxTouchPoints: 0 })).toBe("desktop");
    expect(detectPlatform({ userAgent: ANDROID_UA, maxTouchPoints: 5 })).toBe("android");
    expect(detectPlatform({ userAgent: "", maxTouchPoints: 0 })).toBe("unknown");
  });

  it("reads the live navigator by default", async () => {
    stubNavigator({ userAgent: ANDROID_UA, maxTouchPoints: 5 });
    const { detectPlatform } = await loadStores();
    expect(detectPlatform()).toBe("android");
  });
});
