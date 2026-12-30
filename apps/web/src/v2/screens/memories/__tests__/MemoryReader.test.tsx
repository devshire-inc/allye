import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { inspect } from "node:util";
import { useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth } from "@v2/access/testing";
import { useAutosave } from "@v2/patterns";
import { ConfirmProvider, toast } from "@v2/ui";
import { resetLocalDraftsForTests } from "@/lib/local-drafts";
import { renderWithProviders } from "@/test/render";
import type { RelationEdge } from "@/types/graph.types";
import type { TMemory } from "@/types/memory.types";

import { createTestQueryClient } from "@/test/query-client";
import { MemoriesReader, type ReaderPaneContext } from "../MemoriesReader";
import { MemoryReader } from "../MemoryReader";
import { useDiscardGuard } from "../use-discard-guard";

// Memory in the reader (ALY-127.6; AC-10, AC-11, BR-08, D-24). Real hooks over mocked services.
const svc = vi.hoisted(() => ({ getById: vi.fn(), update: vi.fn(), create: vi.fn(), delete: vi.fn() }));
vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));
// The real autosave engine, spied to prove a memory the person may not edit never mounts it (ALY-135.3, BR-05).
vi.mock("@v2/patterns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@v2/patterns")>();
  return { ...actual, useAutosave: vi.fn(actual.useAutosave) };
});
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
const graphSvc = vi.hoisted(() => ({ getRelations: vi.fn() }));
vi.mock("@/services/memory-graph.service", () => ({ memoryGraphService: graphSvc }));

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
const listSvc = vi.hoisted(() => ({ listPage: vi.fn(), getStats: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: { ...svc, ...listSvc } }));

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

const memory = (over: Partial<TMemory> & { id: string; title: string }): TMemory => ({
  content: `${over.title} body`,
  tags: [],
  importance: "high",
  status: "active",
  accessCount: 7,
  sector: "decisions",
  scope: "team",
  createdAt: "2026-01-02T12:00:00Z",
  updatedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  ...over,
});

const edge = (n: number, over: Partial<RelationEdge> = {}): RelationEdge => ({
  relationId: `r${n}`,
  relationType: "similar",
  strength: 0.5,
  invalidatedAt: null,
  peer: { id: `peer-${n}`, title: `Peer ${n}`, invalidatedAt: null },
  ...over,
});

function Reader(props: ReaderPaneContext) {
  return (
    <ConfirmProvider>
      <MemoryReader {...props} />
    </ConfirmProvider>
  );
}

function ctx(over: Partial<ReaderPaneContext> = {}): ReaderPaneContext {
  return {
    state: {} as ReaderPaneContext["state"],
    mobile: false,
    setState: vi.fn(),
    memoryId: A,
    creating: false,
    inList: true,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
}

const notFound = (status: number, message = "nope") =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code: "SERVER_ERROR", message } } },
  });

function relations(outgoing: RelationEdge[], incoming: RelationEdge[] = []) {
  graphSvc.getRelations.mockResolvedValue({ memoryId: A, outgoing, incoming });
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "T" } };
  svc.getById.mockReset();
  svc.update.mockReset();
  svc.create.mockReset();
  svc.delete.mockReset();
  relations([]);
});

