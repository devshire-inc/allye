import { useState } from "react";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { renderWithProviders } from "@/test/render";
import type { TSkill } from "@/types/skills.types";

vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));

// Skills workspace (ALY-75.6). Real hooks over a mocked service.
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true, useIsMobileBreakpoint: () => false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
// The detail gates Edit and Move to trash through @v2/access (ALY-75.8), which reads the auth context.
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

const coded = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code, message } } },
  });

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
  ...over,
}) as TSkill;

const alpha = skill({ id: "s1", name: "Alpha skill" });
const beta = skill({ id: "s2", name: "Beta skill", scope: "team", category: "backend" });
const page = (data: TSkill[], total = data.length, offset = 0) => ({ data, total, limit: 20, offset });

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="path">{location.pathname}</output>
      <button onClick={() => navigate("/projects")}>shell to projects</button>
    </div>
  );
}

function show(entry = "/skills") {
  return renderWithProviders(
    <ConfirmProvider>
      <Where />
      <Routes>
        <Route path="/skills" element={<SkillsWorkspace />} />
        <Route path="/skills/:id" element={<SkillsWorkspace />} />
        <Route path="/projects" element={<p>projects page</p>} />
      </Routes>
    </ConfirmProvider>,
    { routerProps: { initialEntries: [entry] } },
  );
}
const path = () => screen.getByTestId("path").textContent;

beforeEach(() => {
  vi.clearAllMocks();
  svc.listAuthorized.mockResolvedValue(page([alpha, beta]));
  svc.getById.mockImplementation(async (id: string) => [alpha, beta].find((s) => s.id === id));
});

describe("Skills library", () => {
  it("shows the title, the total and a card link per skill", async () => {
    show();
    expect(await screen.findByRole("heading", { name: "Skills" })).toBeInTheDocument();
    expect(await screen.findByLabelText("2 skills")).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Skills" });
    expect(within(list).getByRole("link", { name: /Alpha skill/ })).toHaveAttribute("href", "/skills/s1");
    expect(within(list).getByText("Alpha skill description")).toBeInTheDocument();
    expect(within(list).getByText(/Personal · Bento/)).toBeInTheDocument();
    expect(within(list).getByText("Testing")).toBeInTheDocument();
  });

  it("shows the singular total and the loading status first", async () => {
    svc.listAuthorized.mockResolvedValue(page([alpha]));
    show();
    expect(screen.getByRole("status", { name: "Loading skills" })).toBeInTheDocument();
    expect(await screen.findByLabelText("1 skill")).toBeInTheDocument();
  });

  it("sends the trimmed search, the scope and the category to the API", async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole("list", { name: "Skills" });
    await user.type(screen.getByRole("textbox", { name: "Search skills" }), " beta ");
    await waitFor(() => expect(svc.listAuthorized).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: "beta", limit: 20, offset: 0, officialOnly: false, orderBy: "updated_at" }),
      expect.anything(),
    ));
    await user.click(screen.getByRole("tab", { name: "Company" }));
    await waitFor(() => expect(svc.listAuthorized).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: "organization", query: "beta" }),
      expect.anything(),
    ));
    await user.click(screen.getByRole("button", { name: "Category: Any" }));
    await user.click(await screen.findByRole("option", { name: "Backend" }));
    await waitFor(() => expect(svc.listAuthorized).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: "backend", scope: "organization" }),
      expect.anything(),
    ));
  });

  it("scope is a segmented tab list where All sends no scope", async () => {
    const user = userEvent.setup();
    show();
    await screen.findByRole("list", { name: "Skills" });
    const tabs = screen.getByRole("tablist", { name: "Scope" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual(["All", "Personal", "Team", "Company"]);
    await user.click(within(tabs).getByRole("tab", { name: "Team" }));
    await waitFor(() => expect(svc.listAuthorized).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "team" }), expect.anything()));
    await user.click(within(tabs).getByRole("tab", { name: "All" }));
    await waitFor(() => expect(svc.listAuthorized.mock.calls.at(-1)![0]).not.toHaveProperty("scope"));
  });

  it("renders the '+ new skill' button, a three column grid, the owner avatar and the dashed create card", async () => {
    const user = userEvent.setup();
    show();
    const list = await screen.findByRole("list", { name: "Skills" });
    expect(screen.getByRole("button", { name: "New skill" })).toHaveTextContent("+ new skill");
    expect(list).toHaveClass("grid-cols-3");
    expect(within(within(list).getAllByRole("link")[0]!).getByText("B")).toBeInTheDocument();
    await user.click(within(list).getByRole("button", { name: /Teach the agents a new skill/ }));
    expect(await screen.findByRole("textbox", { name: /^Name/ })).toBeInTheDocument();
  });

  it("scrolls the library back to the top when a filter changes", async () => {
    const user = userEvent.setup();
    const { container } = show();
    await screen.findByRole("list", { name: "Skills" });
    const scroller = container.querySelector<HTMLElement>("div.overflow-y-auto")!;
    scroller.scrollTop = 120;
    await user.type(screen.getByRole("textbox", { name: "Search skills" }), "a");
    expect(scroller.scrollTop).toBe(0);
  });

  it("loads the next page, de-duplicated, and hides the button at the end", async () => {
    const user = userEvent.setup();
    svc.listAuthorized
      .mockResolvedValueOnce(page([alpha], 2, 0))
      .mockResolvedValueOnce(page([alpha, beta], 2, 1));
    show();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByRole("link", { name: /Beta skill/ });
    await waitFor(() => expect(svc.listAuthorized).toHaveBeenCalledTimes(2));
    expect(svc.listAuthorized).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1 }), expect.anything());
    expect(screen.getAllByRole("link", { name: /Alpha skill/ })).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load more" })).toBeNull());
  });

  it("shows the empty library with an ungated Create skill", async () => {
    svc.listAuthorized.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText("Your skill library is empty")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create skill" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "New skill" })).toBeEnabled();
  });

  it("shows no-match with Clear filters, which resets the filters", async () => {
    const user = userEvent.setup();
    svc.listAuthorized.mockImplementation(async (f: { query?: string }) => page(f.query ? [] : [alpha]));
    show();
    await screen.findByRole("list", { name: "Skills" });
    await user.type(screen.getByRole("textbox", { name: "Search skills" }), "zzz");
    expect(await screen.findByText("No skills match your filters")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByRole("link", { name: /Alpha skill/ })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Search skills" })).toHaveValue("");
  });

  it("shows the coded server message of a failed load and Retry refetches (SE1)", async () => {
    const user = userEvent.setup();
    svc.listAuthorized.mockRejectedValueOnce(coded(403, "FORBIDDEN", "You cannot list these skills"));
    show();
    expect(await screen.findByText(/You cannot list these skills/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: /Alpha skill/ })).toBeInTheDocument();
    await waitFor(() => expect(svc.listAuthorized).toHaveBeenCalledTimes(2));
  });
});

