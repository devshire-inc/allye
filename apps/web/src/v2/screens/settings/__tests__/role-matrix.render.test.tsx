import { roleAuth, MATRIX_ROLES, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { makeAuth, makePat, mockDesktopMedia } from "./harness";

/**
 * Role matrix, render side (ALY-76.7, AC-06, BR-06): v1 gates nothing in Settings, so every role sees the same
 * tabs and actions. The scaffold in role-matrix.test.tsx pins the empty gate inventory; this one renders.
 */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  pats: { list: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/pat.service", () => ({ patService: svc.pats }));

async function controlsFor(role: MatrixRole, tab: string, ready: string): Promise<string[]> {
  auth.current = { ...roleAuth(role), ...makeAuth() };
  const view = renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [`/settings?tab=${tab}`] } },
  );
  await screen.findByText(ready);
  const names = screen
    .getAllByRole("button")
    .concat(screen.getAllByRole("tab"), screen.queryAllByRole("combobox"))
    .map((el) => `${el.getAttribute("role") ?? el.tagName.toLowerCase()}:${el.getAttribute("aria-label") ?? el.textContent}`)
    .sort();
  view.unmount();
  return names;
}

describe("Settings role matrix (render)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDesktopMedia();
    svc.pats.list.mockResolvedValue([makePat()]);
  });

  it("shows the same tabs and actions to viewer, member, projects manager and admin", async () => {
    const tabs = [
      { tab: "pat", ready: "Personal Access Tokens", expect: "button:+ create token" },
      { tab: "profile", ready: "// PERSONAL INFORMATION", expect: "button:Edit name" },
    ];
    for (const t of tabs) {
      const byRole = new Map<MatrixRole, string[]>();
      for (const role of MATRIX_ROLES) byRole.set(role, await controlsFor(role, t.tab, t.ready));
      const baseline = byRole.get("viewer")!;
      expect(baseline, t.tab).toContain(t.expect);
      for (const label of ["Tokens", "Devices", "Profile", "Appearance", "Security"]) expect(baseline).toContain(`tab:${label}`);
      for (const role of MATRIX_ROLES) expect(byRole.get(role), `${t.tab} ${role}`).toEqual(baseline);
    }
  });
});
