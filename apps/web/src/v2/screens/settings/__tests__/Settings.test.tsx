import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { LocationProbe } from "./LocationProbe";
import { makeAuth, makePat } from "./harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  pats: { list: vi.fn(), create: vi.fn(), revoke: vi.fn() },
  organization: { getUsage: vi.fn() },
  oauth: { listGrants: vi.fn().mockResolvedValue({ items: [], nextCursor: null }), revokeGrant: vi.fn() },
}));

const env = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn().mockResolvedValue(true) }) }));
vi.mock("@/services/oauth.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/oauth.service")>()),
  oauthService: svc.oauth,
}));
vi.mock("@/services/pat.service", () => ({ patService: svc.pats }));
vi.mock("@/services/organization.service", () => ({ organizationService: svc.organization }));

const PAGE_GRID = 'div.pointer-events-none[data-tone="b"]';
const pageGrid = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(PAGE_GRID)).filter((el) => el.style.backgroundSize === "22px 22px");

function renderSettings(entry = "/settings") {
  return renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
      <LocationProbe />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [entry] } },
  );
}

describe("Settings shell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.mobile = false;
    auth.current = makeAuth();
    svc.pats.list.mockResolvedValue([makePat()]);
  });

  it("draws the page grid on desktop, loading and loaded, and none on phones (ALY-130 AC-09)", async () => {
    const view = renderSettings();
    expect(pageGrid(view.container)).toHaveLength(1);
    expect(await screen.findByText("Personal Access Tokens")).toBeInTheDocument();
    await waitFor(() => expect(pageGrid(view.container)).toHaveLength(1));
    expect(pageGrid(view.container)[0]).toHaveClass("-z-10");
    view.unmount();

    env.mobile = true;
    const phone = renderSettings();
    expect(await screen.findByText("Personal Access Tokens")).toBeInTheDocument();
    expect(pageGrid(phone.container)).toHaveLength(0);
  });

  it("shows the tabs and mirrors the tab in the URL", async () => {
    renderSettings();
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Tokens", "Devices", "Profile", "Appearance", "Security", "Plan and usage"]);
    // default tab is Tokens; an unknown value is ignored
    expect(screen.getByRole("tab", { name: "Tokens" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("Personal Access Tokens")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Profile" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/settings?tab=profile");
    expect(await screen.findByText("// PERSONAL INFORMATION")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "Security" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/settings?tab=security");
  });

  it("Plan and usage is in the URL and reads the usage once, only when opened (AC-01, NFR-01)", async () => {
    svc.organization.getUsage.mockResolvedValue({
      plan: { name: "Free", type: "free" },
      limits: [{ feature: "max_skills", scope: "organization", unit: "count", used: 1, limit: 10 }],
    });
    renderSettings();
    const tab = await screen.findByRole("tab", { name: "Plan and usage" });
    expect(svc.organization.getUsage).not.toHaveBeenCalled();
    await userEvent.click(tab);
    expect(screen.getByTestId("location")).toHaveTextContent("/settings?tab=plan");
    expect(await screen.findByRole("heading", { name: "Free" })).toBeInTheDocument();
    expect(svc.organization.getUsage).toHaveBeenCalledTimes(1);
  });

  it("renders no main landmark of its own, in the loading and loaded states (BR-01)", async () => {
    let release: (value: unknown) => void = () => {};
    svc.pats.list.mockReturnValue(new Promise((resolve) => (release = resolve)));
    renderSettings();
    expect(screen.queryAllByRole("main")).toHaveLength(0);
    release([makePat()]);
    await screen.findAllByRole("tab");
    expect(screen.queryAllByRole("main")).toHaveLength(0);
  });

  it("opens the tab named in the URL and ignores an unknown one", async () => {
    const dev = renderSettings("/settings?tab=devices");
    expect(await screen.findByRole("tab", { name: "Devices" })).toHaveAttribute("aria-selected", "true");
    dev.unmount();
    const first = renderSettings("/settings?tab=appearance");
    expect(await screen.findByRole("tab", { name: "Appearance" })).toHaveAttribute("aria-selected", "true");
    first.unmount();
    renderSettings("/settings?tab=bogus");
    expect(await screen.findByText("Personal Access Tokens")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Tokens" })).toHaveAttribute("aria-selected", "true");
  });

  it("shows a loading state until tokens and profile are loaded", async () => {
    let release: (value: unknown) => void = () => {};
    svc.pats.list.mockReturnValue(new Promise((resolve) => (release = resolve)));
    renderSettings();
    expect(screen.getByRole("heading", { name: /settings/ })).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Loading..." })).toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    release([makePat()]);
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(6));
    expect(screen.queryByRole("status", { name: "Loading..." })).not.toBeInTheDocument();
  });
});
