import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider, type UserError } from "@v2/ui";

import { installLayout } from "../../board/__tests__/media";
import { Composer, type ComposerProps } from "..";

// The Composer's seam for caller callbacks and caller strings (ALY-70.6, as the Board's): a caller
// callback that throws, a submit that throws synchronously, a hostile thenable or a label that is not a
// string never breaks a render or an event; caller strings are cleaned like UserError strings.

let restore: () => void;
beforeEach(() => {
  restore = installLayout("desktop");
});
afterEach(() => restore());

function renderOpen(props: Partial<ComposerProps>) {
  const base: ComposerProps = {
    open: true,
    onOpenChange: vi.fn(),
    prompt: "new task",
    title: { value: "", onChange: vi.fn() },
    submitLabel: "Create task",
    onSubmit: vi.fn(),
  };
  return render(
    <ConfirmProvider>
      <Composer {...base} {...props} />
    </ConfirmProvider>,
  );
}

const junk = (value: unknown) => value as string;

describe("Composer caller seam", () => {
  it("renders junk labels with fallbacks instead of crashing", () => {
    renderOpen({
      prompt: junk({ not: "text" }),
      submitLabel: junk(42),
      cancelLabel: junk(null),
      hints: [junk({}), "tab\u0007 moves", junk(7)],
      title: { value: junk(5), onChange: vi.fn(), label: junk([]), placeholder: junk({}) },
      fields: [
        {
          id: "who",
          label: junk({ bad: true }),
          value: "me",
          onChange: vi.fn(),
          options: [
            { value: "me", label: junk({}) },
            { value: junk(3), label: "Dropped" },
            junk(null) as never,
          ],
        },
        junk(undefined) as never,
      ],
      textFields: junk("not an array") as never,
    });
    // A prompt that is not text names the dialog "New" (never an unnamed dialog).
    const dialog = screen.getByRole("dialog", { name: "New" });
    expect(within(dialog).getByRole("textbox", { name: "Title" })).toHaveValue("");
    expect(within(dialog).getByRole("button", { name: "Submit" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("tab moves");
    const group = within(dialog).getByRole("radiogroup", { name: "who" });
    expect(within(group).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["me"]);
    expect(within(dialog).queryByText("Dropped")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("textbox", { name: "Description" })).not.toBeInTheDocument();
  });

  it("an empty prompt names the dialog New", () => {
    renderOpen({ prompt: "  " });
    expect(screen.getByRole("dialog", { name: "New" })).toHaveTextContent("> New");
  });

  it("caller objects whose getters throw (or Proxies) never break the render or the close", async () => {
    const trap = () => {
      throw new Error("trap");
    };
    const hostile = new Proxy({}, { get: trap, has: trap, ownKeys: trap, getOwnPropertyDescriptor: trap });
    const hostileList = new Proxy([], { get: trap });
    const titleWithTrap = Object.defineProperty<object>({ value: "", onChange: vi.fn() }, "label", { get: trap, enumerable: true });
    const onOpenChange = vi.fn();
    renderOpen({
      onOpenChange,
      title: titleWithTrap as never,
      fields: [
        hostile as never,
        Object.defineProperty<object>({ label: "Bad id", value: "a", onChange: vi.fn(), options: [] }, "id", { get: trap }) as never,
        {
          id: "ok",
          label: "OK",
          value: "a",
          onChange: vi.fn(),
          options: [hostile as never, Object.defineProperty<object>({ value: "z" }, "label", { get: trap }) as never, { value: "a", label: "A" }],
        },
      ],
      textFields: hostileList as never,
      hints: hostileList as never,
      discard: hostile as never,
    });
    const dialog = screen.getByRole("dialog", { name: "new task" });
    expect(within(dialog).getByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(within(dialog).getAllByRole("radiogroup")).toHaveLength(1);
    const group = within(dialog).getByRole("radiogroup", { name: "OK" });
    // The option whose label throws falls back to its value; the hostile one is dropped.
    expect(within(group).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["z", "A"]);
    fireEvent.click(within(group).getByRole("radio", { name: "z" }));
    // Not dirty (the caller did not change `value`): Cancel closes; the hostile discard copy is never read here.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("a hostile discard copy falls back to the default confirmation copy", async () => {
    const trap = () => {
      throw new Error("trap");
    };
    const hostile = new Proxy({}, { get: trap, has: trap });
    function Dirty() {
      const [value, setValue] = useState("");
      return (
        <ConfirmProvider>
          <Composer
            open
            onOpenChange={() => {}}
            prompt="new task"
            title={{ value, onChange: setValue }}
            submitLabel="Create task"
            onSubmit={() => {}}
            discard={hostile as never}
          />
        </ConfirmProvider>
      );
    }
    render(<Dirty />);
    const dialog = screen.getByRole("dialog", { name: "new task" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "x" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const ask = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    expect(within(ask).getByRole("button", { name: "Discard" })).toBeInTheDocument();
    expect(within(ask).getByRole("button", { name: "Keep editing" })).toBeInTheDocument();
  });

  it("cleans caller strings (control characters, length)", () => {
    renderOpen({ prompt: "new\u0000task", submitLabel: `${"x".repeat(400)}` });
    expect(screen.getByRole("dialog", { name: "new task" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^x+…$/ }).textContent?.length).toBeLessThanOrEqual(302);
  });

  it("a callback that throws breaks neither the render nor the event", () => {
    const onChange = vi.fn(() => {
      throw new Error("caller bug");
    });
    renderOpen({
      title: { value: "", onChange },
      fields: [{ id: "p", label: "P", value: "a", onChange, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }],
      textFields: [{ id: "d", label: "D", value: "", onChange }],
      onOpenChange: onChange,
    });
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Title" }), { target: { value: "x" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "D" }), { target: { value: "y" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "B" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("a submit that throws a UserError synchronously shows it and stays open", async () => {
    const thrown: UserError = { title: "Rejected at once", isUnexpected: false };
    const onOpenChange = vi.fn();
    renderOpen({
      onOpenChange,
      onSubmit: () => {
        throw thrown;
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Rejected at once");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("a submit that throws anything else stays open and re-enables the action", async () => {
    renderOpen({
      onSubmit: () => {
        throw new Error("boom");
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Create task" })).not.toHaveAttribute("aria-busy"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("a thenable whose `then` getter throws counts as a failed submit", async () => {
    const hostile = Object.defineProperty({}, "then", {
      get() {
        throw { title: "Hostile thenable", isUnexpected: false } satisfies UserError;
      },
    });
    const onOpenChange = vi.fn();
    renderOpen({ onOpenChange, onSubmit: () => hostile as Promise<void> });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Hostile thenable");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("ignores an error prop that is not a UserError", () => {
    renderOpen({ error: junk("boom") as unknown as UserError });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
