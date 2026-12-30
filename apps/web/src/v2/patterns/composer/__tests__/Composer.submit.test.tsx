import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installLayout } from "../../board/__tests__/media";
import { Harness } from "./harness";
import { deferred, makeSpies } from "./helpers";

// Composer submit (ALY-70.6, AC-08, BR-06): Cmd/Ctrl+Enter or the primary action submits a snapshot of the
// controlled values; a resolved submit closes; while a submit is in flight the primary action is busy and
// nothing submits twice. Pills are radiogroups (click, arrows); Enter in the title moves on.

let restore: () => void;
beforeEach(() => {
  restore = installLayout("desktop");
});
afterEach(() => restore());

async function openComposer(props: Partial<Parameters<typeof Harness>[0]> = {}) {
  const spies = props.spies ?? makeSpies();
  const user = userEvent.setup();
  render(<Harness spies={spies} {...props} />);
  await user.click(screen.getByRole("button", { name: "Open composer" }));
  const dialog = await screen.findByRole("dialog", { name: "new spec" });
  const titleInput = within(dialog).getByRole("textbox", { name: "Title" });
  await waitFor(() => expect(titleInput).toHaveFocus());
  return { user, spies, dialog, titleInput };
}

describe("Composer submit", () => {
  it.each([
    ["Cmd+Enter", "{Meta>}{Enter}{/Meta}"],
    ["Ctrl+Enter", "{Control>}{Enter}{/Control}"],
  ])("AC-08: %s submits the values once and a resolved submit closes", async (_name, keys) => {
    const { user, spies, dialog, titleInput } = await openComposer();
    await user.type(titleInput, "Composer shell");
    await user.click(within(dialog).getByRole("radio", { name: "Bugfix" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Description" }), "Body");
    await user.keyboard(keys);
    expect(spies.onSubmit).toHaveBeenCalledTimes(1);
    expect(spies.onSubmit).toHaveBeenCalledWith({
      title: "Composer shell",
      fields: { type: "bugfix", priority: "medium" },
      texts: { description: "Body" },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(spies.onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("the primary action submits too", async () => {
    const { user, spies, dialog, titleInput } = await openComposer();
    await user.type(titleInput, "Clicked");
    await user.click(within(dialog).getByRole("button", { name: "Create spec" }));
    expect(spies.onSubmit).toHaveBeenCalledTimes(1);
    expect(spies.onSubmit.mock.calls[0][0].title).toBe("Clicked");
  });

  it("while submitting: the primary action is busy, the form aria-busy, the input kept, and nothing submits twice", async () => {
    const spies = makeSpies();
    const pending = deferred();
    spies.onSubmit.mockReturnValue(pending.promise);
    const { user, dialog, titleInput } = await openComposer({ spies });
    await user.type(titleInput, "Slow");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    const submit = within(dialog).getByRole("button", { name: "Create spec" });
    expect(submit).toHaveAttribute("aria-busy", "true");
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(dialog.querySelector("form")).toHaveAttribute("aria-busy", "true");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await user.click(submit);
    fireEvent.submit(dialog.querySelector("form") as HTMLFormElement);
    expect(spies.onSubmit).toHaveBeenCalledTimes(1);
    expect(titleInput).toHaveValue("Slow");
    await act(async () => pending.resolve());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("two submits in the same tick call onSubmit once", async () => {
    const spies = makeSpies();
    spies.onSubmit.mockReturnValue(deferred().promise);
    const { dialog } = await openComposer({ spies });
    const form = dialog.querySelector("form") as HTMLFormElement;
    act(() => {
      fireEvent.keyDown(form, { key: "Enter", metaKey: true });
      fireEvent.keyDown(form, { key: "Enter", ctrlKey: true });
    });
    expect(spies.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("a plain Enter outside the title does not submit; an IME composition Enter is ignored", async () => {
    const { user, spies, dialog } = await openComposer();
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    await user.click(description);
    await user.keyboard("{Enter}");
    fireEvent.keyDown(description, { key: "Enter", metaKey: true, isComposing: true });
    expect(spies.onSubmit).not.toHaveBeenCalled();
  });

  it("Shift+Enter or Alt+Enter in the title moves on like Enter: no implicit submission", async () => {
    const { spies, dialog, titleInput } = await openComposer();
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    act(() => titleInput.focus());
    expect(fireEvent.keyDown(titleInput, { key: "Enter", shiftKey: true })).toBe(false);
    expect(description).toHaveFocus();
    act(() => titleInput.focus());
    expect(fireEvent.keyDown(titleInput, { key: "Enter", altKey: true })).toBe(false);
    expect(description).toHaveFocus();
    expect(spies.onSubmit).not.toHaveBeenCalled();
  });

  it("Safari: an IME commit Enter (keyCode 229 right after compositionend) neither submits (with Cmd/Ctrl) nor moves on", async () => {
    const { spies, dialog, titleInput } = await openComposer();
    const form = dialog.querySelector("form") as HTMLFormElement;
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    act(() => titleInput.focus());
    fireEvent.compositionStart(titleInput);
    fireEvent.compositionEnd(titleInput);
    expect(fireEvent.keyDown(titleInput, { key: "Enter", keyCode: 229 })).toBe(true);
    expect(fireEvent.keyDown(titleInput, { key: "Enter", metaKey: true, keyCode: 229 })).toBe(true);
    expect(titleInput).toHaveFocus();
    // A composition in another field reaches the form's guard too (composition events bubble).
    fireEvent.compositionStart(description);
    fireEvent.compositionEnd(description);
    expect(fireEvent.keyDown(form, { key: "Enter", ctrlKey: true, keyCode: 229 })).toBe(true);
    expect(spies.onSubmit).not.toHaveBeenCalled();
  });

  it("Android: a keyCode 229 Enter with no composition seen still moves on, and Cmd/Ctrl+Enter still submits", async () => {
    const { spies, dialog, titleInput } = await openComposer();
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    act(() => titleInput.focus());
    expect(fireEvent.keyDown(titleInput, { key: "Enter", keyCode: 229 })).toBe(false);
    expect(description).toHaveFocus();
    expect(fireEvent.keyDown(description, { key: "Enter", ctrlKey: true, keyCode: 229 })).toBe(false);
    expect(spies.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("a held key (auto-repeat) neither submits nor moves on", async () => {
    const { spies, dialog, titleInput } = await openComposer();
    fireEvent.keyDown(dialog.querySelector("form") as HTMLFormElement, { key: "Enter", metaKey: true, repeat: true });
    fireEvent.keyDown(titleInput, { key: "Enter", ctrlKey: true, repeat: true });
    fireEvent.keyDown(titleInput, { key: "Enter", repeat: true });
    expect(spies.onSubmit).not.toHaveBeenCalled();
    expect(titleInput).toHaveFocus();
  });

  it("a held Enter or Cmd/Ctrl+Enter is default-prevented (no implicit form submission on repeats)", async () => {
    const { spies, dialog, titleInput } = await openComposer();
    const form = dialog.querySelector("form") as HTMLFormElement;
    // fireEvent returns false when the handler called preventDefault.
    expect(fireEvent.keyDown(titleInput, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(form, { key: "Enter", metaKey: true, repeat: true })).toBe(false);
    expect(fireEvent.keyDown(form, { key: "Enter", ctrlKey: true, repeat: true })).toBe(false);
    expect(fireEvent.keyDown(within(dialog).getByRole("button", { name: "Create spec" }), { key: "Enter", repeat: true })).toBe(false);
    // A held Enter still types new lines in a text area; a composing Enter is left alone.
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    expect(fireEvent.keyDown(description, { key: "Enter", metaKey: true, repeat: true })).toBe(false);
    expect(fireEvent.keyDown(description, { key: "Enter", repeat: true })).toBe(true);
    expect(fireEvent.keyDown(titleInput, { key: "Enter", repeat: true, isComposing: true })).toBe(true);
    expect(spies.onSubmit).not.toHaveBeenCalled();
  });

  it("a held Enter in a lone title does not submit", async () => {
    const { spies, titleInput } = await openComposer({ bare: true });
    fireEvent.keyDown(titleInput, { key: "Enter", repeat: true });
    expect(spies.onSubmit).not.toHaveBeenCalled();
  });

  it("a pill row whose value matches no option keeps its first radio in the tab order", async () => {
    const { user, dialog } = await openComposer({ initialPriority: "" });
    const group = within(dialog).getByRole("radiogroup", { name: "PRIORITY" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["false", "false", "false"]);
    expect(radios.map((radio) => radio.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
    await user.tab();
    await user.tab();
    await user.tab();
    expect(radios[0]).toHaveFocus();
  });

  it("pills: click picks, arrows move and pick, only the checked radio is tabbable", async () => {
    const { user, dialog } = await openComposer();
    const group = within(dialog).getByRole("radiogroup", { name: "PRIORITY" });
    const radio = (name: string) => within(group).getByRole("radio", { name });
    expect(radio("Medium")).toHaveAttribute("tabindex", "0");
    expect(radio("High")).toHaveAttribute("tabindex", "-1");
    await user.click(radio("High"));
    expect(radio("High")).toHaveAttribute("aria-checked", "true");
    expect(radio("Medium")).toHaveAttribute("aria-checked", "false");
    await user.keyboard("{ArrowRight}");
    expect(radio("Medium")).toHaveFocus();
    expect(radio("Medium")).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(radio("High")).toHaveFocus();
    expect(radio("High")).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowLeft}");
    expect(radio("Low")).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Home}");
    expect(radio("High")).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{End}");
    expect(radio("Low")).toHaveAttribute("aria-checked", "true");
    expect(radio("Low")).toHaveAttribute("tabindex", "0");
  });

  it("Tab moves from the title through the fields to the actions", async () => {
    const { user, dialog } = await openComposer();
    await user.tab();
    expect(within(dialog).getByRole("textbox", { name: "Description" })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole("radio", { name: "Functional" })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole("radio", { name: "Medium" })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("Enter in the title moves to the next field", async () => {
    const { user, spies, dialog } = await openComposer();
    await user.keyboard("Name{Enter}");
    expect(within(dialog).getByRole("textbox", { name: "Description" })).toHaveFocus();
    expect(spies.onSubmit).not.toHaveBeenCalled();
  });

  it("Enter in the title submits when the title is the only field", async () => {
    const { user, spies } = await openComposer({ bare: true });
    await user.keyboard("Only a title{Enter}");
    expect(spies.onSubmit).toHaveBeenCalledWith({ title: "Only a title", fields: {}, texts: {} });
  });

  it("a submit that returns a value (no promise) closes", async () => {
    const spies = makeSpies();
    spies.onSubmit.mockReturnValue(undefined);
    const { user } = await openComposer({ spies });
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
