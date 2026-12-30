import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContextMenuAction } from "../hooks/use-context-menu-actions";

const onBack = vi.fn();
const onDark = vi.fn();
const actions: ContextMenuAction[] = [
  { id: "back", label: "Back", icon: "back", onSelect: onBack },
  { id: "dashboard", label: "Dashboard", icon: "dashboard", separatorBefore: true, onSelect: vi.fn() },
  {
    id: "theme",
    label: "Theme",
    icon: "light",
    separatorBefore: true,
    onSelect: () => {},
    children: [
      { id: "theme-light", label: "Light", icon: "light", checked: true, onSelect: vi.fn() },
      { id: "theme-dark", label: "Dark", icon: "dark", checked: false, onSelect: onDark },
    ],
  },
];
vi.mock("../hooks/use-context-menu-actions", () => ({ useContextMenuActions: () => actions }));

import { ContextMenu } from "../ContextMenu";

afterEach(() => {
  delete window.electronAPI;
  vi.clearAllMocks();
});

describe("ContextMenu", () => {
  it("opens on right-click with the items and runs an action", async () => {
    const user = userEvent.setup();
    render(
      <ContextMenu>
        <main>content</main>
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByText("content"));
    expect(await screen.findByRole("menuitem", { name: "Dashboard" })).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "Back" }));
    expect(onBack).toHaveBeenCalled();
  });

  it("shows the theme submenu with the checked state", async () => {
    const user = userEvent.setup();
    render(
      <ContextMenu>
        <main>content</main>
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByText("content"));
    await user.click(await screen.findByRole("menuitem", { name: "Theme" }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Light" })).toHaveAttribute("aria-checked", "true");
    const dark = screen.getByRole("menuitemcheckbox", { name: "Dark" });
    expect(dark).toHaveAttribute("aria-checked", "false");
    fireEvent.click(dark);
    expect(onDark).toHaveBeenCalled();
  });

  it("blocks the native context menu on Electron only", () => {
    const { unmount } = render(<ContextMenu>x</ContextMenu>);
    const web = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(web);
    expect(web.defaultPrevented).toBe(false);
    unmount();

    window.electronAPI = { platform: "linux" } as never;
    render(<ContextMenu>x</ContextMenu>);
    const desktop = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(desktop);
    expect(desktop.defaultPrevented).toBe(true);
  });
});
