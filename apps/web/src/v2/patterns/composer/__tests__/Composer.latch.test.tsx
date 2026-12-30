import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { forwardRef, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installSwitchableLayout } from "../../board/__tests__/media";
import { Harness } from "./harness";
import { expectSheetClosed, makeSpies } from "./helpers";

// Composer surface latch (ALY-70.6, BR-07): the surface picked when a session opens (Dialog at md and up,
// Sheet below) stays until the next open, through the closing render: crossing md mid-session never renders
// the other surface. The DOM cannot show it (the ui Sheet re-reads md itself once closed), so the desktop
// surface module records the `open` it renders with.

const desktopRenders = vi.hoisted(() => ({ open: [] as boolean[] }));
vi.mock("../DesktopComposer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../DesktopComposer")>();
  const Recorded = forwardRef<HTMLDivElement, ComponentProps<typeof actual.DesktopComposer>>(function Recorded(props, ref) {
    desktopRenders.open.push(props.open);
    return <actual.DesktopComposer ref={ref} {...props} />;
  });
  return { DesktopComposer: Recorded };
});

let layout: ReturnType<typeof installSwitchableLayout>;
beforeEach(() => {
  desktopRenders.open.length = 0;
  layout = installSwitchableLayout("mobile");
});
afterEach(() => layout.restore());

describe("Composer surface latch", () => {
  it("keeps the Sheet through the close when md is crossed mid-session; the next open reads md again", async () => {
    const user = userEvent.setup();
    const spies = makeSpies();
    render(<Harness spies={spies} />);
    await user.click(screen.getByRole("button", { name: "Open composer" }));
    const sheet = await screen.findByRole("dialog", { name: "new spec" });
    act(() => layout.set("desktop"));
    expect(within(sheet).getByRole("textbox", { name: "Title" })).toBeInTheDocument();
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(spies.onOpenChange).toHaveBeenCalledWith(false);
    await expectSheetClosed();
    // No desktop render at all in the mobile session, the closing render included.
    expect(desktopRenders.open).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Open composer" }));
    expect(await screen.findByRole("dialog", { name: "new spec" })).toHaveClass("top-ay-composer-top");
    expect(desktopRenders.open[0]).toBe(true);
  });
});
