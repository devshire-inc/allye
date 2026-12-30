import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { UserError } from "@v2/ui";

import type { SaveState, SkillDraft, SkillFormProps } from "../contracts";
import { SkillEditor } from "../SkillEditor";
import { applyBodyEdit, joinSkillContent, SkillContentField } from "../SkillEditor/SkillContentField";

vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));

// Skill create / edit form (ALY-75.9). Props in, intents out: the harness plays
// the workspace (draft state, dirty = draft differs from the baseline).
const EMPTY: SkillDraft = { name: "", description: "", content: "", scope: "personal", category: "other" };

interface HarnessProps extends Partial<SkillFormProps> {
  initial?: SkillDraft;
  spy?: Partial<Pick<SkillFormProps, "onSave" | "onCancel" | "onDraftChange">>;
}

function Harness({ initial = EMPTY, spy, mode = "create", saveState = "idle", ...rest }: HarnessProps) {
  const [draft, setDraft] = useState(initial);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  return (
    <SkillEditor
      mode={mode}
      skill={null}
      draft={draft}
      saveState={(dirty && saveState === "idle" ? "dirty" : saveState) as SaveState}
      dirty={dirty}
      isMobile={false}
      onSave={spy?.onSave ?? (() => undefined)}
      onCancel={spy?.onCancel ?? (() => undefined)}
      onDraftChange={(patch) => {
        spy?.onDraftChange?.(patch);
        setDraft((current) => ({ ...current, ...patch }));
      }}
      {...rest}
    />
  );
}

const existing: SkillDraft = { name: "Alpha", description: "About", content: "# body", scope: "team", category: "testing" };

