import type { Editor as TiptapEditor } from "@tiptap/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { renderWithProviders } from "@/test/render";
import { createTestQueryClient } from "@/test/query-client";
import { AxiosError } from "axios";

import { MemoryForm } from "../MemoryDetail/MemoryForm";
import { MemoryReader } from "../MemoryReader";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
const svc = vi.hoisted(() => ({ getById: vi.fn(), update: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
vi.mock("@/services/memory-graph.service", () => ({
  memoryGraphService: { getRelations: vi.fn().mockResolvedValue({ memoryId: "m", outgoing: [], incoming: [] }) },
}));

// The memory edit form over the REAL v2 Editor (ALY-75.10): opening never reports dirty, a real edit does.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;
document.elementFromPoint = document.elementFromPoint ?? (() => null);

beforeAll(() => import("@v2/patterns/editor/Editor"), 20_000);
const SLOW = { timeout: 10_000 };

const initial = { title: "T", content: "# Heading\n\nBody text\n", tags: "a", importance: "medium" as const };

describe("MemoryForm with the real editor", () => {
  it("opening a memory is not dirty (editor normalization is not an edit); typing is", async () => {
    const onDirtyChange = vi.fn();
    render(
      <ConfirmProvider>
        <MemoryForm initial={initial} submitLabel="Save" mobile={false} onSubmit={async () => undefined} onCancel={() => undefined} onDirtyChange={onDirtyChange} />
      </ConfirmProvider>,
    );
    const box = await screen.findByRole("textbox", { name: "Content" }, SLOW);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(onDirtyChange.mock.calls.every(([dirty]) => dirty === false)).toBe(true);
    const editor = (box as HTMLElement & { editor?: TiptapEditor }).editor!;
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "!");
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });
  it("renders a remote image as inert alt text (no <img>) and keeps the image markdown on an unrelated edit", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <ConfirmProvider>
        <MemoryForm initial={{ ...initial, content: "![x](https://evil.example/p.png)\n" }} submitLabel="Save" mobile={false} onSubmit={onSubmit} onCancel={() => undefined} />
      </ConfirmProvider>,
    );
    const box = await screen.findByRole("textbox", { name: "Content" }, SLOW);
    await screen.findByRole("img", { name: "x" }, SLOW);
    expect(box.querySelector("img")).toBeNull();
    expect(box.querySelector("[src]")).toBeNull();
    const editor = (box as HTMLElement & { editor?: TiptapEditor }).editor!;
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "!");
    });
    await act(async () => {
      screen.getByRole("button", { name: "Save" }).click();
    });
    expect(onSubmit).toHaveBeenCalled();
    expect(JSON.stringify(onSubmit.mock.calls.at(-1))).toContain("![x](https://evil.example/p.png)");
  });
});

describe("MemoryForm without the content field (ALY-133.4, BR-05, D-04)", () => {
  it("shows title, tags and importance only and submits without validating the content", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <ConfirmProvider>
        <MemoryForm withMeta hideContent initial={{ ...initial, content: "" }} submitLabel="Save" mobile={false} onSubmit={onSubmit} onCancel={() => undefined} />
      </ConfirmProvider>,
    );
    expect(screen.getByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Content" })).toBeNull();
    await act(async () => {
      screen.getByRole("button", { name: "Save" }).click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Content is required")).toBeNull();
  });
});

// ---- The reader article over the REAL editor (ALY-133.4, ALY-135.3 autosave; the stub is controlled, the real editor is not) ----
const ID = "11111111-1111-4111-8111-111111111111";
const LOADED_AT = "2026-02-01T12:00:00.000Z";
const stored = (content: string, over: Record<string, unknown> = {}) => ({
  id: ID, title: "Alpha", content, tags: [], importance: "high", status: "active", accessCount: 1,
  createdAt: "2026-01-02T12:00:00Z", updatedAt: LOADED_AT, owned: true, ...over,
});
const forbidden403 = () =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 403, statusText: "", headers: {}, config: {} as never, data: { error: { message: "Forbidden" } },
  });
const as = (role: Parameters<typeof roleAuth>[0]) => {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "T" } };
};
const chip = () => document.querySelector<HTMLElement>("[data-save-state] [role='status']");

