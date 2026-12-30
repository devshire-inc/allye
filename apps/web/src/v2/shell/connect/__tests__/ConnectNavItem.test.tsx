import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { connectStore } from "../../connect-store";
import { ConnectNavItem } from "../ConnectNavItem";

// ConnectNavItem (ALY-254.4, AC-01, AC-02, AC-04, AC-05, AC-06, AC-07, BR-12, D-02, D-14): the always-visible nav entry.
// It reads only the connect store (the shell tests render without a QueryClientProvider), so each state is set there.

const grants = (status: "pending" | "error" | "success", count = 0) => act(() => connectStore.setGrants({ status, count }));

beforeEach(() => {
  window.localStorage.clear();
  connectStore.reset();
});
afterEach(cleanup);

describe("ConnectNavItem expanded", () => {
  it("setup: Connect agent with a dashed setup tag on the canvas surface (AC-01)", () => {
    grants("success", 0);
    render(<ConnectNavItem collapsed={false} />);
    const button = screen.getByRole("button", { name: /connect agent/i });
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveTextContent("Connect agent");
    expect(button.className).toEqual(expect.stringContaining("bg-ay-r"));
    expect(button.className).toEqual(expect.stringContaining("ring-ay-b2"));
    expect(button.className).toEqual(expect.stringContaining("text-ay-t"));
    expect(button.className).toEqual(expect.stringContaining("font-semibold"));
    const tag = screen.getByText("setup");
    expect(tag.className).toEqual(expect.stringContaining("border-dashed"));
    expect(tag.className).toEqual(expect.stringContaining("border-ay-warn"));
    expect(tag.className).toEqual(expect.stringContaining("bg-ay-ws"));
    expect(tag.className).toEqual(expect.stringContaining("text-ay-warn"));
  });

  it("connected and unknown keep the one-line nav-item metrics (D-02)", () => {
    for (const [status, count] of [["success", 2], ["pending", 0]] as const) {
      cleanup();
      connectStore.reset();
      grants(status, count);
      render(<ConnectNavItem collapsed={false} />);
      const button = screen.getByRole("button");
      expect(button.className).toMatch(/(^|\s)h-ay-nav-item(\s|$)/);
      expect(button.className).not.toEqual(expect.stringContaining("min-h-ay-nav-item"));
      expect(button.querySelector("span.truncate")).not.toBeNull();
    }
  });

  it("connected: Agents with the standard Badge count and the plain nav-item look, no tag (AC-02, BR-12, D-02)", () => {
    grants("success", 2);
    render(<ConnectNavItem collapsed={false} />);
    const button = screen.getByRole("button", { name: /agents/i });
    expect(button).toHaveTextContent("Agents");
    expect(screen.queryByText("setup")).toBeNull();
    expect(screen.queryByText("waiting")).toBeNull();
    const badge = screen.getByText("2");
    expect(badge.className).toEqual(expect.stringContaining("bg-ay-a"));
    expect(badge.className).toEqual(expect.stringContaining("text-ay-bg"));
    for (const token of ["border-transparent", "text-ay-t2", "hover:bg-ay-r", "hover:text-ay-t"]) {
      expect(button.className).toEqual(expect.stringContaining(token));
    }
    for (const forbidden of ["font-semibold", "ring", "bg-ay-as", "bg-ay-ws", "bg-ay-a ", "border-ay-a"]) {
      expect(button.className).not.toEqual(expect.stringContaining(forbidden));
    }
  });

  it.each([["pending"], ["error"]] as const)("unknown (%s): Connect agent with no tag, dot or count (AC-06)", (status) => {
    grants(status, 0);
    const { container } = render(<ConnectNavItem collapsed={false} />);
    expect(screen.getByRole("button", { name: "Connect agent" })).toHaveTextContent(/^Connect agent$/);
    expect(container.querySelector("[aria-hidden='true']:not(svg)")).toBeNull();
    expect(connectStore.getState().open).toBe(false);
  });

  it("opens the dialog on the last harness with itself as the opener (AC-07)", async () => {
    window.localStorage.setItem("allye:connect:harness", "codex");
    grants("success", 0);
    render(<ConnectNavItem collapsed={false} />);
    const button = screen.getByRole("button", { name: /connect agent/i });
    await userEvent.click(button);
    expect(connectStore.getState().open).toBe(true);
    expect(connectStore.getState().harness).toBe("codex");
    act(() => connectStore.close());
    await new Promise((r) => setTimeout(r, 5));
    expect(button).toHaveFocus();
  });
});

describe("ConnectNavItem rail (AC-05)", () => {
  it("setup: icon only, title and a state name, aria-hidden warn dot", () => {
    grants("success", 0);
    const { container } = render(<ConnectNavItem collapsed />);
    const button = screen.getByRole("button", { name: "Connect agent, setup needed" });
    expect(button).toHaveAttribute("title", "Connect agent, setup needed");
    expect(button.textContent).toBe("");
    const dot = container.querySelector("span[aria-hidden='true']");
    expect(dot).not.toBeNull();
    expect(dot!.className).toEqual(expect.stringContaining("bg-ay-warn"));
    expect(dot!.className).not.toEqual(expect.stringContaining("animate-ay-pulse"));
  });

  it("waiting: the dot pulses", () => {
    grants("success", 0);
    act(() => connectStore.markWaiting());
    const { container } = render(<ConnectNavItem collapsed />);
    expect(screen.getByRole("button", { name: "Connect agent, waiting for the first connection" })).toBeInTheDocument();
    expect(container.querySelector("span[aria-hidden='true']")!.className).toEqual(expect.stringContaining("animate-ay-pulse"));
  });

  it("connected: names the count and has no dot", () => {
    grants("success", 3);
    const { container } = render(<ConnectNavItem collapsed />);
    expect(screen.getByRole("button", { name: "Agents, 3 connected" })).toHaveAttribute("title", "Agents, 3 connected");
    expect(container.querySelector("span[aria-hidden='true']")).toBeNull();
  });

  it("unknown: plain Connect agent, no dot", () => {
    grants("pending", 0);
    const { container } = render(<ConnectNavItem collapsed />);
    expect(screen.getByRole("button", { name: "Connect agent" })).toHaveAttribute("title", "Connect agent");
    expect(container.querySelector("span[aria-hidden='true']")).toBeNull();
  });
});
