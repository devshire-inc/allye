import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthFrame } from "../AuthFrame";

afterEach(() => {
  delete window.electronAPI;
});

describe("AuthFrame", () => {
  it("renders children standalone, with no router or providers, and no title bar on web", () => {
    render(
      <AuthFrame>
        <p>Sign in</p>
      </AuthFrame>,
    );
    expect(screen.getByText("Sign in")).toBeInTheDocument();
    expect(screen.queryByTestId("v2-titlebar")).toBeNull();
  });

  // ALY-272.6 (AC-13, BR-05): the frame is fixed to the screen edges and outside every provider, so it pads the
  // four insets itself with the safe-area keys (0 at zero insets); jsdom cannot compute env(), the classes are the proof.
  it("pads the four safe-area insets on its fixed frame, content inside", () => {
    render(
      <AuthFrame>
        <p>Sign in</p>
      </AuthFrame>,
    );
    const frame = screen.getByText("Sign in").parentElement?.parentElement as HTMLElement;
    expect(frame).toHaveClass("fixed", "inset-0", "pt-ay-safe-top", "pr-ay-safe-right", "pb-ay-safe-bottom", "pl-ay-safe-left");
    expect(frame.contains(screen.getByText("Sign in"))).toBe(true);
  });

  it("shows the title bar on Electron", () => {
    window.electronAPI = {
      isMaximized: vi.fn().mockResolvedValue(false),
      onMaximizedChange: vi.fn(() => vi.fn()),
      minimize: vi.fn(),
      maximize: vi.fn(),
      close: vi.fn(),
      platform: "linux",
    } as never;
    render(
      <AuthFrame>
        <p>Sign in</p>
      </AuthFrame>,
    );
    expect(screen.getByTestId("v2-titlebar")).toBeInTheDocument();
    expect(screen.getByText("Sign in")).toBeInTheDocument();
  });
});
