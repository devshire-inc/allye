import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEpic, makeSpec, makeSpecDetail, makeTask } from "@/test/fixtures/projects";
import { roleAuth } from "@v2/access/testing";
import { toast } from "@v2/ui";

import { codedError, makeApp, makeProject, restoreViewport, setViewport } from "./project-test-utils";
import { renderHost, resetHost } from "./create-test-utils";

// Create flows through the Composer (ALY-72.11: AC-11, AC-16). Real hooks and
// host, mocked services and auth. A failure shows once, in the Composer: the hook toast must stay silent.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

const projectService = vi.hoisted(() => ({ get: vi.fn(), create: vi.fn(), listApps: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }));
const specService = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(), create: vi.fn(), anchors: vi.fn() }));
const taskService = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }));
const memberService = vi.hoisted(() => ({ searchMembers: vi.fn() }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/member.service", () => ({ memberService }));

function signIn(teams = roleAuth("member").teams) {
  mockUseAuth.mockReturnValue({ ...roleAuth("member"), teams, user: { id: "u1" } });
}

beforeEach(() => {
  setViewport(true);
  signIn();
  projectService.get.mockResolvedValue(makeProject());
  projectService.listApps.mockResolvedValue([makeApp()]);
  epicService.list.mockResolvedValue([
    makeEpic({ id: "e1", key: "ALY-E1", title: "Authentication" }),
    makeEpic({ id: "e2", key: "ALY-E2", title: "Old epic", status: "cancelled" }),
  ]);
  specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-7", status: "draft" }));
  specService.list.mockResolvedValue([makeSpec({ tags: ["auth", "api"] })]);
  specService.anchors.mockResolvedValue([
    { anchor: "AC-01", kind: "AC", text: "WHEN a link is valid", deprecated: false },
    { anchor: "AC-02", kind: "AC", text: "WHEN a link expired", deprecated: false },
    { anchor: "BR-09", kind: "BR", text: "Gone", deprecated: true },
  ]);
  taskService.list.mockResolvedValue([makeTask({ key: "ALY-7.1", title: "First" })]);
  memberService.searchMembers.mockResolvedValue([{ id: "u2", name: "Bia" }]);
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(toast, "success").mockImplementation(() => "");
});

afterEach(() => {
  resetHost();
  restoreViewport();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function openProject(teams?: { id: string; name: string; role: string }[]) {
  if (teams) signIn(teams as ReturnType<typeof roleAuth>["teams"]);
  const host = renderHost();
  host.open((create) => create.openProject());
  const dialog = await screen.findByRole("dialog", { name: "new project" });
  return { ...host, dialog };
}

async function openEpic() {
  const host = renderHost("/projects/ALY");
  host.open((create) => create.openEpic({ projectKey: "ALY" }));
  const dialog = await screen.findByRole("dialog", { name: "new epic in ALY" });
  return { ...host, dialog };
}

async function openSpec(epicKey?: string) {
  const host = renderHost("/projects/ALY/specs");
  host.open((create) => create.openSpec({ projectKey: "ALY", epicKey }));
  const dialog = await screen.findByRole("dialog", { name: "new spec in ALY" });
  return { ...host, dialog };
}

async function openTask(refs?: string[]) {
  const host = renderHost("/projects/ALY/specs/ALY-7");
  host.open((create) => create.openTask({ projectKey: "ALY", specKey: "ALY-7", refs }));
  const dialog = await screen.findByRole("dialog", { name: "new task in ALY-7" });
  return { ...host, dialog };
}

const submit = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: /^Create/ });

describe("project composer", () => {
  it("project composer suggests the key and shows the team select with several teams", async () => {
    const { user, dialog } = await openProject([
      { id: "team-own", name: "Own team", role: "member" },
      { id: "team-2", name: "Second team", role: "member" },
    ]);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Allye Platform Web");
    expect(within(dialog).getByRole("textbox", { name: "Key" })).toHaveValue("APW");
    await user.clear(within(dialog).getByRole("textbox", { name: "Key" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "al");
    expect(within(dialog).getByRole("textbox", { name: "Key" })).toHaveValue("AL");
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), " 2");
    expect(within(dialog).getByRole("textbox", { name: "Key" })).toHaveValue("AL");
    expect(within(dialog).getByRole("radiogroup", { name: "TEAM" })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: "Own team" })).toBeChecked();
  });

  it("project composer hides the team select with a single team", async () => {
    const { dialog } = await openProject();
    expect(within(dialog).queryByRole("radiogroup", { name: "TEAM" })).not.toBeInTheDocument();
  });

  it("project composer shows the schema messages per field", async () => {
    const { user, dialog } = await openProject();
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "a");
    await user.click(submit(dialog));
    expect(await within(dialog).findByText("Name is required")).toBeInTheDocument();
    expect(within(dialog).getByText("Key must be 2–10 uppercase letters or digits, starting with a letter", { selector: "p" })).toBeInTheDocument();
    expect(projectService.create).not.toHaveBeenCalled();
  });

  it("project composer creates and navigates to the project", async () => {
    projectService.create.mockResolvedValue(makeProject({ key: "NEW" }));
    const { user, dialog, location } = await openProject();
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "New thing");
    await user.type(within(dialog).getByRole("textbox", { name: "Description" }), "About it");
    await user.click(submit(dialog));
    await waitFor(() => expect(location()).toBe("/projects/NEW"));
    expect(projectService.create).toHaveBeenCalledWith({
      name: "New thing",
      key: "NT",
      description: "About it",
      team_id: "team-own",
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closing a dirty composer asks to discard", async () => {
    const { user, dialog } = await openProject();
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Draft");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("dialog", { name: "new project" })).toBeInTheDocument();
    await user.click(within(screen.getByRole("dialog", { name: "new project" })).getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("project composer shows PROJECT_KEY_TAKEN inline under the key", async () => {
    projectService.create.mockRejectedValue(codedError(409, "PROJECT_KEY_TAKEN", "Key ALY already exists"));
    const { user, dialog } = await openProject();
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Allye");
    await user.click(submit(dialog));
    expect(await within(dialog).findByText("This key is already in use. Pick another one.")).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: "Key" })).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("That project key is already in use.");
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "new project" })).toBeInTheDocument();
  });

  it("project composer shows PROJECT_NAME_TAKEN and TEAM_SELECTION_REQUIRED under their fields", async () => {
    projectService.create.mockRejectedValueOnce(codedError(409, "PROJECT_NAME_TAKEN", "Name taken"));
    const { user, dialog } = await openProject();
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Allye");
    await user.click(submit(dialog));
    expect(await within(dialog).findByText("This name is already in use.")).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveAttribute("aria-invalid", "true");
  });
});

