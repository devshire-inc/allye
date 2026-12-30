import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TitleBar } from "../TitleBar";

function mockApi(platform = "linux", initial = false) {
  let cb: (m: boolean) => void = () => {};
  const api = {
    isMaximized: vi.fn().mockResolvedValue(initial),
    onMaximizedChange: vi.fn((c: (m: boolean) => void) => {
      cb = c;
      return vi.fn();
    }),
    minimize: vi.fn(),
    maximize: vi.fn(),
    close: vi.fn(),
    platform,
  };
  window.electronAPI = api as never;
  return { api, emit: (m: boolean) => cb(m) };
}

afterEach(() => {
  delete window.electronAPI;
});

describe("TitleBar", () => {
  it("renders nothing outside Electron", () => {
    const { container } = render(<TitleBar />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a drag region and controls that call the window API", async () => {
    const { api } = mockApi();
    const user = userEvent.setup();
    render(<TitleBar />);
    expect(screen.getByTestId("v2-titlebar")).toHaveAttribute("data-app-region", "drag");
    expect(screen.getByRole("button", { name: "Minimize" }).parentElement).toHaveAttribute("data-app-region", "no-drag");
    await user.click(screen.getByRole("button", { name: "Minimize" }));
    await user.click(screen.getByRole("button", { name: "Maximize" }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(api.minimize).toHaveBeenCalled();
    expect(api.maximize).toHaveBeenCalled();
    expect(api.close).toHaveBeenCalled();
  });

  it("reflects the maximized state", async () => {
    const { emit } = mockApi("win32", true);
    render(<TitleBar />);
    expect(await screen.findByRole("button", { name: "Restore" })).toBeInTheDocument();
    act(() => emit(false));
    expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
  });

  it("hides the controls on macOS but keeps the drag strip", () => {
    mockApi("darwin");
    render(<TitleBar />);
    expect(screen.getByTestId("v2-titlebar")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
