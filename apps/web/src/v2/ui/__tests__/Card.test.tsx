import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Card } from "../Card";

describe("Card", () => {
  it("renders children with the panel tone and padding by default", () => {
    render(<Card data-testid="c">body</Card>);
    const card = screen.getByTestId("c");
    expect(card).toHaveTextContent("body");
    expect(card).toHaveClass("bg-ay-p", "border-ay-b", "rounded-ay-16", "p-ay-16");
  });

  it("merges className last and forwards ref and props", () => {
    let node: HTMLDivElement | null = null;
    render(
      <Card ref={(n) => {
          node = n;
        }} className="p-ay-4" aria-label="stats" role="region">
        x
      </Card>,
    );
    expect(screen.getByRole("region", { name: "stats" })).toHaveClass("p-ay-4");
    expect(screen.getByRole("region")).not.toHaveClass("p-ay-16");
    expect(node).toBe(screen.getByRole("region"));
  });
});
