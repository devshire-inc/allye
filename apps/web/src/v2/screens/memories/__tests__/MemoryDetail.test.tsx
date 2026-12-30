import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { drainVirtualizer, installMatchMedia, installViewport } from "@v2/ui/__tests__/virtual-viewport";
import { renderWithProviders } from "@/test/render";
import type { TMemory } from "@/types/memory.types";

vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));

// The Composer and the draft logic, over the real mutation hooks with mocked services.
// The reader's own flows are in MemoryReader.test.tsx.
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));

const svc = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  getTags: vi.fn(),
  getStats: vi.fn(),
}));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

import { MemoryCreate } from "../MemoryCreate";
import { useMemoryMutations } from "../use-memory-mutations";

const coded = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code, message } } },
  });

const memory = (over: Partial<TMemory> & { id: string; title: string }): TMemory => ({
  content: `${over.title} body`,
  tags: [],
  importance: "medium",
  status: "active",
  accessCount: 0,
  createdAt: "2026-01-02T12:00:00Z",
  updatedAt: "2026-01-03T12:00:00Z",
  ...over,
});

const beta = memory({ id: "m2", title: "Beta snippet", tags: ["snippet"], importance: "low", updatedAt: "2026-03-01T00:00:00Z" });

let restoreViewport: () => void;
let restoreMedia: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  restoreViewport?.();
  restoreMedia?.();
  restoreViewport = installViewport({ height: 800, width: 1000 });
  restoreMedia = installMatchMedia(false).restore;
  svc.getTags.mockResolvedValue([]);
  svc.create.mockImplementation(async (data: Partial<TMemory>) => ({ ...beta, ...data, id: "new" }));
});
afterAll(async () => {
  await drainVirtualizer();
});

describe("create through the Composer (M2, M3, M4, M5, ME8)", () => {
  function Create({ onClose = vi.fn() }: { onClose?: () => void }) {
    const { create } = useMemoryMutations();
    return <MemoryCreate open onCreate={(input) => create(input)} onClose={onClose} />;
  }
  async function openCreate(onClose?: () => void) {
    renderWithProviders(
      <ConfirmProvider>
        <Create onClose={onClose} />
      </ConfirmProvider>,
    );
    return screen.findByRole("dialog");
  }
  const save = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: /^Save memory/ });

  it("creates with title, content and tags, and the composer has no importance select (AC-05, BR-03)", async () => {
    const user = userEvent.setup();
    const dialog = await openCreate();
    expect(within(dialog).queryByRole("radio", { name: "medium" })).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Importance")).not.toBeInTheDocument();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Fresh note");
    await user.type(within(dialog).getByRole("textbox", { name: "Content" }), "Body text");
    await user.type(within(dialog).getByRole("textbox", { name: "Tags" }), "decision, api");
    await user.click(save(dialog));
    await waitFor(() => expect(svc.create).toHaveBeenCalledWith({ title: "Fresh note", content: "Body text", tags: ["decision", "api"] }));
  });

  it("the create form shows the title and content placeholders (M7)", async () => {
    const dialog = await openCreate();
    expect(await within(dialog).findByPlaceholderText("Memory title...")).toBeInTheDocument();
    expect(await within(dialog).findByPlaceholderText("Content (markdown)…")).toBeInTheDocument();
  });

  it("M3: missing title, content and tags are reported under their fields and nothing is sent", async () => {
    const user = userEvent.setup();
    const dialog = await openCreate();
    await user.click(save(dialog));
    expect(await within(dialog).findByText("Title is required")).toBeInTheDocument();
    expect(within(dialog).getByText("Content is required")).toBeInTheDocument();
    expect(within(dialog).getByText("At least one tag is required for smart save")).toBeInTheDocument();
    expect(svc.create).not.toHaveBeenCalled();
  });

  it("ME8: a rejection shows the server message, keeps the Composer open and the draft", async () => {
    svc.create.mockRejectedValueOnce(coded(422, "MEM_DUP", "A memory with this title exists."));
    const user = userEvent.setup();
    const dialog = await openCreate();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Fresh note");
    await user.type(within(dialog).getByRole("textbox", { name: "Content" }), "Body text");
    await user.type(within(dialog).getByRole("textbox", { name: "Tags" }), "api");
    await user.click(save(dialog));
    expect(await within(dialog).findByText(/A memory with this title exists\./)).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: "Title" })).toHaveValue("Fresh note");
    expect(within(dialog).getByRole("textbox", { name: "Content" })).toHaveValue("Body text");
  });

  // ALY-343.1 (AC-06, AC-09, BR-06)
  it("a plan refusal says what is full, links to Plan and usage and keeps the draft", async () => {
    svc.create.mockRejectedValueOnce(
      new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 403,
        statusText: "",
        headers: {},
        config: {} as never,
        data: {
          error: {
            message: { code: "PLAN_LIMIT_REACHED", message: "x", details: { feature: "max_memories", limit: 500, current: 500 } },
          },
        },
      }),
    );
    const user = userEvent.setup();
    const dialog = await openCreate();
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Fresh note");
    await user.type(within(dialog).getByRole("textbox", { name: "Content" }), "Body text");
    await user.type(within(dialog).getByRole("textbox", { name: "Tags" }), "api");
    await user.click(save(dialog));
    expect(await within(dialog).findByText(/limit of 500 memories \(500 in use\)/)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Plan and usage" })).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: "Title" })).toHaveValue("Fresh note");
    expect(within(dialog).getByRole("textbox", { name: "Content" })).toHaveValue("Body text");
  });

  it("M5: an empty draft closes at once; a typed draft asks Discard / Keep editing", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const dialog = await openCreate(onClose);
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "x");
    await user.keyboard("{Escape}");
    const ask = await screen.findByRole("alertdialog");
    expect(within(ask).getByText("Discard this memory?")).toBeInTheDocument();
    await user.click(within(ask).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("x");
    expect(onClose).not.toHaveBeenCalled();
    await user.clear(screen.getByRole("textbox", { name: "Title" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("Discard closes the typed draft", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const dialog = await openCreate(onClose);
    await user.type(within(dialog).getByRole("textbox", { name: "Content" }), "draft");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
