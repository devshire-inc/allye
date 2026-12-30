import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectSummary } from "@/types/projects.types";
import { MATRIX_ROLES, MATRIX_TEAMS, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";

import { ProjectsList } from "../ProjectsList";

// Role matrix of the projects list (ALY-72.2: BR-02, AC-13). Expected results are hand-derived from v1
// (pages/Projects.tsx canCreate, ProjectCard canUpdate): create = projects:insert + a team; card menu =
// projects:update and own team, or projects:manage for another team.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockList = vi.fn();
vi.mock("@/services/project.service", () => ({ projectService: { list: (...a: unknown[]) => mockList(...a) } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));

function card(key: string, teamId: string): ProjectSummary {
  return {
    id: key, key, name: `Project ${key}`, description: null, status: "active",
    team: { id: teamId, name: teamId }, specs_count: 0, specs_total: 0, specs_done: 0, specs_done_percent: 0,
    tasks_total: 0, tasks_done: 0, created_at: "", updated_at: "",
  };
}

const EXPECTED: Record<MatrixRole, { create: boolean; own: boolean; other: boolean }> = {
  viewer: { create: false, own: false, other: false },
  member: { create: true, own: true, other: false },
  "projects:manage": { create: true, own: true, other: true },
  admin: { create: true, own: true, other: true },
};

beforeEach(() => {
  mockList.mockResolvedValue([card("OWN", MATRIX_TEAMS.own), card("OTH", MATRIX_TEAMS.other)]);
});
afterEach(() => cleanup());

describe("projects list role matrix", () => {
  it.each(MATRIX_ROLES)("%s sees the actions the gate inventory allows", async (role) => {
    mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u" } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ConfirmProvider>
            <ProjectsList />
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const own = await screen.findByTestId("project-card-OWN");
    const other = screen.getByTestId("project-card-OTH");
    const expected = EXPECTED[role];
    expect(screen.queryAllByRole("button", { name: "New project" }).length > 0).toBe(expected.create);
    expect(within(own).queryByRole("button", { name: /^Actions for/ }) !== null).toBe(expected.own);
    expect(within(other).queryByRole("button", { name: /^Actions for/ }) !== null).toBe(expected.other);
  });
});
