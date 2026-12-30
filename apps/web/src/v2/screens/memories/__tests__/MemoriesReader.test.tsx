import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";
import { renderWithProviders } from "@/test/render";
import type { TMemory } from "@/types/memory.types";

import { MemoriesReader, type ListPaneContext, type MemoriesReaderProps, type ReaderPaneContext } from "../MemoriesReader";
import { MemoryReader } from "../MemoryReader";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
const svc = vi.hoisted(() => ({ listPage: vi.fn(), getStats: vi.fn(), getById: vi.fn() }));
vi.mock("@/services/memory.service", () => ({ memoryService: svc }));
// The lens (ALY-128.2): its data comes from the graph service; jsdom has no canvas, so the force-graph engine
// module is mocked with one button per drawn node (as MemoryGraph.test.tsx does).
const graphSvc = vi.hoisted(() => ({ getGraph: vi.fn(), getRelations: vi.fn() }));
vi.mock("@/services/memory-graph.service", () => ({ memoryGraphService: graphSvc }));
vi.mock("@v2/patterns/graph/adapters/force-graph", () => ({
  FORCE_GRAPH_CHUNK_MARKER: "mock-force-graph-marker",
  ForceGraphSurface: ({ data }: { data: { nodes: { id: string; label?: string }[]; onNodeClick?: (id: string) => void } }) => (
    <div data-testid="engine">
      {data.nodes.map((n) => (
        <button key={n.id} type="button" onClick={() => data.onNodeClick?.(n.id)}>
          {`node ${n.label}`}
        </button>
      ))}
    </div>
  ),
}));

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

const lensGraph = (id: string) => ({
  rootMemoryId: id,
  nodes: [
    { id, title: "Root", tags: [], priorityScore: 0.5, createdAt: "", invalidatedAt: null, depth: 0, sector: "decisions" },
    { id: id === B ? A : B, title: id === B ? "Alpha" : "Beta", tags: [], priorityScore: 0.9, createdAt: "", invalidatedAt: null, depth: 1 },
    { id: C, title: "Gamma", tags: [], priorityScore: 0.2, createdAt: "", invalidatedAt: null, depth: 1, sector: "plans" },
  ],
  edges: [
    { id: "e1", sourceId: id, targetId: id === B ? A : B, relationType: "similar", strength: 0.5, createdBy: "", createdAt: "", invalidatedAt: null },
    { id: "e2", sourceId: C, targetId: id, relationType: "extends", strength: 0.7, createdBy: "", createdAt: "", invalidatedAt: null },
  ],
  stats: { totalNodes: 3, totalEdges: 2, maxDepthReached: 1 },
});

const row = (id: string, title: string): TMemory => ({
  id, title, content: "", tags: [], importance: "high", status: "active", accessCount: 0,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
});

