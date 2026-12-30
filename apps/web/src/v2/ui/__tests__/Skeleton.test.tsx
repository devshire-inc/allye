import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Skeleton } from "../Skeleton";

describe("Skeleton", () => {
  it("is decorative and renders the line shape by default", () => {
    render(<Skeleton data-testid="s" />);
    const s = screen.getByTestId("s");
    expect(s).toHaveAttribute("aria-hidden", "true");
    expect(s).toHaveClass("bg-ay-r", "rounded-ay-4");
  });

});