function Reader({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  return (
    <ConfirmProvider>
      <MemoryReader
        state={{} as never} mobile={false} setState={vi.fn()} memoryId={ID} creating={false} inList onSelect={vi.fn()} onClose={vi.fn()}
        onDirtyChange={onDirtyChange}
      />
    </ConfirmProvider>
  );
}

async function mountReal(content: string, options: { role?: Parameters<typeof roleAuth>[0]; onDirtyChange?: (dirty: boolean) => void } = {}) {
  as(options.role ?? "admin");
  svc.getById.mockReset();
  svc.update.mockReset();
  svc.getById.mockResolvedValue(stored(content));
  const client = createTestQueryClient();
  const view = renderWithProviders(<Reader onDirtyChange={options.onDirtyChange} />, { queryClient: client });
  const box = await screen.findByRole("textbox", { name: "Content" }, SLOW);
  const editor = (box as HTMLElement & { editor?: TiptapEditor }).editor!;
  await waitFor(() => expect(editor.isInitialized).toBe(true));
  await act(async () => undefined);
  return { view, client, box, editor };
}

const type = (editor: TiptapEditor, text = "!") =>
  act(() => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  });
/** Cmd/Ctrl+S: the autosave engine sends now instead of after the 1.5 s pause. */
const saveNow = () =>
  act(() => {
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  });
const currentEditor = () => (screen.getByRole("textbox", { name: "Content" }) as HTMLElement & { editor?: TiptapEditor }).editor!;
const refetch = async (client: ReturnType<typeof createTestQueryClient>, content: string, over: Record<string, unknown> = {}) => {
  const calls = svc.getById.mock.calls.length;
  svc.getById.mockResolvedValue(stored(content, over));
  await act(async () => {
    await client.invalidateQueries();
  });
  await waitFor(() => expect(svc.getById.mock.calls.length).toBeGreaterThan(calls));
  await act(async () => undefined);
};