function setViewport(width: number) {
  window.matchMedia = ((query: string) => {
    const min = /min-width:\s*(\d+)px/.exec(query);
    return {
      matches: min ? width >= Number(min[1]) : false, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

function Probe() {
  const location = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="url">{location.pathname + location.search}</output>
      <output data-testid="nav">{type}</output>
      <button type="button" onClick={() => navigate("/memories?q=external")}>
        go external
      </button>
      <button type="button" onClick={() => navigate(`/memories?memory=${A}`)}>
        go memory
      </button>
      <button type="button" onClick={() => navigate(-1)}>
        go back
      </button>
    </>
  );
}

function ListPane(ctx: ListPaneContext) {
  return (
    <ul>
      {ctx.list.data?.rows.map((r) => (
        <li key={r.id}>
          <button type="button" onClick={() => ctx.onSelect(r.id)}>{r.title}</button>
        </li>
      ))}
    </ul>
  );
}
function ReaderPane(ctx: ReaderPaneContext) {
  return (
    <div data-testid="reader">
      {ctx.creating ? "creating" : `reading ${ctx.memoryId}`}
      <button type="button" onClick={ctx.onClose}>close reader</button>
    </div>
  );
}
function EditorsPane() {
  return (
    <div>
      <textarea aria-label="body" />
      <div contentEditable suppressContentEditableWarning data-testid="editable" />
    </div>
  );
}
/** A reader pane with the lens button wired as MemoryReader wires it (ref, pressed state, toggle). */
function LensPane(ctx: ReaderPaneContext) {
  return (
    <div data-testid="reader">
      {`reading ${ctx.memoryId}`}
      {ctx.onLens ? (
        <button type="button" ref={ctx.lensButtonRef} aria-pressed={ctx.lensOpen} onClick={ctx.onLens}>
          Open in lens
        </button>
      ) : null}
      <textarea aria-label="body" />
      <button type="button" onClick={ctx.onClose}>close reader</button>
    </div>
  );
}
const panes: MemoriesReaderProps = { ListPane, ReaderPane };
const lensPanes: MemoriesReaderProps = { ListPane, ReaderPane: LensPane };

function renderReader(entry: string, role: MatrixRole = "admin", props: MemoriesReaderProps = panes) {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "T" } };
  return renderWithProviders(
    <ConfirmProvider>
      <MemoriesReader {...props} />
      <Probe />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [entry] } },
  );
}
const url = () => screen.getByTestId("url").textContent;
const navType = () => screen.getByTestId("nav").textContent;