describe("MemoryReader", () => {

  it("renders header, meta, tags and body (D-24)", async () => {
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha", tags: ["api", "db"], content: "# Heading\n\nbody **bold**" }));
    renderWithProviders(<Reader {...ctx()} />);
    expect(await screen.findByRole("heading", { name: /^Alpha/ })).toBeInTheDocument();
    await screen.findByRole("heading", { name: "Heading" });
    expect(screen.getByText("decisions")).toBeInTheDocument();
    expect(screen.getByText("team")).toBeInTheDocument();
    expect(screen.getByText("7 reads")).toBeInTheDocument();
    expect(screen.getByText("updated 3d ago")).toBeInTheDocument();
    expect(screen.getByText("created Jan 2, 2026")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Importance high" }).querySelectorAll('[data-on="true"]')).toHaveLength(3);
    const tags = within(screen.getByRole("list", { name: "Tags" })).getAllByRole("listitem");
    expect(tags.map((t) => t.textContent)).toEqual(["#api", "#db"]);
  });

  it("shows the server message with a retry on failure", async () => {
    // The hook retries a transient failure three times with backoff before surfacing it.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      svc.getById.mockRejectedValue(notFound(409, "Server exploded"));
      renderWithProviders(<Reader {...ctx()} />);
      await vi.advanceTimersByTimeAsync(10_000);
      const retry = await screen.findByRole("button", { name: /retry/i });
      expect(screen.getByText(/Server exploded/)).toBeInTheDocument();
      svc.getById.mockReset();
      svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha" }));
      await user.click(retry);
      expect(await screen.findByRole("heading", { name: /^Alpha/ })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([404, 403])("shows 'This memory is not available' with a link back on %i", async (status) => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    svc.getById.mockRejectedValue(notFound(status));
    renderWithProviders(<Reader {...ctx({ onClose })} />);
    expect(await screen.findByText("This memory is not available")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back to memories" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("never shows the previous memory's content for a newly selected id", async () => {
    let resolveB: (m: TMemory) => void = () => undefined;
    svc.getById.mockImplementation((id: string) =>
      id === A
        ? Promise.resolve(memory({ id: A, title: "Alpha", content: "alpha secret body" }))
        : new Promise<TMemory>((resolve) => {
            resolveB = resolve;
          }),
    );
    const view = renderWithProviders(<Reader {...ctx({ memoryId: A })} />);
    expect(await screen.findByText("alpha secret body")).toBeInTheDocument();
    view.rerender(<Reader {...ctx({ memoryId: B })} />);
    await screen.findByRole("status", { name: "Loading memory" });
    expect(screen.queryByText("alpha secret body")).toBeNull();
    expect(screen.queryByRole("heading", { name: /^Alpha/ })).toBeNull();
    resolveB(memory({ id: B, title: "Beta", content: "beta body" }));
    expect(await screen.findByText("beta body")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("alpha secret body")).toBeNull());
  });

  it("keeps hostile content, tags and titles inert", async () => {
    svc.getById.mockResolvedValue(
      memory({
        id: A,
        title: "<img src=x onerror=alert(1)>",
        tags: ["<img src=x onerror=alert(2)>"],
        content:
          '# Safe\n\n<img src="http://x/y" onerror="alert(1)">\n\n[click](javascript:alert(1))\n\n![x](http://evil/p.png)\n\n[a](http://evil)\n\n```mermaid\ngraph TD; A-->B["<img src=x onerror=alert(9)>"]\n```\n\n<script>alert(1)</script>',
      }),
    );
    relations([edge(1, { peer: { id: "p", title: "<img src=x onerror=alert(3)>", invalidatedAt: null } })]);
    const { container } = renderWithProviders(<Reader {...ctx()} />);
    await screen.findByRole("heading", { name: "Safe" });
    await screen.findByText("<img src=x onerror=alert(3)>");
    // Intended outcome: the mermaid fence becomes the strict viewer's hardened diagram slot; the lazy diagram
    // view is awaited, and no hostile markup, script or raw HTML element reaches the DOM.
    await waitFor(() => expect(container.querySelector("[data-kb-mermaid-slot] [data-ay-mermaid]")).not.toBeNull());
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg]")).toBeNull());
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("svg[onerror], svg script, svg foreignObject")).toBeNull();
    expect(container.querySelector('a[href^="javascript:" i]')).toBeNull();
    for (const a of Array.from(container.querySelectorAll("a[href]"))) {
      expect(a.getAttribute("rel") ?? "").toMatch(/noopener/);
      expect(a.getAttribute("rel") ?? "").toMatch(/noreferrer/);
    }
    expect(screen.getByText("#<img src=x onerror=alert(2)>")).toBeInTheDocument();
  });

  it("caps RELATED at 12 chips, strikes invalidated ones and opens the peer", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha" }));
    relations(
      Array.from({ length: 10 }, (_, i) => edge(i + 1, i === 0 ? { invalidatedAt: "2026-01-05T00:00:00Z" } : {})),
      Array.from({ length: 5 }, (_, i) => edge(i + 11)),
    );
    renderWithProviders(<Reader {...ctx({ onSelect })} />);
    const section = await screen.findByRole("region", { name: "Related" });
    expect(within(section).getAllByRole("button")).toHaveLength(12);
    expect(within(section).getByText("// RELATED · 15")).toBeInTheDocument();
    // 10 outgoing first, then the first 2 incoming; peers 13-15 are cut by the cap.
    const labels = within(section).getAllByRole("button").map((b) => b.textContent ?? "");
    expect(labels[0]).toContain("Peer 1");
    expect(labels[9]).toContain("Peer 10");
    expect(labels[10]).toContain("Peer 11");
    expect(labels[11]).toContain("Peer 12");
    for (const n of [13, 14, 15]) expect(within(section).queryByText(`Peer ${n}`)).toBeNull();
    expect(within(section).getByText("(invalidated)")).toBeInTheDocument();
    expect(within(section).getByText("Peer 1")).toHaveClass("line-through");
    expect(within(section).getByText("Peer 2")).not.toHaveClass("line-through");
    await user.click(within(section).getByText("Peer 2"));
    expect(onSelect).toHaveBeenCalledWith("peer-2");
  });

  it("offers the lens button only when onLens is supplied", async () => {
    const user = userEvent.setup();
    const onLens = vi.fn();
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha" }));
    const view = renderWithProviders(<Reader {...ctx()} />);
    await screen.findByRole("heading", { name: /^Alpha/ });
    expect(screen.queryByRole("button", { name: "Open in lens" })).toBeNull();
    view.rerender(<Reader {...ctx({ onLens })} />);
    await user.click(await screen.findByRole("button", { name: "Open in lens" }));
    expect(onLens).toHaveBeenCalledTimes(1);
  });

  it("shows the relations failure through toUserError", async () => {
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha" }));
    graphSvc.getRelations.mockRejectedValue(notFound(400, "Relations broke"));
    renderWithProviders(<Reader {...ctx()} />);
    expect(await screen.findByText(/Relations broke/)).toBeInTheDocument();
  });
});

describe("MemoryReader inside MemoriesReader on desktop (not available link)", () => {
  it("the 'not available' link clears the selected memory by replace", async () => {
    const user = userEvent.setup();
    auth.current = { ...roleAuth("admin"), user: { id: "u1", name: "T" } };
    localStorage.setItem("allye_current_team_id", "team-1");
    window.matchMedia = ((query: string) => ({
      matches: /min-width/.test(query), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    listSvc.listPage.mockResolvedValue({ rows: [memory({ id: B, title: "Beta" })], total: 1 });
    listSvc.getStats.mockResolvedValue({ total: 1 });
    svc.getById.mockImplementation((id: string) =>
      id === A ? Promise.reject(notFound(404)) : Promise.resolve(memory({ id, title: "Beta" })),
    );
    function Url() {
      const l = useLocation();
      return <output data-testid="url">{l.search}</output>;
    }
    renderWithProviders(
      <>
        <ConfirmProvider>
          <MemoriesReader ReaderPane={MemoryReader} />
        </ConfirmProvider>
        <Url />
      </>,
      { routerProps: { initialEntries: [`/memories?memory=${A}`] } },
    );
    await user.click(await screen.findByRole("button", { name: "Back to memories" }));
    await waitFor(() => expect(screen.getByTestId("url").textContent).toBe(`?memory=${B}`));
  });
});

// ---- ALY-127.7: edit, create and delete with permission and ownership gating ----

const MORE = { name: "More actions" };
const forbidden = (code?: string, message = "Forbidden") =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 403,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: code ? { code, message } : message } },
  });

const as = (role: Parameters<typeof roleAuth>[0]) => {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "T" } };
};

async function openEdit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Edit memory" }));
  return screen.findByRole("textbox", { name: "Title" });
}

