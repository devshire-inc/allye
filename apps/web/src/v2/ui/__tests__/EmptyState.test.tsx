import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { EmptyState } from "../EmptyState";

describe("EmptyState", () => {
  it("renders title only", () => {
    render(<EmptyState title="No skills" />);
    expect(screen.getByText("No skills")).toBeInTheDocument();
  });

  it("renders icon, description and action", () => {
    render(
      <EmptyState
        icon={<span data-testid="ic" />}
        title="Nothing here"
        description="Create the first one."
        action={<button type="button">Create</button>}
      />,
    );
    expect(screen.getByTestId("ic")).toBeInTheDocument();
    expect(screen.getByText("Create the first one.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument();
  });

  it("omits optional parts and merges className", () => {
    const { container } = render(<EmptyState title="T" className="mt-ay-8" />);
    expect(container.firstElementChild).toHaveClass("mt-ay-8", "border-dashed");
    expect(container.querySelectorAll("p")).toHaveLength(0);
  });
});
