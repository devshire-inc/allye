import type { Editor as TiptapEditor } from "@tiptap/react";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider, toUserError } from "@v2/ui";
import { DRAFT_KEY_PREFIX, makeDraftMirror, resetLocalDraftsForTests } from "@/lib/local-drafts";
import { renderWithProviders } from "@/test/render";
import type { TSkill, TSkillRevision } from "@/types/skills.types";

import type { SkillDetailProps } from "../contracts";

// Skill detail, view mode (ALY-75.8). Real hooks over a mocked service.
// The lazy viewer is loaded before the tests, so that no wait for the body includes loading its module.
await import("@v2/patterns/editor/viewer/MarkdownViewer");

const viewport = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => viewport.desktop, useIsMobileBreakpoint: () => !viewport.desktop }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => !viewport.desktop }));
vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({
    permissions: ["skills:select"],
    teams: [{ id: "t1", name: "Team", role: "member" }],
    currentTeamId: "t1",
    team: { id: "t1", name: "Team" },
    tenant: { id: "t1" },
    user: { id: "u1", name: "Test" },
  }),
}));

const svc = vi.hoisted(() => ({ listRevisions: vi.fn() }));
vi.mock("@/services/skills.service", () => ({ skillsService: svc }));

import { SkillDetail } from "../SkillDetail";

// The real v2 editor over jsdom (as SkillContentField.editor.test.tsx): ProseMirror measures ranges; jsdom has no layout.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;
document.elementFromPoint = document.elementFromPoint ?? (() => null);
const SLOW = { timeout: 10_000 };
const liveEditor = (box: HTMLElement) => (box as HTMLElement & { editor?: TiptapEditor }).editor!;

const coded = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code, message } } },
  });

const skill = (over: Partial<TSkill> = {}): TSkill =>
  ({
    id: "s1",
    name: "Alpha skill",
    slug: "alpha-skill",
    description: "Alpha description",
    content: "---\nname: alpha\n---\n\n# Alpha body\n\nUse **tests**.",
    scope: "team",
    category: "testing",
    version: "1.2.0",
    authorId: "u1",
    owner: { id: "u1", name: "Bento" },
    isActive: true,
    sourceType: "custom",
    sourceRepo: null,
    sourcePath: null,
    sourceCommit: null,
    sourceUrl: null,
    importedAt: null,
    supportedAgents: [],
    createdAt: "2026-01-02T10:00:00Z",
    updatedAt: "2026-02-03T10:00:00Z",
    revisionId: "r2",
    capabilities: { view: true, edit: true, trash: true },
    ...over,
  }) as TSkill;

const rev = (over: Partial<TSkillRevision> & { id: string }): TSkillRevision =>
  ({
    status: "draft",
    originKind: "manual",
    revisionNumber: 1,
    content: "# Old body",
    createdAt: "2026-01-05T10:00:00Z",
    author: { id: "u1", name: "Ada" },
    ...over,
  }) as TSkillRevision;

const r1 = rev({ id: "r1", revisionNumber: 1, content: "---\nname: a\n---\n# First revision body" });
const r2 = rev({ id: "r2", revisionNumber: 2, content: "# Latest revision body" });

function props(over: Partial<SkillDetailProps> = {}): SkillDetailProps {
  return {
    skill: skill(),
    draft: { name: "Alpha skill", description: "", content: "", category: "testing", scope: "team" },
    saveState: "idle",
    isLoading: false,
    loadError: null,
    actionError: null,
    isMobile: false,
    contentDirty: false,
    onEdit: vi.fn(),
    onContentChange: vi.fn(),
    onContentSave: vi.fn().mockResolvedValue(true),
    onContentDiscard: vi.fn(),
    onBack: vi.fn(),
    onRetry: vi.fn(),
    onRestore: vi.fn().mockResolvedValue(undefined),
    onTrash: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

function show(p: SkillDetailProps) {
  return renderWithProviders(
    <ConfirmProvider>
      <div style={{ height: 600 }}>
        <SkillDetail {...p} />
      </div>
    </ConfirmProvider>,
  );
}

async function openHistory(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "History" }));
  // Desktop: a non-modal floating aside; phones: a sheet.
  return viewport.desktop ? screen.findByRole("complementary", { name: "History" }) : screen.findByRole("dialog", { name: "History" });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem("access_token", "token");
  resetLocalDraftsForTests();
  viewport.desktop = true;
  svc.listRevisions.mockResolvedValue([r2, r1]);
});

