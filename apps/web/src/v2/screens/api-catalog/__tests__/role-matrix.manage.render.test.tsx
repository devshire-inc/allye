import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GATE_MATRIX, MATRIX_ROLES, caseAuth, caseSurface, runRoleMatrix, type GateMatrixCase, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import ApiCatalogManageScreen from "../ApiCatalogManageScreen";
import { makeApi, setViewport } from "./harness";

/**
 * Role matrix, render side, manage page (ALY-76.5, AC-11, BR-06): the manage screen renders each gate's control exactly
 * when the committed case lets the role through. `api-catalog.manage` (the entry button) and `api-catalog.import` live on
 * the catalog list and are probed by role-matrix.render.test.tsx.
 */
const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({ catalog: { list: vi.fn() }, teams: { listTeamsSummary: vi.fn() } }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("@/services/team.service", () => ({ teamService: svc.teams }));
vi.mock("../ImportWizard", () => ({ ImportWizard: () => null }));

const SCREEN_GATES = ["api-catalog.bulk-status", "api-catalog.bulk-delete", "api-catalog.edit", "api-catalog.delete"];
const cases = GATE_MATRIX.filter((c) => SCREEN_GATES.includes(c.gate));

/** Renders the manage page as the role and reports whether the case's control rendered. */
async function probe(c: GateMatrixCase, role: MatrixRole): Promise<boolean> {
  env.mobile = caseSurface(c) === "mobile";
  setViewport(!env.mobile);
  auth.current = { ...caseAuth(c, role), user: { id: "u1", name: "Test User" } };
  const owner = c.context?.ownerTeamId;
  svc.catalog.list.mockResolvedValue({
    specifications: [makeApi({ team: owner ? { id: owner, name: "Owner" } : undefined, ...(owner ? { team_id: owner } : {}) } as never)],
    total: 1,
    filters: {},
  });
  const view = renderWithProviders(
    <ConfirmProvider>
      <ApiCatalogManageScreen />
    </ConfirmProvider>,
  );
  await screen.findByText("Petstore");
  let shown: boolean;
  if (c.gate === "api-catalog.bulk-status" || c.gate === "api-catalog.bulk-delete") {
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Petstore" }));
    shown =
      c.gate === "api-catalog.bulk-status"
        ? screen.queryByRole("combobox", { name: "Change status" }) !== null
        : screen.queryByRole("button", { name: "Delete" }) !== null;
  } else {
    await userEvent.click(screen.getByRole("button", { name: "Actions for Petstore" }));
    await screen.findByRole("menuitem", { name: "View Docs" });
    shown = screen.queryByRole("menuitem", { name: c.gate === "api-catalog.edit" ? "Edit" : "Delete" }) !== null;
  }
  view.unmount();
  return shown;
}

describe("API Catalog manage role matrix (render)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.teams.listTeamsSummary.mockResolvedValue([]);
  });

  it("renders each gated control exactly when the committed case allows the role", async () => {
    const outcomes = new Map<string, boolean>();
    for (const c of cases) for (const role of MATRIX_ROLES) outcomes.set(`${c.gate}|${c.scenario}|${role}`, await probe(c, role));
    const results = runRoleMatrix(cases, (c, role) => (outcomes.get(`${c.gate}|${c.scenario}|${role}`) ? "render" : "hidden"));
    expect(results.length).toBe(cases.length * MATRIX_ROLES.length);
    expect(results.filter((r) => r.actual !== r.expected).map((r) => `${r.gate} / ${r.scenario} / ${r.role}: ${r.actual}`)).toEqual([]);
  }, 180_000);
});
