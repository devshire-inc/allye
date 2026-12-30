import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider, type UserError } from "@v2/ui";

import { installLayout } from "../../board/__tests__/media";
import { Composer } from "..";
import { Harness } from "./harness";
import { deferred, makeSpies } from "./helpers";

// Composer errors (ALY-70.6, AC-08, AC-13, BR-08): a submit that rejects with the caller's UserError keeps
// the Composer open with its input intact, shows the ErrorState inline above the actions and each
// `error.fields` message under its field (stripped from the ErrorState: nothing shows twice), then focuses
// the first field with an error, else the ErrorState. The Composer never builds error copy.

let restore: () => void;
beforeEach(() => {
  restore = installLayout("desktop");
});
afterEach(() => restore());

const REJECTED: UserError = {
  title: "Could not create the spec",
  message: "Fix the highlighted fields.",
  fields: {
    title: "Give the spec a title.",
    priority: "Pick a priority.",
    description: "The description is too long.",
    owner: "Unknown owner.",
  },
  isUnexpected: false,
};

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

async function rejectWith(error: unknown, props: Partial<Parameters<typeof Harness>[0]> = {}) {
  const spies = makeSpies();
  spies.onSubmit.mockRejectedValue(error);
  const opened = await openComposer({ spies, ...props });
  await opened.user.type(opened.titleInput, "Kept");
  await opened.user.keyboard("{Meta>}{Enter}{/Meta}");
  return opened;
}

/** A caller that rejects with a raw error and passes its UserError back later, through `report`. */
function LateCaller({ report, fresh = false }: { report: { set?: (error: UserError | undefined) => void }; fresh?: boolean }) {
  const [error, setError] = useState<UserError | undefined>();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState("medium");
  report.set = setError;
  return (
    <ConfirmProvider>
      <Composer
        open
        onOpenChange={() => {}}
        prompt="new spec"
        title={{ value: title, onChange: setTitle }}
        textFields={[{ id: "description", label: "Description", value: description, onChange: setDescription }]}
        fields={[
          {
            id: "priority",
            label: "PRIORITY",
            value: priority,
            onChange: setPriority,
            options: [
              { value: "high", label: "High" },
              { value: "medium", label: "Medium" },
            ],
          },
        ]}
        submitLabel="Create spec"
        onSubmit={() => Promise.reject(new Error("raw"))}
        // `fresh`: a caller that rebuilds the same error object on every render (toUserError inline).
        error={fresh && error ? { ...error, fields: { ...error.fields } } : error}
      />
    </ConfirmProvider>
  );
}

