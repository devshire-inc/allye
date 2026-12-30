import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConfirmFn, UserError } from "@v2/ui";

import { installLayout } from "../../board/__tests__/media";
import { Harness } from "./harness";
import { deferred, makeSpies } from "./helpers";

// Composer dismissal on desktop (ALY-70.6, AC-08, BR-06): Esc, an outside click and Cancel close a pristine
// Composer at once; with work to lose (a value changed since it opened, or a submit in flight) they ask
// through the ConfirmProvider and keep the Composer open, input intact, until the answer.

let restore: () => void;
beforeEach(() => {
  restore = installLayout("desktop");
});
afterEach(() => restore());

async function openComposer(props: Partial<Parameters<typeof Harness>[0]> = {}) {
  const spies = props.spies ?? makeSpies();
  const user = userEvent.setup();
  const utils = render(<Harness spies={spies} {...props} />);
  const opener = screen.getByRole("button", { name: "Open composer" });
  await user.click(opener);
  const dialog = await screen.findByRole("dialog", { name: "new spec" });
  const titleInput = within(dialog).getByRole("textbox", { name: "Title" });
  await waitFor(() => expect(titleInput).toHaveFocus());
  return { ...utils, user, spies, dialog, titleInput, opener };
}

const confirmDialog = () => screen.findByRole("alertdialog", { name: "Discard changes?" });
/** Makes a text field dirty. fireEvent, not user.type: user-event fires its own blur-time `change` when the
 *  confirmation takes focus, outside act (a test-only warning). */
const typeInto = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

