import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Select } from "../Select";

const options = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
  { value: "c", label: "Gamma", disabled: true },
];

describe("Select", () => {
  it("shows the value and reports a selection", async () => {
    const onValueChange = vi.fn();
    render(<Select aria-label="Role" value="a" onValueChange={onValueChange} options={options} />);
    const control = screen.getByRole("combobox", { name: "Role" });
    expect(control).toHaveValue("a");
    await userEvent.selectOptions(control, "b");
    expect(onValueChange).toHaveBeenCalledWith("b");
  });

  it("renders a disabled placeholder while empty and disabled options", () => {
    render(<Select aria-label="Role" value="" onValueChange={vi.fn()} options={options} placeholder="Pick one" />);
    expect(screen.getByRole("option", { name: "Pick one" })).toBeDisabled();
    expect(screen.getByRole("option", { name: "Gamma" })).toBeDisabled();
  });

  it("is inert when disabled and aria-invalid when invalid", () => {
    render(<Select aria-label="Role" value="a" onValueChange={vi.fn()} options={options} disabled invalid />);
    const control = screen.getByRole("combobox");
    expect(control).toBeDisabled();
    expect(control).toHaveAttribute("aria-invalid", "true");
  });
});