describe("SkillEditor fields (S23)", () => {
  it("create: titled dialog with Name (required), Description, Scope, Category and Content", () => {
    render(<Harness />);
    expect(screen.getByRole("dialog", { name: "Create skill" })).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("textbox", { name: "Name *" })).toBeRequired();
    expect(screen.getByRole("textbox", { name: "Description" })).toHaveAttribute("placeholder", "Describe when to use this skill");
    const scope = screen.getByRole("combobox", { name: "Scope" });
    expect(within(scope).getAllByRole("option").map((o) => o.textContent)).toEqual(["Personal", "Team", "Company"]);
    expect(scope).toBeEnabled();
    expect(within(screen.getByRole("combobox", { name: "Category" })).getByRole("option", { name: "Testing" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Content" })).toBeInTheDocument();
  });

  it("edit: titled Edit skill, loaded values, Scope locked", () => {
    render(<Harness mode="edit" initial={existing} />);
    expect(screen.getByRole("dialog", { name: "Edit skill" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveValue("Alpha");
    expect(screen.getByRole("combobox", { name: "Scope" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Scope" })).toHaveValue("team");
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveValue("testing");
    // BR-05, D-04 (ALY-133.5): "Edit details" has no content field; the content is edited in the detail document.
    expect(screen.queryByRole("textbox", { name: "Content" })).not.toBeInTheDocument();
  });

  it("every field reports its change as a patch", async () => {
    const user = userEvent.setup();
    const onDraftChange = vi.fn();
    render(<Harness spy={{ onDraftChange }} />);
    await user.type(screen.getByRole("textbox", { name: /^Name/ }), "a");
    expect(onDraftChange).toHaveBeenLastCalledWith({ name: "a" });
    await user.type(screen.getByRole("textbox", { name: "Description" }), "d");
    expect(onDraftChange).toHaveBeenLastCalledWith({ description: "d" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Scope" }), "organization");
    expect(onDraftChange).toHaveBeenLastCalledWith({ scope: "organization" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Category" }), "backend");
    expect(onDraftChange).toHaveBeenLastCalledWith({ category: "backend" });
    await user.type(screen.getByRole("textbox", { name: "Content" }), "c");
    expect(onDraftChange).toHaveBeenLastCalledWith({ content: "c\n" });
  });

  it("shows only the body to the editor; the front matter is kept apart", () => {
    const content = "---\nname: x\n---\n\n# Body";
    render(<Harness mode="create" initial={{ ...existing, content }} />);
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("# Body");
  });
});

// Content field policy (ALY-75.10): prefix kept byte for byte, only the body is edited, a non-empty body ends with
// one "\n" (v1 policy; the v2 editor serializes without one); opening a skill never dirties the draft.
describe("SkillEditor content round trip (front matter, trailing newline)", () => {
  const FRONT = "---\nname: x\ndescription: y\n---\n\n";

  it("with front matter: the prefix survives an edit and the saved bytes are prefix + body + one newline", async () => {
    const user = userEvent.setup();
    const onDraftChange = vi.fn();
    render(<Harness mode="create" initial={{ ...existing, content: `${FRONT}# Body\n` }} spy={{ onDraftChange }} />);
    await user.type(screen.getByRole("textbox", { name: "Content" }), "!");
    expect(onDraftChange).toHaveBeenLastCalledWith({ content: `${FRONT}# Body!\n` });
  });

  it("without front matter: the body alone, ending with one newline", async () => {
    const user = userEvent.setup();
    const onDraftChange = vi.fn();
    render(<Harness mode="create" initial={{ ...existing, content: "# Body" }} spy={{ onDraftChange }} />);
    await user.type(screen.getByRole("textbox", { name: "Content" }), "!");
    expect(onDraftChange).toHaveBeenLastCalledWith({ content: "# Body!\n" });
  });

  it("CRLF front matter keeps its prefix; clearing the body saves the prefix alone", async () => {
    const user = userEvent.setup();
    const onDraftChange = vi.fn();
    const crlf = "---\r\nname: x\r\n---\r\n\r\n";
    render(<Harness mode="create" initial={{ ...existing, content: `${crlf}ab` }} spy={{ onDraftChange }} />);
    const box = screen.getByRole("textbox", { name: "Content" });
    await user.type(box, "c");
    expect(onDraftChange).toHaveBeenLastCalledWith({ content: `${crlf}abc\n` });
    await user.clear(box);
    expect(onDraftChange).toHaveBeenLastCalledWith({ content: crlf });
  });

  it("an emission that only differs by trailing newlines is normalization, not an edit", () => {
    const onChange = vi.fn();
    render(<SkillContentField value={`${FRONT}# Body`} onChange={onChange} />);
    const box = screen.getByRole("textbox", { name: "Content" });
    fireEvent.change(box, { target: { value: "# Body\n" } });
    fireEvent.change(box, { target: { value: "# Body" } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("opening a skill (with or without front matter, with or without a trailing newline) never makes the draft dirty", () => {
    for (const content of [`${FRONT}# Body`, `${FRONT}# Body\n`, "# Body", "# Body\n", ""]) {
      const onDraftChange = vi.fn();
      const view = render(<Harness mode="edit" initial={{ ...existing, content }} spy={{ onDraftChange }} />);
      expect(onDraftChange).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
      view.unmount();
    }
  });
});

describe("joinSkillContent", () => {
  it("keeps the prefix, separates it from a body when it lacks a trailing newline, ends the body with one newline", () => {
    expect(joinSkillContent("", "a")).toBe("a\n");
    expect(joinSkillContent("", "a\n")).toBe("a\n");
    expect(joinSkillContent("---\nk: v\n---\n", "a")).toBe("---\nk: v\n---\na\n");
    expect(joinSkillContent("---\nk: v\n---", "a")).toBe("---\nk: v\n---\n\na\n");
    expect(joinSkillContent("---\r\nk: v\r\n---", "a")).toBe("---\r\nk: v\r\n---\r\n\r\na\n");
    expect(joinSkillContent("---\nk: v\n---\n", "")).toBe("---\nk: v\n---\n");
  });
});

describe("SkillEditor validation and save (S24)", () => {
  it("Create is disabled until the draft is named; a cleared name shows the message under the field", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const create = screen.getByRole("button", { name: "Create" });
    expect(create).toBeDisabled();
    expect(screen.queryByText("Name is required to create a skill.")).toBeNull();
    const name = screen.getByRole("textbox", { name: /^Name/ });
    await user.type(name, "   ");
    expect(create).toBeDisabled();
    expect(await screen.findByText("Name is required to create a skill.")).toBeInTheDocument();
    expect(name).toBeInvalid();
    await user.type(name, "Fresh");
    expect(create).toBeEnabled();
    expect(screen.queryByText("Name is required to create a skill.")).toBeNull();
  });

  it("an untouched name that is left empty also shows the message on blur", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("textbox", { name: /^Name/ }));
    await user.tab();
    expect(await screen.findByText("Name is required to create a skill.")).toBeInTheDocument();
  });

  it("edit: Save is disabled while clean and while the name is blank", async () => {
    const user = userEvent.setup();
    render(<Harness mode="edit" initial={existing} />);
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: "Description" }), "!");
    expect(save).toBeEnabled();
    await user.clear(screen.getByRole("textbox", { name: /^Name/ }));
    expect(save).toBeDisabled();
  });

  it("the button, Ctrl+S and Cmd+Enter save only when saving is allowed", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<Harness spy={{ onSave }} />);
    const name = screen.getByRole("textbox", { name: /^Name/ });
    await user.keyboard("{Control>}s{/Control}");
    expect(onSave).not.toHaveBeenCalled();
    await user.type(name, "Fresh");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    await user.keyboard("{Control>}s{/Control}");
    expect(onSave).toHaveBeenCalledTimes(2);
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(onSave).toHaveBeenCalledTimes(3);
  });

  it("saving: fields and buttons are disabled, the label says Creating… / Saving…, Escape does nothing", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onSave = vi.fn();
    const { rerender } = render(<Harness initial={{ ...EMPTY, name: "x" }} saveState="saving" spy={{ onCancel, onSave }} />);
    expect(screen.getByRole("textbox", { name: /^Name/ })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Description" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Scope" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Category" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Content" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    // Button `loading` is the v2 blocked-but-focusable state: aria-disabled + aria-busy, clicks swallowed.
    expect(screen.getByRole("button", { name: "Creating…" })).toHaveAttribute("aria-disabled", "true");
    screen.getByRole("dialog").focus();
    await user.keyboard("{Escape}{Control>}s{/Control}");
    expect(onCancel).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    rerender(<Harness mode="edit" initial={existing} saveState="saving" />);
    expect(screen.getByRole("button", { name: "Saving…" })).toHaveAttribute("aria-disabled", "true");
  });
});

describe("SkillEditor cancel (S26)", () => {
  it("the Cancel button and Escape both report onCancel (the workspace owns the dirty rule)", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    render(<Harness spy={{ onCancel }} />);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("textbox", { name: /^Name/ }));
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it("shows the esc / save hints", () => {
    render(<Harness />);
    expect(screen.getByText("esc cancel")).toBeInTheDocument();
    expect(screen.getByText("⌘↵ create")).toBeInTheDocument();
  });
});

describe("SkillEditor focus", () => {
  it("Tab and Shift+Tab wrap inside the panel", async () => {
    const user = userEvent.setup();
    render(<Harness initial={{ ...EMPTY, name: "x" }} />);
    await user.type(screen.getByRole("textbox", { name: /^Name/ }), "y");
    const create = screen.getByRole("button", { name: "Create" });
    create.focus();
    await user.tab();
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveFocus();
    await user.tab({ shift: true });
    expect(create).toHaveFocus();
  });

  it("Escape still cancels after focus fell to the body, but not while saving", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const { rerender } = render(<Harness spy={{ onCancel }} />);
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
    rerender(<Harness spy={{ onCancel }} saveState="saving" />);
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("Escape handled inside the panel cancels once, not twice", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    render(<Harness spy={{ onCancel }} />);
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("focuses Name on mount, returns focus to Name when a save fails, and to the opener on unmount", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { rerender, unmount } = render(<Harness initial={{ ...EMPTY, name: "x" }} />);
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveFocus();
    rerender(<Harness initial={{ ...EMPTY, name: "x" }} saveState="saving" />);
    (document.activeElement as HTMLElement).blur();
    rerender(<Harness initial={{ ...EMPTY, name: "x" }} saveState="error" />);
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveFocus();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});

describe("SkillEditor save failure (SE6)", () => {
  const failure: UserError = {
    title: "Could not save the skill",
    message: "A skill with this name already exists",
    fields: { name: "Name is already taken" },
    isUnexpected: false,
  };

  it("shows the server message inline and the field message under its field, and keeps the draft", () => {
    render(<Harness initial={{ ...EMPTY, name: "Alpha" }} actionError={failure} saveState="error" />);
    expect(screen.getByText(/A skill with this name already exists/)).toBeInTheDocument();
    const name = screen.getByRole("textbox", { name: /^Name/ });
    expect(name).toHaveValue("Alpha");
    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription(/Name is already taken/);
  });
});

describe("SkillEditor content seam (ALY-73 swap)", () => {
  it("the form only depends on SkillContentField's props: value, onChange, disabled, error, id, label", async () => {
    vi.resetModules();
    vi.doMock("../SkillEditor/SkillContentField", () => ({
      SkillContentField: (props: { value: string; onChange: (value: string) => void; disabled?: boolean; error?: string; id?: string; label?: string }) => (
        <div>
          <label htmlFor={props.id}>{props.label}</label>
          <input id={props.id} data-testid="swapped" value={props.value} disabled={props.disabled} onChange={(e) => props.onChange(e.target.value)} />
          {props.error ? <p>{props.error}</p> : null}
        </div>
      ),
    }));
    const { SkillEditor: Swapped } = await import("../SkillEditor");
    const onDraftChange = vi.fn();
    const user = userEvent.setup();
    render(
      <Swapped mode="create" skill={null} draft={EMPTY} saveState="idle" dirty={false} isMobile={false}
        actionError={{ title: "x", fields: { content: "Content too long" }, isUnexpected: false }}
        onDraftChange={onDraftChange} onSave={() => undefined} onCancel={() => undefined} />,
    );
    await user.type(screen.getByTestId("swapped"), "z");
    expect(onDraftChange).toHaveBeenCalledWith({ content: "z" });
    expect(screen.getByLabelText("Content")).toBe(screen.getByTestId("swapped"));
    expect(screen.getByText("Content too long")).toBeInTheDocument();
    vi.doUnmock("../SkillEditor/SkillContentField");
  });
});

describe("applyBodyEdit (ALY-133.5)", () => {
  const FRONT = "---\nname: x\n---\n\n";
  it("returns null for a normalization-only emission and for no change", () => {
    expect(applyBodyEdit(`${FRONT}# Body\n`, "# Body")).toBeNull();
    expect(applyBodyEdit(`${FRONT}# Body`, "# Body\n\n")).toBeNull();
  });
  it("keeps the prefix byte for byte and ends a non-empty body with one newline", () => {
    expect(applyBodyEdit(`${FRONT}# Body\n`, "# Body!")).toBe(`${FRONT}# Body!\n`);
    expect(applyBodyEdit("# Body", "# Body!")).toBe("# Body!\n");
  });
  it("keeps a CRLF prefix byte for byte", () => {
    const crlf = "---\r\nname: x\r\n---\r\n\r\n";
    expect(applyBodyEdit(`${crlf}ab`, "abc")).toBe(`${crlf}abc\n`);
    expect(applyBodyEdit(`${crlf}ab\r\n`, "ab")).toBeNull();
  });
  it("a header-only package: the first typed body follows the prefix, an unchanged empty body is null", () => {
    expect(applyBodyEdit("---\nname: x\n---\n", "")).toBeNull();
    expect(applyBodyEdit("---\nname: x\n---\n", "Hi")).toBe("---\nname: x\n---\nHi\n");
  });
  it("an emptied body saves the prefix alone", () => {
    expect(applyBodyEdit(`${FRONT}text\n`, "")).toBe(FRONT);
  });
});