describe("Composer dismissal (desktop)", () => {
  it("pristine: Esc closes without asking and focus returns to the opener", async () => {
    const { user, spies, opener } = await openComposer();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(spies.onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("pristine: an outside click and Cancel close without asking", async () => {
    const first = await openComposer();
    await first.user.click(first.baseElement.querySelector(".bg-ay-scrim") as Element);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await first.user.click(first.opener);
    const dialog = await screen.findByRole("dialog", { name: "new spec" });
    await first.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("values the caller prefilled count as pristine", async () => {
    const { user } = await openComposer({ initialTitle: "Prefilled" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("dirty: Esc asks; Keep editing keeps it open with the input and focus back in the title", async () => {
    const { user, spies, titleInput } = await openComposer();
    typeInto(titleInput, "Draft");
    await user.keyboard("{Escape}");
    const ask = await confirmDialog();
    expect(within(ask).getByRole("button", { name: "Discard" })).toBeInTheDocument();
    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "new spec" })).toBeInTheDocument();
    expect(titleInput).toHaveValue("Draft");
    expect(spies.onOpenChange).not.toHaveBeenCalledWith(false);
    await waitFor(() => expect(titleInput).toHaveFocus());
    // The answer ends that confirmation: the next Esc asks again, and Discard closes.
    await user.keyboard("{Escape}");
    await user.click(within(await confirmDialog()).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(spies.onOpenChange).toHaveBeenCalledWith(false));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "new spec" })).not.toBeInTheDocument());
  });

  it("dirty: Discard closes and focus returns to the opener", async () => {
    const { user, spies, titleInput, opener } = await openComposer();
    typeInto(titleInput, "Draft");
    await user.keyboard("{Escape}");
    await user.click(within(await confirmDialog()).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "new spec" })).not.toBeInTheDocument());
    expect(spies.onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("dirty: an outside click asks", async () => {
    const { user, baseElement, dialog } = await openComposer();
    await user.click(within(dialog).getByRole("radio", { name: "Bugfix" }));
    await user.click(baseElement.querySelector(".bg-ay-scrim") as Element);
    const ask = await confirmDialog();
    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("radio", { name: "Bugfix" })).toHaveAttribute("aria-checked", "true");
  });

  it("dirty: Cancel asks, and Esc answers the confirmation (Keep editing), not the Composer", async () => {
    const { user, dialog } = await openComposer();
    typeInto(within(dialog).getByRole("textbox", { name: "Description" }), "x");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await confirmDialog();
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "new spec" })).toBeInTheDocument();
  });

  it("asks once at a time: close requests while a confirmation is pending do not ask again", async () => {
    const confirm = vi.fn<ConfirmFn>(() => new Promise<boolean>(() => {}));
    const { user, dialog, titleInput } = await openComposer({ confirm });
    typeInto(titleInput, "Draft");
    await user.keyboard("{Escape}");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatchObject({ title: "Discard changes?", tone: "danger" });
    await user.keyboard("{Escape}");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog", { name: "new spec" })).toBeInTheDocument();
  });

  it("a confirmation left pending when the caller closes does not block the next session", async () => {
    const confirm = vi.fn<ConfirmFn>().mockImplementationOnce(() => new Promise<boolean>(() => {})).mockResolvedValueOnce(true);
    const spies = makeSpies();
    const { user, titleInput, opener } = await openComposer({ spies, confirm });
    typeInto(titleInput, "Draft");
    await user.keyboard("{Escape}");
    expect(confirm).toHaveBeenCalledTimes(1);
    // The caller closes on its own while that confirmation is still pending.
    fireEvent.click(screen.getByText("Close composer"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "new spec" })).not.toBeInTheDocument());
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "new spec" });
    typeInto(within(dialog).getByRole("textbox", { name: "Title" }), "Draft again");
    await user.keyboard("{Escape}");
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(spies.onOpenChange).toHaveBeenCalledWith(false));
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("confirm failed"))],
    [
      "throws",
      () => {
        throw new Error("confirm failed");
      },
    ],
  ] as const)("a confirmation that %s keeps the Composer open and closable", async (_name, broken) => {
    const confirm = vi.fn<ConfirmFn>().mockImplementationOnce(broken).mockResolvedValueOnce(true);
    const spies = makeSpies();
    const { user, titleInput } = await openComposer({ spies, confirm });
    typeInto(titleInput, "Draft");
    await user.keyboard("{Escape}");
    await act(async () => {});
    expect(screen.getByRole("dialog", { name: "new spec" })).toBeInTheDocument();
    expect(spies.onOpenChange).not.toHaveBeenCalledWith(false);
    await user.keyboard("{Escape}");
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(spies.onOpenChange).toHaveBeenCalledWith(false));
  });

  it("reopening starts a new session: no previous error, and the values it opens with are pristine", async () => {
    const spies = makeSpies();
    const rejected: UserError = { title: "Could not create", fields: { title: "Too short." }, isUnexpected: false };
    spies.onSubmit.mockRejectedValueOnce(rejected);
    const { user, titleInput, opener } = await openComposer({ spies });
    typeInto(titleInput, "First");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not create");
    expect(titleInput).toHaveAttribute("aria-invalid", "true");
    await user.keyboard("{Escape}");
    await user.click(within(await confirmDialog()).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "new spec" })).not.toBeInTheDocument());
    // The caller kept "First": the new session opens with it, without the old error.
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "new spec" });
    const reopened = within(dialog).getByRole("textbox", { name: "Title" });
    expect(reopened).toHaveValue("First");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(dialog.querySelector('[aria-invalid="true"]')).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "new spec" })).not.toBeInTheDocument());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("a value changed back to where it started is pristine again", async () => {
    const { user, dialog } = await openComposer();
    await user.click(within(dialog).getByRole("radio", { name: "Bugfix" }));
    await user.click(within(dialog).getByRole("radio", { name: "Functional" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("uses the caller's discard copy", async () => {
    const { user, titleInput } = await openComposer({
      overrides: { discard: { title: "Drop this spec?", description: "Typed text is lost.", confirmLabel: "Drop", cancelLabel: "Stay" } },
    });
    typeInto(titleInput, "x");
    await user.keyboard("{Escape}");
    const ask = await screen.findByRole("alertdialog", { name: "Drop this spec?" });
    expect(ask).toHaveAccessibleDescription("Typed text is lost.");
    expect(within(ask).getByRole("button", { name: "Drop" })).toBeInTheDocument();
    expect(within(ask).getByRole("button", { name: "Stay" })).toBeInTheDocument();
  });

  it("a submit in flight counts as work to lose: Esc asks even when pristine", async () => {
    const spies = makeSpies();
    spies.onSubmit.mockReturnValue(deferred().promise);
    const { user } = await openComposer({ spies });
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await user.keyboard("{Escape}");
    await confirmDialog();
  });

  it("a submit discarded while in flight settles into nothing: no error, no close, a fresh session", async () => {
    const spies = makeSpies();
    const first = deferred();
    spies.onSubmit.mockReturnValueOnce(first.promise);
    const rejected: UserError = { title: "Too late", isUnexpected: false };
    const { user, titleInput, opener } = await openComposer({ spies });
    typeInto(titleInput, "Draft");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await user.keyboard("{Escape}");
    await user.click(within(await confirmDialog()).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "new spec" })).not.toBeInTheDocument());
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "new spec" });
    const closes = spies.onOpenChange.mock.calls.length;
    await act(async () => first.reject(rejected));
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Create spec" })).not.toHaveAttribute("aria-busy");
    expect(spies.onOpenChange.mock.calls.length).toBe(closes);
    expect(screen.getByRole("dialog", { name: "new spec" })).toBeInTheDocument();
    // The new session submits normally (the in-flight guard was reset with the session).
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(spies.onSubmit).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "new spec" })).not.toBeInTheDocument());
  });
});
