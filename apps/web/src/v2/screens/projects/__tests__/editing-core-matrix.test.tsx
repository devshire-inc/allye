import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, type QueryClient as Client } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEpic, makeTaskDetail } from "@/test/fixtures/projects";
import { passTime, startRunningClock } from "@/test/running-clock";
import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider, Toaster } from "@v2/ui";

import { EpicScreen } from "../EpicScreen";
import { codedError, makeApp, makeProject, restoreViewport, setViewport } from "./project-test-utils";
import { renderTaskScreen } from "./task-test-utils";

// Editing core permission matrix of the projects areas (ALY-133.6: AC-08, BR-01, BR-02, BR-03): one table of
// (gate allowed or not) x (status allows editing or not) for the task notes and the epic description; the
// editor is rendered ONLY for the allowed combinations, everything else renders the strict viewer. "Owned" has
// no meaning in these two areas (no per-row owner): it is the memories matrix. Memories and skills sit in other
// screen areas, which the D-16 lint forbids importing, so their rows live in their own role-matrix tests
// (screens/memories, screens/skills). Real screens and hooks, mocked services; the editors are probes that
// mirror the real contracts (the autosaved notes MarkdownField's controlled value and read-only prop, ALY-135.2;
// the Document's Editor). Both fields autosave 1.5 s after the last change (ALY-135), hence the clock.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }), useTeamMembers: () => ({ members: [] }) }));
vi.mock("../task/TaskDrawer", () => ({ TaskDrawer: () => <div /> }));
vi.mock("../group/MarkdownField", () => ({
  // The notes field is the MarkdownField labelled "Notes" (controlled, read-only capable); the comment composer
  // renders nothing.
  MarkdownField: ({
    content,
    onChange,
    readOnly,
    label,
  }: {
    content: string;
    onChange?: (md: string) => void;
    readOnly?: boolean;
    label?: string;
  }) =>
    label === "Notes" ? (
      <textarea aria-label="Notes editor" value={content} readOnly={readOnly} onChange={(e) => onChange?.(e.target.value)} />
    ) : (
      <div />
    ),
  MarkdownText: ({ content }: { content: string }) => <div data-testid="notes-view">{content}</div>,
}));
vi.mock("@v2/patterns/document/editor-module", () => ({
  documentEditorExtensions: () => [],
  EDITOR_CHUNK_MARKER: "mock-chunk",
  MarkdownViewer: ({ content, kb }: { content: string; kb?: object }) => (
    <div data-testid="viewer" data-kb={JSON.stringify(kb ?? null)}>
      {content}
    </div>
  ),
  Editor: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <div contentEditable suppressContentEditableWarning>
      <textarea aria-label="Epic description" defaultValue={value} onChange={(e) => onChange?.(e.target.value)} />
    </div>
  ),
}));

