import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UserError } from "@v2/ui";

import { installLayout, installSwitchableLayout } from "../../board/__tests__/media";
import { Harness } from "./harness";
import { expectSheetClosed, makeSpies } from "./helpers";

// Composer below md (ALY-70.6, AC-08, AC-13, BR-06, BR-07, D-06): a bottom Sheet laid out as the mobile
// "new" sheets (PM-Specs, PM-Tasks, KB-Mobile-List): the prompt, the title, the description, one stacked
// group per pill field (label above), the inline error and the full-width primary action. A dirty sheet
// is not swipe-dismissible; Esc and the scrim ask before discarding.

// Clicks inside the sheet use fireEvent: vaul's pointer-up handler reads a computed transform jsdom lacks.
// Real vaul, but record the dismissible prop its Root receives (it gates swipe-down closing).
const vaulRoot = vi.hoisted(() => ({ dismissible: [] as (boolean | undefined)[] }));
vi.mock("vaul", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vaul")>();
  const ActualRoot = actual.Drawer.Root;
  const Root = (props: React.ComponentProps<typeof ActualRoot>) => {
    vaulRoot.dismissible.push(props.dismissible);
    return <ActualRoot {...props} />;
  };
  return { ...actual, Drawer: { ...actual.Drawer, Root } };
});

let restore: () => void;
beforeEach(() => {
  vaulRoot.dismissible.length = 0;
  restore = installLayout("mobile");
});
afterEach(() => restore());

async function openComposer(props: Partial<Parameters<typeof Harness>[0]> = {}) {
  const spies = props.spies ?? makeSpies();
  const user = userEvent.setup();
  const utils = render(<Harness spies={spies} {...props} />);
  const opener = screen.getByRole("button", { name: "Open composer" });
  await user.click(opener);
  const sheet = await screen.findByRole("dialog", { name: "new spec" });
  const titleInput = within(sheet).getByRole("textbox", { name: "Title" });
  return { ...utils, user, spies, sheet, titleInput, opener };
}

const lastDismissible = () => vaulRoot.dismissible[vaulRoot.dismissible.length - 1];

describe("Composer on mobile (below md)", () => {
  it("BR-06: is a bottom Sheet with the stacked mobile layout", async () => {
    const { sheet, titleInput } = await openComposer();
    expect(sheet).toHaveClass("bottom-ay-0");
    expect(sheet).toHaveTextContent("> new spec");
    expect(sheet.querySelector('[data-part="prompt-cursor"]')).toBeNull();
    expect(titleInput).toHaveClass("font-mono", "font-bold", "text-ay-2xl");
    expect(within(sheet).getByRole("textbox", { name: "Description" })).toHaveClass("h-ay-composer-body");
    const type = within(sheet).getByRole("radiogroup", { name: "TYPE" });
    // Label above the pills: the group's label precedes it inside one stacked column.
    expect(type.parentElement).toHaveClass("flex-col");
    expect(within(type).getByRole("radio", { name: "Bugfix" }).querySelector("[data-tone]")).toBeNull();
    expect(within(sheet).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(sheet).not.toHaveTextContent("esc close");
    const submit = within(sheet).getByRole("button", { name: "Create spec" });
    expect(submit).toHaveClass("w-full", "h-ay-52");
    expect(submit).toHaveAttribute("type", "submit");
  });

  it("focuses the title input when it opens", async () => {
    const { titleInput } = await openComposer();
    await waitFor(() => expect(titleInput).toHaveFocus());
  });

  it("Cmd/Ctrl+Enter and the primary action submit", async () => {
    const spies = makeSpies();
    spies.onSubmit.mockReturnValue(new Promise(() => {}));
    const { sheet, titleInput } = await openComposer({ spies });
    fireEvent.change(titleInput, { target: { value: "Phone spec" } });
    fireEvent.keyDown(titleInput, { key: "Enter", ctrlKey: true });
    expect(spies.onSubmit).toHaveBeenCalledWith({
      title: "Phone spec",
      fields: { type: "functional", priority: "medium" },
      texts: { description: "" },
    });
    fireEvent.click(within(sheet).getByRole("button", { name: "Create spec" }));
    expect(spies.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("pristine: swipe-dismissible, and Esc closes without asking", async () => {
    const { sheet, spies } = await openComposer();
    expect(lastDismissible()).toBe(true);
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(spies.onOpenChange).toHaveBeenCalledWith(false);
    await expectSheetClosed();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("dirty: not swipe-dismissible; Esc asks and Keep editing keeps the sheet and the input", async () => {
    const { user, sheet, titleInput, spies } = await openComposer();
    fireEvent.change(titleInput, { target: { value: "Draft" } });
    expect(lastDismissible()).toBe(false);
    fireEvent.keyDown(sheet, { key: "Escape" });
    const ask = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "new spec" })).toBeInTheDocument();
    expect(titleInput).toHaveValue("Draft");
    expect(spies.onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("dirty: the scrim asks, and Discard closes", async () => {
    const { user, baseElement, sheet, spies } = await openComposer();
    fireEvent.click(within(sheet).getByRole("radio", { name: "Bugfix" }));
    await user.click(baseElement.querySelector(".bg-ay-scrim") as Element);
    const ask = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    await user.click(within(ask).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(spies.onOpenChange).toHaveBeenCalledWith(false));
    await expectSheetClosed();
  });

  it("AC-13: a rejected submit keeps the sheet open, the error above the action and the field messages", async () => {
    const spies = makeSpies();
    const rejected: UserError = {
      title: "Could not create the spec",
      fields: { title: "Give the spec a title.", type: "Pick a type." },
      isUnexpected: false,
    };
    spies.onSubmit.mockRejectedValue(rejected);
    const { sheet, titleInput } = await openComposer({ spies });
    fireEvent.click(within(sheet).getByRole("button", { name: "Create spec" }));
    const alert = await within(sheet).findByRole("alert");
    const submit = within(sheet).getByRole("button", { name: "Create spec" });
    expect(alert.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(titleInput).toHaveAccessibleDescription("Give the spec a title.");
    expect(within(sheet).getByRole("radiogroup", { name: "TYPE" })).toHaveAccessibleDescription("Pick a type.");
    expect(alert.textContent).not.toContain("Pick a type.");
    expect(alert.textContent).not.toContain("Give the spec a title.");
    await waitFor(() => expect(titleInput).toHaveFocus());
  });
});

describe("Composer across md", () => {
  it("keeps its layout while open when the viewport crosses md, and re-reads it on the next open", async () => {
    const layout = installSwitchableLayout("mobile");
    try {
      const { user, sheet, titleInput, spies } = await openComposer();
      fireEvent.change(titleInput, { target: { value: "Kept" } });
      act(() => layout.set("desktop"));
      expect(screen.getByRole("dialog", { name: "new spec" })).toBe(sheet);
      expect(within(sheet).getByRole("textbox", { name: "Title" })).toHaveValue("Kept");
      fireEvent.change(within(sheet).getByRole("textbox", { name: "Title" }), { target: { value: "" } });
      fireEvent.keyDown(sheet, { key: "Escape" });
      expect(spies.onOpenChange).toHaveBeenCalledWith(false);
      await expectSheetClosed();
      await user.click(screen.getByRole("button", { name: "Open composer" }));
      const dialog = await screen.findByRole("dialog", { name: "new spec" });
      expect(dialog).toHaveClass("top-ay-composer-top");
    } finally {
      layout.restore();
    }
  });
});
