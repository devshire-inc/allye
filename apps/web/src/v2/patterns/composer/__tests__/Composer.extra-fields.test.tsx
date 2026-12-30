import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider, type UserError } from "@v2/ui";

import { installLayout } from "../../board/__tests__/media";
import { Composer, type ComposerValues } from "..";

// Composer extra fields (ALY-72.11, additive to ALY-70.6): a single-line input, a multi-select pill row and
// a chip list, with their values in `values.inputs` / `values.multi` / `values.tags`, their messages under
// the field, and the pristine/dirty guard counting them.

let restore: () => void;
beforeEach(() => {
  restore = installLayout("desktop");
});
afterEach(() => restore());

const onSubmit = vi.fn<(values: ComposerValues) => void | Promise<unknown>>();

function Caller({ error, submit = onSubmit }: { error?: UserError; submit?: typeof onSubmit }) {
  const [title, setTitle] = useState("");
  const [key, setKey] = useState("");
  const [apps, setApps] = useState<string[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  return (
    <ConfirmProvider>
      <Composer
        open
        onOpenChange={() => {}}
        prompt="new thing"
        title={{ value: title, onChange: setTitle }}
        inputFields={[{ id: "key", label: "Key", value: key, onChange: setKey, hint: "Two letters at least", maxLength: 10, mono: true }]}
        multiFields={[
          {
            id: "apps",
            label: "APPS",
            value: apps,
            onChange: setApps,
            options: [
              { value: "a1", label: "allye-api" },
              { value: "a2", label: "allye-app" },
            ],
          },
        ]}
        tagFields={[{ id: "tags", label: "TAGS", value: tags, onChange: setTags, suggestions: ["auth", "api"] }]}
        submitLabel="Create"
        error={error}
        onSubmit={submit}
      />
    </ConfirmProvider>
  );
}

describe("Composer extra fields", () => {
  it("submits the input, multi-select and chip values keyed by field id", async () => {
    onSubmit.mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<Caller />);
    const dialog = await screen.findByRole("dialog", { name: "new thing" });
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "T");
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "AB");
    await user.click(within(dialog).getByRole("checkbox", { name: "allye-app" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "allye-api" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "allye-api" }));
    const tagsInput = within(dialog).getByRole("combobox", { name: "TAGS" });
    await user.type(tagsInput, "auth{Enter}docs,");
    expect(within(dialog).getByRole("button", { name: "Remove docs" })).toBeInTheDocument();
    await user.keyboard("{Backspace}");
    await user.click(within(dialog).getByRole("button", { name: /^Create/ }));
    expect(onSubmit).toHaveBeenCalledWith({
      title: "T",
      fields: {},
      texts: {},
      inputs: { key: "AB" },
      multi: { apps: ["a2"] },
      tags: { tags: ["auth"] },
    });
  });

  it("shows the caller's field messages under the input, the multi row and the chip list", async () => {
    render(
      <Caller
        error={{
          title: "Fix the highlighted fields.",
          isUnexpected: false,
          fields: { key: "Key taken", apps: "Pick an app", tags: "Too many tags" },
        }}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "new thing" });
    expect(within(dialog).getByRole("textbox", { name: "Key" })).toHaveAccessibleDescription(/Key taken/);
    expect(within(dialog).getByRole("textbox", { name: "Key" })).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("group", { name: "APPS" })).toHaveAccessibleDescription("Pick an app");
    expect(within(dialog).getByRole("group", { name: "TAGS" })).toHaveAccessibleDescription("Too many tags");
    expect(within(dialog).getAllByText("Key taken")).toHaveLength(1);
  });

  it("asks before discarding when only an extra field changed", async () => {
    const user = userEvent.setup();
    render(<Caller />);
    const dialog = await screen.findByRole("dialog", { name: "new thing" });
    await user.click(within(dialog).getByRole("checkbox", { name: "allye-api" }));
    await user.keyboard("{Escape}");
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "new thing", hidden: true })).toBeInTheDocument();
  });
});