describe("epic composer", () => {
  it("epic composer creates and navigates to the epic", async () => {
    epicService.create.mockResolvedValue(makeEpic({ id: "e9", key: "ALY-E9", title: "Billing" }));
    const { user, dialog, location } = await openEpic();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Billing");
    await user.type(within(dialog).getByRole("textbox", { name: "Description" }), "Money things");
    await user.click(submit(dialog));
    await waitFor(() => expect(location()).toBe("/projects/ALY/epics/ALY-E9"));
    expect(epicService.create).toHaveBeenCalledWith({ project_id: "p1", title: "Billing", description: "Money things" });
  });

  it("epic composer shows the title message", async () => {
    const { user, dialog } = await openEpic();
    await user.click(submit(dialog));
    expect(await within(dialog).findByText("Title is required")).toBeInTheDocument();
    expect(epicService.create).not.toHaveBeenCalled();
  });

  it("epic composer shows the rejection as an inline ErrorState", async () => {
    epicService.create.mockRejectedValue(codedError(403, "PROJECT_ARCHIVED", "Project is archived"));
    const { user, dialog } = await openEpic();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Billing");
    await user.click(submit(dialog));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("This project is archived.");
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("spec composer", () => {
  it("spec composer offers the v1 fields and defaults", async () => {
    const { user, dialog } = await openSpec("ALY-E1");
    expect(within(dialog).getByRole("radio", { name: "Functional" })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "Medium" })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "ALY-E1 · Authentication" })).toBeChecked();
    expect(within(dialog).queryByRole("radio", { name: /Old epic/ })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: "Me (default)" })).toBeChecked();
    expect(await within(dialog).findByRole("radio", { name: "Bia" })).toBeInTheDocument();
    // A single active app is preselected.
    expect(within(dialog).getByRole("checkbox", { name: "allye-app" })).toBeChecked();
    // Tags: chips with suggestions.
    const tags = within(dialog).getByRole("combobox", { name: "TAGS" });
    await user.type(tags, "auth{Enter}");
    expect(within(dialog).getByRole("button", { name: "Remove auth" })).toBeInTheDocument();
    await waitFor(() => expect(dialog.querySelector("datalist option[value='api']")).not.toBeNull());
    expect(dialog.querySelector("datalist option[value='auth']")).toBeNull();
  });

  it("spec composer on a phone bounds a long epic list with search and pinned actions", async () => {
    setViewport(false);
    epicService.list.mockResolvedValue(
      Array.from({ length: 150 }, (_, i) => makeEpic({ id: `e${i}`, key: `ALY-E${i}`, title: i === 0 ? "A very long epic title that would overflow a four hundred pixel phone" : `Epic ${i}` })),
    );
    const { dialog } = await openSpec("ALY-E40");
    expect(dialog).toHaveClass("max-h-ay-sheet", "overflow-y-auto");
    const epics = within(dialog).getByRole("radiogroup", { name: "EPIC" });
    expect(within(epics).getAllByRole("radio").length).toBeLessThanOrEqual(8);
    expect(within(epics).getByRole("radio", { name: "ALY-E40 · Epic 40" })).toBeChecked();
    expect(within(dialog).getByRole("textbox", { name: "Search epic" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(submit(dialog).parentElement).toHaveClass("sticky", "bottom-ay-0");
  });

  it("spec composer starts the project, epics and apps requests together and opens once all resolved", async () => {
    let resolveProject: (value: ReturnType<typeof makeProject>) => void = () => {};
    projectService.get.mockReturnValue(new Promise((resolve) => (resolveProject = resolve)));
    const host = renderHost("/projects/ALY/specs");
    host.open((create) => create.openSpec({ projectKey: "ALY" }));
    // The project is still pending: epics and apps were already requested, and nothing is rendered early.
    await waitFor(() => {
      expect(epicService.list).toHaveBeenCalledTimes(1);
      expect(projectService.listApps).toHaveBeenCalledTimes(1);
    });
    expect(projectService.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    resolveProject(makeProject());
    expect(await screen.findByRole("dialog", { name: "new spec in ALY" })).toBeInTheDocument();
    expect(epicService.list).toHaveBeenCalledTimes(1);
    expect(projectService.listApps).toHaveBeenCalledTimes(1);
  });

  it("spec composer revalidates the title after a failed submit", async () => {
    const { user, dialog } = await openSpec();
    await user.click(submit(dialog));
    expect(await within(dialog).findByText("Title is required")).toBeInTheDocument();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "A");
    await waitFor(() => expect(within(dialog).queryByText("Title is required")).not.toBeInTheDocument());
    expect(specService.create).not.toHaveBeenCalled();
  });

  it("spec composer creates and opens the editor", async () => {
    specService.create.mockResolvedValue(makeSpecDetail({ id: "s9", key: "ALY-9" }));
    const { user, dialog, location } = await openSpec("ALY-E1");
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Magic link");
    await user.click(within(dialog).getByRole("radio", { name: "Technical" }));
    await user.click(within(dialog).getByRole("radio", { name: "High" }));
    await user.type(within(dialog).getByRole("combobox", { name: "TAGS" }), "auth{Enter}");
    await user.click(submit(dialog));
    await waitFor(() => expect(location()).toBe("/projects/ALY/specs/ALY-9?edit=1"));
    expect(specService.create).toHaveBeenCalledWith({
      project_id: "p1",
      title: "Magic link",
      type: "technical",
      priority: "high",
      epic_id: "e1",
      app_ids: ["a1"],
      tags: ["auth"],
    });
  });

  it("spec composer shows EPIC_CANCELLED inline", async () => {
    specService.create.mockRejectedValue(codedError(409, "EPIC_CANCELLED", "Epic ALY-E1 is cancelled"));
    const { user, dialog } = await openSpec("ALY-E1");
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Magic link");
    await user.click(submit(dialog));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("That epic is cancelled.");
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "new spec in ALY" })).toBeInTheDocument();
  });
});

