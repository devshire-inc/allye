import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Input } from "../Input";

describe("Input", () => {
  it("types and reports changes", async () => {
    const onChange = vi.fn();
    render(<Input aria-label="Email" onChange={onChange} />);
    await userEvent.type(screen.getByRole("textbox", { name: "Email" }), "ab");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("marks aria-invalid when invalid", () => {
    render(<Input aria-label="Email" invalid />);
    expect(screen.getByRole("textbox", { name: "Email" })).toHaveAttribute("aria-invalid", "true");
  });

  it("is not aria-invalid by default", () => {
    render(<Input aria-label="Email" />);
    expect(screen.getByRole("textbox", { name: "Email" })).not.toHaveAttribute("aria-invalid");
  });

  it("renders leading and trailing slots", () => {
    render(<Input aria-label="q" leading={<i data-testid="l" />} trailing={<i data-testid="t" />} />);
    expect(screen.getByTestId("l")).toBeInTheDocument();
    expect(screen.getByTestId("t")).toBeInTheDocument();
  });

  it("clicking a slot focuses the input", async () => {
    render(<Input aria-label="q" leading={<i data-testid="l" />} trailing={<i data-testid="t" />} />);
    await userEvent.click(screen.getByTestId("t"));
    expect(screen.getByRole("textbox", { name: "q" })).toHaveFocus();
    screen.getByRole("textbox").blur();
    await userEvent.click(screen.getByTestId("l"));
    expect(screen.getByRole("textbox", { name: "q" })).toHaveFocus();
  });

  it("aria-invalid cannot be overridden by spread props", () => {
    render(<Input aria-label="q" invalid {...({ "aria-invalid": "false" } as object)} />);
    expect(screen.getByRole("textbox")).toHaveAttribute("aria-invalid", "true");
  });

  it("is disabled", () => {
    render(<Input aria-label="q" disabled />);
    expect(screen.getByRole("textbox", { name: "q" })).toBeDisabled();
  });

  it("forwards the ref to the input", () => {
    const ref = { current: null as HTMLInputElement | null };
    render(<Input ref={ref} aria-label="q" />);
    expect(ref.current).toBeInstanceOf(HTMLInputElement);
  });
});
