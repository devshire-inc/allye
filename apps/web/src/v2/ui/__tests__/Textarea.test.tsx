import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { Textarea } from "../Textarea";

describe("Textarea", () => {
  it("types, reports changes and forwards the ref", async () => {
    const onChange = vi.fn();
    const ref = createRef<HTMLTextAreaElement>();
    render(<Textarea ref={ref} aria-label="Notes" onChange={onChange} />);
    await userEvent.type(screen.getByRole("textbox", { name: "Notes" }), "ab");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(ref.current).toBe(screen.getByRole("textbox", { name: "Notes" }));
  });

  it("marks aria-invalid only when invalid", () => {
    const { rerender } = render(<Textarea aria-label="Notes" />);
    expect(screen.getByRole("textbox")).not.toHaveAttribute("aria-invalid");
    rerender(<Textarea aria-label="Notes" invalid />);
    expect(screen.getByRole("textbox")).toHaveAttribute("aria-invalid", "true");
  });
});
