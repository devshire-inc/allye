import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { hasDirtyWork } from "@v2/patterns/shared/dirty-work";
import { ConfirmProvider, Toaster } from "@v2/ui";

import { closeCreateFlow } from "../create/create-flow";
import { MarkdownField } from "../group/MarkdownField";
import { ProjectGroup } from "../ProjectGroup";
import { codedError, makeApp, makeOverview, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Project settings (ALY-72.3: AC-10, AC-12, AC-16).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockGet = vi.fn();
const mockOverview = vi.fn();
const mockUpdate = vi.fn();
const mockArchive = vi.fn();
const mockUnarchive = vi.fn();
const mockListApps = vi.fn();
const mockCreateApp = vi.fn();
const mockUpdateApp = vi.fn();
const mockArchiveApp = vi.fn();
const mockUnarchiveApp = vi.fn();
vi.mock("@/services/project.service", () => ({
  projectService: {
    get: (...a: unknown[]) => mockGet(...a),
    overview: (...a: unknown[]) => mockOverview(...a),
    update: (...a: unknown[]) => mockUpdate(...a),
    archive: (...a: unknown[]) => mockArchive(...a),
    unarchive: (...a: unknown[]) => mockUnarchive(...a),
    listApps: (...a: unknown[]) => mockListApps(...a),
    createApp: (...a: unknown[]) => mockCreateApp(...a),
    updateApp: (...a: unknown[]) => mockUpdateApp(...a),
    archiveApp: (...a: unknown[]) => mockArchiveApp(...a),
    unarchiveApp: (...a: unknown[]) => mockUnarchiveApp(...a),
  },
}));
vi.mock("@/services/spec.service", () => ({ specService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@v2/patterns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@v2/patterns")>()),
  LazyEditor: ({
    value,
    onChange,
    "aria-label": label,
    mode,
    readOnly,
    onEscape,
  }: {
    value: string;
    onChange?: (md: string) => void;
    "aria-label"?: string;
    mode?: string;
    readOnly?: boolean;
    onEscape?: () => void;
  }) => (
    <textarea
      aria-label={label}
      defaultValue={value}
      data-mode={mode}
      data-escape={onEscape ? "on" : "off"}
      readOnly={readOnly}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
}));

function signIn(role: MatrixRole = "member") {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
}

function renderSettings() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/projects/ALY/settings"]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects/:projectKey/*" element={<ProjectGroup />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const WEB = makeApp({ id: "a1", name: "allye-app", default_branch: "develop" });
const API = makeApp({ id: "a2", name: "allye-api", repository_url: "https://github.com/allye-app/allye-api", default_branch: "develop", description: null });

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  signIn();
  mockGet.mockResolvedValue(makeProject());
  mockOverview.mockResolvedValue(makeOverview());
  mockListApps.mockResolvedValue([WEB, API]);
  mockUpdate.mockResolvedValue(makeProject());
  mockArchive.mockResolvedValue(makeProject({ status: "archived" }));
  mockCreateApp.mockResolvedValue(WEB);
  mockUpdateApp.mockResolvedValue(WEB);
  mockArchiveApp.mockResolvedValue(WEB);
  mockUnarchiveApp.mockResolvedValue(WEB);
});

afterEach(() => {
  cleanup();
  closeCreateFlow();
  restoreViewport();
});

describe("ProjectSettings", () => {
  it("shows name, key and team and saves a new name", async () => {
    const user = userEvent.setup();
    renderSettings();
    const name = await screen.findByLabelText("Name");
    expect(name).toHaveValue("Allye");
    const details = screen.getByLabelText("Details");
    expect(within(details).getByText("ALY")).toBeInTheDocument();
    expect(within(details).getByText("Development")).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, "Allye Platform");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith("ALY", { name: "Allye Platform" }));
  });

  it("rejects an invalid name with the schema message", async () => {
    const user = userEvent.setup();
    renderSettings();
    const name = await screen.findByLabelText("Name");
    await user.clear(name);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Name is required")).toBeInTheDocument();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("edits the description inline and skips unchanged saves", async () => {
    const user = userEvent.setup();
    renderSettings();
    const projectDescription = await screen.findAllByText("description", { selector: "strong" }, { timeout: 5000 });
    await user.click(projectDescription[0]);
    await screen.findByLabelText("Project description");
    await user.click(screen.getByRole("button", { name: "Save description" }));
    expect(mockUpdate).not.toHaveBeenCalled();
    // The unchanged save closes the editor; click the text to open it again.
    await waitFor(() => expect(screen.queryByLabelText("Project description")).toBeNull());
    await user.click((await screen.findAllByText("description", { selector: "strong" }))[0]);
    const reopened = await screen.findByLabelText("Project description");
    await user.clear(reopened);
    await user.type(reopened, "New text");
    await user.click(screen.getByRole("button", { name: "Save description" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith("ALY", { description: "New text" }));
  });

  it("details are read-only without update or when archived", async () => {
    signIn("viewer");
    renderSettings();
    const name = await screen.findByLabelText("Name");
    expect(name).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByLabelText("Project description")).toBeNull();
    expect(await screen.findByText("description", { selector: "strong" }, { timeout: 5000 })).toBeInTheDocument();
    cleanup();

    signIn("member");
    mockGet.mockResolvedValue(makeProject({ status: "archived" }));
    renderSettings();
    expect(await screen.findByLabelText("Name")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "New app" })).toBeNull();
  });

  it("lists apps with repository, branch and description on desktop and phone", async () => {
    renderSettings();
    const table = await screen.findByRole("table", { name: "Apps" });
    await waitFor(() => expect(within(table).getByText("allye-api")).toBeInTheDocument());
    expect(within(table).getByRole("link", { name: /github.com\/allye-app\/allye-app/ })).toHaveAttribute(
      "href",
      "https://github.com/allye-app/allye-app",
    );
    expect(within(table).getAllByText("develop")).toHaveLength(2);
    expect(within(table).getByText("The web app")).toBeInTheDocument();
    cleanup();

    setViewport(false);
    renderSettings();
    const list = await screen.findByRole("list", { name: "Apps" });
    await waitFor(() => expect(within(list).getByText("allye-api")).toBeInTheDocument());
    expect(within(list).getByText("The web app")).toBeInTheDocument();
  });

  it("Show archived fetches archived apps", async () => {
    const user = userEvent.setup();
    mockListApps.mockImplementation((_key: string, filters?: { include_archived?: boolean }) =>
      Promise.resolve(filters?.include_archived ? [WEB, makeApp({ id: "a3", name: "old-app", archived_at: "2026-01-01" })] : [WEB]),
    );
    renderSettings();
    await screen.findByText("allye-app");
    expect(screen.queryByText("old-app")).toBeNull();
    await user.click(screen.getByRole("switch", { name: "Show archived" }));
    expect(await screen.findByText("old-app")).toBeInTheDocument();
    expect(mockListApps).toHaveBeenCalledWith("ALY", { include_archived: true });
    expect(screen.getByText("archived")).toBeInTheDocument();
  });

  it("creates an app with the suggested default branch", async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByText("allye-api");
    await user.click(screen.getByRole("button", { name: "New app" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Default branch")).toHaveValue("develop");
    await user.type(within(dialog).getByLabelText("Name"), "allye-mcp");
    await user.click(within(dialog).getByRole("button", { name: "Create app" }));
    await waitFor(() => expect(mockCreateApp).toHaveBeenCalledWith("ALY", { name: "allye-mcp", default_branch: "develop" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("edits an app and shows schema field errors", async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByText("allye-api");
    await user.click(screen.getByRole("button", { name: "Actions for allye-app" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    const repo = within(dialog).getByLabelText("Repository URL");
    await user.clear(repo);
    await user.type(repo, "not a url");
    await user.clear(within(dialog).getByLabelText("Name"));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("Enter a valid URL")).toBeInTheDocument();
    expect(within(dialog).getByText("Name is required")).toBeInTheDocument();
    expect(mockUpdateApp).not.toHaveBeenCalled();
  });

  it("archives and unarchives an app after confirmation", async () => {
    const user = userEvent.setup();
    mockListApps.mockImplementation((_key: string, filters?: { include_archived?: boolean }) =>
      Promise.resolve(filters?.include_archived ? [WEB, makeApp({ id: "a3", name: "old-app", archived_at: "2026-01-01" })] : [WEB]),
    );
    renderSettings();
    await screen.findByText("allye-app");
    await user.click(screen.getByRole("button", { name: "Actions for allye-app" }));
    await user.click(await screen.findByRole("menuitem", { name: "Archive" }));
    let dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(mockArchiveApp).toHaveBeenCalledWith("ALY", "a1"));

    await user.click(screen.getByRole("switch", { name: "Show archived" }));
    await user.click(await screen.findByRole("button", { name: "Actions for old-app" }));
    await user.click(await screen.findByRole("menuitem", { name: "Unarchive" }));
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Unarchive" }));
    await waitFor(() => expect(mockUnarchiveApp).toHaveBeenCalledWith("ALY", "a3"));
  });

  it("danger zone archives the project after confirmation", async () => {
    const user = userEvent.setup();
    renderSettings();
    const zone = await screen.findByTestId("project-danger-zone");
    await user.click(within(zone).getByRole("button", { name: "Archive project" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(mockArchive).toHaveBeenCalledWith("ALY"));
    expect(within(zone).queryByRole("button", { name: /delete/i })).toBeNull();
  });

  it("shows the no-apps states", async () => {
    const user = userEvent.setup();
    mockListApps.mockResolvedValue([]);
    renderSettings();
    expect(await screen.findByText("No active apps")).toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "Show archived" }));
    expect(await screen.findByText("No apps")).toBeInTheDocument();
  });

  it("a rejected rename shows the mapped field message", async () => {
    const user = userEvent.setup();
    mockUpdate.mockRejectedValue(codedError(409, "PROJECT_NAME_TAKEN", "Name Taken already used"));
    renderSettings();
    const name = await screen.findByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Other");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("This name is already in use.")).toBeInTheDocument();
    expect(await screen.findByText("A project with that name already exists.")).toBeInTheDocument();
  });

  it("a taken app name shows the field error inside the drawer", async () => {
    const user = userEvent.setup();
    mockCreateApp.mockRejectedValue(codedError(409, "PROJECT_APP_NAME_TAKEN", "App name taken"));
    renderSettings();
    await screen.findByText("allye-api");
    await user.click(screen.getByRole("button", { name: "New app" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Name"), "allye-app");
    await user.click(within(dialog).getByRole("button", { name: "Create app" }));
    expect(await within(dialog).findByText("This name is already in use in this project.")).toBeInTheDocument();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("An app with that name already exists in this project.");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // ALY-292.2 (AC-04, D-03): an open app sheet with unsaved text holds the stale-chunk reload back.
  it("the app sheet is dirty work only while open with changed text", async () => {
    const user = userEvent.setup();
    const view = renderSettings();
    await screen.findByText("allye-api");
    expect(hasDirtyWork()).toBe(false);
    await user.click(screen.getByRole("button", { name: "New app" }));
    const dialog = await screen.findByRole("dialog");
    expect(hasDirtyWork()).toBe(false);
    const name = within(dialog).getByLabelText("Name");
    await user.type(name, "allye-mcp");
    expect(hasDirtyWork()).toBe(true);
    await user.clear(name);
    expect(hasDirtyWork()).toBe(false);
    await user.type(name, "again");
    expect(hasDirtyWork()).toBe(true);
    // Closing (after the discard confirmation) leaves the sheet mounted but closed: clean.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(hasDirtyWork()).toBe(false);
    await user.click(screen.getByRole("button", { name: "New app" }));
    await user.type(within(await screen.findByRole("dialog")).getByLabelText("Name"), "x");
    expect(hasDirtyWork()).toBe(true);
    view.unmount();
    expect(hasDirtyWork()).toBe(false);
  });

  it("PROJECT_ARCHIVED shows the message with its guidance", async () => {
    const user = userEvent.setup();
    mockUpdate.mockRejectedValue(codedError(409, "PROJECT_ARCHIVED", "Project is archived"));
    renderSettings();
    const name = await screen.findByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Other");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("This project is archived.")).toBeInTheDocument();
    expect(await screen.findByText("Unarchive it in Settings to make changes.")).toBeInTheDocument();
  });

  it("a failing apps list shows the empty state until ALY-84", async () => {
    mockListApps.mockRejectedValue(codedError(500, "INTERNAL", "boom"));
    renderSettings();
    expect(await screen.findByText("No active apps")).toBeInTheDocument();
  });

  it("uses the mobile layout below md with the same actions", async () => {
    setViewport(false);
    renderSettings();
    const root = (await screen.findByTestId("project-settings")).closest("[data-layout]");
    expect(root).toHaveAttribute("data-layout", "mobile");
    expect(await screen.findByRole("list", { name: "Apps" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New app" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Archive project" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

// The shared MarkdownField (ALY-135.2): the autosaved task notes ask for a controlled, optionally read-only editor
// without an Esc action; every other caller (the app description here, the comment composer) keeps the editor
// seeded once from `content`, editable.
describe("MarkdownField editor props", () => {
  it("gives the notes a controlled read-only editor with no Esc action and keeps the seed-once editor for other callers", async () => {
    render(<MarkdownField content="notes" onSave={() => undefined} hideFooter autoFocus={false} label="Notes" controlled readOnly />);
    const notes = await screen.findByRole("textbox", { name: "Notes" });
    expect(notes).toHaveAttribute("data-mode", "controlled");
    expect(notes).toHaveAttribute("readonly");
    expect(notes).toHaveAttribute("data-escape", "off");
    cleanup();

    render(<MarkdownField content="comment" onSave={() => undefined} onCancel={() => undefined} hideFooter label="Comment" />);
    const comment = await screen.findByRole("textbox", { name: "Comment" });
    expect(comment).toHaveAttribute("data-mode", "uncontrolled");
    expect(comment).not.toHaveAttribute("readonly");
    expect(comment).toHaveAttribute("data-escape", "on");
  });
});