describe("MemoryReader gating (AC-12, BR-04)", () => {
  it.each([
    ["admin", true, true],
    ["member", true, true],
    ["admin", false, false],
    ["member", undefined, false],
    ["viewer", true, false],
  ] as const)("%s with owned=%s shows edit and delete: %s", async (role, owned, shown) => {
    as(role);
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha", owned }));
    renderWithProviders(<Reader {...ctx()} />);
    await screen.findByRole("heading", { name: /^Alpha/ });
    expect(screen.queryByRole("button", { name: "Edit memory" }) !== null).toBe(shown);
    expect(screen.queryByRole("button", MORE) !== null).toBe(shown);
  });

  it("a teammate's memory is read-only with a note and no author", async () => {
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha", owned: false, userId: "u9", authorName: "Someone Else" } as never));
    renderWithProviders(<Reader {...ctx()} />);
    expect(await screen.findByText("shared by a teammate")).toBeInTheDocument();
    expect(screen.queryByText(/Someone Else/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit memory" })).toBeNull();
  });

  it("an owned memory shows no teammate note", async () => {
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha", owned: true }));
    renderWithProviders(<Reader {...ctx()} />);
    await screen.findByRole("button", { name: "Edit memory" });
    expect(screen.queryByText("shared by a teammate")).toBeNull();
  });
});

describe("MemoryReader edit (AC-13, D-31)", () => {
  beforeEach(() => {
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha", owned: true, content: "body", tags: ["a"] }));
  });

  it("sends only the changed field, passing the displayed importance, and shows the saved memory", async () => {
    const user = userEvent.setup();
    svc.update.mockResolvedValue(memory({ id: A, title: "Alpha 2", owned: true }));
    renderWithProviders(<Reader {...ctx()} />);
    const title = await openEdit(user);
    await user.clear(title);
    await user.type(title, "Alpha 2");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update).toHaveBeenCalledWith(A, { title: "Alpha 2" }, undefined, "high");
    expect(await screen.findByRole("heading", { name: /^Alpha 2/ })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
  });

  it("saving without changes sends nothing", async () => {
    const user = userEvent.setup();
    renderWithProviders(<Reader {...ctx()} />);
    await openEdit(user);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull());
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("sends the typed tags trimmed and without repeats, with the chosen importance", async () => {
    const user = userEvent.setup();
    svc.update.mockResolvedValue(memory({ id: A, title: "Alpha", owned: true, tags: ["b", "c"], importance: "low" }));
    renderWithProviders(<Reader {...ctx()} />);
    await openEdit(user);
    const tags = screen.getByRole("textbox", { name: "Tags" });
    await user.clear(tags);
    await user.type(tags, "b, c , b");
    await user.selectOptions(screen.getByRole("combobox", { name: "Importance" }), "low");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    expect(svc.update).toHaveBeenCalledWith(A, { tags: ["b", "c"], importance: "low" }, undefined, "high");
  });

  it("keeps the form untouched while a detail refetch lands", async () => {
    const user = userEvent.setup();
    const client = createTestQueryClient();
    renderWithProviders(<Reader {...ctx()} />, { queryClient: client });
    const title = await openEdit(user);
    await user.type(title, " draft");
    svc.getById.mockResolvedValue(memory({ id: A, title: "Changed elsewhere", owned: true, content: "new body" }));
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(svc.getById.mock.calls.length).toBeGreaterThan(1));
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Alpha draft");
  });

  it("reports the dirty draft through onDirtyChange and clears it on cancel", async () => {
    const user = userEvent.setup();
    const onDirtyChange = vi.fn();
    renderWithProviders(
      <ConfirmProvider>
        <MemoryReader {...ctx()} onDirtyChange={onDirtyChange} />
      </ConfirmProvider>,
    );
    const title = await openEdit(user);
    await user.type(title, "!");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
  });

  it("keeps the edit dirty flag when the create flow mounts and unmounts", async () => {
    const user = userEvent.setup();
    const onDirtyChange = vi.fn();
    const props = { onDirtyChange };
    const view = renderWithProviders(
      <ConfirmProvider>
        <MemoryReader {...ctx()} {...props} />
      </ConfirmProvider>,
    );
    const title = await openEdit(user);
    await user.type(title, "!");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    view.rerender(
      <ConfirmProvider>
        <MemoryReader {...ctx({ creating: true })} {...props} />
      </ConfirmProvider>,
    );
    await screen.findAllByRole("textbox", { name: "Title" });
    expect(onDirtyChange).not.toHaveBeenLastCalledWith(false);
    view.rerender(
      <ConfirmProvider>
        <MemoryReader {...ctx({ creating: false })} {...props} />
      </ConfirmProvider>,
    );
    await waitFor(() => expect(screen.getAllByRole("textbox", { name: "Title" })).toHaveLength(1));
    expect(onDirtyChange).not.toHaveBeenLastCalledWith(false);
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Alpha!");
  });

  it("keeps showing the memory being edited when the selection moves while dirty", async () => {
    const user = userEvent.setup();
    const view = renderWithProviders(<Reader {...ctx()} />);
    const title = await openEdit(user);
    await user.type(title, "!");
    view.rerender(<Reader {...ctx({ memoryId: B })} />);
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Alpha!");
  });

  it("shows the conflict message on 409 and keeps the draft", async () => {
    const user = userEvent.setup();
    svc.update.mockRejectedValue(notFound(409, "stale"));
    renderWithProviders(<Reader {...ctx()} />);
    const title = await openEdit(user);
    await user.type(title, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("This memory changed elsewhere")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Alpha!");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("shows a specific message on 404 (deleted elsewhere) and keeps the draft", async () => {
    const user = userEvent.setup();
    svc.update.mockRejectedValue(notFound(404));
    renderWithProviders(<Reader {...ctx()} />);
    const title = await openEdit(user);
    await user.type(title, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("This memory was deleted elsewhere")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Alpha!");
  });

  it("shows the server's specific error on a 403 for a stale owned flag", async () => {
    const user = userEvent.setup();
    svc.update.mockRejectedValue(forbidden(undefined, "You can only edit your own memories"));
    renderWithProviders(<Reader {...ctx()} />);
    const title = await openEdit(user);
    await user.type(title, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/You can only edit your own memories/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Alpha!");
  });

  it("an empty title is reported under the field without sending", async () => {
    const user = userEvent.setup();
    renderWithProviders(<Reader {...ctx()} />);
    const title = await openEdit(user);
    await user.clear(title);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Title is required")).toBeInTheDocument();
    expect(svc.update).not.toHaveBeenCalled();
  });
});

describe("MemoryReader delete (AC-15, D-29, BR-06)", () => {
  async function askDelete(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", MORE));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
  }
  beforeEach(() => {
    svc.getById.mockResolvedValue(memory({ id: A, title: "Alpha", owned: true }));
  });

  it("confirms by name, deletes, toasts and selects the neighbour on desktop", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    svc.delete.mockResolvedValue(undefined);
    renderWithProviders(<Reader {...ctx({ onSelect, onClose, neighbourId: B })} />);
    await askDelete(user);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete Memory?")).toBeInTheDocument();
    expect(within(dialog).getByText(/permanently delete Alpha/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(B));
    expect(svc.delete).toHaveBeenCalledWith(A);
    expect(toast.success).toHaveBeenCalledWith("Memory deleted");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("clears the selection without a neighbour and returns to the list on mobile", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    svc.delete.mockResolvedValue(undefined);
    renderWithProviders(<Reader {...ctx({ onSelect, onClose, neighbourId: B, mobile: true })} />);
    await askDelete(user);
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("treats a 404 as success", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    svc.delete.mockRejectedValue(notFound(404));
    renderWithProviders(<Reader {...ctx({ onClose })} />);
    await askDelete(user);
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith("Memory deleted");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a sudo-required rejection shows ONE sudo message and keeps the row", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSelect = vi.fn();
    svc.delete.mockRejectedValue(forbidden("SUDO_REQUIRED", "Sudo required"));
    renderWithProviders(<Reader {...ctx({ onClose, onSelect, neighbourId: B })} />);
    await askDelete(user);
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith("Identity check needed", expect.objectContaining({ id: "memory-delete-sudo" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: /^Alpha/ })).toBeInTheDocument();
  });

  it("a plain 403 shows the server's message once and keeps the row", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    svc.delete.mockRejectedValue(forbidden(undefined, "Not your memory"));
    renderWithProviders(<Reader {...ctx({ onClose })} />);
    await askDelete(user);
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith("Not your memory", expect.anything());
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("MemoriesReader create (AC-12, AC-14)", () => {
  function Url() {
    const l = useLocation();
    return <output data-testid="url">{l.search}</output>;
  }
  function setup(role: Parameters<typeof roleAuth>[0], entry = "/memories?new=1") {
    as(role);
    localStorage.setItem("allye_current_team_id", "team-1");
    window.matchMedia = ((query: string) => ({
      matches: /min-width/.test(query), media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    listSvc.listPage.mockResolvedValue({ rows: [memory({ id: B, title: "Beta", owned: true })], total: 1 });
    listSvc.getStats.mockResolvedValue({ total: 1 });
    svc.getById.mockImplementation((id: string) => Promise.resolve(memory({ id, title: id === B ? "Beta" : "Created", owned: true })));
    return renderWithProviders(
      <>
        <ConfirmProvider>
          <MemoriesReader ReaderPane={MemoryReader} />
        </ConfirmProvider>
        <Url />
      </>,
      { routerProps: { initialEntries: [entry] } },
    );
  }

  it("ignores ?new=1 without memories:update (no composer, no New)", async () => {
    setup("viewer");
    await screen.findByRole("heading", { name: /^Beta/ });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /new memory/i })).toBeNull();
    expect(screen.getByTestId("url").textContent).not.toContain("new=1");
  });

  it("reports missing title, content and tags under their fields without sending", async () => {
    const user = userEvent.setup();
    setup("member");
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /^Save memory/ }));
    expect(await within(dialog).findByText("Title is required")).toBeInTheDocument();
    expect(within(dialog).getByText("Content is required")).toBeInTheDocument();
    expect(within(dialog).getByText("At least one tag is required for smart save")).toBeInTheDocument();
    expect(svc.create).not.toHaveBeenCalled();
  });

  it("shows the duplicate-rejection message and keeps the draft", async () => {
    const user = userEvent.setup();
    setup("member");
    svc.create.mockRejectedValue(new Error('Memory rejected as duplicate of "Beta" (similarity 0.97)'));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox", { name: /title/i }), "Dup");
    await user.type(within(dialog).getByRole("textbox", { name: "Content" }), "same");
    await user.type(within(dialog).getByRole("textbox", { name: "Tags" }), "x");
    await user.click(within(dialog).getByRole("button", { name: /^Save memory/ }));
    expect(await within(dialog).findByText("This memory already exists")).toBeInTheDocument();
    expect(within(dialog).getByText(/duplicate of "Beta"/)).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: /title/i })).toHaveValue("Dup");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("selects the new memory by replacing the history entry", async () => {
    const user = userEvent.setup();
    const NEW = "33333333-3333-4333-8333-333333333333";
    setup("member");
    svc.create.mockResolvedValue(memory({ id: NEW, title: "Created", owned: true }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox", { name: /title/i }), "Created");
    await user.type(within(dialog).getByRole("textbox", { name: "Content" }), "text");
    await user.type(within(dialog).getByRole("textbox", { name: "Tags" }), "x");
    await user.click(within(dialog).getByRole("button", { name: /^Save memory/ }));
    await waitFor(() => expect(screen.getByTestId("url").textContent).toBe(`?memory=${NEW}`));
    expect(svc.create).toHaveBeenCalledWith({ title: "Created", content: "text", tags: ["x"] });
    expect(await screen.findByRole("heading", { name: /^Created/ })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

// ---- ALY-135.3: the content autosaves with If-Match (AC-03, AC-06, AC-07, BR-01..BR-06, D-04, D-07, NFR-02, NFR-03) ----
// The content is the editor on the article (ALY-133.4) and autosaves through the Document engine: 1.5 s after the
// last change, with the exact ISO `updatedAt` of the last response as If-Match. Fake timers that also follow real
// time (findBy/waitFor keep polling) jump ahead with `advance`. The loaded memory is "body" at LOADED_AT.

const LOADED_AT = "2026-10-01T10:00:00.000Z";
const T1 = "2026-10-01T10:05:00.000Z";
const T2 = "2026-10-01T10:06:00.000Z";
const T3 = "2026-10-01T10:07:00.000Z";
const T4 = "2026-10-01T10:08:00.000Z";

const content = () => screen.queryByRole("textbox", { name: "Content" });
const chip = () => document.querySelector<HTMLElement>("[data-save-state] [role='status']");
const conflictPanel = () => screen.queryByRole("region", { name: "Save conflict" });
const saved = (text: string, updatedAt: string, over: Partial<TMemory> = {}) =>
  memory({ id: A, title: "Alpha", owned: true, content: text, updatedAt, ...over });
/** The service's ConflictError (409) as memoryService.update throws it. */
const conflictError = (current?: string) =>
  Object.assign(new Error(`Conflict: memory ${A} was modified remotely.`), { name: "ConflictError", memoryId: A, remoteUpdatedAt: current });
const networkError = () => new AxiosError("Network Error", "ERR_NETWORK");
const coded = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", {} as never, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error: { message: { code, message } } },
  });

function signIn(role: Parameters<typeof roleAuth>[0]) {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "T" }, tenant: { id: "tenant-1", name: "Allye" } };
}

/** The text of this memory's device copy (`allye.draft.v1:<tenant>:<user>:<team>:<id>:content`), or null. */
function storedDraft(): string | null {
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key?.startsWith("allye.draft.v1:") && key.endsWith(`:${A}:content`)) {
      return (JSON.parse(localStorage.getItem(key) ?? "{}") as { text?: string }).text ?? null;
    }
  }
  return null;
}

function GuardedInner(props: ReaderPaneContext) {
  const guard = useDiscardGuard();
  return (
    <>
      <a href="/elsewhere">elsewhere</a>
      <MemoryReader {...props} onDirtyChange={guard.setDirty} discardEpoch={guard.discardEpoch} />
    </>
  );
}
function Guarded(props: ReaderPaneContext) {
  return (
    <ConfirmProvider>
      <GuardedInner {...props} />
    </ConfirmProvider>
  );
}

describe("MemoryReader content autosave (ALY-135.3)", () => {
  let user: ReturnType<typeof userEvent.setup>;

  async function advance(ms = 1600) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function typeContent(text: string) {
    const box = await screen.findByRole("textbox", { name: "Content" });
    await user.type(box, text);
    return box;
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    localStorage.clear();
    resetLocalDraftsForTests();
    localStorage.setItem("access_token", "token");
    signIn("admin");
    svc.getById.mockResolvedValue(saved("body", LOADED_AT));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
  });

  it("renders the content as the editor for an owned memory, with the save chip and no Save or Discard buttons", async () => {
    renderWithProviders(<Reader {...ctx()} />);
    const box = await screen.findByRole("textbox", { name: "Content" });
    expect(box).toHaveValue("body");
    expect(box).not.toHaveFocus();
    expect(vi.mocked(useAutosave)).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Edit memory" })).toHaveTextContent("edit details");
    expect(chip()).toHaveAttribute("aria-live", "polite");
    expect(chip()!.textContent).toBe("");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Unsaved content" })).toBeNull();
  });

  it("autosaves the content 1.5 s after the last change, sending If-Match with the loaded updatedAt", async () => {
    svc.update.mockResolvedValue(saved("body!", T1));
    renderWithProviders(<Reader {...ctx()} />);
    await typeContent("!");
    expect(svc.update).not.toHaveBeenCalled();
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    // Only the content, against the displayed importance, with the exact ISO string the API compares (D-04).
    expect(svc.update).toHaveBeenCalledWith(A, { content: "body!" }, LOADED_AT, "high");
    await advance(700);
    await waitFor(() => expect(chip()).toHaveTextContent("Saved"));
    expect(content()).toHaveValue("body!");
    expect(content()).not.toBeDisabled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a second save sends the updatedAt the first save returned (D-04)", async () => {
    svc.update.mockResolvedValueOnce(saved("body one", T1)).mockResolvedValueOnce(saved("body one two", T2));
    renderWithProviders(<Reader {...ctx()} />);
    await typeContent(" one");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    await typeContent(" two");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(2));
    expect(svc.update.mock.calls.map((call) => call[2])).toEqual([LOADED_AT, T1]);
    expect(svc.update).toHaveBeenLastCalledWith(A, { content: "body one two" }, T1, "high");
  });

  it("a revert to the saved text or trailing whitespace sends nothing", async () => {
    renderWithProviders(<Reader {...ctx()} />);
    const box = await typeContent("!");
    await user.type(box, "{Backspace}");
    await user.type(box, "  ");
    await advance(12_000);
    expect(svc.update).not.toHaveBeenCalled();
  });

  it("keeps typing during a pending save and sends only the latest text once it settles", async () => {
    let release: (value: TMemory) => void = () => undefined;
    svc.update.mockImplementationOnce(() => new Promise<TMemory>((resolve) => (release = resolve)));
    svc.update.mockResolvedValue(saved("body one two three", T2));
    renderWithProviders(<Reader {...ctx()} />);
    await typeContent(" one");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    // Never read-only while a save is pending: no keystroke is lost.
    expect(content()).not.toBeDisabled();
    await typeContent(" two");
    await advance(200);
    await typeContent(" three");
    await advance();
    expect(svc.update).toHaveBeenCalledTimes(1);
    expect(content()).toHaveValue("body one two three");
    await act(async () => release(saved("body one", T1)));
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(2));
    expect(svc.update).toHaveBeenLastCalledWith(A, { content: "body one two three" }, T1, "high");
    expect(conflictPanel()).toBeNull();
  });

  it("reports unsaved content through onDirtyChange until it is saved", async () => {
    const onDirtyChange = vi.fn();
    svc.update.mockResolvedValue(saved("body!", T1));
    renderWithProviders(
      <ConfirmProvider>
        <MemoryReader {...ctx()} onDirtyChange={onDirtyChange} />
      </ConfirmProvider>,
    );
    await typeContent("!");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await advance();
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it("a 409 sets the conflict state: the Save conflict panel shows and nothing more is sent", async () => {
    svc.update.mockRejectedValue(conflictError(T2));
    renderWithProviders(<Reader {...ctx()} />);
    await typeContent("!");
    await advance();
    expect(await screen.findByRole("region", { name: "Save conflict" })).toBeInTheDocument();
    expect(chip()).toHaveTextContent("Conflict");
    expect(content()).toHaveValue("body!");
    expect(content()).not.toBeDisabled();
    expect(toast.error).not.toHaveBeenCalled();
    // Autosave is paused: more typing and time send nothing.
    await typeContent(" again");
    await advance(12_000);
    expect(svc.update).toHaveBeenCalledTimes(1);
  });

  /** `current`: the 409's `current_updated_at`; null = the 409 carried none. */
  async function conflicted(current: string | null = T2) {
    svc.update.mockRejectedValueOnce(conflictError(current ?? undefined));
    renderWithProviders(<Reader {...ctx()} />);
    await typeContent(" mine");
    await advance();
    return screen.findByRole("region", { name: "Save conflict" });
  }

  it("Keep mine saves on top with If-Match set to the 409's current_updated_at, reads nothing after Compare and returns focus to the editor", async () => {
    const panel = await conflicted(T2);
    svc.getById.mockResolvedValue(saved("their text", T3));
    await user.click(within(panel).getByRole("button", { name: "Compare versions" }));
    expect(await within(panel).findByText("their text")).toBeInTheDocument();
    const compared = Math.max(...svc.getById.mock.invocationCallOrder);
    svc.update.mockResolvedValue(saved("body mine", T4));
    await user.click(within(panel).getByRole("button", { name: "Keep my version" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Keeping yours replaces them/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(2));
    expect(svc.update).toHaveBeenLastCalledWith(A, { content: "body mine" }, T2, "high");
    // No second GET: nothing was read between the comparison and the save on top.
    const sent = svc.update.mock.invocationCallOrder[1]!;
    expect(svc.getById.mock.invocationCallOrder.filter((order) => order > compared && order < sent)).toEqual([]);
    await waitFor(() => expect(content()).toHaveFocus());
    await waitFor(() => expect(conflictPanel()).toBeNull());
    expect(content()).toHaveValue("body mine");
  });

  it("Take theirs adopts their content without sending, returns focus to the editor, and the next edit saves on top", async () => {
    const panel = await conflicted();
    svc.getById.mockResolvedValue(saved("their text", T3));
    await user.click(within(panel).getByRole("button", { name: "Take their version" }));
    await waitFor(() => expect(content()).toHaveValue("their text"));
    await waitFor(() => expect(content()).toHaveFocus());
    expect(conflictPanel()).toBeNull();
    await advance(5000);
    expect(svc.update).toHaveBeenCalledTimes(1);
    svc.update.mockResolvedValue(saved("their text!", T4));
    await typeContent("!");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenLastCalledWith(A, { content: "their text!" }, T3, "high"));
  });

  it("after a network error, a 409 whose fresh read holds our text marks it saved instead of a conflict", async () => {
    svc.update.mockRejectedValueOnce(networkError()).mockRejectedValueOnce(conflictError(T1));
    renderWithProviders(<Reader {...ctx()} />);
    await typeContent("!");
    await advance();
    await waitFor(() => expect(chip()).toHaveTextContent("Offline, changes kept"));
    // It reached the server anyway: the fresh read holds our text.
    svc.getById.mockResolvedValue(saved("body!", T1));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await advance(700);
    await waitFor(() => expect(chip()).toHaveTextContent("Saved"));
    expect(svc.update).toHaveBeenCalledTimes(2);
    expect(conflictPanel()).toBeNull();
  });

  type View = ReturnType<typeof renderWithProviders>;
  type Client = ReturnType<typeof createTestQueryClient>;
  const LOSE_ACCESS: [string, (view: View, client: Client) => Promise<void>, number][] = [
    ["a save returns 403", () => advance(), 1],
    [
      "the gate is lost (no memories:update)",
      async (view) => {
        signIn("viewer");
        view.rerender(<Reader {...ctx()} />);
      },
      0,
    ],
    [
      "ownership is lost (server refetch)",
      async (_view, client) => {
        svc.getById.mockResolvedValue(saved("body", LOADED_AT, { owned: false }));
        await act(async () => {
          await client.invalidateQueries();
        });
      },
      0,
    ],
  ];

  it.each(LOSE_ACCESS)("turns the content read-only when %s, sends nothing more and keeps the text and the device copy", async (_label, change, sends) => {
    svc.update.mockRejectedValue(coded(403, "FORBIDDEN", "You can only edit your own memories"));
    const client = createTestQueryClient();
    const view = renderWithProviders(<Reader {...ctx()} />, { queryClient: client });
    await typeContent("!");
    expect(storedDraft()).toBe("body!");
    await change(view, client);
    await waitFor(() => expect(content()).toBeDisabled());
    expect(content()).toHaveValue("body!");
    // Plain, selectable text (nothing hides it from selection or assistive tech).
    expect(content()!.closest('[aria-hidden="true"], [inert]')).toBeNull();
    expect(getComputedStyle(content()!).userSelect).not.toBe("none");
    await waitFor(() => expect(chip()).toHaveTextContent("You no longer have access"));
    expect(screen.queryByRole("button", { name: "Edit memory" })).toBeNull();
    await advance(15_000);
    expect(svc.update).toHaveBeenCalledTimes(sends);
    expect(storedDraft()).toBe("body!");
  });

  it("a gate lost and regained while the memory is open saves the text typed before it closed", async () => {
    svc.update.mockResolvedValue(saved("body!", T1));
    const view = renderWithProviders(<Reader {...ctx()} />);
    await typeContent("!");
    signIn("viewer");
    view.rerender(<Reader {...ctx()} />);
    await waitFor(() => expect(content()).toBeDisabled());
    signIn("admin");
    view.rerender(<Reader {...ctx()} />);
    await waitFor(() => expect(content()).not.toBeDisabled());
    expect(content()).toHaveValue("body!");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledWith(A, { content: "body!" }, LOADED_AT, "high"));
    expect(svc.update).toHaveBeenCalledTimes(1);
  });

  it("renders the strict viewer and mounts no editor and no autosave without the gate or ownership (BR-05)", async () => {
    const cases = [
      ["a teammate's memory", "admin", false],
      ["a memory without the owned flag", "admin", undefined],
      ["a viewer on an owned memory", "viewer", true],
    ] as const;
    for (const [label, role, owned] of cases) {
      vi.mocked(useAutosave).mockClear();
      signIn(role);
      svc.getById.mockResolvedValue(saved("# Shown\n\n![x](http://evil/p.png)", LOADED_AT, { owned }));
      const { container, unmount } = renderWithProviders(<Reader {...ctx()} />);
      await screen.findByRole("heading", { name: "Shown" });
      expect(content(), label).toBeNull();
      expect(container.querySelector('[data-ay-editor="stub"], [data-ay-editor="editor"], [contenteditable="true"], textarea'), label).toBeNull();
      expect(container.querySelector("img"), label).toBeNull();
      expect(chip(), label).toBeNull();
      expect(vi.mocked(useAutosave), label).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Edit memory" }), label).toBeNull();
      expect(screen.queryByText("shared by a teammate") !== null, label).toBe(owned === false);
      expect(storedDraft(), label).toBeNull();
      unmount();
    }
  });

  it("opening the details form saves the typed content at once and keeps it in the editor", async () => {
    svc.update.mockResolvedValue(saved("body draft", T1));
    renderWithProviders(<Reader {...ctx()} />);
    await typeContent(" draft");
    await user.click(screen.getByRole("button", { name: "Edit memory" }));
    expect(await screen.findByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(content()).toBeNull();
    // Well before the 1.5 s pause.
    await advance(100);
    expect(svc.update).toHaveBeenCalledWith(A, { content: "body draft" }, LOADED_AT, "high");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("textbox", { name: "Content" })).toHaveValue("body draft");
  });

  it("the details form is unchanged and its save moves the content base, so the next content save has no conflict", async () => {
    svc.update.mockResolvedValueOnce(saved("body", T1, { title: "Alpha 2" }));
    renderWithProviders(<Reader {...ctx()} />);
    await user.click(await screen.findByRole("button", { name: "Edit memory" }));
    const title = await screen.findByRole("textbox", { name: "Title" });
    expect(content()).toBeNull();
    await user.clear(title);
    await user.type(title, "Alpha 2");
    svc.getById.mockResolvedValue(saved("body", T1, { title: "Alpha 2" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(svc.update).toHaveBeenCalledWith(A, { title: "Alpha 2" }, undefined, "high"));
    expect(await screen.findByRole("heading", { name: /^Alpha 2/ })).toBeInTheDocument();
    svc.update.mockResolvedValue(saved("body!", T2, { title: "Alpha 2" }));
    await typeContent("!");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenLastCalledWith(A, { content: "body!" }, T1, "high"));
    expect(conflictPanel()).toBeNull();
  });

  it("the details form keeps its element and draft when the content session goes away under it (ownership lost)", async () => {
    const client = createTestQueryClient();
    renderWithProviders(<Reader {...ctx()} />, { queryClient: client });
    await user.click(await screen.findByRole("button", { name: "Edit memory" }));
    const title = await screen.findByRole("textbox", { name: "Title" });
    await user.type(title, "!");
    svc.getById.mockResolvedValue(saved("body", LOADED_AT, { owned: false }));
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(svc.getById.mock.calls.length).toBeGreaterThan(1));
    await act(async () => undefined);
    expect(screen.getByRole("textbox", { name: "Title" })).toBe(title);
    expect(title).toHaveValue("Alpha!");
  });

  it("keeps the typed content when a detail refetch lands (the editor never re-seeds while typing)", async () => {
    svc.update.mockReturnValue(new Promise(() => undefined));
    const client = createTestQueryClient();
    renderWithProviders(<Reader {...ctx()} />, { queryClient: client });
    await typeContent("-typed");
    svc.getById.mockResolvedValue(saved("changed elsewhere", T1));
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(svc.getById.mock.calls.length).toBeGreaterThan(1));
    expect(content()).toHaveValue("body-typed");
  });

  // [state, chip text, arrange (after the editor loaded), wait for the save]
  const UNSAVED: [string, string, () => void, boolean][] = [
    ["dirty", "", () => svc.update.mockReturnValue(new Promise(() => undefined)), false],
    ["saving", "Saving…", () => svc.update.mockReturnValue(new Promise(() => undefined)), true],
    ["failed", "Could not save your changes.", () => svc.update.mockRejectedValue(coded(500, "INTERNAL_ERROR", "Boom")), true],
    // 422: failed, not retryable.
    ["invalid", "Could not save your changes.", () => svc.update.mockRejectedValue(coded(422, "VALIDATION_FAILED", "Too long")), true],
    // 429: failed, retried after a backoff.
    ["rate-limited", "Could not save your changes.", () => svc.update.mockRejectedValue(coded(429, "RATE_LIMITED", "Slow down")), true],
    // 403 and 404: terminal, the field turns read-only with the text unsaved.
    ["lost-access", "You no longer have access", () => svc.update.mockRejectedValue(coded(403, "FORBIDDEN", "Not yours")), true],
    ["deleted", "This item was deleted", () => svc.update.mockRejectedValue(coded(404, "NOT_FOUND", "Gone")), true],
    ["offline", "Offline, changes kept", () => svc.update.mockRejectedValue(networkError()), true],
    ["conflict", "Conflict", () => svc.update.mockRejectedValue(conflictError(T1)), true],
    [
      "not-kept",
      "Not kept on this device",
      () => {
        localStorage.removeItem("access_token");
        svc.update.mockReturnValue(new Promise(() => undefined));
      },
      false,
    ],
  ];

  it.each(UNSAVED)("keeps the leave guard on while the content is %s", async (_state, text, arrange, waitForSave) => {
    renderWithProviders(<Guarded {...ctx()} />);
    await screen.findByRole("textbox", { name: "Content" });
    arrange();
    await typeContent("!");
    if (waitForSave) await advance();
    await waitFor(() => expect(chip()!.textContent).toBe(text));

    // Same-origin link click.
    await user.click(screen.getByRole("link", { name: "elsewhere" }));
    let dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Discard this memory?")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(content()).toHaveValue("body!");

    // Reload or tab close.
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    // Back / Forward.
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(content()).toHaveValue("body!");
  });

  it("releases the leave guard once the content is saved", async () => {
    svc.update.mockResolvedValue(saved("body!", T1));
    renderWithProviders(<Guarded {...ctx()} />);
    await typeContent("!");
    await advance(2300);
    await waitFor(() => expect(chip()).toHaveTextContent("Saved"));
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    await advance(100);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  // Leaving the field (a click elsewhere, the prompt taking the focus) already sends typed text; Discard matters
  // where the engine holds the text back (conflict, lost access, failures).
  it("a guard Discard in the conflict state drops our text, sends nothing and restarts from the saved text", async () => {
    svc.update.mockRejectedValueOnce(conflictError(T2));
    renderWithProviders(<Guarded {...ctx()} />);
    await typeContent("!");
    await advance();
    await screen.findByRole("region", { name: "Save conflict" });
    expect(storedDraft()).toBe("body!");
    await user.click(screen.getByRole("link", { name: "elsewhere" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(content()).toHaveValue("body"));
    await waitFor(() => expect(conflictPanel()).toBeNull());
    expect(content()).not.toBeDisabled();
    await advance(5000);
    expect(svc.update).toHaveBeenCalledTimes(1);
    expect(storedDraft()).toBeNull();
  });

  it("Discard while saving: a save that still lands shows its text and moves the base, so the next edit sends a fresh If-Match", async () => {
    let release: (value: TMemory) => void = () => undefined;
    svc.update.mockImplementationOnce(() => new Promise<TMemory>((resolve) => (release = resolve)));
    renderWithProviders(<Guarded {...ctx()} />);
    await typeContent("!");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(chip()).toHaveTextContent("Saving…"));
    await user.click(screen.getByRole("link", { name: "elsewhere" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(content()).toHaveValue("body"));
    // Let every refetch the Discard started settle (they return the loaded version) BEFORE the response lands, so a
    // late stale refetch cannot overwrite it under CPU load (ALY-165.1).
    await advance(500);
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(1));
    // The request reached the server anyway; the refetch has not caught up (it still returns the loaded version), so
    // only the response can tell the reader.
    await act(async () => release(saved("body!", T1)));
    // The response reaches the reader through timer-driven query notifications: tick the fake clock explicitly
    // instead of leaning on its real-time drift (ALY-165.1; flaky under CPU load).
    await advance(100);
    await waitFor(() => expect(content()).toHaveValue("body!"));
    // Nothing is re-shown for the dropped session (past the chip's minimum "Saving…" time).
    await advance(700);
    expect(chip()!.textContent).toBe("");
    svc.update.mockResolvedValue(saved("body!?", T2));
    await typeContent("?");
    await advance();
    await waitFor(() => expect(svc.update).toHaveBeenCalledTimes(2));
    expect(svc.update).toHaveBeenLastCalledWith(A, { content: "body!?" }, T1, "high");
    expect(conflictPanel()).toBeNull();
  });

  it("deleting a memory with unsaved content asks only the delete confirm and leaves it clean", async () => {
    const onSelect = vi.fn();
    const onDirtyChange = vi.fn();
    svc.delete.mockResolvedValue(undefined);
    svc.update.mockReturnValue(new Promise(() => undefined));
    renderWithProviders(
      <ConfirmProvider>
        <MemoryReader {...ctx({ onSelect, neighbourId: B })} onDirtyChange={onDirtyChange} />
      </ConfirmProvider>,
    );
    await typeContent("!");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await user.click(await screen.findByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(B));
    expect(svc.delete).toHaveBeenCalledWith(A);
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("logs carry only the entity type, id, state, status and code, never the content", async () => {
    const MINE = " SECRET-DRAFT-7f3";
    const THEIRS = "THEIRS-SECRET-9c1";
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    // A failure that carries the request body, as a real axios error does.
    const withBody = (error: AxiosError, text: string) => {
      if (error.config) error.config.data = JSON.stringify({ content: text });
      return error;
    };
    try {
      renderWithProviders(<Reader {...ctx()} />);
      await screen.findByRole("textbox", { name: "Content" });
      svc.update.mockRejectedValueOnce(withBody(coded(500, "INTERNAL_ERROR", "Boom"), `body${MINE}`));
      await typeContent(MINE);
      await advance();
      await waitFor(() => expect(chip()).toHaveTextContent("Could not save your changes."));
      // The retry meets a newer version: conflict.
      svc.update.mockRejectedValueOnce(conflictError(T2));
      svc.getById.mockResolvedValue(saved(THEIRS, T2));
      await advance(2500);
      const panel = await screen.findByRole("region", { name: "Save conflict" });
      await user.click(within(panel).getByRole("button", { name: "Take their version" }));
      await waitFor(() => expect(content()).toHaveValue(THEIRS));
      // Then the save is refused (403).
      svc.update.mockRejectedValue(withBody(coded(403, "FORBIDDEN", "Not yours"), `${THEIRS}${MINE}`));
      await typeContent(MINE);
      await advance();
      await waitFor(() => expect(chip()).toHaveTextContent("You no longer have access"));

      const calls = spies.flatMap((spy) => spy.mock.calls);
      const printed = calls.map((args) => inspect(args, { depth: 20 })).join("\n");
      expect(printed).not.toContain("SECRET-DRAFT");
      expect(printed).not.toContain("THEIRS-SECRET");
      const entries = calls.flatMap((args) =>
        args.filter((arg): arg is Record<string, unknown> => typeof arg === "object" && arg !== null && "entityType" in arg),
      );
      expect(entries.map((entry) => entry.state)).toEqual(expect.arrayContaining(["failed", "conflict", "lost-access"]));
      for (const entry of entries) {
        expect(Object.keys(entry).every((key) => ["entityType", "entityId", "state", "status", "code"].includes(key))).toBe(true);
        expect(entry).toMatchObject({ entityType: "memory", entityId: A });
      }
      expect(entries.find((entry) => entry.state === "failed")).toMatchObject({ status: 500, code: "INTERNAL_ERROR" });
      expect(entries.find((entry) => entry.state === "conflict")).toMatchObject({ status: 409 });
      expect(entries.find((entry) => entry.state === "lost-access")).toMatchObject({ status: 403, code: "FORBIDDEN" });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