describe("SkillDetail sections (S15, S16)", () => {
  it("renders back, title, description, Scope/Category/Owner/Updated and the body without the front matter", async () => {
    const p = props();
    show(p);
    expect(screen.getByRole("heading", { name: /Alpha skill/ })).toBeInTheDocument();
    expect(await screen.findByText(/Alpha description/)).toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Properties" });
    expect(within(group).getByText("Team")).toBeInTheDocument();
    expect(within(group).getByText("Bento")).toBeInTheDocument();
    for (const label of ["Scope:", "Category:", "Owner:", "Updated:"]) expect(within(group).getByText(label)).toBeInTheDocument();
    // The viewer replaces the stand-in when its chunk arrives: an element found before that can be gone after it.
    await waitFor(() => expect(screen.getByRole("heading", { name: "Alpha body" })).toBeInTheDocument());
    expect(screen.queryByText(/name: alpha/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to skills" }));
    expect(p.onBack).toHaveBeenCalledTimes(1);
  });

  it("More menu Details toggles slug, version, source and created; falls back to Unversioned and Custom", async () => {
    const user = userEvent.setup();
    show(props({ skill: skill({ version: undefined as unknown as string, sourceType: undefined as unknown as TSkill["sourceType"] }) }));
    expect(screen.queryByText("alpha-skill")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More skill actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Details" }));
    const panel = await screen.findByRole("complementary", { name: "Details" });
    expect(within(panel).getByText("alpha-skill")).toBeInTheDocument();
    expect(within(panel).getByText("Unversioned")).toBeInTheDocument();
    expect(within(panel).getByText("Custom")).toBeInTheDocument();
    expect(within(panel).getByText("Jan 2, 2026")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More skill actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Details" }));
    expect(screen.queryByRole("complementary", { name: "Details" })).not.toBeInTheDocument();
  });

  it("shows the loading state while there is no skill and the empty state without one", () => {
    const { unmount } = show(props({ skill: null, isLoading: true }));
    expect(screen.getByLabelText("Loading skill")).toBeInTheDocument();
    unmount();
    show(props({ skill: null }));
    expect(screen.getByText("No skill selected")).toBeInTheDocument();
  });
});

describe("SkillDetail empty instructions (QA-029)", () => {
  it.each([["empty", ""], ["whitespace-only", "  \n\t "]])("editors get the editor with its placeholder, no empty state and no Start writing step, when the content is %s", async (_label, content) => {
    show(props({ skill: skill({ content, description: "" }) }));
    expect(await screen.findByRole("textbox", {}, SLOW)).toBeInTheDocument();
    expect(screen.queryByText("This skill has no instructions yet.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start writing" })).not.toBeInTheDocument();
  });

  it("hides Start writing without edit rights", () => {
    show(props({ skill: skill({ content: "", description: "", capabilities: { view: true } }) }));
    expect(screen.getByText("This skill has no instructions yet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start writing" })).not.toBeInTheDocument();
  });

});

describe("SkillDetail load errors (SE3, SE4)", () => {
  it("shows the server message and Retry when the load failed and nothing is loaded", async () => {
    const p = props({ skill: null, loadError: toUserError(coded(404, "SKILL_DOWN", "Skills service is down")) });
    show(p);
    expect(await screen.findByText(/Skills service is down/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("keeps the last loaded version under a refresh banner with Retry and the server message", async () => {
    const p = props({ loadError: toUserError(coded(409, "STALE", "Refresh failed upstream")) });
    show(p);
    expect(screen.getByText(/Could not refresh this skill/)).toBeInTheDocument();
    expect(screen.getByText(/Refresh failed upstream/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Alpha skill/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });
});

describe("SkillDetail Edit details (S20)", () => {
  it("shows Edit details (never a plain Edit step) from the loaded capabilities and calls onEdit", async () => {
    const p = props();
    show(p);
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit details" }));
    expect(p.onEdit).toHaveBeenCalledTimes(1);
  });

});

describe("SkillDetail History (S17-S19, SE5, SE7)", () => {
  it("lists revisions with the Latest badge, author and no Restore on the latest", async () => {
    const user = userEvent.setup();
    show(props());
    const dialog = await openHistory(user);
    const items = await within(dialog).findAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText("Revision 2")).toBeInTheDocument();
    expect(within(items[0]!).getByText("Latest")).toBeInTheDocument();
    expect(within(items[0]!).queryByRole("button", { name: /Restore/ })).not.toBeInTheDocument();
    expect(within(items[1]!).getByText(/Ada/)).toBeInTheDocument();
    expect(within(items[1]!).getByRole("button", { name: /Restore/ })).toBeInTheDocument();
  });

  it("is not gated: a skill without edit capability still opens History, without Restore", async () => {
    const user = userEvent.setup();
    show(props({ skill: skill({ capabilities: { view: true } }) }));
    const dialog = await openHistory(user);
    await within(dialog).findAllByRole("listitem");
    expect(within(dialog).queryByRole("button", { name: /Restore/ })).not.toBeInTheDocument();
  });

  it("shows loading, then an error with the server message and Retry", async () => {
    const user = userEvent.setup();
    let calls = 0;
    svc.listRevisions.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw coded(403, "HIST", "History backend failed");
      return [r2, r1];
    });
    show(props());
    const dialog = await openHistory(user);
    expect(await within(dialog).findByText(/History backend failed/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Retry" }));
    expect(await within(dialog).findAllByRole("listitem")).toHaveLength(2);
  });

  it("previews a revision with its front matter stripped, then goes back to current", async () => {
    const user = userEvent.setup();
    show(props());
    const dialog = await openHistory(user);
    const items = await within(dialog).findAllByRole("listitem");
    await user.click(within(items[1]!).getByRole("button", { name: "Preview" }));
    const banner = await screen.findByRole("status", { name: "Previewing revision" });
    expect(banner).toHaveTextContent("Previewing revision 1");
    expect(await screen.findByRole("heading", { name: "First revision body" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Alpha body" })).not.toBeInTheDocument();
    expect(screen.queryByText(/name: a$/m)).not.toBeInTheDocument();
    await user.click(within(banner).getByRole("button", { name: "Back to current" }));
    expect(await screen.findByRole("heading", { name: "Alpha body" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Previewing revision" })).not.toBeInTheDocument();
  });

  it("restores a revision through onRestore with that revision", async () => {
    const user = userEvent.setup();
    const p = props();
    show(p);
    const dialog = await openHistory(user);
    const items = await within(dialog).findAllByRole("listitem");
    await user.click(within(items[1]!).getByRole("button", { name: /Restore/ }));
    await waitFor(() => expect(p.onRestore).toHaveBeenCalledTimes(1));
    expect(p.onRestore).toHaveBeenCalledWith(expect.objectContaining({ id: "r1" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the conflict reason of a rejected restore (AC-13)", async () => {
    const user = userEvent.setup();
    const p = props({ onRestore: vi.fn().mockRejectedValue(toUserError(coded(409, "REVISION_BLOCKED", "Revision is blocked by a pending release"))) });
    show(p);
    const dialog = await openHistory(user);
    const items = await within(dialog).findAllByRole("listitem");
    await user.click(within(items[1]!).getByRole("button", { name: /Restore/ }));
    expect(await screen.findByText(/Revision is blocked by a pending release/)).toBeInTheDocument();
  });

});

describe("SkillDetail trash (S21, SE8)", () => {
  async function openTrash(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "More skill actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    return screen.findByRole("alertdialog");
  }

  it("asks for confirmation and calls onTrash on confirm", async () => {
    const user = userEvent.setup();
    const p = props();
    show(p);
    const dialog = await openTrash(user);
    expect(dialog).toHaveTextContent("Alpha skill");
    await user.click(within(dialog).getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(p.onTrash).toHaveBeenCalledTimes(1));
  });

  it("shows the server message inline when onTrash rejects", async () => {
    const user = userEvent.setup();
    const p = props({ onTrash: vi.fn().mockRejectedValue(toUserError(coded(409, "SKILL_IN_USE", "Skill is distributed and cannot be trashed"))) });
    show(p);
    const dialog = await openTrash(user);
    await user.click(within(dialog).getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText(/Skill is distributed and cannot be trashed/)).toBeInTheDocument();
  });

  it("hides Move to trash without the trash capability", async () => {
    const user = userEvent.setup();
    show(props({ skill: skill({ capabilities: { view: true, edit: true } }) }));
    await user.click(screen.getByRole("button", { name: "More skill actions" }));
    expect(await screen.findByRole("menuitem", { name: "Details" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Move to trash" })).not.toBeInTheDocument();
  });
});

describe("SkillDetail strict markdown (untrusted content)", () => {
  const HOSTILE =
    '# Hostile\n\n<img src="http://evil/x.png" onerror="alert(1)">\n\n<script>alert(1)</script>\n\n![pic](http://evil/z.png)\n\n[click](javascript:alert(1))\n\n<a href="javascript:alert(2)">raw</a>\n\nplain';

  function expectInert(root: HTMLElement) {
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("[onerror]")).toBeNull();
    expect(root.querySelector('a[href^="javascript:" i]')).toBeNull();
  }

  it("renders a hostile skill body inert", async () => {
    const { container } = show(props({ skill: skill({ content: HOSTILE, description: "<img src=x onerror=alert(3)>" }) }));
    await screen.findByRole("heading", { name: "Hostile" });
    expectInert(container);
    expectInert(document.body);
  });

  it("renders a hostile revision preview inert", async () => {
    const user = userEvent.setup();
    svc.listRevisions.mockResolvedValue([r2, rev({ id: "rx", revisionNumber: 7, content: HOSTILE })]);
    show(props());
    const dialog = await openHistory(user);
    const items = await within(dialog).findAllByRole("listitem");
    await user.click(within(items[1]!).getByRole("button", { name: "Preview" }));
    await screen.findByRole("heading", { name: "Hostile" });
    expectInert(document.body);
  });
});

describe("SkillDetail on a phone", () => {
  beforeEach(() => {
    viewport.desktop = false;
  });

  it("opens Details as a sheet", async () => {
    const user = userEvent.setup();
    show(props({ isMobile: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More skill actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Details" }));
    const details = await screen.findByRole("dialog", { name: /Details/ });
    expect(within(details).getByText("alpha-skill")).toBeInTheDocument();
  });

  it("opens History as a sheet", async () => {
    const user = userEvent.setup();
    show(props({ isMobile: true }));
    const history = await openHistory(user);
    expect(await within(history).findAllByRole("listitem")).toHaveLength(2);
  });
});

// Editing in place (ALY-133.5; AC-03, AC-08, BR-01..BR-03, D-02..D-05, NFR-02).
const FRONT = "---\nname: alpha\n---\n\n";
const editorBox = () => screen.findByRole("textbox", {}, SLOW);

describe("SkillDetail edits the body in place (AC-03)", () => {
  it("renders the body as the editor with the description as a lead paragraph above it and no front matter", async () => {
    show(props());
    const box = await editorBox();
    expect(box).toHaveTextContent("Alpha body");
    expect(box).not.toHaveTextContent("name: alpha");
    const lead = screen.getByText("Alpha description");
    expect(lead.tagName).toBe("P");
    expect(lead.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box).not.toHaveFocus();
  });

  it("shows no Save or Discard while clean, and mounting the editor reports no change (no dirty from normalization)", async () => {
    const p = props({ skill: skill({ content: `${FRONT}# Title\n\n* a\n* b\n` }) });
    show(p);
    await editorBox();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    expect(p.onContentChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Save version" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Discard" })).not.toBeInTheDocument();
  });

  it("an edit reports the package Markdown with the front matter kept byte for byte", async () => {
    const p = props({ skill: skill({ content: `${FRONT}Text\n` }) });
    show(p);
    const editor = liveEditor(await editorBox());
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "!");
    });
    await waitFor(() => expect(p.onContentChange).toHaveBeenCalledWith(`${FRONT}Text!\n`));
  });

  it("shows Save and Discard only while dirty, over the workspace draft, and calls the intents", async () => {
    const p = props({ contentDirty: true, draft: { name: "Alpha skill", description: "", content: `${FRONT}# Draft heading\n`, category: "testing", scope: "team" } });
    show(p);
    expect(await editorBox()).toHaveTextContent("Draft heading");
    expect(screen.getByRole("button", { name: "Edit details" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Save version" }));
    expect(p.onContentSave).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(p.onContentDiscard).toHaveBeenCalledTimes(1);
  });
});

describe("SkillDetail permission matrix (gate x preview; BR-02, AC-08)", () => {
  const cases: Array<[string, boolean, boolean, boolean]> = [
    // label, gate allowed, revision preview open, expects the editor
    ["gate and no preview", true, false, true],
    ["gate and a preview", true, true, false],
    ["no gate and no preview", false, false, false],
    ["no gate and a preview", false, true, false],
  ];
  it.each(cases)("%s", async (_label, allowed, previewing, editor) => {
    const user = userEvent.setup();
    show(props({ skill: skill({ capabilities: { view: true, edit: allowed, trash: true } }) }));
    if (previewing) {
      await openHistory(user);
      await user.click((await screen.findAllByRole("button", { name: /Preview/ }))[0]!);
      await screen.findByRole("status", { name: "Previewing revision" });
    }
    await screen.findByRole("heading", { name: /Alpha skill/ });
    if (editor) await editorBox();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByRole("textbox") !== null).toBe(editor);
    expect(screen.queryByRole("button", { name: "Edit details" }) !== null).toBe(allowed);
  });

  it("a previewed revision is the strict read-only view and hides Save and Discard", async () => {
    const user = userEvent.setup();
    show(props({ contentDirty: true, draft: { name: "Alpha skill", description: "", content: "# Unsaved", category: "testing", scope: "team" } }));
    await openHistory(user);
    await user.click((await screen.findAllByRole("button", { name: /Preview/ }))[0]!);
    await screen.findByRole("status", { name: "Previewing revision" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save version" })).not.toBeInTheDocument();
    expect(screen.queryByText("Not published")).not.toBeInTheDocument();
    expect(screen.queryByText("Draft saved on this device")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).not.toBeInTheDocument();
  });
});

describe("SkillDetail loses access mid-edit (BR-03, AC-08)", () => {
  const dirtyDraft = { name: "Alpha skill", description: "", content: `${FRONT}# Unsaved words\n`, category: "testing" as const, scope: "team" as const };

  it("turns read-only at once when the gate goes away: the unsaved text stays, nothing can be saved", async () => {
    const p = props({ contentDirty: true, draft: dirtyDraft });
    const { rerender } = show(p);
    await editorBox();
    rerender(
      <ConfirmProvider>
        <SkillDetail {...p} skill={skill({ capabilities: { view: true, edit: false } })} />
      </ConfirmProvider>,
    );
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
    expect(await screen.findByRole("heading", { name: "Unsaved words" })).toBeInTheDocument();
    expect(screen.getByText("You no longer have access")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save version" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Discard" })).toBeEnabled();
    expect(p.onContentSave).not.toHaveBeenCalled();
  });

  it("a 403 on save keeps the text and turns the document read-only", async () => {
    const forbidden = Object.assign(new Error("Forbidden"), { status: 403, title: "Forbidden" });
    const p = props({ contentDirty: true, draft: dirtyDraft, onContentSave: vi.fn().mockRejectedValue(forbidden) });
    show(p);
    await editorBox();
    await userEvent.click(screen.getByRole("button", { name: "Save version" }));
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
    expect(await screen.findByRole("heading", { name: "Unsaved words" })).toBeInTheDocument();
    expect(screen.getByText("You no longer have access")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save version" })).toBeDisabled();
  });

});

describe("SkillDetail while the content is unsaved or saving (BR-06, NFR-02)", () => {
  const draft = { name: "Alpha skill", description: "", content: `${FRONT}# Unsaved words\n`, category: "testing" as const, scope: "team" as const };

  it("a pending save makes the document read-only: nothing can be typed, the text stays on screen", async () => {
    const p = props({ contentDirty: true, draft, saveState: "saving" });
    show(p);
    expect(await screen.findByRole("heading", { name: "Unsaved words" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(p.onContentChange).not.toHaveBeenCalled();
  });

  it("Move to trash is disabled and Restore is not offered while the body is dirty", async () => {
    const user = userEvent.setup();
    show(props({ contentDirty: true, draft }));
    await user.click(screen.getByRole("button", { name: "More skill actions" }));
    expect(await screen.findByRole("menuitem", { name: "Move to trash" })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await openHistory(user);
    await screen.findAllByRole("button", { name: /Preview/ });
    expect(screen.queryByRole("button", { name: /Restore revision/ })).not.toBeInTheDocument();
  });
});

// Local draft around the detail (ALY-140.3; AC-01, AC-03, AC-07, AC-08, BR-07): a real stored copy, so the absences are not vacuous.
describe("SkillDetail with a stored device draft", () => {
  const scope = (entity: string) => ({ tenant: "t1", user: "u1", team: "t1", entity, field: "content", kind: "skill" as const });
  const keyOf = (entity: string) => `${DRAFT_KEY_PREFIX}t1:u1:t1:${entity}:content`;
  const draftWith = (content: string) => ({ name: "Alpha skill", description: "", content, category: "testing" as const, scope: "team" as const });

  it("a previewed revision hides the banner, the marks and Save version, and leaves the stored copy untouched", async () => {
    const user = userEvent.setup();
    const base = skill().updatedAt;
    expect(makeDraftMirror(scope("s1")).write("# Unsaved", base)).toBe(true);
    const before = localStorage.getItem(keyOf("s1"));
    show(props({ contentDirty: true, draft: draftWith(`${FRONT}# Unsaved\n`) }));
    expect(await screen.findByRole("group", { name: "Unsaved copy" })).toBeInTheDocument();
    expect(screen.getByText("Not published")).toBeInTheDocument();
    await openHistory(user);
    await user.click((await screen.findAllByRole("button", { name: /Preview/ }))[0]!);
    await screen.findByRole("status", { name: "Previewing revision" });
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).not.toBeInTheDocument();
    expect(screen.queryByText("Not published")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save version" })).not.toBeInTheDocument();
    expect(localStorage.getItem(keyOf("s1"))).toBe(before);
  });

  it("losing the gate mid-edit writes nothing more and keeps the stored text, Discard and Not published", async () => {
    const p = props();
    const view = show(p);
    const again = (over: Partial<SkillDetailProps>) =>
      view.rerender(
        <ConfirmProvider>
          <div style={{ height: 600 }}>
            <SkillDetail {...p} {...over} />
          </div>
        </ConfirmProvider>,
      );
    again({ contentDirty: true, draft: draftWith(`${FRONT}# Words A\n`) });
    await waitFor(() => expect(JSON.parse(localStorage.getItem(keyOf("s1")) ?? "null")?.text).toBe("# Words A\n"));
    const before = localStorage.getItem(keyOf("s1"));
    again({ skill: skill({ capabilities: { view: true, edit: false } }), contentDirty: true, draft: draftWith(`${FRONT}# Words B\n`) });
    await screen.findByText("You no longer have access");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(localStorage.getItem(keyOf("s1"))).toBe(before);
    expect(screen.getByText("Not published")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discard" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Save version" })).toBeDisabled();
  });

  it("a 403 on save keeps the stored copy and sends nothing more", async () => {
    const forbidden = Object.assign(new Error("Forbidden"), { status: 403, title: "Forbidden" });
    const p = props({ onContentSave: vi.fn().mockRejectedValue(forbidden) });
    const view = show(p);
    view.rerender(
      <ConfirmProvider>
        <div style={{ height: 600 }}>
          <SkillDetail {...p} contentDirty draft={draftWith(`${FRONT}# Words A\n`)} />
        </div>
      </ConfirmProvider>,
    );
    await waitFor(() => expect(localStorage.getItem(keyOf("s1"))).not.toBeNull());
    const before = localStorage.getItem(keyOf("s1"));
    await userEvent.click(await screen.findByRole("button", { name: "Save version" }));
    await screen.findByText("You no longer have access");
    expect(p.onContentSave).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(keyOf("s1"))).toBe(before);
  });

  it("another skill does not inherit the draft of the previous one", async () => {
    const p = props();
    const view = show(p);
    const again = (over: Partial<SkillDetailProps>) =>
      view.rerender(
        <ConfirmProvider>
          <div style={{ height: 600 }}>
            <SkillDetail {...p} {...over} />
          </div>
        </ConfirmProvider>,
      );
    again({ contentDirty: true, draft: draftWith(`${FRONT}# Words A\n`) });
    await waitFor(() => expect(localStorage.getItem(keyOf("s1"))).not.toBeNull());
    const before = localStorage.getItem(keyOf("s1"));
    again({ skill: skill({ id: "s2", name: "Beta skill", content: "# Beta body\n" }), contentDirty: false });
    await screen.findByRole("heading", { name: /Beta skill/ });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).not.toBeInTheDocument();
    expect(screen.queryByText("Not published")).not.toBeInTheDocument();
    expect(localStorage.getItem(keyOf("s2"))).toBeNull();
    expect(localStorage.getItem(keyOf("s1"))).toBe(before);
  });

  it("a save that resolves false (nothing was sent) keeps the device draft", async () => {
    const p = props({ contentDirty: true, draft: draftWith(`${FRONT}# Words A\n`), onContentSave: vi.fn().mockResolvedValue(false) });
    expect(makeDraftMirror(scope("s1")).write("# Words A\n", skill().updatedAt)).toBe(true);
    show(p);
    const banner = await screen.findByRole("group", { name: "Unsaved copy" });
    await userEvent.click(within(banner).getByRole("button", { name: "Restore unsaved copy" }));
    const before = localStorage.getItem(keyOf("s1"));
    await userEvent.click(await screen.findByRole("button", { name: "Save version" }));
    await waitFor(() => expect(p.onContentSave).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem(keyOf("s1"))).toBe(before);
  });
});