describe("MemoryReader article over the REAL editor (ALY-133.4, ALY-135.3 autosave, AC-03, AC-06, NFR-02)", () => {
  it("opens clean and unfocused; a real edit is reported unsaved and autosaves with If-Match; images stay inert", async () => {
    const onDirtyChange = vi.fn();
    const { box, editor } = await mountReal("# Heading\n\n![x](https://evil.example/p.png)\n", { onDirtyChange });
    await screen.findByRole("img", { name: "x" }, SLOW);
    expect(box).not.toHaveFocus();
    expect(box.querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(onDirtyChange.mock.calls.every(([dirty]) => dirty === false)).toBe(true);
    svc.update.mockResolvedValue(stored("saved", { updatedAt: "2026-02-01T12:05:00.000Z" }));
    type(editor);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    saveNow();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update.mock.calls[0]!.slice(1)).toEqual([{ content: expect.stringContaining("!") }, LOADED_AT, "high"]);
    expect(svc.update.mock.calls[0]![1]).toEqual({ content: expect.stringContaining("![x](https://evil.example/p.png)") });
  });

  it.each([
    ["empty", ""],
    ["no trailing newline", "Plain text"],
    ["trailing newline", "Plain text\n"],
    ["star list markers", "* one\n* two\n"],
    ["a table", "| a | b |\n| --- | --- |\n| 1 | 2 |\n"],
    ["a code fence", "```js\nconst a = 1;\n```\n"],
    ["entities", "AT&amp;T &lt;tag&gt; &copy; 2026\n"],
    ["a long line", `${"word ".repeat(400)}end\n`],
    ["nested emphasis and links", "**bold _and italic_** and [a link](https://example.com)\n\n1. first\n2. second\n"],
  ])("mounting %s never reports unsaved and sends nothing", async (_label, content) => {
    const onDirtyChange = vi.fn();
    await mountReal(content, { onDirtyChange });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    saveNow();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(onDirtyChange.mock.calls.filter(([dirty]) => dirty === true)).toEqual([]);
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("never re-seeds while typing: a refetch with newer server content leaves the editor text alone", async () => {
    const onDirtyChange = vi.fn();
    const { client, editor } = await mountReal("Original body\n", { onDirtyChange });
    svc.update.mockReturnValue(new Promise(() => undefined));
    type(editor, " typed");
    await refetch(client, "Changed elsewhere\n", { updatedAt: "2026-02-01T12:10:00.000Z" });
    expect(currentEditor()).toBe(editor);
    expect(editor.getText()).toContain("typed");
    expect(editor.getText()).not.toContain("Changed elsewhere");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });

  it("reverting to the saved text, or adding only trailing whitespace, is not unsaved and sends nothing", async () => {
    const onDirtyChange = vi.fn();
    const { editor } = await mountReal("Saved text\n", { onDirtyChange });
    const end = editor.state.doc.content.size - 1;
    type(editor, "!");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    act(() => {
      editor.commands.deleteRange({ from: end, to: end + 1 });
    });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    type(editor, "   ");
    saveNow();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("goes read-only on the live editor when the gate is lost: typing changes nothing and the text is kept", async () => {
    const { view, editor } = await mountReal("Saved text\n");
    type(editor, "!");
    as("viewer");
    view.rerender(<Reader />);
    await waitFor(() => expect(editor.isEditable).toBe(false));
    expect(currentEditor()).toBe(editor);
    const before = editor.getText();
    await userEvent.setup().type(screen.getByRole("textbox", { name: "Content" }), "zzz");
    expect(editor.getText()).toBe(before);
    expect(before).toContain("!");
    expect(chip()).toHaveTextContent("You no longer have access");
    saveNow();
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("goes read-only on the live editor when ownership is lost (server refetch)", async () => {
    const { client, editor } = await mountReal("Saved text\n");
    type(editor, "!");
    await refetch(client, "Saved text\n", { owned: false });
    await waitFor(() => expect(editor.isEditable).toBe(false));
    expect(editor.getText()).toContain("!");
    expect(chip()).toHaveTextContent("You no longer have access");
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("stays editable while a save is pending (no keystroke lost), and a 403 keeps the text and turns it read-only", async () => {
    const { editor } = await mountReal("Saved text\n");
    let reject: (error: unknown) => void = () => undefined;
    svc.update.mockReturnValue(new Promise((_resolve, rejectFn) => { reject = rejectFn; }));
    type(editor, "!");
    saveNow();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(editor.isEditable).toBe(true);
    type(editor, "?");
    expect(editor.getText()).toContain("!?");
    await act(async () => {
      reject(forbidden403());
    });
    await waitFor(() => expect(chip()).toHaveTextContent("You no longer have access"));
    await waitFor(() => expect(editor.isEditable).toBe(false));
    expect(editor.getText()).toContain("!?");
    expect(svc.update).toHaveBeenCalledTimes(1);
  });

  it("a conflict leaves the live editor editable with the typed text", async () => {
    const { editor } = await mountReal("Saved text\n");
    svc.update.mockRejectedValue(Object.assign(new Error("conflict"), { name: "ConflictError", remoteUpdatedAt: "2026-02-01T12:10:00.000Z" }));
    type(editor, "!");
    saveNow();
    expect(await screen.findByRole("region", { name: "Save conflict" })).toBeInTheDocument();
    await waitFor(() => expect(editor.isEditable).toBe(true));
    expect(editor.getText()).toContain("!");
  });

  it("Take theirs re-seeds the live editor with their text", async () => {
    const { editor } = await mountReal("Saved text\n");
    svc.update.mockRejectedValue(Object.assign(new Error("conflict"), { name: "ConflictError", remoteUpdatedAt: "2026-02-01T12:10:00.000Z" }));
    type(editor, " mine");
    saveNow();
    const panel = await screen.findByRole("region", { name: "Save conflict" });
    svc.getById.mockResolvedValue(stored("Their text\n", { updatedAt: "2026-02-01T12:10:00.000Z" }));
    await userEvent.setup().click(within(panel).getByRole("button", { name: "Take their version" }));
    await waitFor(() => expect(currentEditor()).not.toBe(editor));
    await waitFor(() => expect(currentEditor().getText()).toBe("Their text"));
    expect(screen.queryByRole("region", { name: "Save conflict" })).toBeNull();
  });

  it("autosave sends the markdown, then the saved text is not unsaved again and the editor stays editable", async () => {
    const onDirtyChange = vi.fn();
    const { editor } = await mountReal("* one\n* two\n", { onDirtyChange });
    svc.update.mockResolvedValue(stored("saved", { updatedAt: "2026-02-01T12:05:00.000Z" }));
    type(editor, "!");
    saveNow();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update.mock.calls[0]![1]).toEqual({ content: expect.stringContaining("!") });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(editor.isEditable).toBe(true);
  });
});
