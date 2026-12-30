import { screen } from "@testing-library/react";
import { GATE_MATRIX, MATRIX_ROLES, caseAuth, caseSurface, runRoleMatrix, type GateMatrixCase, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import ApiCatalogScreen from "../ApiCatalogScreen";
import ApiCatalogViewScreen from "../ApiCatalogViewScreen";
import { makeApi, makeDetail, makeVersion, PETSTORE_SPEC, setViewport } from "./harness";

/**
 * Role matrix, render side (ALY-76.4, AC-11, BR-06): the list and view screens render each gate's control exactly
 * when the committed case lets the role through. The static scaffold is role-matrix.test.tsx.
 */
const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  catalog: { list: vi.fn(), getBySlug: vi.fn(), getVersions: vi.fn(), getEnvironments: vi.fn(), getOpenApiSpec: vi.fn() },
  teams: { listTeamsSummary: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("@/services/team.service", () => ({ teamService: svc.teams }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));

const SCREEN_GATES = ["api-catalog.manage", "api-catalog.import", "api-catalog.import.empty-state", "api-catalog.edit"];
const cases = GATE_MATRIX.filter((c) => SCREEN_GATES.includes(c.gate));

/** Renders the screen holding the case's control as the role and reports whether the control rendered. */
async function probe(c: GateMatrixCase, role: MatrixRole): Promise<boolean> {
  env.mobile = caseSurface(c) === "mobile";
  setViewport(!env.mobile);
  // The list filters by the current team, which makes an empty list "no results"; the empty-state gate does not read the team.
  const noTeam = c.gate === "api-catalog.import.empty-state" ? { team: null, currentTeamId: null } : {};
  auth.current = { ...caseAuth(c, role), ...noTeam, user: { id: "u1", name: "Test User" } };
  svc.catalog.list.mockResolvedValue({ specifications: c.gate === "api-catalog.import.empty-state" ? [] : [makeApi()], total: 1, filters: {} });
  const ownerTeamId = c.context?.ownerTeamId;
  svc.catalog.getBySlug.mockResolvedValue(
    makeDetail({ team_id: ownerTeamId ?? undefined, team: ownerTeamId ? { id: ownerTeamId, name: "Owner" } : undefined } as never),
  );
  const edit = c.gate === "api-catalog.edit";
  const view = renderWithProviders(
    <ConfirmProvider>
      {edit ? (
        <Routes>
          <Route path="/api-catalog/:slug" element={<ApiCatalogViewScreen />} />
        </Routes>
      ) : (
        <ApiCatalogScreen />
      )}
    </ConfirmProvider>,
    { routerProps: { initialEntries: [edit ? "/api-catalog/petstore" : "/api-catalog"] } },
  );
  await (edit ? screen.findByRole("heading", { level: 1 }) : screen.findByRole("search"));
  if (c.gate === "api-catalog.import.empty-state") await screen.findByText("No APIs yet");
  else if (!edit) await screen.findByText("Petstore");
  const name = {
    "api-catalog.manage": "Manage",
    "api-catalog.import": "Import API",
    "api-catalog.import.empty-state": "Import your first API",
    "api-catalog.edit": "Edit",
  }[c.gate]!;
  const shown = screen.queryByRole("button", { name }) !== null;
  view.unmount();
  return shown;
}

describe("API Catalog list and view role matrix (render)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    svc.teams.listTeamsSummary.mockResolvedValue([]);
    svc.catalog.getVersions.mockResolvedValue([makeVersion()]);
    svc.catalog.getEnvironments.mockResolvedValue([]);
    svc.catalog.getOpenApiSpec.mockResolvedValue(PETSTORE_SPEC);
  });

  it("renders each gated control exactly when the committed case allows the role", async () => {
    const outcomes = new Map<string, boolean>();
    for (const c of cases) for (const role of MATRIX_ROLES) outcomes.set(`${c.gate}|${c.scenario}|${role}`, await probe(c, role));
    const results = runRoleMatrix(cases, (c, role) => (outcomes.get(`${c.gate}|${c.scenario}|${role}`) ? "render" : "hidden"));
    expect(results.length).toBe(cases.length * MATRIX_ROLES.length);
    expect(results.filter((r) => r.actual !== r.expected).map((r) => `${r.gate} / ${r.scenario} / ${r.role}: ${r.actual}`)).toEqual([]);
  }, 120_000);
});
