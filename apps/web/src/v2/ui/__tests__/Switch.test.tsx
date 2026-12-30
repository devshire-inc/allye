import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Switch } from "../Switch";

describe("Switch", () => {
  it("is a named switch that toggles by click and keyboard", async () => {
    const onCheckedChange = vi.fn();
    render(<Switch aria-label="Notify" checked={false} onCheckedChange={onCheckedChange} />);
    const control = screen.getByRole("switch", { name: "Notify" });
    expect(control).toHaveAttribute("aria-checked", "false");
    await userEvent.click(control);
    expect(onCheckedChange).toHaveBeenLastCalledWith(true);
    control.focus();
    await userEvent.keyboard(" ");
    expect(onCheckedChange).toHaveBeenCalledTimes(2);
  });

  it("reflects checked and ignores input when disabled", async () => {
    const onCheckedChange = vi.fn();
    render(<Switch aria-label="Notify" checked disabled onCheckedChange={onCheckedChange} />);
    const control = screen.getByRole("switch", { name: "Notify" });
    expect(control).toHaveAttribute("aria-checked", "true");
    await userEvent.click(control);
    expect(onCheckedChange).not.toHaveBeenCalled();
  });
});
