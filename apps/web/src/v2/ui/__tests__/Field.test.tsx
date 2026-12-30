import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Field } from "../Field";
import { Input } from "../Input";
import { Select } from "../Select";
import { Switch } from "../Switch";
import { Textarea } from "../Textarea";

describe("Field", () => {
  it("labels the control and links hint and error through aria-describedby", () => {
    render(
      <Field label="Name" hint="Public" error="Required">
        <Input />
      </Field>,
    );
    const input = screen.getByLabelText("Name");
    expect(input).toHaveAttribute("aria-invalid", "true");
    const ids = input.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(ids).toHaveLength(2);
    expect(document.getElementById(ids[0])).toHaveTextContent("Required");
    expect(document.getElementById(ids[1])).toHaveTextContent("Public");
    expect(screen.getByRole("alert")).toHaveTextContent("Required");
  });

  it("adds nothing when there is no hint or error, and honors htmlFor", () => {
    render(
      <Field label="Name" htmlFor="custom">
        <Input />
      </Field>,
    );
    const input = screen.getByLabelText("Name");
    expect(input).toHaveAttribute("id", "custom");
    expect(input).not.toHaveAttribute("aria-describedby");
    expect(input).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("supports a render function and non-text controls", () => {
    render(
      <>
        <Field label="Notify" error="Bad">
          <Switch />
        </Field>
        <Field label="Other">{(props) => <input {...props} />}</Field>
      </>,
    );
    expect(screen.getByRole("switch", { name: "Notify" })).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Other")).toBeInTheDocument();
  });

  it("uses the child's own id for the label and the described-by ids", () => {
    render(
      <Field label="Name" hint="Public" error="Required">
        <Input id="own" />
      </Field>,
    );
    const input = screen.getByLabelText("Name");
    expect(input).toHaveAttribute("id", "own");
    for (const id of (input.getAttribute("aria-describedby") ?? "").split(" ")) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(document.getElementById("own-error")).toHaveTextContent("Required");
  });

  it("keeps aria-invalid on Textarea and Select in the render-function path", () => {
    render(
      <>
        <Field label="Notes" error="x">
          {(p) => <Textarea {...p} />}
        </Field>
        <Field label="Role" error="x">
          {(p) => <Select {...p} value="a" onValueChange={() => {}} options={[{ value: "a", label: "A" }]} />}
        </Field>
      </>,
    );
    expect(screen.getByLabelText("Notes")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Role")).toHaveAttribute("aria-invalid", "true");
  });
});
