import { act, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { InstallState } from "@/lib/pwa/install";

import { InstallSheet } from "../InstallSheet";
import { useInstallAction } from "../useInstallAction";

// AC-18, AC-19, BR-03 (ALY-272.8): one press logic for the Settings control and the More row.
const pwa = vi.hoisted(() => ({
  state: "prompt" as InstallState,
  listeners: new Set<() => void>(),
  promptInstall: vi.fn(),
}));

vi.mock("@/lib/pwa/install", async () => {
  const react = await import("react");
  return {
    useInstallState: () =>
      react.useSyncExternalStore(
        (listener) => {
          pwa.listeners.add(listener);
          return () => pwa.listeners.delete(listener);
        },
        () => pwa.state,
      ),
    promptInstall: pwa.promptInstall,
  };
});

const setState = (state: InstallState) => {
  pwa.state = state;
  act(() => pwa.listeners.forEach((listener) => listener()));
};

function Trigger() {
  const action = useInstallAction();
  return (
    <>
      {action.visible ? (
        <button type="button" disabled={action.pending} onClick={action.onPress}>
          {action.label}
        </button>
      ) : null}
      <InstallSheet {...action.sheetProps} />
    </>
  );
}

beforeEach(() => {
  pwa.state = "prompt";
  pwa.listeners.clear();
  pwa.promptInstall.mockReset();
  pwa.promptInstall.mockResolvedValue("accepted");
});

describe("useInstallAction", () => {
  it("never calls promptInstall on render, mount or a state change (AC-19, BR-03)", () => {
    const { rerender } = renderHook(() => useInstallAction());
    rerender();
    setState("ios");
    setState("prompt");
    setState("installed");
    setState("manual");
    setState("hidden");
    expect(pwa.promptInstall).not.toHaveBeenCalled();
  });

  it.each([
    ["prompt", "Install Allye", true],
    ["ios", "How to install", true],
    ["installed", null, false],
    ["manual", null, false],
    ["hidden", null, false],
  ] as const)("state %s: label %s, visible %s", (state, label, visible) => {
    pwa.state = state;
    const { result } = renderHook(() => useInstallAction());
    expect(result.current.state).toBe(state);
    expect(result.current.visible).toBe(visible);
    expect(result.current.label).toBe(label);
  });

  it("prompt: a press calls promptInstall once and stays disabled while it is pending", async () => {
    let resolve: (value: string) => void = () => {};
    pwa.promptInstall.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<Trigger />);
    const button = screen.getByRole("button", { name: "Install Allye" });
    await userEvent.click(button);
    expect(pwa.promptInstall).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(pwa.promptInstall).toHaveBeenCalledTimes(1);
    await act(async () => resolve("dismissed"));
    expect(button).toBeEnabled();
  });

  it("prompt: a press does not open the sheet", async () => {
    render(<Trigger />);
    await userEvent.click(screen.getByRole("button", { name: "Install Allye" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("ios: a press opens the sheet and does not prompt", async () => {
    pwa.state = "ios";
    render(<Trigger />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "How to install" }));
    expect(await screen.findByRole("dialog", { name: "Install Allye" })).toBeInTheDocument();
    expect(pwa.promptInstall).not.toHaveBeenCalled();
  });

  it("a press in any other state does nothing", () => {
    for (const state of ["installed", "manual", "hidden"] as const) {
      pwa.state = state;
      const { result } = renderHook(() => useInstallAction());
      act(() => result.current.onPress());
      expect(result.current.sheetProps.open).toBe(false);
    }
    expect(pwa.promptInstall).not.toHaveBeenCalled();
  });
});
