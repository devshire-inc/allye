import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import type { UserError } from "@v2/ui";

import { PropertyPill, type EditablePropertyItem, type PropertyEditorProps, type PropertyItem } from "..";

// PropertyPill (ALY-70.7, AC-10, AC-13, BR-08, contract C4): an editable property is a PopoverTrigger
// <button> wrapping a Pill (open state + chevron) that edits in a popover; a read-only one is a plain Pill.

const OPTIONS = [
  { value: "high", label: "High" },
  { value: "low", label: "Low" },
];

/** A picker editor: one button per option; picking saves it. */
function picker({ draft, save, saving }: PropertyEditorProps) {
  return (
    <div role="listbox" aria-label="Priorities">
      {OPTIONS.map((option) => (
        <button key={option.value} type="button" role="option" aria-selected={draft === option.value} disabled={saving} onClick={() => save(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

function priority(overrides: Partial<Extract<PropertyItem, { editable: true }>> = {}): PropertyItem {
  return { id: "priority", label: "Priority", value: "High", editable: true, editValue: "high", renderEditor: picker, onSave: vi.fn(), ...overrides };
}

describe("PropertyPill display", () => {
  it("renders a read-only property as a plain Pill with no edit affordance", () => {
    const ref = createRef<HTMLElement>();
    render(<PropertyPill ref={ref} property={{ id: "type", label: "Type", value: "Functional", editable: false }} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(ref.current?.tagName).toBe("SPAN");
    expect(ref.current).toHaveTextContent("Type:Functional");
    expect(ref.current?.querySelector("svg")).toBeNull();
  });

  it("renders an editable property as a collapsed popover trigger named 'label: value' with a chevron", () => {
    const ref = createRef<HTMLElement>();
    render(<PropertyPill ref={ref} property={priority()} />);
    const trigger = screen.getByRole("button", { name: "Priority: High" });
    expect(trigger).toBe(ref.current);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger.querySelector("svg")).not.toBeNull();
  });

  it("shows the label inside the pill with display='labelled'", () => {
    render(<PropertyPill display="labelled" property={priority()} />);
    expect(screen.getByRole("button", { name: "Priority: High" })).toHaveTextContent("PriorityHigh");
  });
});

/** A text editor: the draft in an input, Save and Cancel buttons (never disabled), busy while saving. */
function textEditor({ draft, setDraft, save, cancel, saving, errorId }: PropertyEditorProps) {
  return (
    <div role="group" aria-label="Branch editor" aria-busy={saving}>
      <input aria-label="Branch" aria-describedby={errorId} value={draft} onChange={(event) => setDraft(event.target.value)} />
      <button type="button" onClick={() => save()}>
        Save
      </button>
      <button type="button" onClick={cancel}>
        Cancel
      </button>
    </div>
  );
}

function branch(onSave: EditablePropertyItem["onSave"], id = "branch"): PropertyItem {
  return { id, label: "Branch", value: "main", editable: true, renderEditor: textEditor, onSave };
}

/** A save the test settles by hand. */
function deferred() {
  let resolve: () => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("PropertyPill editing", () => {
  it("opens a popover named by the label whose editor starts from editValue, saves the pick and closes", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(() => Promise.resolve());
    render(<PropertyPill property={priority({ onSave })} />);
    const trigger = screen.getByRole("button", { name: "Priority: High" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    expect(within(popover).getByRole("option", { name: "High" })).toHaveAttribute("aria-selected", "true");
    await user.click(within(popover).getByRole("option", { name: "Low" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("low");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("saves the typed draft, closes after a synchronous save and discards the draft on Cancel", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<PropertyPill property={branch(onSave)} />);
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    await user.type(screen.getByRole("textbox", { name: "Branch" }), "-x");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    const input = screen.getByRole("textbox", { name: "Branch" });
    expect(input).toHaveValue("main");
    await user.type(input, "-y");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("main-y");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("reports saving while the save is pending and ignores a second Save meanwhile", async () => {
    const user = userEvent.setup();
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    render(<PropertyPill property={branch(onSave)} />);
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("group", { name: "Branch editor" })).toHaveAttribute("aria-busy", "true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    save.resolve();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("keeps a pending save in flight across close and reopen: the reopened editor is busy and ignores Save", async () => {
    const user = userEvent.setup();
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    render(<PropertyPill property={branch(onSave)} />);
    const trigger = screen.getByRole("button", { name: "Branch: main" });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(trigger);
    expect(screen.getByRole("group", { name: "Branch editor" })).toHaveAttribute("aria-busy", "true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    // The late result belongs to the dismissed attempt: it is dropped (the reopened popover stays open).
    save.resolve();
    await waitFor(() => expect(screen.getByRole("group", { name: "Branch editor" })).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByRole("dialog", { name: "Branch" })).toBeInTheDocument();
  });

  it("seeds a reopened draft from the value being saved, never from the old value", async () => {
    const user = userEvent.setup();
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    const { rerender } = render(<PropertyPill property={branch(onSave)} />);
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    await user.type(screen.getByRole("textbox", { name: "Branch" }), "-x");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    expect(screen.getByRole("textbox", { name: "Branch" })).toHaveValue("main-x");
    await act(async () => {
      save.resolve();
      await save.promise;
    });
    rerender(<PropertyPill property={{ ...branch(onSave), value: "main-x" }} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave.mock.calls).toEqual([["main-x"], ["main-x"]]);
    expect(onSave).not.toHaveBeenCalledWith("main");
  });

  it("drops the rejection of a save closed while pending: the reopened popover shows no error", async () => {
    const user = userEvent.setup();
    const save = deferred();
    render(<Caller fail={() => save.promise} />);
    const trigger = screen.getByRole("button", { name: "Branch: main" });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.keyboard("{Escape}");
    await user.click(trigger);
    await act(async () => {
      save.reject(new Error("409"));
      await save.promise.catch(() => undefined);
    });
    expect(screen.getByRole("dialog", { name: "Branch" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Branch editor" })).toHaveAttribute("aria-busy", "false");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Branch" })).not.toHaveAttribute("aria-describedby");
  });

  it("keeps the in-flight save when the property turns read-only and editable again (the editor remounts)", async () => {
    const user = userEvent.setup();
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    const { rerender } = render(<PropertyPill property={branch(onSave)} />);
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    rerender(<PropertyPill property={{ id: "branch", label: "Branch", value: "main", editable: false }} />);
    expect(screen.queryByRole("button", { name: "Branch: main" })).not.toBeInTheDocument();
    rerender(<PropertyPill property={branch(onSave)} />);
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    expect(screen.getByRole("group", { name: "Branch editor" })).toHaveAttribute("aria-busy", "true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("drops the rejection of a save dismissed with Escape: no alert and no reopen", async () => {
    const user = userEvent.setup();
    const save = deferred();
    render(<PropertyPill error={FAILURE} property={branch(() => save.promise)} />);
    await user.click(screen.getByRole("button", { name: "Branch: main" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.keyboard("{Escape}");
    save.reject(new Error("409"));
    await act(async () => {
      await save.promise.catch(() => undefined);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

const FAILURE: UserError = {
  title: "Could not save the branch",
  message: "The server rejected the value.",
  fields: { branch: "Branch names cannot contain spaces.", owner: "Owner is archived." },
  isUnexpected: false,
};

/** The ErrorState (the one alert) of a container. */
function errorStateIn(container: HTMLElement) {
  return within(container)
    .getAllByRole("alert")
    .find((alert) => alert.getAttribute("data-variant") === "inline");
}

/** The caller: converts the failure (here a fixed UserError) and passes it back through `error`. */
function Caller({
  fail = () => Promise.reject(new Error("422")),
  failure = FAILURE,
  id = "branch",
}: {
  fail?: () => void | Promise<unknown>;
  failure?: UserError;
  id?: string;
}) {
  const [error, setError] = useState<UserError | undefined>();
  return (
    <PropertyPill
      error={error}
      property={branch(() => {
        setError(failure);
        return fail();
      }, id)}
    />
  );
}

async function saveBranch(user: ReturnType<typeof userEvent.setup>, typed = "") {
  await user.click(screen.getByRole("button", { name: "Branch: main" }));
  if (typed) await user.type(screen.getByRole("textbox", { name: "Branch" }), typed);
  await user.click(screen.getByRole("button", { name: "Save" }));
  const popover = screen.getByRole("dialog", { name: "Branch" });
  await waitFor(() => expect(errorStateIn(popover)).toBeDefined());
  return popover;
}

describe("PropertyPill rejected save (AC-13, BR-08)", () => {
  it("keeps the popover open with the draft and shows the caller's error once: its field under the editor", async () => {
    const user = userEvent.setup();
    render(<Caller />);
    const popover = await saveBranch(user, " x");
    const alert = errorStateIn(popover) as HTMLElement;
    expect(alert).toHaveTextContent("Could not save the branch");
    expect(alert).toHaveTextContent("The server rejected the value.");
    expect(alert).toHaveTextContent("owner: Owner is archived.");
    expect(alert).not.toHaveTextContent("Branch names cannot contain spaces.");
    expect(within(popover).getAllByText("Branch names cannot contain spaces.")).toHaveLength(1);
    const input = screen.getByRole("textbox", { name: "Branch" });
    expect(input).toHaveValue("main x");
    expect(input).toHaveAccessibleDescription("Branch names cannot contain spaces.");
  });

  it("announces once (ErrorState); the field message is the editor's description, not an alert", async () => {
    const user = userEvent.setup();
    render(<Caller />);
    const popover = await saveBranch(user);
    expect(within(popover).getAllByRole("alert")).toHaveLength(1);
    expect(within(popover).getByText("Branch names cannot contain spaces.")).not.toHaveAttribute("role");
    expect(screen.getByRole("textbox", { name: "Branch" })).toHaveAccessibleDescription("Branch names cannot contain spaces.");
  });

  it("treats a synchronous throw as a rejection", async () => {
    const user = userEvent.setup();
    render(
      <Caller
        fail={() => {
          throw new Error("boom");
        }}
      />,
    );
    const popover = await saveBranch(user);
    expect(errorStateIn(popover)).toHaveTextContent("Could not save the branch");
  });

  it("shows the error only after a rejection of the open popover: not stale, not after reopening", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PropertyPill error={FAILURE} property={priority()} />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    rerender(<PropertyPill error={FAILURE} property={priority({ onSave: () => Promise.reject(new Error("x")) })} />);
    await user.click(screen.getByRole("option", { name: "Low" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Low" })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "High" })).toHaveAttribute("aria-selected", "true");
  });

  it("reads the field message from the sanitized error: a non-string is dropped, a long one capped", async () => {
    const user = userEvent.setup();
    const odd = { title: "Rejected", fields: { branch: 42 as unknown as string }, isUnexpected: false };
    const first = render(<Caller failure={odd} />);
    const popover = await saveBranch(user);
    expect(within(popover).getAllByRole("alert")).toHaveLength(1);
    first.unmount();
    const long = { title: "Rejected", fields: { branch: `a\u0007b ${"y".repeat(1000)}` }, isUnexpected: false };
    render(<Caller failure={long} />);
    await saveBranch(user);
    const describedBy = screen.getByRole("textbox", { name: "Branch" }).getAttribute("aria-describedby") ?? "";
    const message = document.getElementById(describedBy) as HTMLElement;
    expect(message.textContent?.startsWith("a b y")).toBe(true);
    expect(message.textContent).toHaveLength(300);
  });

  it("never reads an inherited field: a property id like constructor shows no field message", async () => {
    const user = userEvent.setup();
    const failure = { title: "Rejected", fields: { other: "Other field." }, isUnexpected: false };
    render(<Caller id="constructor" failure={failure} />);
    const popover = await saveBranch(user);
    expect(within(popover).getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Branch" })).not.toHaveAttribute("aria-describedby");
    expect(errorStateIn(popover)).toHaveTextContent("other: Other field.");
  });
});
