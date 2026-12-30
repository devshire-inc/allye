import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Checkbox } from "../Checkbox";

describe("Checkbox", () => {
  it("toggles and reports the next value", async () => {
    const onCheckedChange = vi.fn();
    render(<Checkbox aria-label="Agree" checked={false} onCheckedChange={onCheckedChange} />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Agree" }));
    expect(onCheckedChange).toHaveBeenCalledWith(true);
  });

  it("exposes indeterminate as aria-checked mixed", () => {
    render(<Checkbox aria-label="All" checked="indeterminate" />);
    expect(screen.getByRole("checkbox", { name: "All" })).toHaveAttribute("aria-checked", "mixed");
  });

  it("is inert when disabled", async () => {
    const onCheckedChange = vi.fn();
    render(<Checkbox aria-label="Agree" checked disabled onCheckedChange={onCheckedChange} />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Agree" }));
    expect(onCheckedChange).not.toHaveBeenCalled();
  });
});
