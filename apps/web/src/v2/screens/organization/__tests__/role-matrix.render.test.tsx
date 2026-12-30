import { MATRIX_ROLES, caseAuth, runRoleMatrix, GATE_MATRIX } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import OrganizationScreen from "../OrganizationScreen";
import { makeTenant } from "./harness";

/** Role matrix, render side (ALY-76.3, AC-02, BR-06): route.organization lets admin through, denies the rest. */
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({ getTenant: vi.fn(), updateTenant: vi.fn(), updateMfa: vi.fn() }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/organization.service", () => ({ organizationService: svc }));

describe("Organization role matrix (render)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.getTenant.mockResolvedValue(makeTenant());
  });

  it("renders for allowed roles and shows the v1 Access Denied outcome for the rest, with no tenant request", async () => {
    const cases = GATE_MATRIX.filter((c) => c.gate === "route.organization");
    expect(cases.length).toBeGreaterThan(0);
    const results = [];
    for (const matrixCase of cases) {
      const outcomes = new Map<string, string>();
      for (const role of MATRIX_ROLES) {
        auth.current = caseAuth(matrixCase, role);
        svc.getTenant.mockClear();
        const view = renderWithProviders(
          <ConfirmProvider>
            <OrganizationScreen />
          </ConfirmProvider>,
        );
        const denied = screen.queryByRole("status")?.getAttribute("data-access-outcome");
        if (denied) {
          expect(svc.getTenant, `${matrixCase.scenario} / ${role}`).not.toHaveBeenCalled();
          outcomes.set(role, denied);
        } else {
          await waitFor(() => expect(screen.getByRole("button", { name: "Edit name" })).toBeInTheDocument());
          outcomes.set(role, "render");
        }
        view.unmount();
      }
      results.push(...runRoleMatrix([matrixCase], (_c, role) => outcomes.get(role) ?? "hidden"));
    }
    expect(results.filter((r) => r.actual !== r.expected).map((r) => `${r.scenario} / ${r.role}`)).toEqual([]);
  });
});
