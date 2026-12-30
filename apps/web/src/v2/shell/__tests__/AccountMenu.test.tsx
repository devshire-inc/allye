import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runRoleMatrix, caseAuth, caseSurface, GATE_MATRIX } from "@v2/access/testing";
import { useLeaveGuard } from "@v2/patterns/document/use-leave-guard";
import { ConfirmProvider } from "@v2/ui";
import { AccountMenu } from "../AccountMenu";

const mockLogout = vi.fn();
const mockUseAuth = vi.fn();
const mockIsMobile = vi.fn(() => false);
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile() }));

const base = {
  user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
  tenant: { id: "tn", name: "Acme Dev", type: "org" },
  teams: [{ id: "t1", name: "Alpha", role: "admin" }],
  currentTeamId: "t1",
  team: { id: "t1", name: "Alpha" },
  permissions: ["organization:manage"],
  logout: mockLogout,
};

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function mount(collapsed = false) {
  return render(
    <MemoryRouter initialEntries={["/projects"]}>
      <ConfirmProvider>
        <AccountMenu collapsed={collapsed} />
        <Where />
      </ConfirmProvider>
    </MemoryRouter>,
  );
}

function DirtyDocument({ confirm, onDiscard }: { confirm: () => Promise<boolean>; onDiscard?: () => void }) {
  useLeaveGuard(true, { confirm, onDiscard });
  return null;
}

function mountDirty(confirm: () => Promise<boolean>, onDiscard?: () => void) {
  return render(
    <MemoryRouter initialEntries={["/projects"]}>
      <ConfirmProvider>
        <AccountMenu />
        <DirtyDocument confirm={confirm} onDiscard={onDiscard} />
        <Where />
      </ConfirmProvider>
    </MemoryRouter>,
  );
}

const open = () => userEvent.click(screen.getByRole("button", { name: "Account menu" }));

const setOnLine = (value: boolean) =>
  Object.defineProperty(window.navigator, "onLine", { value, configurable: true });
const goOffline = () =>
  act(() => {
    setOnLine(false);
    window.dispatchEvent(new Event("offline"));
  });

describe("AccountMenu", () => {
  afterEach(() => {
    setOnLine(true);
    localStorage.clear();
  });

  beforeEach(() => {
    mockLogout.mockClear();
    mockIsMobile.mockReturnValue(false);
    mockUseAuth.mockReturnValue(base);
  });

  it("shows the user and tenant info", async () => {
    mount();
    await open();
    expect(screen.getByText("Acme Dev · admin")).toBeInTheDocument();
  });

  it("lists the organizations of a person with two, the current one marked (ALY-331 AC-08)", async () => {
    const switchOrganization = vi.fn().mockResolvedValue(undefined);
    mockUseAuth.mockReturnValue({ ...base, organizations: [{ id: "tn", name: "Acme Dev" }, { id: "t2", name: "Bravo" }], switchOrganization });
    mount();
    await open();
    expect(screen.getByRole("menuitemradio", { name: "Acme Dev" })).toBeChecked();
    expect(screen.getByRole("menuitemradio", { name: "Bravo" })).not.toBeChecked();
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Bravo" }));
    expect(switchOrganization).toHaveBeenCalledWith("t2");
  });

  it("navigates to settings and organization", async () => {
    mount();
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/settings");
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Organization" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/organization");
  });

  it("Settings and Organization ask over a dirty Document and stay on cancel (ALY-292.1)", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const onDiscard = vi.fn();
    mountDirty(confirm, onDiscard);
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("where")).toHaveTextContent("/projects");
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Organization" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("where")).toHaveTextContent("/projects");
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it("Settings discards and navigates after a confirmed prompt (ALY-292.1)", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const onDiscard = vi.fn();
    mountDirty(confirm, onDiscard);
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/settings"));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it("signs out only after the confirmation", async () => {
    mount();
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    expect(mockLogout).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(mockLogout).not.toHaveBeenCalled();
    await open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(mockLogout).toHaveBeenCalledTimes(1);
  });

  it("Organization item follows the user-menu.organization gate for every role", async () => {
    const cases = GATE_MATRIX.filter((c) => c.gate === "user-menu.organization");
    const results: ReturnType<typeof runRoleMatrix> = [];
    for (const c of cases) {
      for (const r of runRoleMatrix([c], () => "pending")) {
        mockUseAuth.mockReturnValue({ ...base, ...caseAuth(c, r.role) });
        mockIsMobile.mockReturnValue(caseSurface(c) === "mobile");
        const view = mount();
        await open();
        const shown = screen.queryByRole("menuitem", { name: "Organization" }) !== null;
        view.unmount();
        results.push({ ...r, actual: shown ? "render" : "hidden" });
      }
    }
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((r) => r.actual !== r.expected)).toEqual([]);
  });

  it("has no classic view item, nor any New UI or override control (retired by ALY-78)", async () => {
    mount();
    await open();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /classic view/i })).toBeNull();
    expect(screen.queryByText(/classic view/i)).toBeNull();
    expect(screen.queryByText(/New UI \(beta\)/)).toBeNull();
    expect(screen.queryByText(/Reset per-screen overrides/)).toBeNull();
  });

  it("shows online presence in the trigger instead of the email", () => {
    mount();
    const trigger = screen.getByRole("button", { name: "Account menu" });
    expect(trigger).toHaveTextContent("online");
    expect(trigger).not.toHaveTextContent("ada@example.com");
    expect(trigger).toHaveAccessibleDescription("online");
    const dot = trigger.querySelector('[data-presence="online"]');
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute("aria-hidden", "true");
  });

  it("flips to offline with a muted dot and announces it through a sibling status", async () => {
    mount();
    const trigger = screen.getByRole("button", { name: "Account menu" });
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(trigger).not.toContainElement(screen.getByRole("status"));
    goOffline();
    await waitFor(() => expect(trigger).toHaveAccessibleDescription("offline"));
    expect(trigger).toHaveTextContent("offline");
    expect(trigger.querySelector('[data-presence="offline"]')).not.toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("offline");
    expect(trigger).not.toContainElement(screen.getByRole("status"));
  });

  it("collapsed rail shows only the avatar and the dot, still described", () => {
    mount(true);
    const trigger = screen.getByRole("button", { name: "Account menu" });
    expect(trigger).toHaveAccessibleName("Account menu");
    expect(trigger).toHaveAccessibleDescription("online");
    expect(trigger.querySelector('[data-presence="online"]')).not.toBeNull();
    expect(screen.queryByText("Ada Lovelace")).not.toBeInTheDocument();
  });

  it("puts the email in the menu header", async () => {
    mount();
    expect(screen.queryByText("ada@example.com")).not.toBeInTheDocument();
    await open();
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
  });
});