beforeEach(() => {
  localStorage.setItem("allye_current_team_id", "team-1");
  svc.listPage.mockResolvedValue({ rows: [row(A, "Alpha"), row(B, "Beta")], total: 1117 });
  svc.getStats.mockResolvedValue({ total: 2 });
  graphSvc.getGraph.mockImplementation(async (id: string) => lensGraph(id));
  setViewport(1852);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("desktop layout (AC-01)", () => {
  it("shows the top bar, the list and the reader and selects the first memory by replacing history", async () => {
    renderReader("/memories");
    expect(screen.getByRole("heading", { name: /memories/ })).toBeInTheDocument();
    expect(await screen.findByText("1,117")).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "search memories" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "new memory" })).toBeInTheDocument();
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}`));
    expect(navType()).toBe("REPLACE");
    expect(await screen.findByTestId("reader")).toHaveTextContent(`reading ${A}`);
    expect(screen.getByRole("complementary", { name: "Memories list" })).toBeInTheDocument();
  });

  it("replaces an invalid memory id with the first listed one", async () => {
    renderReader("/memories?memory=../x&q=a");
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}&q=a`));
    expect(navType()).toBe("REPLACE");
  });

  it("shows the no-selection placeholder while the list is empty under a search", async () => {
    svc.listPage.mockResolvedValue({ rows: [], total: 0 });
    renderReader("/memories?q=zzz");
    expect(await screen.findByText("Select a memory")).toBeInTheDocument();
    expect(screen.queryByText("No memories yet")).not.toBeInTheDocument();
  });

  it("hides the count when X-Total-Count is absent", async () => {
    svc.listPage.mockResolvedValue({ rows: [row(A, "Alpha")], total: undefined });
    renderReader("/memories");
    await screen.findByTestId("reader");
    expect(screen.queryByLabelText(/^\d+ memories$/)).not.toBeInTheDocument();
  });

  it("selecting a row replaces the history entry on desktop", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`);
    await user.click(await screen.findByRole("button", { name: "Beta" }));
    expect(url()).toBe(`/memories?memory=${B}`);
    expect(navType()).toBe("REPLACE");
    act(() => window.history.back());
    expect(url()).toBe(`/memories?memory=${B}`);
  });
});

describe("selection kept by id (AC-02)", () => {
  it("keeps a selected memory a filter excludes and shows the hint", async () => {
    svc.listPage.mockResolvedValue({ rows: [row(A, "Alpha"), row(B, "Beta")], total: 2 });
    renderReader(`/memories?memory=${C}&sectors=plans`);
    expect(await screen.findByText(/not in this list/i)).toBeInTheDocument();
    expect(screen.getByTestId("reader")).toHaveTextContent(`reading ${C}`);
    expect(url()).toBe(`/memories?memory=${C}&sectors=plans`);
  });

  it("shows the hint for a search that excludes the memory", async () => {
    svc.listPage.mockResolvedValue({ rows: [row(A, "Alpha")], total: 1 });
    renderReader(`/memories?memory=${C}&q=alp`);
    expect(await screen.findByText(/not in this list/i)).toBeInTheDocument();
  });

});

describe("mobile (AC-03, BR-07, D-23)", () => {
  beforeEach(() => setViewport(390));

  it("shows only the list, never autoselects and renders no lens button", async () => {
    renderReader("/memories", "admin", lensPanes);
    expect(await screen.findByRole("button", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.queryByTestId("reader")).not.toBeInTheDocument();
    expect(url()).toBe("/memories");
    expect(screen.queryByRole("button", { name: /lens/i })).not.toBeInTheDocument();
  });

  it("pushes ?memory on activation and Back returns to the list keeping the filters", async () => {
    const user = userEvent.setup();
    renderReader("/memories?sectors=plans");
    await user.click(await screen.findByRole("button", { name: "Alpha" }));
    expect(url()).toBe(`/memories?memory=${A}&sectors=plans`);
    expect(navType()).toBe("PUSH");
    expect(screen.getByTestId("reader")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back to memories" }));
    await waitFor(() => expect(url()).toBe("/memories?sectors=plans"));
    expect(await screen.findByRole("button", { name: "Alpha" })).toBeInTheDocument();
  });

  it("Back after an in-app link (not pushed by the list) replaces instead of leaving", async () => {
    const user = userEvent.setup();
    renderReader("/memories?q=x");
    await screen.findByRole("button", { name: "Alpha" });
    await user.click(screen.getByRole("button", { name: "go memory" }));
    expect(navType()).toBe("PUSH");
    await user.click(await screen.findByRole("button", { name: "Back to memories" }));
    expect(url()).toBe("/memories");
    expect(navType()).toBe("REPLACE");
  });

  it("closing create on mobile uses history when the button pushed it, replace on a deep link", async () => {
    const user = userEvent.setup();
    renderReader("/memories?q=x");
    await user.click((await screen.findAllByRole("button", { name: "new memory" }))[0]);
    expect(url()).toBe("/memories?new=1&q=x");
    expect(navType()).toBe("PUSH");
    await user.click(await screen.findByRole("button", { name: "Back to memories" }));
    await waitFor(() => expect(url()).toBe("/memories?q=x"));
    expect(navType()).toBe("POP");
  });

});

describe("lens (ALY-128.2; AC-01, AC-05, AC-07, BR-02, BR-03, BR-04, D-15, D-38)", () => {
  const lensRegion = () => screen.queryByRole("region", { name: "Memory lens" });
  const lensButton = () => screen.getByRole("button", { name: "Open in lens" });
  const openLens = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("button", { name: "Open in lens" }));
    await screen.findByRole("list", { name: "Neighbours" });
  };

  it("opens from the reader by pushing lens=1 and shows the panel next to the reader", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`, "admin", lensPanes);
    expect(lensRegion()).toBeNull();
    await openLens(user);
    expect(url()).toBe(`/memories?memory=${A}&lens=1`);
    expect(navType()).toBe("PUSH");
    const region = lensRegion() as HTMLElement;
    expect(within(region).getByRole("button", { name: "Close lens" })).toBeInTheDocument();
    expect(within(region).getByText("click a node to read it · esc to close")).toBeInTheDocument();
    // Next to the reader, inside the desktop body: list column, memory, lens.
    expect(region.previousElementSibling).toHaveAccessibleName("Memory");
    expect(lensButton()).toHaveAttribute("aria-pressed", "true");
    expect(graphSvc.getGraph).toHaveBeenCalledWith(A, expect.objectContaining({ depth: 1, limit: 40 }), expect.anything());
  });

  it("the close control goes back when the lens was opened by that push, and focus returns to the lens button", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`, "admin", lensPanes);
    await openLens(user);
    await user.click(screen.getByRole("button", { name: "Close lens" }));
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}`));
    expect(navType()).toBe("POP");
    expect(lensRegion()).toBeNull();
    await waitFor(() => expect(lensButton()).toHaveFocus());
    expect(lensButton()).toHaveAttribute("aria-pressed", "false");
  });

  it("a deep link with lens=1 opens the lens; closing replaces it away and returns focus", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}&lens=1&q=x`, "admin", lensPanes);
    await screen.findByRole("list", { name: "Neighbours" });
    await user.click(screen.getByRole("button", { name: "Close lens" }));
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}&q=x`));
    expect(navType()).toBe("REPLACE");
    await waitFor(() => expect(lensButton()).toHaveFocus());
  });

  it("Esc closes the lens and returns focus to the lens button; Esc typed in a field or under a dialog does not", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`, "admin", lensPanes);
    await openLens(user);
    const body = screen.getByLabelText("body");
    body.focus();
    fireEvent.keyDown(body, { key: "Escape" });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    fireEvent.keyDown(document.body, { key: "Escape" });
    dialog.remove();
    expect(url()).toBe(`/memories?memory=${A}&lens=1`);
    expect(lensRegion()).not.toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}`));
    expect(navType()).toBe("POP");
    await waitFor(() => expect(lensButton()).toHaveFocus());
  });

  it("a NEIGHBOURS row replaces memory and keeps the lens; closing then keeps that memory by replace (BR-02, D-38)", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`, "admin", lensPanes);
    await openLens(user);
    await user.click(within(screen.getByRole("list", { name: "Neighbours" })).getByRole("button", { name: /Beta/ }));
    expect(url()).toBe(`/memories?memory=${B}&lens=1`);
    expect(navType()).toBe("REPLACE");
    expect(screen.getByTestId("reader")).toHaveTextContent(`reading ${B}`);
    await waitFor(() => expect(graphSvc.getGraph).toHaveBeenLastCalledWith(B, expect.anything(), expect.anything()));
    // Back would revert the selection to A: the memory changed, so the lens closes by replace instead.
    await user.click(screen.getByRole("button", { name: "Close lens" }));
    await waitFor(() => expect(url()).toBe(`/memories?memory=${B}`));
    expect(navType()).toBe("REPLACE");
    expect(screen.getByTestId("reader")).toHaveTextContent(`reading ${B}`);
    expect(lensRegion()).toBeNull();
    await waitFor(() => expect(lensButton()).toHaveFocus());
    // The push flag went with the lens: Back from here is the entry before the lens (A, no lens).
    await user.click(screen.getByRole("button", { name: "go back" }));
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}`));
    expect(lensRegion()).toBeNull();
  });

  it("a list row selected while the lens is open replaces memory and the lens follows it", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`, "admin", lensPanes);
    await openLens(user);
    await user.click(within(screen.getByRole("complementary", { name: "Memories list" })).getByRole("button", { name: "Beta" }));
    expect(url()).toBe(`/memories?memory=${B}&lens=1`);
    expect(navType()).toBe("REPLACE");
    await waitFor(() => expect(graphSvc.getGraph).toHaveBeenLastCalledWith(B, expect.anything(), expect.anything()));
    expect(lensRegion()).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Close lens" }));
    await waitFor(() => expect(url()).toBe(`/memories?memory=${B}`));
    expect(navType()).toBe("REPLACE");
  });

  it("clearing the selection (delete, not-available link) drops the lens, so the autoselect does not reopen it", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${C}&lens=1`, "admin", lensPanes);
    await screen.findByRole("list", { name: "Neighbours" });
    await user.click(screen.getByRole("button", { name: "close reader" }));
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}`));
    expect(lensRegion()).toBeNull();
  });

  it("a node click replaces memory and keeps the lens open (AC-05)", async () => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}&lens=1`, "admin", lensPanes);
    await user.click(await screen.findByRole("button", { name: "node Gamma" }));
    expect(url()).toBe(`/memories?memory=${C}&lens=1`);
    expect(navType()).toBe("REPLACE");
    expect(lensRegion()).not.toBeNull();
  });

  it("offers no lens and ignores lens=1 below 768px (BR-04)", async () => {
    setViewport(390);
    renderReader(`/memories?memory=${A}&lens=1`, "admin", lensPanes);
    expect(await screen.findByTestId("reader")).toHaveTextContent(`reading ${A}`);
    expect(screen.queryByRole("button", { name: "Open in lens" })).toBeNull();
    expect(lensRegion()).toBeNull();
    expect(graphSvc.getGraph).not.toHaveBeenCalled();
  });

  it("offers no lens without a selected memory", () => {
    const seen: Array<ReaderPaneContext["onLens"]> = [];
    const Spy = (ctx: ReaderPaneContext) => {
      seen.push(ctx.onLens);
      return null;
    };
    svc.listPage.mockReturnValue(new Promise(() => undefined));
    renderReader("/memories?new=1", "admin", { ...lensPanes, ReaderPane: Spy });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((fn) => fn === undefined)).toBe(true);
  });

  it("a lens 404 shows 'not available' inside the lens only, while the reader keeps the memory (AC-06, BR-07)", async () => {
    svc.getById.mockResolvedValue(row(A, "Alpha"));
    graphSvc.getRelations.mockResolvedValue({ memoryId: A, outgoing: [], incoming: [] });
    graphSvc.getGraph.mockRejectedValue(
      new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 404, statusText: "", headers: {}, config: {} as never,
        data: { error: { message: { code: "NOT_FOUND", message: "Memory not found" } } },
      }),
    );
    renderReader(`/memories?memory=${A}&lens=1`, "admin", { ListPane, ReaderPane: MemoryReader });
    const lens = await screen.findByRole("region", { name: "Memory lens" });
    expect(await within(lens).findByText("Lens not available")).toBeInTheDocument();
    // The real reader pane is untouched by the lens failure: the memory's article and heading stay.
    const reader = screen.getByRole("region", { name: "Memory" });
    expect(await within(reader).findByRole("article", { name: "Alpha" })).toBeInTheDocument();
    expect(within(reader).getByRole("heading", { name: /^Alpha/ })).toBeInTheDocument();
    expect(within(reader).queryByText(/not available/i)).toBeNull();
    expect(url()).toBe(`/memories?memory=${A}&lens=1`);
  });
});