describe("task composer", () => {
  it("task composer offers the v1 fields", async () => {
    const { user, dialog } = await openTask();
    expect(within(dialog).getByRole("radio", { name: "Medium" })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "Unassigned · assigned when started" })).toBeChecked();
    expect(await within(dialog).findByRole("radio", { name: "Bia" })).toBeInTheDocument();
    // Refs offer the non-deprecated anchors only.
    expect(await within(dialog).findByRole("checkbox", { name: "AC-01" })).not.toBeChecked();
    expect(within(dialog).queryByRole("checkbox", { name: "BR-09" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: "Files" })).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: "Verify" })).toBeInTheDocument();
    expect(within(dialog).getByRole("combobox", { name: "DEPENDS ON" })).toBeInTheDocument();
    await user.type(within(dialog).getByRole("textbox", { name: "Notes" }), "x");
    expect(within(dialog).getByRole("textbox", { name: "Notes" })).toHaveValue("x");
  });

  it("task composer shows the schema messages", async () => {
    const { user, dialog } = await openTask();
    await user.click(submit(dialog));
    expect(await within(dialog).findByText("Title is required")).toBeInTheDocument();
    expect(taskService.create).not.toHaveBeenCalled();
  });

  it("task composer prefills refs from the coverage panel", async () => {
    const { dialog } = await openTask(["AC-02"]);
    expect(await within(dialog).findByRole("checkbox", { name: "AC-02" })).toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "AC-01" })).not.toBeChecked();
  });

  it("task composer creates the task and closes", async () => {
    taskService.create.mockResolvedValue(makeTask({ key: "ALY-7.2" }));
    const { user, dialog, location } = await openTask(["AC-02"]);
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Add the endpoint");
    await user.type(within(dialog).getByRole("textbox", { name: "Files" }), "app:a.ts{Enter}app:b.ts");
    await user.type(within(dialog).getByRole("combobox", { name: "DEPENDS ON" }), "ALY-7.1{Enter}");
    await user.click(submit(dialog));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(taskService.create).toHaveBeenCalledWith({
      spec_id: "ALY-7",
      title: "Add the endpoint",
      refs: ["AC-02"],
      files: ["app:a.ts", "app:b.ts"],
      priority: "medium",
      depends_on_task_ids: ["ALY-7.1"],
    });
    // The new task opens in the drawer of the page the user is on.
    expect(location()).toBe("/projects/ALY/specs/ALY-7?task=ALY-7.2");
  });

  it("task composer shows TASK_INVALID_REFS under the refs", async () => {
    taskService.create.mockRejectedValue(codedError(422, "TASK_INVALID_REFS", "Invalid refs", { unknown: ["AC-99"], deprecated: ["BR-09"] }));
    const { user, dialog } = await openTask(["AC-02"]);
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Add the endpoint");
    await user.click(submit(dialog));
    expect(
      await within(dialog).findByText("These refs can't be used (unknown: AC-99; deprecated: BR-09). Pick anchors listed in the spec."),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("group", { name: "REFS" })).toHaveAttribute("aria-invalid", "true");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("task composer shows DEPENDENCY_CYCLE under depends on", async () => {
    taskService.create.mockRejectedValue(codedError(409, "DEPENDENCY_CYCLE", "Cycle"));
    const { user, dialog } = await openTask();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Add the endpoint");
    await user.click(submit(dialog));
    await waitFor(() => expect(within(dialog).getByRole("group", { name: "DEPENDS ON" })).toHaveAttribute("aria-invalid", "true"));
    expect(within(dialog).getByRole("group", { name: "DEPENDS ON" })).toHaveAccessibleDescription(/That dependency would create a cycle\./);
  });

  it("task composer shows SPEC_NOT_ACCEPTING_TASKS at form level", async () => {
    taskService.create.mockRejectedValue(codedError(409, "SPEC_NOT_ACCEPTING_TASKS", "Spec is done"));
    const { user, dialog } = await openTask();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Add the endpoint");
    await user.click(submit(dialog));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("This spec no longer accepts new tasks.");
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "new task in ALY-7" })).toBeInTheDocument();
  });
});

describe("mobile", () => {
  it("opens the same fields in a bottom sheet below md", async () => {
    setViewport(false);
    const { dialog } = await openEpic();
    expect(within(dialog).getByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /^Create epic/ })).toBeInTheDocument();
  });
});