const taskService = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(), update: vi.fn() }));
const epicService = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
const projectService = vi.hoisted(() => ({ get: vi.fn(), listApps: vi.fn() }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/spec.service", () => ({ specService: { anchors: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/comment.service", () => ({ commentService: { getComments: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService: { getActivityEvents: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/storage.service", () => ({ storageService: { listAttachments: vi.fn().mockResolvedValue([]) } }));

const signIn = (role: MatrixRole) => mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
// The project loads separately from the entity: wait until the gate context settled.
const settle = () => passTime(100);
// Past the 1.5 s pause of the autosave (ALY-135).
const autosave = () => passTime(1600);

type TaskStatus = "todo" | "in_progress" | "in_review" | "done" | "cancelled";
type EpicStatus = "planned" | "in_progress" | "done" | "cancelled";

async function openTask(role: MatrixRole, status: TaskStatus, notes = "kept"): Promise<Client> {
  signIn(role);
  taskService.get.mockResolvedValue(makeTaskDetail({ status, notes, title: "Create endpoint" }));
  const { client } = renderTaskScreen();
  await screen.findByRole("heading", { level: 1, name: "Create endpoint" });
  await settle();
  return client;
}

async function openEpic(role: MatrixRole, status: EpicStatus, description = "Shared **outcome**"): Promise<Client> {
  signIn(role);
  epicService.get.mockResolvedValue({ ...makeEpic({ id: "e1", key: "ALY-E1", title: "Authentication", status, description }), specs: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/projects/ALY/epics/ALY-E1"]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects/:projectKey/epics/:epicKey" element={<EpicScreen />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { level: 1 });
  await settle();
  return client;
}

const notesEditor = () => screen.queryByRole("textbox", { name: "Notes editor" });
const epicEditor = () => screen.queryByLabelText("Epic description");

beforeEach(() => {
  startRunningClock();
  vi.clearAllMocks();
  setViewport(true);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  projectService.get.mockResolvedValue(makeProject());
  projectService.listApps.mockResolvedValue([makeApp()]);
  taskService.list.mockResolvedValue([]);
  taskService.update.mockResolvedValue(makeTaskDetail());
  epicService.update.mockResolvedValue(makeEpic());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  restoreViewport();
});

// [gate (role), status, editor expected]. The gate is "may write the project"; the status must allow editing.
const TASK_ROWS: ReadonlyArray<readonly [MatrixRole, TaskStatus, boolean]> = [
  ["member", "todo", true],
  ["member", "in_progress", true],
  ["member", "in_review", true],
  ["member", "done", false],
  ["member", "cancelled", false],
  ["admin", "todo", true],
  ["admin", "done", false],
  ["viewer", "todo", false],
  ["viewer", "in_progress", false],
  ["viewer", "done", false],
];
const EPIC_ROWS: ReadonlyArray<readonly [MatrixRole, EpicStatus, boolean]> = [
  ["member", "planned", true],
  ["member", "in_progress", true],
  ["member", "done", true],
  ["member", "cancelled", false],
  ["admin", "in_progress", true],
  ["admin", "cancelled", false],
  ["viewer", "planned", false],
  ["viewer", "in_progress", false],
  ["viewer", "cancelled", false],
];

describe("editing core matrix: task notes (gate x status)", () => {
  it.each(TASK_ROWS)("%s, task %s: editor %s", async (role, status, editor) => {
    await openTask(role, status);
    expect(notesEditor() !== null).toBe(editor);
    // No editing affordance without the editor: the strict viewer text instead.
    if (!editor) expect(screen.getByTestId("notes-view")).toHaveTextContent("kept");
    expect(screen.queryByRole("button", { name: /^edit notes/i })).not.toBeInTheDocument();
  });

  it("a 403 on save keeps the text, turns the field read-only and sends nothing more", async () => {
    taskService.update.mockRejectedValue(codedError(403, "FORBIDDEN", "no"));
    await openTask("member", "todo", "old");
    const user = userEvent.setup();
    await user.type(notesEditor() as HTMLElement, " more");
    // The autosave sends it; the 403 turns the field read-only.
    await autosave();
    await waitFor(() => expect(notesEditor()).toHaveAttribute("readonly"));
    expect(notesEditor()).toHaveValue("old more");
    expect(screen.queryByRole("button", { name: "Save notes" })).not.toBeInTheDocument();
    await settle();
    expect(taskService.update).toHaveBeenCalledTimes(1);
  });

  it("the status closing mid-edit turns the field read-only, keeps the text and sends nothing", async () => {
    const client = await openTask("member", "todo", "old");
    const user = userEvent.setup();
    await user.type(notesEditor() as HTMLElement, " draft");
    // Unsaved (the autosave waits for a 1.5 s pause).
    await waitFor(() => expect(document.querySelector("[data-task-notes-dirty]")).not.toBeNull());
    taskService.get.mockResolvedValue(makeTaskDetail({ status: "done", notes: "old", title: "Create endpoint" }));
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(notesEditor()).toHaveAttribute("readonly"));
    expect(notesEditor()).toHaveValue("old draft");
    expect(screen.queryByRole("button", { name: "Save notes" })).not.toBeInTheDocument();
    expect(taskService.update).not.toHaveBeenCalled();
  });

  it("losing the gate mid-edit turns the field read-only, keeps the text and sends nothing", async () => {
    const client = await openTask("member", "todo", "old");
    const user = userEvent.setup();
    await user.type(notesEditor() as HTMLElement, " draft");
    signIn("viewer");
    // A refetch with new data re-renders the screen, which reads the gate again.
    taskService.get.mockResolvedValue(makeTaskDetail({ status: "todo", notes: "old", title: "Create endpoint", updated_at: "2030-01-01T00:00:00Z" }));
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(notesEditor()).toHaveAttribute("readonly"));
    expect(notesEditor()).toHaveValue("old draft");
    expect(screen.queryByRole("button", { name: "Save notes" })).not.toBeInTheDocument();
    expect(taskService.update).not.toHaveBeenCalled();
  });
});

describe("editing core matrix: epic description (gate x status)", () => {
  it.each(EPIC_ROWS)("%s, epic %s: editor %s", async (role, status, editor) => {
    await openEpic(role, status);
    expect(epicEditor() !== null).toBe(editor);
    // Editable = the editor only (BR-01); otherwise the strict viewer only (BR-02). Never an Edit button.
    expect(screen.queryByRole("button", { name: /^edit/i })).not.toBeInTheDocument();
    if (editor) expect(screen.queryByTestId("viewer")).not.toBeInTheDocument();
    else {
      const viewer = screen.getByTestId("viewer");
      expect(viewer).toHaveTextContent("Shared **outcome**");
      expect(viewer).toHaveAttribute("data-kb", "{}");
    }
  });

  it("a 403 on save keeps the text and does not retry on its own", async () => {
    epicService.update.mockRejectedValue(codedError(403, "FORBIDDEN", "no"));
    await openEpic("member", "in_progress");
    fireEvent.change(epicEditor() as HTMLElement, { target: { value: "Draft" } });
    await autosave();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { description: "Draft" }));
    // Lost access (EP-38): the description turns read-only, the typed text stays in the viewer.
    expect(await screen.findByTestId("viewer")).toHaveTextContent("Draft");
    expect(epicEditor()).toBeNull();
    await settle();
    expect(epicService.update).toHaveBeenCalledTimes(1);
  });

  it("the status closing mid-edit swaps to the viewer with the typed text and sends nothing more", async () => {
    epicService.update.mockReturnValue(new Promise(() => undefined));
    const client = await openEpic("member", "in_progress");
    fireEvent.change(epicEditor() as HTMLElement, { target: { value: "Draft" } });
    await autosave();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(1));
    epicService.get.mockResolvedValue({ ...makeEpic({ id: "e1", key: "ALY-E1", title: "Authentication", status: "cancelled", description: "Shared **outcome**" }), specs: [] });
    await act(() => client.invalidateQueries());
    const viewer = await screen.findByTestId("viewer");
    expect(viewer).toHaveTextContent("Draft");
    expect(epicEditor()).toBeNull();
    await settle();
    expect(epicService.update).toHaveBeenCalledTimes(1);
  });

  it("losing the gate mid-edit swaps to the viewer with the typed text and sends nothing more", async () => {
    epicService.update.mockReturnValue(new Promise(() => undefined));
    const client = await openEpic("member", "in_progress");
    fireEvent.change(epicEditor() as HTMLElement, { target: { value: "Draft" } });
    await autosave();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(1));
    signIn("viewer");
    // A refetch with new data re-renders the screen, which reads the gate again.
    epicService.get.mockResolvedValue({ ...makeEpic({ id: "e1", key: "ALY-E1", title: "Authentication", status: "in_progress", description: "Shared **outcome**", updated_at: "2030-01-01T00:00:00Z" }), specs: [] });
    await act(() => client.invalidateQueries());
    expect(await screen.findByTestId("viewer")).toHaveTextContent("Draft");
    expect(epicEditor()).toBeNull();
    await settle();
    expect(epicService.update).toHaveBeenCalledTimes(1);
  });
});
