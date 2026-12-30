import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState } from "react";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import type { UserError } from "@v2/ui";

import { PropertyPanel, type PropertyEditorProps, type PropertyItem, type PropertyPanelProps } from "..";

// PropertyPanel (ALY-70.7, AC-10, AC-13, BR-07, BR-08, contract C4): label/value rows; editable values edit
// in popovers, read-only ones render as plain text; a side panel at md and up, a Sheet below md.

const original = window.matchMedia;
const listeners = new Set<(event: { matches: boolean }) => void>();
let desktopNow = true;
/** jsdom has no layout: answer the md breakpoint query explicitly (desktop = md and up). */
function setViewport(desktop: boolean) {
  desktopNow = desktop;
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktopNow : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: (_: string, handler: (event: { matches: boolean }) => void) => listeners.add(handler),
    removeEventListener: (_: string, handler: (event: { matches: boolean }) => void) => listeners.delete(handler),
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
/** Crosses md after mount and notifies the useMediaQuery subscribers. */
function flipViewport(desktop: boolean) {
  desktopNow = desktop;
  act(() => listeners.forEach((listener) => listener({ matches: desktop })));
}
afterEach(() => {
  window.matchMedia = original;
  listeners.clear();
});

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

function picker({ draft, save, saving }: PropertyEditorProps) {
  return (
    <div role="listbox" aria-label="Priorities" aria-busy={saving}>
      {["high", "low"].map((value) => (
        <button key={value} type="button" role="option" aria-selected={draft === value} onClick={() => save(value)}>
          {value}
        </button>
      ))}
    </div>
  );
}

function properties(onSave: (draft: string) => void | Promise<unknown>): PropertyItem[] {
  return [
    { id: "status", label: "Status", value: "In review", editable: false, tone: "blue" },
    { id: "priority", label: "Priority", value: "High", editable: true, editValue: "high", renderEditor: picker, onSave },
    { id: "owner", label: "Owner", value: "Bento", editable: false },
  ];
}

describe("PropertyPanel on desktop (md and up)", () => {
  it("is a side panel of label/value rows: editable values are pill triggers, read-only ones plain text", () => {
    setViewport(true);
    const ref = createRef<HTMLElement>();
    render(<PropertyPanel ref={ref} title="Properties" properties={properties(vi.fn())} />);
    const panel = screen.getByRole("complementary", { name: "Properties" });
    expect(panel).toBe(ref.current);
    expect(within(panel).getAllByRole("term").map((term) => term.textContent)).toEqual(["Status", "Priority", "Owner"]);
    const values = within(panel).getAllByRole("definition");
    expect(values.map((value) => value.textContent)).toEqual(["In review", "High", "Bento"]);
    expect(within(values[0]).queryByRole("button")).not.toBeInTheDocument();
    expect(within(values[2]).queryByRole("button")).not.toBeInTheDocument();
    expect(within(values[1]).getByRole("button", { name: "Priority: High" })).toHaveAttribute("aria-expanded", "false");
  });

  it("edits a value in a popover and reports the save", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<PropertyPanel title="Properties" properties={properties(onSave)} />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    await user.click(within(popover).getByRole("option", { name: "low" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("low");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

const FAILURE: UserError = {
  title: "Could not update the task",
  fields: { priority: "Priority is locked.", owner: "Owner is archived.", reviewer: "Reviewer left the team." },
  isUnexpected: false,
};

/** The caller; `mode` turns the priority property read-only or removes it after the failure. */
function Caller({
  mode = "editable",
  fail = () => Promise.reject(new Error("409")),
}: {
  mode?: "editable" | "read-only" | "removed";
  fail?: () => Promise<unknown>;
}) {
  const [error, setError] = useState<UserError | undefined>();
  const all = properties(() => {
    setError(FAILURE);
    return fail();
  });
  const shown =
    mode === "editable"
      ? all
      : mode === "read-only"
        ? all.map((item): PropertyItem => (item.id === "priority" ? { id: "priority", label: "Priority", value: "High", editable: false } : item))
        : all.filter((item) => item.id !== "priority");
  return <PropertyPanel title="Properties" error={error} properties={shown} />;
}

/** The ErrorState (the one alert) of a container. */
function errorStateIn(container: HTMLElement) {
  return within(container)
    .getAllByRole("alert")
    .find((alert) => alert.getAttribute("data-variant") === "inline");
}

describe("PropertyPanel rejected save (AC-13, BR-08)", () => {
  it("keeps the popover open and shows each matched field under its row, the rest in ErrorState, once", async () => {
    setViewport(true);
    const user = userEvent.setup();
    render(<Caller />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    await user.click(within(popover).getByRole("option", { name: "low" }));
    await waitFor(() => expect(errorStateIn(popover)).toBeDefined());
    const alert = errorStateIn(popover) as HTMLElement;
    expect(alert).toHaveTextContent("Could not update the task");
    expect(alert).toHaveTextContent("reviewer: Reviewer left the team.");
    expect(alert).not.toHaveTextContent("Priority is locked.");
    expect(alert).not.toHaveTextContent("Owner is archived.");
    expect(within(popover).getByText("Priority is locked.")).toBeInTheDocument();
    expect(screen.getAllByText("Priority is locked.")).toHaveLength(1);
    expect(within(popover).getByRole("option", { name: "low" })).toHaveAttribute("aria-selected", "true");
    const panel = screen.getByRole("complementary", { name: "Properties" });
    const ownerValue = within(panel).getAllByRole("definition")[2];
    expect(ownerValue).toHaveTextContent("Owner is archived.");
    expect(screen.getAllByText("Owner is archived.")).toHaveLength(1);
    await user.keyboard("{Escape}");
    expect(screen.queryByText("Owner is archived.")).not.toBeInTheDocument();
  });

  it("announces once: ErrorState is the only alert; row messages are status, the editor message plain text", async () => {
    setViewport(true);
    const user = userEvent.setup();
    render(<Caller />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    await user.click(within(popover).getByRole("option", { name: "low" }));
    await waitFor(() => expect(errorStateIn(popover)).toBeDefined());
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    const ownerValue = within(screen.getByRole("complementary", { name: "Properties" })).getAllByRole("definition")[2];
    expect(within(ownerValue).getByRole("status")).toHaveTextContent("Owner is archived.");
    expect(screen.getAllByRole("status").filter((status) => status.textContent !== "")).toHaveLength(1);
    expect(within(popover).getByText("Priority is locked.")).not.toHaveAttribute("role");
  });

  it("keeps one status region per row mounted before, during and after a failure: only its text changes", async () => {
    setViewport(true);
    const user = userEvent.setup();
    render(<Caller />);
    const ownerValue = () => within(screen.getByRole("complementary", { name: "Properties" })).getAllByRole("definition")[2];
    const region = within(ownerValue()).getByRole("status");
    expect(region).toBeEmptyDOMElement();
    expect(screen.getAllByRole("status")).toHaveLength(3);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Priority" })).getByRole("option", { name: "low" }));
    await waitFor(() => expect(region).toHaveTextContent("Owner is archived."));
    expect(within(ownerValue()).getByRole("status")).toBe(region);
    expect(region.isConnected).toBe(true);
    await user.keyboard("{Escape}");
    expect(region.isConnected).toBe(true);
    expect(region).toBeEmptyDOMElement();
    expect(within(ownerValue()).getByRole("status")).toBe(region);
  });

  it.each(["read-only", "removed"] as const)("clears the row messages when the failed property becomes %s", async (mode) => {
    setViewport(true);
    const user = userEvent.setup();
    const { rerender } = render(<Caller />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Priority" })).getByRole("option", { name: "low" }));
    expect(await screen.findByText("Owner is archived.")).toBeInTheDocument();
    rerender(<Caller mode={mode} />);
    expect(screen.queryByText("Owner is archived.")).not.toBeInTheDocument();
    rerender(<Caller />);
    expect(screen.queryByText("Owner is archived.")).not.toBeInTheDocument();
  });

  it("drops the rejection of a save closed while pending: the reopened popover shows no error, no row message", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const save = deferred();
    render(<Caller fail={() => save.promise} />);
    const trigger = screen.getByRole("button", { name: "Priority: High" });
    await user.click(trigger);
    await user.click(within(await screen.findByRole("dialog", { name: "Priority" })).getByRole("option", { name: "low" }));
    await user.keyboard("{Escape}");
    await user.click(trigger);
    const reopened = await screen.findByRole("dialog", { name: "Priority" });
    await act(async () => {
      save.reject(new Error("409"));
      await save.promise.catch(() => undefined);
    });
    expect(within(reopened).getByRole("listbox")).toHaveAttribute("aria-busy", "false");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Owner is archived.")).toBeNull();
  });

  it("never reads inherited fields: rows with ids like constructor or __proto__ show no message", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const failure: UserError = { title: "Rejected", fields: { reviewer: "Reviewer left the team." }, isUnexpected: false };
    function Inherited() {
      const [error, setError] = useState<UserError | undefined>();
      return (
        <PropertyPanel
          title="Properties"
          error={error}
          properties={[
            { id: "constructor", label: "Ctor", value: "c", editable: false },
            { id: "__proto__", label: "Proto", value: "p", editable: false },
            ...properties(() => {
              setError(failure);
              return Promise.reject(new Error("409"));
            }).slice(1, 2),
          ]}
        />
      );
    }
    render(<Inherited />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    await user.click(within(popover).getByRole("option", { name: "low" }));
    await waitFor(() => expect(errorStateIn(popover)).toBeDefined());
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByRole("status").map((status) => status.textContent)).toEqual(["", "", ""]);
    const values = within(screen.getByRole("complementary", { name: "Properties" })).getAllByRole("definition");
    expect(values.map((value) => value.textContent)).toEqual(["c", "p", "High"]);
  });
});

describe("PropertyPanel props", () => {
  it("types the mobile open state as a pair: open and onOpenChange together or neither", () => {
    expectTypeOf<{ title: string; properties: PropertyItem[] }>().toExtend<PropertyPanelProps>();
    expectTypeOf<{ title: string; properties: PropertyItem[]; open: boolean; onOpenChange: (open: boolean) => void }>().toExtend<PropertyPanelProps>();
    expectTypeOf<{ title: string; properties: PropertyItem[]; open: boolean }>().not.toExtend<PropertyPanelProps>();
    expectTypeOf<{ title: string; properties: PropertyItem[]; onOpenChange: (open: boolean) => void }>().not.toExtend<PropertyPanelProps>();
  });
});

/** vaul waits for its CSS exit animation, which jsdom never ends: end it (as the ui Sheet test does). */
async function expectSheetClosed() {
  await waitFor(() => {
    const dialog = screen.queryByRole("dialog");
    if (dialog && dialog.getAttribute("data-state") === "closed") {
      const end = new Event("animationend", { bubbles: true });
      Object.defineProperty(end, "animationName", { value: getComputedStyle(dialog).animationName });
      act(() => {
        dialog.dispatchEvent(end);
      });
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
}

describe("PropertyPanel on mobile (below md)", () => {
  it("is a Sheet the caller opens, with the same rows", async () => {
    setViewport(false);
    const ref = createRef<HTMLElement>();
    const onOpenChange = vi.fn();
    const { rerender } = render(<PropertyPanel ref={ref} title="Properties" properties={properties(vi.fn())} open={false} onOpenChange={onOpenChange} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    rerender(<PropertyPanel ref={ref} title="Properties" properties={properties(vi.fn())} open onOpenChange={onOpenChange} />);
    const sheet = await screen.findByRole("dialog", { name: "Properties" });
    expect(within(sheet).getAllByRole("term").map((term) => term.textContent)).toEqual(["Status", "Priority", "Owner"]);
    expect(within(sheet).getByRole("button", { name: "Priority: High" })).toBeInTheDocument();
    expect(sheet.contains(ref.current)).toBe(true);
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    rerender(<PropertyPanel ref={ref} title="Properties" properties={properties(vi.fn())} open={false} onOpenChange={onOpenChange} />);
    await expectSheetClosed();
  });

  it("keeps a pending save in flight while the Sheet closes and reopens: the editor is busy, save ignored", async () => {
    setViewport(false);
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    const panel = (open: boolean) => (
      <PropertyPanel title="Properties" properties={properties(onSave)} open={open} onOpenChange={() => {}} />
    );
    const { rerender } = render(panel(true));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Properties" })).getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    fireEvent.click(within(popover).getByRole("option", { name: "low" }));
    fireEvent.keyDown(popover, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Priority" })).not.toBeInTheDocument());
    rerender(panel(false));
    await expectSheetClosed();
    rerender(panel(true));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Properties" })).getByRole("button", { name: "Priority: High" }));
    const reopened = await screen.findByRole("dialog", { name: "Priority" });
    expect(within(reopened).getByRole("listbox")).toHaveAttribute("aria-busy", "true");
    fireEvent.click(within(reopened).getByRole("option", { name: "high" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("low");
    await act(async () => {
      save.resolve();
      await save.promise;
    });
    expect(within(reopened).getByRole("listbox")).toHaveAttribute("aria-busy", "false");
  });

  it("keeps a pending save in flight across an md crossing (the rows remount)", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const save = deferred();
    const onSave = vi.fn(() => save.promise);
    render(<PropertyPanel title="Properties" properties={properties(onSave)} />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Priority" })).getByRole("option", { name: "low" }));
    flipViewport(false);
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    flipViewport(true);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const reopened = await screen.findByRole("dialog", { name: "Priority" });
    expect(within(reopened).getByRole("listbox")).toHaveAttribute("aria-busy", "true");
    expect(within(reopened).getByRole("option", { name: "low" })).toHaveAttribute("aria-selected", "true");
    await user.click(within(reopened).getByRole("option", { name: "high" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("low");
  });

  it("falls back to its own open state when open comes without onOpenChange: Esc and the scrim still close", async () => {
    setViewport(false);
    const user = userEvent.setup();
    // Non-strict TypeScript lets a lone `open` through the union; the runtime must still behave.
    const loose = { title: "Properties", properties: properties(vi.fn()), open: true } as unknown as PropertyPanelProps;
    const first = render(<PropertyPanel {...loose} />);
    fireEvent.keyDown(await screen.findByRole("dialog", { name: "Properties" }), { key: "Escape" });
    await expectSheetClosed();
    first.unmount();
    const { baseElement } = render(<PropertyPanel {...loose} />);
    await screen.findByRole("dialog", { name: "Properties" });
    await user.click(baseElement.querySelector(".bg-ay-scrim") as Element);
    await expectSheetClosed();
  });

  // Inside the vaul sheet, clicks use fireEvent: vaul's pointer-up handler reads a computed transform jsdom
  // does not have (the ui Sheet test does the same).
  it("edits a value in a popover on top of the Sheet", async () => {
    setViewport(false);
    const onSave = vi.fn();
    render(<PropertyPanel title="Properties" properties={properties(onSave)} open onOpenChange={() => {}} />);
    const sheet = await screen.findByRole("dialog", { name: "Properties" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    fireEvent.click(within(popover).getByRole("option", { name: "low" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("low");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Priority" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Properties" })).toBeInTheDocument();
  });
});
