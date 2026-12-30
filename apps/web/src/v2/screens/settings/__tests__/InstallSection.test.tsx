import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { InstallState } from "@/lib/pwa/install";

import { InstallSection } from "../InstallSection";

// ALY-272.8 AC-17, AC-19, AC-20, AC-21, BR-02, BR-03: the Install app section per state, with the D-10 copy.
const pwa = vi.hoisted(() => ({
  state: "manual" as InstallState,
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
const section = () => screen.getByRole("region", { name: "Install app" });

beforeEach(() => {
  pwa.state = "manual";
  pwa.listeners.clear();
  pwa.promptInstall.mockReset();
  pwa.promptInstall.mockResolvedValue("accepted");
});

describe("InstallSection", () => {
  it("installed: says so and has no button", () => {
    pwa.state = "installed";
    render(<InstallSection mobile={false} />);
    expect(within(section()).getByRole("heading", { name: "Install app" })).toBeInTheDocument();
    expect(within(section()).getByText("Allye is installed on this device.")).toBeInTheDocument();
    expect(within(section()).queryByRole("button")).not.toBeInTheDocument();
  });

  it("manual: points to the browser menu and has no button", () => {
    render(<InstallSection mobile={false} />);
    expect(within(section()).getByText("Use your browser's menu to install Allye, if it offers it.")).toBeInTheDocument();
    expect(within(section()).queryByRole("button")).not.toBeInTheDocument();
  });

  it("hidden (Electron): renders nothing", () => {
    pwa.state = "hidden";
    const { container } = render(<InstallSection mobile={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("prompt: the Install Allye button calls the install prompt once per press, only from the press", async () => {
    pwa.state = "prompt";
    render(<InstallSection mobile={false} />);
    expect(pwa.promptInstall).not.toHaveBeenCalled();
    const button = within(section()).getByRole("button", { name: "Install Allye" });
    await userEvent.click(button);
    expect(pwa.promptInstall).toHaveBeenCalledTimes(1);
  });

  it("prompt: a double press while the dialog is pending calls the prompt once", async () => {
    pwa.state = "prompt";
    let resolve: (value: string) => void = () => {};
    pwa.promptInstall.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<InstallSection mobile={false} />);
    const button = within(section()).getByRole("button", { name: "Install Allye" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(pwa.promptInstall).toHaveBeenCalledTimes(1);
    await act(async () => resolve("accepted"));
    setState("installed");
    expect(within(section()).getByText("Allye is installed on this device.")).toBeInTheDocument();
  });

  it("ios: How to install opens the sheet with the steps; Done closes it and focus returns to the button", async () => {
    pwa.state = "ios";
    render(<InstallSection mobile={false} />);
    const button = within(section()).getByRole("button", { name: "How to install" });
    await userEvent.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Install Allye" });
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(4);
    expect(pwa.promptInstall).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(button).toHaveFocus());
  });

  it("follows the state live (prompt, then dismissed, then manual)", () => {
    pwa.state = "prompt";
    render(<InstallSection mobile />);
    expect(within(section()).getByRole("button", { name: "Install Allye" })).toBeInTheDocument();
    setState("manual");
    expect(within(section()).queryByRole("button")).not.toBeInTheDocument();
    expect(pwa.promptInstall).not.toHaveBeenCalled();
  });
});