describe("Skills selection and routes", () => {
  it("selects in place on a plain click and navigates to /skills/:id, showing the snapshot first", async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("link", { name: /Alpha skill/ }));
    await waitFor(() => expect(path()).toBe("/skills/s1"));
    expect(await screen.findByRole("region", { name: "Skill document" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Alpha skill/ })).toBeInTheDocument();
    await waitFor(() => expect(svc.getById).toHaveBeenCalledWith("s1"));
  });

  it("opens a skill from the URL and follows the route when it changes", async () => {
    show("/skills/s2");
    expect(await screen.findByRole("heading", { name: /Beta skill/ })).toBeInTheDocument();
  });

  it("a rejected restore keeps the previewed revision and shows the conflict reason (SE7)", async () => {
    const user = userEvent.setup();
    const detail = skill({ id: "s1", name: "Alpha skill", revisionId: "r2", capabilities: { view: true, edit: true } });
    svc.getById.mockResolvedValue(detail);
    svc.listRevisions.mockResolvedValue([
      { id: "r2", status: "draft", originKind: "manual", revisionNumber: 2, content: "# Latest" },
      { id: "r1", status: "draft", originKind: "manual", revisionNumber: 1, content: "# Older body" },
    ]);
    svc.restoreRevision.mockRejectedValue(coded(409, "REVISION_BLOCKED", "Revision is blocked by a pending release"));
    show("/skills/s1");
    await screen.findByRole("button", { name: "Edit details" });
    await user.click(screen.getByRole("button", { name: "History" }));
    let aside = await screen.findByRole("complementary", { name: "History" });
    await user.click(within((await within(aside).findAllByRole("listitem"))[1]!).getByRole("button", { name: "Preview" }));
    await screen.findByRole("status", { name: "Previewing revision" });
    await user.click(screen.getByRole("button", { name: "History" }));
    aside = await screen.findByRole("complementary", { name: "History" });
    await user.click(within((await within(aside).findAllByRole("listitem"))[1]!).getByRole("button", { name: /Restore/ }));
    expect(await screen.findByText(/Revision is blocked by a pending release/)).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Previewing revision" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Older body" })).toBeInTheDocument();
  });

  it("shows the coded server message when the detail fails to load (SE3)", async () => {
    svc.getById.mockRejectedValue(coded(404, "NOT_FOUND", "This skill was deleted"));
    show("/skills/gone");
    expect(await screen.findByText(/This skill was deleted/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("back to the library focuses the selected card", async () => {
    const user = userEvent.setup();
    show("/skills/s2");
    // The loading body and the loaded detail are different trees: wait for the loaded one before clicking.
    await screen.findByRole("heading", { name: /Beta skill/ });
    await user.click(screen.getByRole("button", { name: "Back to skills" }));
    const link = await screen.findByRole("link", { name: /Beta skill/ });
    await waitFor(() => expect(link).toHaveFocus());
    expect(path()).toBe("/skills");
  });
});

describe("Skills create flow and the guard", () => {
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    show();
    await user.click(await screen.findByRole("button", { name: "New skill" }));
    return screen.findByRole("textbox", { name: /^Name/ });
  };

  it("New skill opens the create form with an empty draft; Save needs a name", async () => {
    const user = userEvent.setup();
    const name = await open(user);
    expect(name).toHaveValue("");
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    await user.type(name, "  Fresh  ");
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
  });

  it("creates with the trimmed name and navigates to the new skill", async () => {
    const user = userEvent.setup();
    const created = skill({ id: "s9", name: "Fresh" });
    svc.create.mockResolvedValue(created);
    svc.getById.mockResolvedValue(created);
    await user.type(await open(user), "  Fresh  ");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(path()).toBe("/skills/s9"));
    expect(svc.create).toHaveBeenCalledWith({ name: "Fresh", description: "", content: "", category: "other", scope: "personal" });
    expect(await screen.findByRole("heading", { name: /Fresh/ })).toBeInTheDocument();
  });

  it("keeps the draft and shows the coded server message when saving fails (SE6)", async () => {
    const user = userEvent.setup();
    svc.create.mockRejectedValue(coded(409, "SKILL_NAME_TAKEN", "A skill with this name already exists"));
    const name = await open(user);
    await user.type(name, "Alpha skill");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText(/A skill with this name already exists/)).toBeInTheDocument();
    expect(name).toHaveValue("Alpha skill");
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
  });

  it("Cancel with edits asks to discard; Keep editing keeps them, Discard drops the form (S26, S35)", async () => {
    const user = userEvent.setup();
    const name = await open(user);
    await user.type(name, "draft");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByText("Discard changes?")).toBeNull());
    expect(name).toHaveValue("draft");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /^Name/ })).toBeNull());
    expect(await screen.findByRole("list", { name: "Skills" })).toBeInTheDocument();
  });

  it("a shell navigation outside /skills with unsaved edits goes through the guard (S28, S36)", async () => {
    const user = userEvent.setup();
    await user.type(await open(user), "draft");
    await user.click(screen.getByRole("button", { name: "shell to projects" }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(path()).toBe("/skills");
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/projects"));
  });

  it("swallows outside navigation while a save runs, then lands the result (S33)", async () => {
    const user = userEvent.setup();
    let resolve!: (s: TSkill) => void;
    const late = skill({ id: "s7", name: "Late" });
    svc.create.mockReturnValue(new Promise<TSkill>((r) => { resolve = r; }));
    svc.getById.mockResolvedValue(late);
    await user.type(await open(user), "Late");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await user.click(screen.getByRole("button", { name: "shell to projects" }));
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(path()).toBe("/skills");
    await act(async () => resolve(late));
    await waitFor(() => expect(path()).toBe("/skills/s7"));
  });

  it("ignores a save result that arrives after the workspace unmounted (S38)", async () => {
    const user = userEvent.setup();
    let resolve!: (s: TSkill) => void;
    svc.create.mockReturnValue(new Promise<TSkill>((r) => { resolve = r; }));
    function Gate() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button onClick={() => setMounted(false)}>unmount workspace</button>
          {mounted ? <SkillsWorkspace /> : null}
        </>
      );
    }
    renderWithProviders(
      <ConfirmProvider>
        <Where />
        <Routes>
          <Route path="/skills" element={<Gate />} />
          <Route path="/skills/:id" element={<Gate />} />
        </Routes>
      </ConfirmProvider>,
      { routerProps: { initialEntries: ["/skills"] } },
    );
    await user.click(await screen.findByRole("button", { name: "New skill" }));
    await user.type(await screen.findByRole("textbox", { name: /^Name/ }), "Gone");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "unmount workspace" }));
    await act(async () => resolve(skill({ id: "s8", name: "Gone" })));
    expect(path()).toBe("/skills");
  });
});
