import type { Editor as TiptapEditor } from "@tiptap/react";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { DRAFT_KEY_PREFIX, makeDraftMirror, resetLocalDraftsForTests, type DraftScope } from "@/lib/local-drafts";
import { renderWithProviders } from "@/test/render";
import { passTime, startRunningClock } from "@/test/running-clock";
import type { TSkill } from "@/types/skills.types";

vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));

// Skills create / edit flows through the workspace (ALY-75.9): the real form, the
// real hooks and the real unsaved-changes guard over a mocked service, under a /hq basename.
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true, useIsMobileBreakpoint: () => false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
// The device draft (ALY-140.3) needs the tenant, user and team ids of the session.
vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({
    permissions: ["skills:select"],
    teams: [],
    currentTeamId: "tm1",
    team: null,
    tenant: { id: "t1" },
    user: { id: "u1", name: "Test" },
  }),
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

const planRefusal = (feature: string, limit: number) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 403,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code: "PLAN_LIMIT_REACHED", message: "x", details: { feature, limit, current: limit } } } },
  });

const skill = (over: Partial<TSkill> & { id: string; name: string }): TSkill => ({
  slug: over.id,
  description: "About alpha",
  content: "# body",
  scope: "team",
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

// The real Document editor over jsdom (ProseMirror measures ranges; jsdom has no layout).
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;
document.elementFromPoint = document.elementFromPoint ?? (() => null);
const SLOW = { timeout: 10_000 };
const liveEditor = (box: HTMLElement) => (box as HTMLElement & { editor?: TiptapEditor }).editor!;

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

function show(entry = "/hq/skills") {
  return renderWithProviders(
    <ConfirmProvider>
      <Where />
      <Routes>
        <Route path="/skills" element={<SkillsWorkspace />} />
        <Route path="/skills/:id" element={<SkillsWorkspace />} />
        <Route path="/projects" element={<p>projects page</p>} />
      </Routes>
    </ConfirmProvider>,
    { routerProps: { basename: "/hq", initialEntries: [entry] } },
  );
}
const path = () => screen.getByTestId("path").textContent;
type User = ReturnType<typeof userEvent.setup>;

const openCreate = async (user: User) => {
  show();
  await user.click(await screen.findByRole("button", { name: "New skill" }));
  return screen.findByRole("textbox", { name: /^Name/ });
};
const openEdit = async (user: User) => {
  show("/hq/skills/s1");
  await user.click(await screen.findByRole("button", { name: "Edit details" }));
  return screen.findByRole("textbox", { name: /^Name/ });
};

beforeEach(() => {
  vi.clearAllMocks();
  svc.listAuthorized.mockResolvedValue({ data: [alpha], total: 1, limit: 20, offset: 0 });
  svc.getById.mockResolvedValue(alpha);
  svc.listRevisions.mockResolvedValue([]);
});

describe("create payload (S25)", () => {
  it("sends the trimmed name, description, content, category and the chosen scope", async () => {
    const user = userEvent.setup();
    const created = skill({ id: "s9", name: "Fresh", scope: "organization" });
    svc.create.mockResolvedValue(created);
    svc.getById.mockResolvedValue(created);
    await user.type(await openCreate(user), "  Fresh  ");
    await user.type(screen.getByRole("textbox", { name: "Description" }), "Does things");
    await user.selectOptions(screen.getByRole("combobox", { name: "Scope" }), "organization");
    await user.selectOptions(screen.getByRole("combobox", { name: "Category" }), "backend");
    await user.type(screen.getByRole("textbox", { name: "Content" }), "# Hi");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(path()).toBe("/skills/s9"));
    expect(svc.create).toHaveBeenCalledTimes(1);
    expect(svc.create).toHaveBeenCalledWith({
      name: "Fresh",
      description: "Does things",
      content: "# Hi\n",
      category: "backend",
      scope: "organization",
    });
  });

  it("a blank name cannot be created and shows the message under the field", async () => {
    const user = userEvent.setup();
    await user.type(await openCreate(user), "   ");
    expect(await screen.findByText("Name is required to create a skill.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    await user.keyboard("{Control>}s{/Control}");
    expect(svc.create).not.toHaveBeenCalled();
  });
});

describe("edit payload (S25)", () => {
  it("opens over the detail with the loaded values, scope locked, and PATCHes without scope", async () => {
    const user = userEvent.setup();
    const saved = skill({ id: "s1", name: "Alpha renamed" });
    svc.update.mockResolvedValue(saved);
    const name = await openEdit(user);
    expect(name).toHaveValue("Alpha skill");
    expect(screen.getByRole("combobox", { name: "Scope" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.clear(name);
    await user.type(name, "  Alpha renamed ");
    await user.selectOptions(screen.getByRole("combobox", { name: "Category" }), "backend");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    const [id, data] = svc.update.mock.calls[0]!;
    expect(id).toBe("s1");
    expect(data).toEqual({ name: "Alpha renamed", description: "About alpha", content: "# body", category: "backend" });
    expect(data).not.toHaveProperty("scope");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit skill" })).toBeNull());
  });
});

describe("server rejection (SE6)", () => {
  it("create: shows the coded message, keeps the whole draft and lets the user retry", async () => {
    const user = userEvent.setup();
    svc.create.mockRejectedValueOnce(coded(409, "SKILL_NAME_TAKEN", "A skill with this name already exists"));
    const name = await openCreate(user);
    await user.type(name, "Alpha skill");
    await user.type(screen.getByRole("textbox", { name: "Content" }), "# kept");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText(/A skill with this name already exists/)).toBeInTheDocument();
    expect(name).toHaveValue("Alpha skill");
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("# kept");
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
    expect(path()).toBe("/skills");
    // Typing again clears the message (v1 onDraftChange) and a retry can succeed.
    svc.create.mockResolvedValueOnce(skill({ id: "s5", name: "Alpha skill 2" }));
    await user.type(name, " 2");
    await waitFor(() => expect(screen.queryByText(/A skill with this name already exists/)).toBeNull());
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(svc.create).toHaveBeenCalledTimes(2));
  });

  // ALY-343.1 (AC-06, AC-09, BR-06)
  it("create refused by the plan: says what is full, links to Plan and usage and keeps the draft", async () => {
    const user = userEvent.setup();
    svc.create.mockRejectedValueOnce(planRefusal("max_skills", 10));
    const name = await openCreate(user);
    await user.type(name, "Eleventh");
    await user.type(screen.getByRole("textbox", { name: "Content" }), "# kept");
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText(/limit of 10 skills \(10 in use\)/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Plan and usage" })).toHaveAttribute("href", "/settings?tab=plan");
    expect(name).toHaveValue("Eleventh");
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("# kept");
  });

  it("edit: shows the coded message and keeps the edits", async () => {
    const user = userEvent.setup();
    svc.update.mockRejectedValue(coded(403, "FORBIDDEN", "You cannot edit this skill"));
    const name = await openEdit(user);
    await user.type(name, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/You cannot edit this skill/)).toBeInTheDocument();
    expect(name).toHaveValue("Alpha skill!");
    expect(screen.getByRole("dialog", { name: "Edit skill" })).toBeInTheDocument();
  });
});

describe("saving state", () => {
  it("locks the fields and the buttons while the request runs and ignores Escape", async () => {
    const user = userEvent.setup();
    let resolve!: (value: TSkill) => void;
    svc.create.mockReturnValue(new Promise<TSkill>((r) => { resolve = r; }));
    const late = skill({ id: "s7", name: "Late" });
    svc.getById.mockResolvedValue(late);
    const name = await openCreate(user);
    await user.type(name, "Late");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(svc.create).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "Creating…" })).toHaveAttribute("aria-disabled", "true");
    expect(name).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(name).toHaveValue("Late");
    await act(async () => resolve(late));
    await waitFor(() => expect(path()).toBe("/skills/s7"));
  });
});

describe("dirty guard end to end (S26-S28, S35)", () => {
  it("type, navigate away: Keep editing stays with the edits kept, Discard proceeds", async () => {
    const user = userEvent.setup();
    const name = await openCreate(user);
    await user.type(name, "draft");
    await user.click(screen.getByRole("button", { name: "shell to projects" }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(path()).toBe("/skills");
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByText("Discard changes?")).toBeNull());
    expect(path()).toBe("/skills");
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveValue("draft");
    await user.click(screen.getByRole("button", { name: "shell to projects" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/projects"));
    expect(svc.create).not.toHaveBeenCalled();
  });

  it("a clean form navigates away without asking", async () => {
    const user = userEvent.setup();
    await openCreate(user);
    await user.click(screen.getByRole("button", { name: "shell to projects" }));
    await waitFor(() => expect(path()).toBe("/projects"));
    expect(screen.queryByText("Discard changes?")).toBeNull();
  });

  it("Escape with edits asks; Keep editing keeps them; Discard closes the form", async () => {
    const user = userEvent.setup();
    const name = await openCreate(user);
    await user.type(name, "draft");
    await user.keyboard("{Escape}");
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByText("Discard changes?")).toBeNull());
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveValue("draft");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create skill" })).toBeNull());
    expect(await screen.findByRole("list", { name: "Skills" })).toBeInTheDocument();
  });

  it("edit: Cancel with edits asks, Discard returns to the detail with the saved values", async () => {
    const user = userEvent.setup();
    const name = await openEdit(user);
    await user.type(name, "zzz");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit skill" })).toBeNull());
    expect(await screen.findByRole("heading", { name: /Alpha skill/ })).toBeInTheDocument();
    expect(path()).toBe("/skills/s1");
  });
});

describe("content behind the form", () => {
  it("Escape after a rejected create, with focus on the body, still asks to discard", async () => {
    const user = userEvent.setup();
    svc.create.mockRejectedValueOnce(coded(409, "SKILL_NAME_TAKEN", "A skill with this name already exists"));
    await user.type(await openCreate(user), "Alpha skill");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByText(/A skill with this name already exists/);
    (document.activeElement as HTMLElement).blur();
    await user.keyboard("{Escape}");
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: /^Name/ })).toHaveValue("Alpha skill");
  });

  it("the detail is inert while editing, and trashing behind a dirty edit is blocked", async () => {
    const user = userEvent.setup();
    const trashable = skill({ id: "s1", name: "Alpha skill", capabilities: { view: true, edit: true, trash: true } });
    svc.getById.mockResolvedValue(trashable);
    svc.trash.mockResolvedValue(undefined);
    const name = await openEdit(user);
    expect(screen.getByRole("region", { name: "Skill document" }).closest("[inert]")).not.toBeNull();
    await user.type(name, "!");
    // jsdom does not enforce `inert`, so the menu behind the form can still be reached: the workspace must refuse.
    await user.click(screen.getByRole("button", { name: "More skill actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    const confirmation = await screen.findByRole("alertdialog");
    await user.click(within(confirmation).getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(svc.trash).not.toHaveBeenCalled();
    expect(name).toHaveValue("Alpha skill!");
    expect(path()).toBe("/skills/s1");
  });
});

// Editing the content in the document itself (ALY-133.5; AC-03, AC-07, AC-08, BR-01..BR-06).
describe("content edited in place", () => {
  const type = async (text = "!") => {
    const box = await screen.findByRole("textbox", {}, SLOW);
    const editor = liveEditor(box);
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
    });
    return editor;
  };
  const fire = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("opens ready to type with no Save or Discard until the text differs from the saved one", async () => {
    show("/hq/skills/s1");
    expect(await screen.findByRole("textbox", {}, SLOW)).toBeInTheDocument();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    expect(screen.queryByRole("button", { name: "Save version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    expect(fire()).toBe(false);
  });

  it("typing shows Save version and Discard; Save version sends the body once, with the same name, description and category", async () => {
    svc.update.mockResolvedValue(skill({ id: "s1", name: "Alpha skill", content: "# body!\n" }));
    show("/hq/skills/s1");
    await type("!");
    const save = await screen.findByRole("button", { name: "Save version" });
    await waitFor(() => expect(fire()).toBe(true));
    await userEvent.click(save);
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update).toHaveBeenCalledWith("s1", { name: "Alpha skill", description: "About alpha", content: "# body!\n", category: "testing" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save version" })).toBeNull());
    await waitFor(() => expect(fire()).toBe(false));
  });

  it("Discard drops the text back to the saved body without sending anything", async () => {
    show("/hq/skills/s1");
    await type("!");
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save version" })).toBeNull());
    expect(screen.getByRole("textbox")).toHaveTextContent("body");
    expect(screen.getByRole("textbox")).not.toHaveTextContent("body!");
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("unsaved text asks before an in-app navigation away (Keep editing keeps it, Discard leaves)", async () => {
    const user = userEvent.setup();
    show("/hq/skills/s1");
    await type("!");
    await screen.findByRole("button", { name: "Save version" });
    await user.click(screen.getByRole("button", { name: "shell to projects" }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(path()).toBe("/skills/s1");
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByText("Discard changes?")).toBeNull());
    expect(screen.getByRole("textbox")).toHaveTextContent("body!");
    await user.click(screen.getByRole("button", { name: "shell to projects" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/projects"));
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("Edit details is unavailable while the content is unsaved", async () => {
    show("/hq/skills/s1");
    await type("!");
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit details" })).toBeDisabled());
  });

  it("a 403 on save keeps the text, turns the document read-only and says so", async () => {
    svc.update.mockRejectedValue(coded(403, "FORBIDDEN", "You cannot edit this skill"));
    show("/hq/skills/s1");
    await type("!");
    await userEvent.click(await screen.findByRole("button", { name: "Save version" }));
    expect(await screen.findByText("You no longer have access")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(screen.getByRole("region", { name: "Skill document" })).toHaveTextContent("body!");
    expect(screen.getByRole("button", { name: "Save version" })).toBeDisabled();
    expect(svc.update).toHaveBeenCalledTimes(1);
  });

  it("a conflict keeps the editor and the local draft", async () => {
    svc.update.mockRejectedValue(coded(409, "STALE", "Changed elsewhere"));
    show("/hq/skills/s1");
    await type("!");
    await userEvent.click(await screen.findByRole("button", { name: "Save version" }));
    expect(await screen.findByText(/Changed elsewhere/)).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveTextContent("body!");
    expect(screen.getByRole("button", { name: "Save version" })).toBeEnabled();
  });

  it("a refetch of the skill while the body is dirty does not re-seed the draft", async () => {
    const { queryClient } = show("/hq/skills/s1");
    await type("!");
    await screen.findByRole("button", { name: "Save version" });
    svc.getById.mockResolvedValue(skill({ id: "s1", name: "Alpha skill", content: "# elsewhere" }));
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() => expect(svc.getById.mock.calls.length).toBeGreaterThan(1));
    expect(screen.getByRole("textbox")).toHaveTextContent("body!");
    expect(screen.getByRole("button", { name: "Save version" })).toBeInTheDocument();
  });

  it("while a save is pending the document is read-only and the text is not lost when it lands", async () => {
    let resolve!: (value: TSkill) => void;
    svc.update.mockReturnValue(new Promise<TSkill>((r) => { resolve = r; }));
    show("/hq/skills/s1");
    await type("!");
    await userEvent.click(await screen.findByRole("button", { name: "Save version" }));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(screen.getByRole("region", { name: "Skill document" })).toHaveTextContent("body!");
    const saved = skill({ id: "s1", name: "Alpha skill", content: "# body!\n" });
    svc.getById.mockResolvedValue(saved);
    await act(async () => resolve(saved));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save version" })).toBeNull());
    expect(await screen.findByRole("textbox", {}, SLOW)).toHaveTextContent("body!");
  });

  it("a details-only save sends the saved content bytes untouched", async () => {
    const bytes = "---\nname: a\n---\n\n# body  \n\n\n";
    svc.getById.mockResolvedValue(skill({ id: "s1", name: "Alpha skill", content: bytes }));
    svc.update.mockResolvedValue(skill({ id: "s1", name: "Renamed", content: bytes }));
    const user = userEvent.setup();
    const name = await openEdit(user);
    await user.type(name, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update.mock.calls[0]![1].content).toBe(bytes);
  });
});

// Local draft of a skill (ALY-140.3; BR-01, BR-02, BR-06, BR-07, AC-01, AC-03, AC-05, AC-07, AC-08, D-02).
describe("local draft of the content", () => {
  const SCOPE: DraftScope = { tenant: "t1", user: "u1", team: "tm1", entity: "s1", field: "content", kind: "skill" };
  const KEY = `${DRAFT_KEY_PREFIX}t1:u1:tm1:s1:content`;
  const stored = () => {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as { text: string; base: string | null }) : null;
  };
  const type = async (text = "!") => {
    const editor = liveEditor(await screen.findByRole("textbox", {}, SLOW));
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
    });
  };
  const seed = (text: string, base: string | null = alpha.updatedAt) => {
    expect(makeDraftMirror(SCOPE).write(text, base)).toBe(true);
  };

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("access_token", "token");
    resetLocalDraftsForTests();
  });

  it("typing mirrors the body on this device, shows the draft marks and sends no request (AC-01, AC-05)", async () => {
    startRunningClock();
    onTestFinished(() => void vi.useRealTimers());
    show("/hq/skills/s1");
    await type("!");
    expect(await screen.findByText("Draft saved on this device")).toBeInTheDocument();
    expect(screen.getByText("Not published")).toBeInTheDocument();
    expect(stored()).toMatchObject({ text: "# body!\n", base: alpha.updatedAt });
    await passTime(900);
    expect(svc.update).not.toHaveBeenCalled();
    expect(svc.create).not.toHaveBeenCalled();
  });

  it("a write that fails says Not kept on this device and keeps the dirty marks (BR-06)", async () => {
    localStorage.removeItem("access_token");
    show("/hq/skills/s1");
    await type("!");
    expect(await screen.findByText("Not kept on this device")).toBeInTheDocument();
    expect(screen.getByText("Not published")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save version" })).toBeEnabled();
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("Save version sends the content once, clears the draft and leaves the marks (AC-07)", async () => {
    svc.update.mockResolvedValue(skill({ id: "s1", name: "Alpha skill", content: "# body!\n" }));
    show("/hq/skills/s1");
    await type("!");
    await screen.findByText("Draft saved on this device");
    await userEvent.click(screen.getByRole("button", { name: "Save version" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update).toHaveBeenCalledWith("s1", { name: "Alpha skill", description: "About alpha", content: "# body!\n", category: "testing" });
    await waitFor(() => expect(stored()).toBeNull());
    await waitFor(() => expect(screen.queryByText("Not published")).toBeNull());
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("a stored draft shows the banner and locks the editor; Restore puts it in the editor (AC-03)", async () => {
    seed("# restored words");
    show("/hq/skills/s1");
    const banner = await screen.findByRole("group", { name: "Unsaved copy" }, SLOW);
    expect(banner).toHaveAttribute("data-draft-variant", "newer");
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(screen.queryByRole("button", { name: "Save version" })).toBeNull();
    await userEvent.click(within(banner).getByRole("button", { name: "Restore unsaved copy" }));
    const box = await screen.findByRole("textbox", {}, SLOW);
    await waitFor(() => expect(box).toHaveTextContent("restored words"));
    expect(await screen.findByRole("button", { name: "Save version" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).toBeNull();
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("Discard drops the stored draft without sending anything and unlocks the editor", async () => {
    seed("# restored words");
    show("/hq/skills/s1");
    const banner = await screen.findByRole("group", { name: "Unsaved copy" }, SLOW);
    await userEvent.click(within(banner).getByRole("button", { name: "Discard unsaved copy" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Unsaved copy" })).toBeNull());
    expect(stored()).toBeNull();
    expect(await screen.findByRole("textbox", {}, SLOW)).toHaveTextContent("body");
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("without skill.edit nothing is offered, read or written (BR-07, AC-08)", async () => {
    seed("# restored words");
    const before = localStorage.getItem(KEY);
    svc.getById.mockResolvedValue(skill({ id: "s1", name: "Alpha skill", capabilities: { view: true, edit: false } }));
    show("/hq/skills/s1");
    await screen.findByRole("heading", { name: /Alpha skill/ });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).toBeNull();
    expect(screen.queryByText("Not published")).toBeNull();
    expect(localStorage.getItem(KEY)).toBe(before);
    expect(svc.update).not.toHaveBeenCalled();
  });
  const FM = "---\nname: a\n---\n\n# body\n";
  const withFrontMatter = () => {
    const fm = skill({ id: "s1", name: "Alpha skill", content: FM });
    svc.getById.mockResolvedValue(fm);
    svc.update.mockResolvedValue(fm);
  };

  it("the draft holds the body only; Save version sends the front matter plus the body", async () => {
    withFrontMatter();
    show("/hq/skills/s1");
    await type("!");
    await screen.findByText("Draft saved on this device");
    expect(stored()?.text).toBe("# body!\n");
    expect(stored()?.text).not.toContain("---");
    await userEvent.click(screen.getByRole("button", { name: "Save version" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update.mock.calls[0]![1].content).toBe("---\nname: a\n---\n\n# body!\n");
  });

  it("a failed save keeps the stored draft and the dirty marks", async () => {
    svc.update.mockRejectedValue(coded(409, "STALE", "Server exploded"));
    show("/hq/skills/s1");
    await type("!");
    await screen.findByText("Draft saved on this device");
    const before = localStorage.getItem(KEY);
    await userEvent.click(screen.getByRole("button", { name: "Save version" }));
    expect(await screen.findByText(/Server exploded/)).toBeInTheDocument();
    expect(localStorage.getItem(KEY)).toBe(before);
    expect(screen.getByText("Not published")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save version" })).toBeEnabled();
  });

});