const follows = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe("Composer errors", () => {
  it("AC-13: stays open with the input intact and shows the ErrorState above the actions", async () => {
    const { spies, dialog, titleInput } = await rejectWith(REJECTED);
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Could not create the spec");
    expect(alert).toHaveTextContent("Fix the highlighted fields.");
    expect(alert).toHaveAttribute("data-variant", "inline");
    expect(titleInput).toHaveValue("Kept");
    expect(within(dialog).getByRole("radio", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
    expect(spies.onOpenChange).not.toHaveBeenCalledWith(false);
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    const priority = within(dialog).getByRole("radiogroup", { name: "PRIORITY" });
    expect(follows(alert, cancel)).toBe(true);
    expect(follows(priority, alert)).toBe(true);
    expect(within(dialog).getAllByRole("alert")).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: "Create spec" })).not.toHaveAttribute("aria-busy");
  });

  it("AC-13: each fields message sits under its field, tied by aria-describedby, and shows once", async () => {
    const { dialog, titleInput } = await rejectWith(REJECTED);
    const alert = await within(dialog).findByRole("alert");
    expect(titleInput).toHaveAccessibleDescription("Give the spec a title.");
    expect(titleInput).toHaveAttribute("aria-invalid", "true");
    expect(follows(titleInput, within(dialog).getByText("Give the spec a title."))).toBe(true);
    const priority = within(dialog).getByRole("radiogroup", { name: "PRIORITY" });
    expect(priority).toHaveAccessibleDescription("Pick a priority.");
    expect(priority).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("radiogroup", { name: "TYPE" })).not.toHaveAttribute("aria-invalid");
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    expect(description).toHaveAccessibleDescription("The description is too long.");
    for (const message of ["Give the spec a title.", "Pick a priority.", "The description is too long."]) {
      expect(within(dialog).getAllByText(message)).toHaveLength(1);
      // ErrorState lists fields as `name: message`: the matched ones are not in it at all.
      expect(alert.textContent).not.toContain(message);
    }
    // A key no field shows stays in the ErrorState.
    expect(within(alert).getByText("owner")).toBeInTheDocument();
    expect(alert).toHaveTextContent("Unknown owner.");
  });

  it("focuses the first field with an error after a failed submit", async () => {
    const spies = makeSpies();
    spies.onSubmit.mockRejectedValue(REJECTED);
    const { user, dialog, titleInput } = await openComposer({ spies });
    const submit = within(dialog).getByRole("button", { name: "Create spec" });
    await user.click(submit);
    await within(dialog).findByRole("alert");
    await waitFor(() => expect(titleInput).toHaveFocus());
  });

  it("focuses the checked radio of the first pill row with an error", async () => {
    const { dialog } = await rejectWith({ ...REJECTED, fields: { priority: "Pick a priority." } });
    await within(dialog).findByRole("alert");
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: "Medium" })).toHaveFocus());
  });

  it("focuses the ErrorState when no shown field has a message", async () => {
    const { dialog } = await rejectWith({ title: "Server unavailable", isUnexpected: false });
    const alert = await within(dialog).findByRole("alert");
    await waitFor(() => expect(alert).toHaveFocus());
    expect(alert).toHaveAttribute("tabindex", "-1");
  });

  it("an error prop that arrives after the failed submit, in a later commit, still gets the focus", async () => {
    const report: { set?: (error: UserError | undefined) => void } = {};
    render(<LateCaller report={report} />);
    const dialog = screen.getByRole("dialog", { name: "new spec" });
    const submit = within(dialog).getByRole("button", { name: "Create spec" });
    submit.focus();
    fireEvent.click(submit);
    await waitFor(() => expect(submit).not.toHaveAttribute("aria-busy"));
    expect(submit).toHaveFocus();
    act(() => report.set?.({ title: "Could not create", fields: { priority: "Pick a priority." }, isUnexpected: false }));
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: "Medium" })).toHaveFocus());
  });

  it("focus moves once per failed submit: an error the caller re-sets while the user types does not steal it", async () => {
    const report: { set?: (error: UserError | undefined) => void } = {};
    render(<LateCaller report={report} />);
    const dialog = screen.getByRole("dialog", { name: "new spec" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create spec" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Create spec" })).not.toHaveAttribute("aria-busy"));
    act(() => report.set?.({ title: "Could not create", fields: { priority: "Pick a priority." }, isUnexpected: false }));
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: "Medium" })).toHaveFocus());
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    description.focus();
    fireEvent.change(description, { target: { value: "typing" } });
    // Live validation from the caller: new content, same failure.
    act(() => report.set?.({ title: "Still invalid", fields: { priority: "Pick another priority." }, isUnexpected: false }));
    await act(async () => {});
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Still invalid");
    expect(description).toHaveFocus();
  });

  it("each open starts without failures: an error prop in a new session never moves the focus", async () => {
    const report: { set?: (error: UserError | undefined) => void } = {};
    const control: { setOpen?: (open: boolean) => void } = {};
    // A caller whose open state the test drives.
    function Driven() {
      const [open, setOpen] = useState(true);
      const [error, setError] = useState<UserError | undefined>();
      const [title, setTitle] = useState("");
      const [description, setDescription] = useState("");
      control.setOpen = setOpen;
      report.set = setError;
      return (
        <ConfirmProvider>
          <Composer
            open={open}
            onOpenChange={setOpen}
            prompt="new spec"
            title={{ value: title, onChange: setTitle }}
            textFields={[{ id: "description", label: "Description", value: description, onChange: setDescription }]}
            submitLabel="Create spec"
            onSubmit={() => Promise.reject({ title: "First session", fields: { title: "Too short." }, isUnexpected: false })}
            error={error}
          />
        </ConfirmProvider>
      );
    }
    render(<Driven />);
    let dialog = screen.getByRole("dialog", { name: "new spec" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create spec" }));
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Title" })).toHaveFocus());
    act(() => control.setOpen?.(false));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    act(() => control.setOpen?.(true));
    dialog = await screen.findByRole("dialog", { name: "new spec" });
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    description.focus();
    act(() => report.set?.({ title: "Passed in", fields: { title: "Too short." }, isUnexpected: false }));
    await act(async () => {});
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Passed in");
    expect(description).toHaveFocus();
    // A failed submit of this session does move the focus (the failure count starts again at zero).
    fireEvent.click(within(dialog).getByRole("button", { name: "Create spec" }));
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Title" })).toHaveFocus());
  });

  it("an error prop rebuilt on every render does not pull the focus back while the user types", async () => {
    const report: { set?: (error: UserError | undefined) => void } = {};
    render(<LateCaller report={report} fresh />);
    const dialog = screen.getByRole("dialog", { name: "new spec" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create spec" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Create spec" })).not.toHaveAttribute("aria-busy"));
    act(() => report.set?.({ title: "Could not create", fields: { priority: "Pick a priority." }, isUnexpected: false }));
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: "Medium" })).toHaveFocus());
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    description.focus();
    fireEvent.change(description, { target: { value: "typing" } });
    fireEvent.change(description, { target: { value: "typing more" } });
    await act(async () => {});
    expect(description).toHaveFocus();
  });

  describe("links and the action of the ErrorState go through onNavigate, after the discard question", () => {
    const withAction: UserError = {
      title: "Spec limit reached",
      action: { label: "Open settings", path: "/settings" },
      isUnexpected: false,
    };

    it("pristine: closes, then navigates", async () => {
      const onNavigate = vi.fn();
      const { user, spies, dialog } = await openComposer({ overrides: { error: withAction, onNavigate } });
      await user.click(within(dialog).getByRole("link", { name: "Open settings" }));
      expect(spies.onOpenChange).toHaveBeenCalledWith(false);
      expect(onNavigate).toHaveBeenCalledWith("/settings");
      // Close first, then navigate.
      expect(spies.onOpenChange.mock.invocationCallOrder.at(-1)).toBeLessThan(onNavigate.mock.invocationCallOrder[0]);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    it("dirty: asks; Keep editing stays without navigating, Discard closes and navigates", async () => {
      const onNavigate = vi.fn();
      const { user, spies, dialog, titleInput } = await openComposer({ overrides: { error: withAction, onNavigate } });
      fireEvent.change(titleInput, { target: { value: "Draft" } });
      await user.click(within(dialog).getByRole("link", { name: "Open settings" }));
      let ask = await screen.findByRole("alertdialog", { name: "Discard changes?" });
      await user.click(within(ask).getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(onNavigate).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("link", { name: "Open settings" }));
      ask = await screen.findByRole("alertdialog", { name: "Discard changes?" });
      await user.click(within(ask).getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(onNavigate).toHaveBeenCalledWith("/settings"));
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(spies.onOpenChange).toHaveBeenCalledWith(false);
      expect(spies.onOpenChange.mock.invocationCallOrder.at(-1)).toBeLessThan(onNavigate.mock.invocationCallOrder[0]);
    });
  });

  it("a rejection that is not a UserError keeps the Composer open and shows nothing (BR-08)", async () => {
    const { spies, dialog, titleInput } = await rejectWith(new Error("network"));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Create spec" })).not.toHaveAttribute("aria-busy"));
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(titleInput).toHaveValue("Kept");
    expect(spies.onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("shows the caller's error prop (controlled) with its field messages", async () => {
    const { dialog, titleInput } = await openComposer({ overrides: { error: REJECTED } });
    const alert = within(dialog).getByRole("alert");
    expect(alert).toHaveTextContent("Could not create the spec");
    expect(titleInput).toHaveAccessibleDescription("Give the spec a title.");
    expect(alert.textContent).not.toContain("Give the spec a title.");
  });

  it("the caller's error prop wins over the rejection's", async () => {
    const own: UserError = { title: "From the prop", isUnexpected: false };
    const { dialog } = await rejectWith(REJECTED, { overrides: { error: own } });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Create spec" })).not.toHaveAttribute("aria-busy"));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("From the prop");
    expect(within(dialog).queryByText("Could not create the spec")).not.toBeInTheDocument();
  });

  it("a new submit clears the rejected error while it is in flight", async () => {
    const spies = makeSpies();
    const second = deferred();
    spies.onSubmit.mockRejectedValueOnce(REJECTED).mockReturnValueOnce(second.promise);
    const { user, dialog } = await openComposer({ spies });
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await within(dialog).findByRole("alert");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Give the spec a title.")).not.toBeInTheDocument();
    await act(async () => second.resolve());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("sanitizes the caller's error and reads fields as own keys", async () => {
    const hostile = {
      title: "Bad\u0007title",
      isUnexpected: false,
      fields: Object.assign(Object.create({ priority: "inherited" }) as Record<string, string>, { title: "Line\u0000break" }),
    } as UserError;
    const { dialog, titleInput } = await rejectWith(hostile);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Bad title");
    expect(titleInput).toHaveAccessibleDescription("Line break");
    expect(within(dialog).queryByText("inherited")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("radiogroup", { name: "PRIORITY" })).not.toHaveAttribute("aria-invalid");
  });
});
