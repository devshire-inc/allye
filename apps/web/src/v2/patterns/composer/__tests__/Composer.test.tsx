import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { cn } from "@v2/ui/cn";

import { installLayout } from "../../board/__tests__/media";
import { Harness } from "./harness";
import { makeSpies } from "./helpers";

// Composer on desktop (ALY-70.6, AC-08, BR-06, D-06): the create-flow shell is a Dialog at md and up, laid
// out as Composer.dc.html: the `> new <noun>` prompt with the block cursor, the mono title input, the
// optional description, the option pill rows (radiogroups) and the footer with hints, Cancel and the
// primary action with its ⌘↵ hint.

let restore: () => void;
beforeEach(() => {
  restore = installLayout("desktop");
});
afterEach(() => restore());

async function openComposer(props: Partial<Parameters<typeof Harness>[0]> = {}) {
  const spies = props.spies ?? makeSpies();
  const user = userEvent.setup();
  const utils = render(<Harness spies={spies} {...props} />);
  await user.click(screen.getByRole("button", { name: "Open composer" }));
  const dialog = await screen.findByRole("dialog", { name: "new spec" });
  return { ...utils, user, spies, dialog };
}

describe("Composer on desktop (md and up)", () => {
  it("AC-08: renders the prompt, the mono title input, the description and the option pills", async () => {
    const { dialog } = await openComposer();
    expect(dialog).toHaveTextContent("> new spec");
    const title = within(dialog).getByRole("textbox", { name: "Title" });
    expect(title).toHaveAttribute("placeholder", "Spec title");
    expect(title).toHaveClass("font-mono", "font-bold", "tracking-tight", "text-ay-3xl");
    const description = within(dialog).getByRole("textbox", { name: "Description" });
    expect(description.tagName).toBe("TEXTAREA");
    expect(description).toHaveClass("h-ay-composer-body");
    const type = within(dialog).getByRole("radiogroup", { name: "TYPE" });
    expect(within(type).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Functional", "Bugfix", "Technical"]);
    expect(within(type).getByRole("radio", { name: "Functional" })).toHaveAttribute("aria-checked", "true");
    expect(within(type).getByRole("radio", { name: "Bugfix" })).toHaveAttribute("aria-checked", "false");
    expect(within(dialog).getByRole("radiogroup", { name: "PRIORITY" })).toBeInTheDocument();
  });

  it("renders the footer: hints, Cancel and the primary action with its keyboard hint", async () => {
    const { dialog } = await openComposer();
    expect(dialog).toHaveTextContent("↹ next field");
    expect(dialog).toHaveTextContent("esc close");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    const submit = within(dialog).getByRole("button", { name: "Create spec" });
    expect(submit).toHaveTextContent("Create spec⌘↵");
    expect(submit).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
    expect(submit).toHaveAttribute("type", "submit");
  });

  it("the class merge drops the Dialog's max-w-md for the ay composer width", () => {
    expect(cn("max-w-md", "max-w-ay-composer")).toBe("max-w-ay-composer");
    expect(cn("relative", "fixed")).toBe("fixed");
  });

  it("height cap, class structure only (jsdom cannot lay out): a fixed box 90 from the top to 16 from the bottom, a max-h-full panel whose head and fields scroll", async () => {
    const { dialog } = await openComposer();
    // The Dialog content is the fixed box between the insets; it lets pointer events through to the scrim
    // (an outside click still dismisses), the panel takes them back.
    expect(dialog).toHaveClass("fixed", "inset-x-ay-0", "top-ay-composer-top", "bottom-ay-16", "flex", "flex-col", "!pointer-events-none");
    expect(dialog).not.toHaveClass("h-fit");
    const panel = dialog.querySelector('[data-part="composer-panel"]') as HTMLElement;
    expect(panel.parentElement).toBe(dialog);
    expect(panel).toHaveClass("pointer-events-auto", "max-h-full", "w-full", "mx-auto", "flex", "flex-col", "overflow-hidden");
    const form = panel.querySelector("form") as HTMLFormElement;
    expect(form.parentElement).toBe(panel);
    expect(form).toHaveClass("min-h-ay-0", "flex", "flex-col");
    const scroll = form.querySelector('[data-part="composer-scroll"]') as HTMLElement;
    expect(scroll.parentElement).toBe(form);
    expect(scroll).toHaveClass("min-h-ay-0", "overflow-y-auto");
    expect(scroll).toContainElement(within(dialog).getByRole("textbox", { name: "Title" }));
    expect(scroll).toContainElement(within(dialog).getByRole("radiogroup", { name: "PRIORITY" }));
    const footer = within(dialog).getByRole("button", { name: "Cancel" }).parentElement as HTMLElement;
    expect(footer.parentElement).toBe(form);
    expect(footer).toHaveClass("shrink-0");
  });

  it("puts the caller's className on the panel", () => {
    render(<Harness spies={makeSpies()} initialOpen overrides={{ className: "caller-panel" }} />);
    const dialog = screen.getByRole("dialog", { name: "new spec" });
    expect(dialog.querySelector('[data-part="composer-panel"]')).toHaveClass("caller-panel");
  });

  it("shows the accent block cursor after the prompt and draws option tones as dots", async () => {
    const { dialog } = await openComposer();
    const cursor = dialog.querySelector('[data-part="prompt-cursor"]');
    expect(cursor).toHaveClass("w-ay-8", "h-ay-14", "bg-ay-a");
    expect(cursor).toHaveAttribute("aria-hidden", "true");
    const bugfix = within(dialog).getByRole("radio", { name: "Bugfix" });
    expect(bugfix.querySelector('[data-tone="red"]')).not.toBeNull();
  });

  it("marks the selected option on (as background, a border) and the others off", async () => {
    const { dialog } = await openComposer();
    const on = within(dialog).getByRole("radio", { name: "Functional" }).firstElementChild as HTMLElement;
    const off = within(dialog).getByRole("radio", { name: "Bugfix" }).firstElementChild as HTMLElement;
    expect(on).toHaveClass("bg-ay-as", "border-ay-a", "text-ay-t");
    expect(off).not.toHaveClass("bg-ay-as", "border-ay-a");
    expect(off).toHaveClass("text-ay-t2");
  });

  it("focuses the title input when it opens", async () => {
    const { dialog } = await openComposer();
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Title" })).toHaveFocus());
  });

  it("forwards its ref to the dialog panel", () => {
    const ref = createRef<HTMLDivElement>();
    render(<Harness spies={makeSpies()} initialOpen composerRef={ref} />);
    expect(ref.current).toBe(screen.getByRole("dialog", { name: "new spec" }));
  });
});