describe("empty library and roles (AC-18)", () => {
  beforeEach(() => svc.listPage.mockResolvedValue({ rows: [], total: 0 }));

  it("shows the empty card with a new memory action for an editor", async () => {
    renderReader("/memories");
    const card = (await screen.findByText("No memories yet")).closest("div") as HTMLElement;
    expect(within(card.parentElement as HTMLElement).getByRole("button", { name: "new memory" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "new memory" })).toHaveLength(2);
  });

  it("shows the empty card without any new memory control for a viewer", async () => {
    renderReader("/memories", "viewer");
    expect(await screen.findByText("No memories yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "new memory" })).not.toBeInTheDocument();
  });
});

describe("create mode and permissions (BR-04 gate, AC-12 url part)", () => {
  it("ignores ?new=1 for a viewer and hides the button", async () => {
    renderReader(`/memories?new=1&memory=${A}`, "viewer");
    expect(await screen.findByTestId("reader")).toHaveTextContent(`reading ${A}`);
    expect(screen.queryByRole("button", { name: "new memory" })).not.toBeInTheDocument();
  });

  it("normalises ?new=1 away for a viewer with no memory param and still autoselects", async () => {
    renderReader("/memories?new=1", "viewer");
    await waitFor(() => expect(url()).toBe(`/memories?memory=${A}`));
    expect(navType()).toBe("REPLACE");
  });

  it("closing create on desktop replaces; a pane close with a memory open clears it by replace", async () => {
    const user = userEvent.setup();
    renderReader("/memories?new=1&q=a");
    await user.click(await screen.findByRole("button", { name: "close reader" }));
    await waitFor(() => expect(url()).not.toContain("new=1"));
    expect(navType()).toBe("REPLACE");
    await waitFor(() => expect(url()).toContain("memory="));
    // Closing with a memory open clears `memory` by REPLACE; the desktop autoselect then re-picks the first.
    await user.click(screen.getByRole("button", { name: "close reader" }));
    await waitFor(() => expect(url()).toContain(`memory=${A}`));
    expect(navType()).toBe("REPLACE");
  });

  it("closing with a memory open on desktop clears the selection (not-available link back)", async () => {
    const user = userEvent.setup();
    svc.listPage.mockResolvedValue({ rows: [row(B, "Beta")], total: 1 });
    renderReader(`/memories?memory=${C}`);
    await screen.findByRole("button", { name: "Beta" });
    await user.click(screen.getByRole("button", { name: "close reader" }));
    await waitFor(() => expect(url()).toBe(`/memories?memory=${B}`));
    expect(navType()).toBe("REPLACE");
  });

  it("opens create for an editor via ?new=1, without autoselect, and the button pushes new=1", async () => {
    const user = userEvent.setup();
    renderReader("/memories?new=1");
    expect(await screen.findByTestId("reader")).toHaveTextContent("creating");
    await screen.findByRole("button", { name: "Alpha" });
    expect(url()).toBe("/memories?new=1");

    renderReader(`/memories?memory=${A}`);
    const buttons = await screen.findAllByRole("button", { name: "new memory" });
    await user.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(screen.getAllByTestId("url").some((el) => el.textContent === `/memories?memory=${A}&new=1`)).toBe(true));
  });
});

describe("stats failure (AC-18)", () => {
  it("shows the message with a retry in the top bar while the list keeps working", async () => {
    svc.getStats.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ total: 2 });
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`);
    const alert = await screen.findByRole("alert", undefined, { timeout: 5000 });
    expect(screen.getByRole("button", { name: "Alpha" })).toBeInTheDocument();
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(svc.getStats).toHaveBeenCalledTimes(2));
  });
});

describe("search (AC-08)", () => {
  it("writes the trimmed q after 300 ms and requests it", async () => {
    renderReader(`/memories?memory=${A}`);
    await screen.findByRole("button", { name: "Alpha" });
    vi.useFakeTimers();
    const input = screen.getByRole("searchbox", { name: "search memories" });
    fireEvent.change(input, { target: { value: "  auth  " } });
    act(() => void vi.advanceTimersByTime(299));
    expect(url()).toBe(`/memories?memory=${A}`);
    act(() => void vi.advanceTimersByTime(1));
    expect(url()).toBe(`/memories?memory=${A}&q=auth`);
    vi.useRealTimers();
    await waitFor(() => expect(svc.listPage).toHaveBeenCalledWith(expect.objectContaining({ query: "auth", includeTeam: true })));
  });

  it("debounces: only the last value is written, and the field is capped at 2000 characters", async () => {
    renderReader(`/memories?memory=${A}`);
    await screen.findByRole("button", { name: "Alpha" });
    vi.useFakeTimers();
    const input = screen.getByRole("searchbox", { name: "search memories" });
    fireEvent.change(input, { target: { value: "a" } });
    act(() => void vi.advanceTimersByTime(200));
    fireEvent.change(input, { target: { value: "ab" } });
    act(() => void vi.advanceTimersByTime(299));
    expect(url()).toBe(`/memories?memory=${A}`);
    act(() => void vi.advanceTimersByTime(1));
    expect(url()).toBe(`/memories?memory=${A}&q=ab`);
    expect(input).toHaveAttribute("maxlength", "2000");
  });

  it("clearing the text removes q", async () => {
    renderReader(`/memories?memory=${A}&q=old`);
    const input = (await screen.findByRole("searchbox", { name: "search memories" })) as HTMLInputElement;
    expect(input.value).toBe("old");
    vi.useFakeTimers();
    fireEvent.change(input, { target: { value: "" } });
    act(() => void vi.advanceTimersByTime(300));
    expect(url()).toBe(`/memories?memory=${A}`);
  });
});

describe("`/` shortcut (AC-19, D-27)", () => {
  it("focuses the search from the page", async () => {
    renderReader(`/memories?memory=${A}`);
    await screen.findByRole("button", { name: "Alpha" });
    const input = screen.getByRole("searchbox", { name: "search memories" });
    fireEvent.keyDown(document.body, { key: "/" });
    expect(input).toHaveFocus();
    expect(input).toHaveValue("");
  });

  it.each([
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["alt", { altKey: true }],
  ])("ignores / with %s", async (_n, mods) => {
    renderReader(`/memories?memory=${A}`);
    await screen.findByRole("button", { name: "Alpha" });
    fireEvent.keyDown(document.body, { key: "/", ...mods });
    expect(screen.getByRole("searchbox", { name: "search memories" })).not.toHaveFocus();
  });

  it("does not steal / typed in another field, an editor or a dialog, and leaves Cmd+K alone", async () => {
    renderReader(`/memories?memory=${A}`, "admin", {
      ...panes,
      ReaderPane: EditorsPane,
    });
    await screen.findByRole("button", { name: "Alpha" });
    const search = screen.getByRole("searchbox", { name: "search memories" });
    const textarea = screen.getByLabelText("body");
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "/" });
    expect(search).not.toHaveFocus();
    const editable = screen.getByTestId("editable");
    Object.defineProperty(editable, "isContentEditable", { value: true });
    fireEvent.keyDown(editable, { key: "/" });
    expect(search).not.toHaveFocus();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    fireEvent.keyDown(document.body, { key: "/" });
    expect(search).not.toHaveFocus();
    dialog.remove();

    const notPrevented = fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(notPrevented).toBe(true);
  });
});

describe("unsaved draft guard (AC-16, BR-05)", () => {
  function DraftPane(ctx: ReaderPaneContext) {
    return (
      <div>
        <button type="button" onClick={() => ctx.onDirtyChange?.(true)}>make dirty</button>
        <span data-testid="epoch">{ctx.discardEpoch}</span>
        <button type="button" onClick={ctx.onClose}>close reader</button>
        <button type="button" onClick={() => ctx.onSelect(B)}>chip</button>
      </div>
    );
  }

  it.each([
    ["row click", "Beta"],
    ["related chip", "chip"],
    ["new", "new memory"],
    ["close", "close reader"],
  ])("%s asks Discard / Keep editing first and only Discard navigates", async (_label, name) => {
    const user = userEvent.setup();
    renderReader(`/memories?memory=${A}`, "admin", { ...panes, ReaderPane: DraftPane });
    await screen.findByRole("button", { name: "Beta" });
    await user.click(screen.getByRole("button", { name: "make dirty" }));
    const before = url();
    await user.click(screen.getAllByRole("button", { name })[0]);
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Keep editing" })).toBeNull());
    expect(url()).toBe(before);

    await user.click(screen.getAllByRole("button", { name })[0]);
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    // Close clears the selection and the desktop autoselect picks the first row again, so the epoch is the proof.
    await waitFor(() => expect(screen.getByTestId("epoch")).toHaveTextContent("1"));
    if (name !== "close reader") expect(url()).not.toBe(before);
  });
});
