import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { queryKeys } from "@/lib/query-keys";
import { teamScopeStore } from "@/lib/team-scope-store";
import { renderWithProviders } from "@/test/render";
import type { InternalSkillFilters, SkillPage, TSkill } from "@/types/skills.types";

vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));

// Skills rows that need their own scenario (ALY-75.10): real hooks over a mocked service.
const mobile = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true, useIsMobileBreakpoint: () => false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobile.value }));
vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ permissions: ["skills:select"], teams: [], currentTeamId: null, team: null, user: { id: "u1", name: "Test" } }),
}));

const svc = vi.hoisted(() => ({
  listAuthorized: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  restoreRevision: vi.fn(),
  listRevisions: vi.fn(),
  trash: vi.fn(),
}));
vi.mock("@/services/skills.service", () => ({ skillsService: svc }));

import SkillsWorkspace from "../SkillsWorkspace";

const skill = (over: Partial<TSkill> & { id: string; name: string }): TSkill => ({
  slug: over.id,
  description: `${over.name} description`,
  content: "# body",
  scope: "personal",
  category: "testing",
  version: "1.0.0",
  authorId: "u1",
  owner: { id: "u1", name: "Bento" } as TSkill["owner"],
  isActive: true,
  sourceType: "custom",
  sourceRepo: null,
  sourcePath: null,
  sourceCommit: null,
  sourceUrl: null,
  importedAt: null,
  supportedAgents: [],
  createdAt: "2026-01-02T00:00:00Z",
  updatedAt: "2026-01-03T00:00:00Z",
  capabilities: { view: true, edit: true },
  ...over,
}) as TSkill;

const alpha = skill({ id: "s1", name: "Alpha skill" });
const beta = skill({ id: "s2", name: "Beta skill" });

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="path">{location.pathname}</output>
      <button onClick={() => navigate("/skills/s2")}>route to beta</button>
    </div>
  );
}

function show(entry: string) {
  return renderWithProviders(
    <ConfirmProvider>
      <Where />
      <Routes>
        <Route path="/skills" element={<SkillsWorkspace />} />
        <Route path="/skills/:id" element={<SkillsWorkspace />} />
      </Routes>
    </ConfirmProvider>,
    { routerProps: { initialEntries: [entry] } },
  );
}
const path = () => screen.getByTestId("path").textContent;

beforeEach(() => {
  vi.clearAllMocks();
  mobile.value = false;
  svc.listAuthorized.mockResolvedValue({ data: [alpha, beta], total: 2, limit: 20, offset: 0 });
  svc.getById.mockImplementation(async (id: string) => [alpha, beta].find((s) => s.id === id));
  svc.listRevisions.mockResolvedValue([]);
});

describe("Skills card links", () => {
  it("a modified click keeps the browser default and does not select in place", async () => {
    const user = userEvent.setup();
    show("/skills");
    const link = await screen.findByRole("link", { name: /Alpha skill/ });
    expect(link).toHaveAttribute("href", "/skills/s1");
    await user.keyboard("{Control>}");
    await user.click(link);
    await user.keyboard("{/Control}");
    expect(path()).toBe("/skills");
  });
});

describe("Skills route-driven change with unsaved edits", () => {
  it("restores the URL, asks to discard, and switches to the new skill on Discard", async () => {
    const user = userEvent.setup();
    show("/skills/s1");
    await user.click(await screen.findByRole("button", { name: "Edit details" }));
    const name = await screen.findByRole("textbox", { name: /^Name/ });
    await user.type(name, " edited");
    await user.click(screen.getByRole("button", { name: "route to beta" }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    await waitFor(() => expect(path()).toBe("/skills/s1"));
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/skills/s2"));
    expect(await screen.findByRole("heading", { name: /Beta skill/ })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /^Name/ })).toBeNull();
  });
});

describe("Skills mobile form (S39)", () => {
  it("drops the keyboard hints from the footer on mobile and keeps the buttons", async () => {
    const user = userEvent.setup();
    mobile.value = true;
    show("/skills");
    await user.click(await screen.findByRole("button", { name: "New skill" }));
    await screen.findByRole("textbox", { name: /^Name/ });
    expect(screen.queryByText("esc cancel")).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument();
  });
});

describe("Skills unexpected errors (SE9)", () => {
  it("shows the generic message for a save error without a coded body and keeps the draft", async () => {
    const user = userEvent.setup();
    svc.create.mockRejectedValue(new Error("socket hang up"));
    show("/skills");
    await user.click(await screen.findByRole("button", { name: "New skill" }));
    const name = await screen.findByRole("textbox", { name: /^Name/ });
    await user.type(name, "Gamma");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText(/Something went wrong/)).toBeInTheDocument();
    expect(screen.queryByText(/socket hang up/)).toBeNull();
    expect(name).toHaveValue("Gamma");
  });
});

describe("Skills library team scope (S49)", () => {
  // src/test/setup.ts resets the team store after each test.
  it("sends the selected team and keys the library by it; a team switch refetches and never shows the previous team rows while loading", async () => {
    teamScopeStore.setReady("team-a", true);
    let releaseB: (value: SkillPage) => void = () => undefined;
    svc.listAuthorized.mockImplementation((sent: Partial<InternalSkillFilters>) =>
      sent.team_id === "team-b"
        ? new Promise<SkillPage>((resolve) => { releaseB = resolve; })
        : Promise.resolve({ data: [alpha], total: 1, limit: 20, offset: 0 }),
    );
    const { queryClient } = show("/skills");
    expect(await screen.findByRole("link", { name: /Alpha skill/ })).toBeInTheDocument();
    expect(svc.listAuthorized).toHaveBeenCalledWith(expect.objectContaining({ team_id: "team-a" }), expect.any(AbortSignal));
    const teamsInKeys = () =>
      queryClient.getQueryCache().findAll({ queryKey: queryKeys.skills.lists() }).map((q) => (q.queryKey[2] as { team_id?: string }).team_id);
    expect(teamsInKeys()).toEqual(["team-a"]);

    act(() => teamScopeStore.setReady("team-b", true));
    await waitFor(() => expect(svc.listAuthorized).toHaveBeenLastCalledWith(expect.objectContaining({ team_id: "team-b" }), expect.any(AbortSignal)));
    expect(screen.queryByRole("link", { name: /Alpha skill/ })).toBeNull();
    expect(teamsInKeys()).toContain("team-b");

    await act(async () => releaseB({ data: [beta], total: 1, limit: 20, offset: 0 }));
    expect(await screen.findByRole("link", { name: /Beta skill/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Alpha skill/ })).toBeNull();
  });
});
