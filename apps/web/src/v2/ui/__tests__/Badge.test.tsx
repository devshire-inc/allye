import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Badge } from "../Badge";

describe("Badge", () => {
  it("shows the count", () => {
    render(<Badge count={7} />);
    expect(screen.getByText("7")).toBeInTheDocument();
  });

  it("caps at max with a plus", () => {
    render(<Badge count={150} />);
    expect(screen.getByText("99+")).toBeInTheDocument();
  });

  it("respects a custom max", () => {
    render(<Badge count={11} max={10} />);
    expect(screen.getByText("10+")).toBeInTheDocument();
  });

  it("dot variant renders no text and exposes its label", () => {
    render(<Badge variant="dot" label="Unread" />);
    const dot = screen.getByRole("img", { name: "Unread" });
    expect(dot).toBeEmptyDOMElement();
  });

  it("99 stays 99 and 100 becomes 99+", () => {
    const { rerender } = render(<Badge count={99} />);
    expect(screen.getByText("99")).toBeInTheDocument();
    rerender(<Badge count={100} />);
    expect(screen.getByText("99+")).toBeInTheDocument();
  });

  it("guards non-finite and negative counts", () => {
    const { rerender } = render(<Badge count={Number.NaN} />);
    expect(screen.getByText("0")).toBeInTheDocument();
    rerender(<Badge count={-5} />);
    expect(screen.getByText("0")).toBeInTheDocument();
  });

  it("callers cannot override role or aria-label on the dot", () => {
    render(<Badge variant="dot" label="Unread" role="presentation" aria-label="x" />);
    expect(screen.getByRole("img", { name: "Unread" })).toBeInTheDocument();
  });

  it("keeps rest props and merges className in the count variant", () => {
    render(<Badge count={3} data-testid="b" className="extra" title="t" />);
    const el = screen.getByTestId("b");
    expect(el).toHaveClass("extra", "bg-ay-a");
    expect(el).toHaveAttribute("title", "t");
  });

  it("dot variant owns role and aria over rest props", () => {
    render(<Badge variant="dot" label="New" role="button" aria-hidden data-testid="d" className="extra" />);
    const el = screen.getByTestId("d");
    expect(el).toHaveAttribute("role", "img");
    expect(el).toHaveAttribute("aria-label", "New");
    expect(el).not.toHaveAttribute("aria-hidden");
    expect(el).toHaveClass("extra");
  });
});
