import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_KINDS, agentKindName } from "@/lib/agent-kinds";
import { notifyError } from "@v2/ui/errors/notify-error";
import { connectStore, useConnectStore } from "../../connect-store";
import { ConnectAgentDialog, CONNECT_DIALOG_CHUNK_MARKER } from "../ConnectAgentDialog";
import { HARNESS_IDS, HARNESS_NAMES, type HarnessId } from "../match-harness";

// ConnectAgentDialog (ALY-254.3, AC-08 to AC-22, AC-28, AC-30): the guide dialog with the status footer. The data hook
// is a mock; the store, the guide data, the CopyButton and the Radix dialog are real.

vi.mock("@v2/ui/errors/notify-error", () => ({ notifyError: vi.fn() }));
const env = vi.hoisted(() => ({
  mobile: false,
  tenantName: "Acme" as string | null,
  polling: [] as boolean[],
  status: null as unknown,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ tenant: env.tenantName === null ? null : { id: "t1", name: env.tenantName, type: "org" } }),
}));
vi.mock("@/hooks/use-connect-status", () => ({
  useConnectStatus: ({ polling }: { polling: boolean }) => {
    env.polling.push(polling);
    return env.status;
  },
}));

type Grant = { id: string; clientName: string; createdAt: string };
interface Fixture {
  grants?: "pending" | "error" | "success";
  active?: Grant[];
  hooks?: "pending" | "error" | "success";
  /** `clientKind` is Claude Code unless the fixture says otherwise. */
  devices?: { id: string; deviceName: string; lastUsedAt: string | null; clientKind?: string }[];
  live?: "pending" | "error" | "success";
  running?: number;
  specKey?: string | null;
  /** The tool that `running` and `specKey` belong to. */
  runningKind?: string;
}
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
function setStatus(f: Fixture = {}) {
  const active = f.active ?? [];
  env.status = {
    grants: { status: f.grants ?? "success", activeGrants: active, count: active.length },
    hooks: { status: f.hooks ?? "success", devices: (f.devices ?? []).map((d) => ({ clientKind: "claude-code", ...d })) },
    live: {
      status: f.live ?? "success",
      byKind: f.running ? { [f.runningKind ?? "claude-code"]: { runningCount: f.running, newestRunningSpecKey: f.specKey ?? null } } : {},
    },
  };
  connectStore.setGrants({ status: f.grants ?? "success", count: active.length });
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}
function renderDialog(harness: HarnessId = "claude-code", entry = "/projects?view=me") {
  connectStore.openConnect({ harness });
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ConnectAgentDialog />
    </MemoryRouter>,
  );
}
const dialog = () => screen.getByRole("dialog");
const openSteps = () => userEvent.click(within(dialog()).getByRole("button", { name: /OR STEP BY STEP/ }));
const statusLine = () => dialog().querySelector<HTMLElement>('[data-part="connect-status"]')!;
const signalValue = (key: string) => within(dialog()).getByText(key, { selector: "[data-part='signal-key']" }).parentElement!.textContent;

beforeEach(() => {
  window.localStorage.clear();
  connectStore.reset();
  env.mobile = false;
  env.tenantName = "Acme";
  env.polling = [];
  vi.mocked(notifyError).mockClear();
  stubClipboard(vi.fn().mockResolvedValue(undefined));
  setStatus();
});
afterEach(() => {
  connectStore.reset();
});

describe("desktop layout (AC-08, AC-30)", () => {
  it("is named by its title and carries the chunk marker", () => {
    renderDialog();
    // The accent underscore is its own span, which the accessible-name computation may separate by a space.
    const d = screen.getByRole("dialog", { name: /^connect_agent ?_$/ });
    expect(CONNECT_DIALOG_CHUNK_MARKER).toBe("__ALLYE_V2_CONNECT_DIALOG_CHUNK__");
    expect(d).toHaveAttribute("data-chunk", CONNECT_DIALOG_CHUNK_MARKER);
  });

  it("shows header, subtitle, rail, footer actions and the server hint", () => {
    renderDialog();
    expect(within(dialog()).getByText("$ connect / Claude Code")).toBeInTheDocument();
    expect(within(dialog()).getByText("Set up Allye in your agent and sign in.")).toBeInTheDocument();
    expect(within(dialog()).getByText("// YOUR HARNESS")).toBeInTheDocument();
    expect(within(dialog()).getByText("Server for every harness")).toBeInTheDocument();
    expect(within(dialog()).getByText("mcp.allye.app/mcp")).toBeInTheDocument();
    expect(within(dialog()).getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(within(dialog()).getByRole("button", { name: "Done" })).toBeInTheDocument();
    const rail = within(dialog()).getAllByRole("button", { pressed: false }).concat(within(dialog()).getAllByRole("button", { pressed: true }));
    expect(rail.filter((b) => /^(Claude Code|Codex|OpenCode|Pi|OMP|OpenBot)/.test(b.textContent ?? ""))).toHaveLength(6);
    expect(dialog().textContent).not.toContain("About two minutes");
    const entries = [...dialog().querySelectorAll("button[aria-pressed]")].map((b) => b.textContent);
    expect(entries.map((text) => text!.split(",")[0])).toEqual(["Claude Code", "Codex", "OpenCode", "Pi", "OMP", "OpenBot"]);
    expect(entries[5]).toContain("bot app · guided setup");
  });

  it("Full docs opens landingUrl(docs path) in a new tab with noopener noreferrer (AC-21)", () => {
    renderDialog("codex");
    const link = within(dialog()).getByRole("link", { name: "Full docs" });
    expect(link).toHaveAttribute("href", "https://allye.app/docs/install/codex");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("polls only while mounted: the status hook is asked for polling (AC-19)", () => {
    renderDialog();
    expect(env.polling.length).toBeGreaterThan(0);
    expect(new Set(env.polling)).toEqual(new Set([true]));
  });
});

describe("harness selection (AC-09)", () => {
  it("selects from the rail: aria-pressed, header, guide and the stored last harness", async () => {
    renderDialog();
    const codex = within(dialog()).getByRole("button", { name: /^Codex/ });
    expect(codex).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(codex);
    expect(codex).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog()).getByRole("button", { name: /^Claude Code/ })).toHaveAttribute("aria-pressed", "false");
    expect(within(dialog()).getByText("$ connect / Codex")).toBeInTheDocument();
    expect(window.localStorage.getItem("allye:connect:harness")).toBe("codex");
    expect(within(dialog()).getByText(/^Paste into Codex\./)).toBeInTheDocument();
  });

});

describe("guide content (AC-10 to AC-14)", () => {
  it("Claude Code: the card, then behind the disclosure four steps with the tenant name in step 3", async () => {
    renderDialog("claude-code");
    const d = within(dialog());
    expect(d.getByText("Guided setup: paste one sentence")).toBeInTheDocument();
    expect(d.queryByText("Add the Allye marketplace")).toBeNull();
    await openSteps();
    for (const title of ["Add the Allye marketplace", "Install the plugin and reload", "Connect the MCP server (OAuth)", "Pair hooks · optional"]) {
      expect(d.getByText(title)).toBeInTheDocument();
    }
    expect(d.getByText(/sign in, pick Acme, approve/)).toBeInTheDocument();
    expect(d.getByText("/plugin marketplace add devshire-inc/allye-plugin")).toBeInTheDocument();
  });

  it("a tenant name is plain text, and a missing tenant reads 'your organization'", async () => {
    env.tenantName = "<i>Evil</i>";
    const first = renderDialog("claude-code");
    await openSteps();
    expect(dialog().querySelector("i")).toBeNull();
    expect(within(dialog()).getByText(/pick <i>Evil<\/i>, approve/)).toBeInTheDocument();
    first.unmount();
    env.tenantName = null;
    renderDialog("claude-code");
    await openSteps();
    expect(within(dialog()).getByText(/pick your organization, approve/)).toBeInTheDocument();
  });

  it.each([
    ["codex", "Codex", "Manual path: MCP server and sign-in only. Guided setup also installs the Bridge skill and the Allye section in AGENTS.md, and links your project folders.", ["codex mcp add allye --url https://mcp.allye.app/mcp\ncodex mcp get allye", "codex mcp login allye"]],
    ["opencode", "OpenCode", "Manual path: MCP server and sign-in only. Guided setup also installs the Allye plugin and links your project folders.", ['"mcp": { "allye": { "type": "remote", "url": "https://mcp.allye.app/mcp", "enabled": true } }', "opencode mcp auth allye\nopencode mcp list"]],
  ] as const)("%s: guided setup card, then a collapsed disclosure with the manual steps", async (id, tool, description, manual) => {
    renderDialog(id);
    const d = within(dialog());
    expect(d.getByText(`Set up Allye for my projects in ${tool}: read docs/setup-tools.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.`)).toBeInTheDocument();
    const toggle = d.getByRole("button", { name: /OR STEP BY STEP/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(d.getByText(description)).toBeInTheDocument();
    // getByText compares the collapsed whitespace of the node with the matcher as given.
    const flat = (code: string) => code.replace(/\s+/g, " ");
    for (const code of manual) expect(d.queryByText(flat(code))).toBeNull();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    for (const code of manual) expect(d.getByText(flat(code))).toBeInTheDocument();
    expect(d.queryByText("Bridge skill and AGENTS.md")).toBeNull(); // never a step
    expect(dialog().textContent).not.toMatch(/@\d+\.\d+/);
  });

  it.each([
    ["pi", 'pi install npm:@allye/pi@"$VERSION"'],
    ["omp", 'omp plugin install @allye/pi@"$VERSION"'],
  ] as const)("%s resolves the latest release before installing, with no literal version", async (id, install) => {
    renderDialog(id);
    await openSteps();
    const text = dialog().textContent ?? "";
    expect(text).toContain("VERSION=$(curl -fsSL https://api.github.com/repos/devshire-inc/allye-plugin/releases/latest | jq -r '.tag_name // empty')");
    expect(text).toContain(install);
    expect(text.indexOf("VERSION=$(curl")).toBeLessThan(text.indexOf(install));
    expect(text).not.toMatch(/\d+\.\d+\.\d+/);
  });

  it.each(HARNESS_IDS)("%s ends with the smoke prompt and expectation, and ships no TODO or needs API", async (id) => {
    renderDialog(id);
    const d = within(dialog());
    expect(d.getByText("Initialize Allye", { exact: false })).toBeInTheDocument();
    expect(dialog().textContent).toContain("Then ask your agent: “Initialize Allye”");
    expect(dialog().textContent).toContain("The response should show your user, your tenant and your teams.");
    const disclosure = d.queryByRole("button", { name: /OR STEP BY STEP/ });
    if (disclosure) await userEvent.click(disclosure);
    expect(dialog().textContent).not.toMatch(/TODO|needs API|LAST CALL/i);
  });
});

describe("OpenBot (ALY-335)", () => {
  const SENTENCE =
    "Set up Allye for my projects: read docs/install-openbot.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.";

  it("shows the card and the smoke row only, links its docs and copies the sentence as waiting", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderDialog("openbot");
    const d = within(dialog());
    expect(d.getByText("$ connect / OpenBot")).toBeInTheDocument();
    expect(d.getByText("Guided setup: paste one sentence")).toBeInTheDocument();
    expect(d.getByText("Paste into any OpenBot chat. Your bot sets up one Commander bot per project. It asks before it creates anything and you sign in once. All bots on your OpenBot server get access to Allye.")).toBeInTheDocument();
    expect(d.getByText(SENTENCE)).toBeInTheDocument();
    expect(dialog().textContent).toContain("Then ask your agent: “Initialize Allye”");
    expect(dialog().querySelector("[data-part='step-number']")).toBeNull();
    expect(d.queryByText("// OR STEP BY STEP")).toBeNull();
    const docs = d.getByRole("link", { name: "Full docs" });
    expect(docs).toHaveAttribute("href", "https://allye.app/docs/install/openbot");
    expect(docs).toHaveAttribute("target", "_blank");
    await act(async () => {
      fireEvent.click(d.getByRole("button", { name: "Copy command" }));
    });
    expect(writeText).toHaveBeenCalledWith(SENTENCE);
    expect(connectStore.getState().waiting).toBe("openbot");
    expect(d.getByRole("button", { name: /^OpenBot ?, waiting/ })).toBeInTheDocument();
  });

  it("is connected by an OpenBot grant, and HOOKS and LIVE are not available there yet", () => {
    setStatus({
      active: [{ id: "g1", clientName: "OpenBot", createdAt: ago(2 * 60_000) }],
      devices: [{ id: "d1", deviceName: "dev-vps", lastUsedAt: ago(60_000) }],
      running: 1,
    });
    renderDialog("openbot");
    expect(within(dialog()).getByRole("button", { name: /^OpenBot ?, connected/ })).toBeInTheDocument();
    expect(statusLine()).toHaveTextContent("● 1 agent connected · OpenBot");
    expect(signalValue("MCP")).toContain("authorized · OpenBot · 2m ago");
    expect(signalValue("HOOKS")).toContain("not available there yet");
    expect(signalValue("LIVE")).toContain("not available there yet");
  });
});

describe("hooks and Live per tool (ALY-353)", () => {
  const codexOnly: Fixture = {
    devices: [{ id: "d1", deviceName: "codex-box", lastUsedAt: ago(60_000), clientKind: "codex" }],
    running: 1,
    runningKind: "codex",
    specKey: "ALY-353",
  };

  it("shows a paired Codex and its session under Codex (AC-03)", () => {
    setStatus(codexOnly);
    renderDialog("codex");
    expect(signalValue("HOOKS")).toContain("paired · codex-box · seen 1m ago");
    expect(signalValue("LIVE")).toContain("1 session running · ALY-353");
  });

  it.each(["claude-code", "opencode"] as const)("shows nothing of a Codex device or session under %s (AC-03, BR-02)", (id) => {
    setStatus(codexOnly);
    renderDialog(id);
    expect(signalValue("HOOKS")).toContain("not paired");
    expect(signalValue("LIVE")).toContain("no session yet");
    expect(dialog().textContent).not.toContain("codex-box");
  });

  it("takes each tool's own device when several tools are paired (BR-02)", () => {
    setStatus({
      devices: [
        { id: "d1", deviceName: "codex-box", lastUsedAt: ago(60_000), clientKind: "codex" },
        { id: "d2", deviceName: "open-box", lastUsedAt: ago(120_000), clientKind: "opencode" },
      ],
    });
    renderDialog("opencode");
    expect(signalValue("HOOKS")).toContain("paired · open-box · seen 2m ago");
  });

  it("does not check the Claude Code pair step for a Codex device (BR-02)", async () => {
    setStatus({ ...codexOnly, active: [{ id: "g1", clientName: "Claude Code", createdAt: ago(60_000) }] });
    renderDialog("claude-code");
    await openSteps();
    expect([...dialog().querySelectorAll("[data-part='step-number']")].map((n) => n.textContent)).toEqual(["✓", "✓", "✓", "4"]);
  });

  it("names the paired tools as the settings do (BR-01)", () => {
    for (const kind of AGENT_KINDS) expect(HARNESS_NAMES[kind]).toBe(agentKindName(kind));
  });

  it.each(["pi", "omp", "openbot"] as const)("says hooks and Live are not available there yet on %s (AC-04)", (id) => {
    setStatus(codexOnly);
    renderDialog(id);
    expect(signalValue("HOOKS")).toContain("not available there yet");
    expect(signalValue("LIVE")).toContain("not available there yet");
  });

  it.each(["codex", "opencode"] as const)("never says not paired on %s after a failed read", (id) => {
    setStatus({ hooks: "error", live: "error" });
    renderDialog(id);
    expect(signalValue("HOOKS")).toContain("status unavailable");
    expect(signalValue("LIVE")).toContain("status unavailable");
  });
});

describe("copy and waiting (AC-15, AC-16, BR-06)", () => {
  it("a successful copy while not connected switches to waiting", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderDialog("claude-code");
    expect(statusLine()).toHaveTextContent("○ no agent connected yet");
    const copies = within(dialog()).getAllByRole("button", { name: "Copy command" });
    await act(async () => {
      fireEvent.click(copies[0]);
    });
    expect(writeText).toHaveBeenCalledWith(
      "Set up Allye for my projects in Claude Code: read docs/setup-tools.md of the latest release of devshire-inc/allye-plugin on GitHub (the release, never a branch) and go through it with me step by step.",
    );
    await openSteps();
    expect(connectStore.getState().waiting).toBe("claude-code");
    expect(statusLine()).toHaveTextContent("◌ waiting for the first connection… checking every 5s");
    expect(statusLine().className).toMatch(/text-ay-warn/);
    expect(statusLine().className).toMatch(/animate-ay-pulse/);
    expect(statusLine().className).toMatch(/motion-reduce:animate-none/);
    // install steps show a check, the auth step number pulses in warn
    const numbers = [...dialog().querySelectorAll("[data-part='step-number']")];
    expect(numbers.map((n) => n.textContent)).toEqual(["✓", "✓", "3", "4"]);
    expect(numbers[2].className).toMatch(/text-ay-warn/);
    expect(numbers[2].className).toMatch(/animate-ay-pulse/);
    expect(signalValue("MCP")).toContain("waiting for OAuth approval…");
    expect(signalValue("HOOKS")).toContain("not paired · optional");
    // the selected harness dot turns warn and pulses
    const dot = within(dialog()).getByRole("button", { name: /^Claude Code/ }).querySelector("[data-part='harness-dot']")!;
    expect(dot.className).toMatch(/bg-ay-warn/);
    expect(dot.className).toMatch(/animate-ay-pulse/);
  });

  it("a failed copy shows notifyError and leaves the state alone", async () => {
    stubClipboard(vi.fn().mockRejectedValue(new Error("denied")));
    renderDialog();
    await act(async () => {
      fireEvent.click(within(dialog()).getAllByRole("button", { name: "Copy command" })[0]);
    });
    expect(notifyError).toHaveBeenCalledWith(expect.any(Error), { operation: "copy" });
    expect(connectStore.getState().waiting).toBeNull();
    expect(statusLine()).toHaveTextContent("○ no agent connected yet");
  });

  it("does not switch to waiting once connected", async () => {
    setStatus({ active: [{ id: "g1", clientName: "Claude Code", createdAt: ago(60_000) }] });
    renderDialog();
    await act(async () => {
      fireEvent.click(within(dialog()).getAllByRole("button", { name: "Copy command" })[0]);
    });
    expect(connectStore.getState().waiting).toBeNull();
  });
});

describe("connected (AC-17, AC-18)", () => {
  const active = [
    { id: "g1", clientName: "Claude Code", createdAt: ago(2 * 60_000) },
    { id: "g2", clientName: "Codex CLI", createdAt: ago(26 * 3_600_000) },
    { id: "g3", clientName: "My Bot", createdAt: ago(5 * 60_000) },
  ];

  it("lists the agents in harness order then unmatched names, with dots and checks", async () => {
    setStatus({ active, devices: [{ id: "d1", deviceName: "dev-vps", lastUsedAt: ago(60_000) }], running: 1, specKey: "ALY-253" });
    renderDialog("claude-code");
    await openSteps();
    expect(statusLine()).toHaveTextContent("● 3 agents connected · Claude Code, Codex, My Bot");
    expect(statusLine().className).toMatch(/text-ay-a\b/);
    const dotOf = (name: RegExp) => within(dialog()).getByRole("button", { name }).querySelector("[data-part='harness-dot']")!.className;
    expect(dotOf(/^Claude Code/)).toMatch(/bg-ay-a\b/);
    expect(dotOf(/^Codex/)).toMatch(/bg-ay-a\b/);
    expect(dotOf(/^OpenCode/)).not.toMatch(/bg-ay-a\b/);
    expect([...dialog().querySelectorAll("[data-part='step-number']")].map((n) => n.textContent)).toEqual(["✓", "✓", "✓", "✓"]);
    expect(signalValue("MCP")).toContain("authorized · Claude Code · 2m ago");
    expect(signalValue("HOOKS")).toContain("paired · dev-vps · seen 1m ago");
    expect(signalValue("LIVE")).toContain("1 session running · ALY-253");
  });

  it("the Claude Code pair step is checked only with a hook credential", async () => {
    setStatus({ active: [active[0]] });
    renderDialog("claude-code");
    await openSteps();
    expect([...dialog().querySelectorAll("[data-part='step-number']")].map((n) => n.textContent)).toEqual(["✓", "✓", "✓", "4"]);
    expect(signalValue("HOOKS")).toContain("not paired");
    expect(signalValue("HOOKS")).not.toContain("optional");
    expect(signalValue("LIVE")).toContain("no session yet");
  });

  it("singular status line, and an unmatched harness reads not authorized yet with no hooks or Live", async () => {
    setStatus({ active: [active[0]] });
    renderDialog("pi");
    await openSteps();
    expect(statusLine()).toHaveTextContent("● 1 agent connected · Claude Code");
    expect(signalValue("MCP")).toContain("not authorized yet");
    expect(signalValue("HOOKS")).toContain("not available there yet");
    expect(signalValue("LIVE")).toContain("not available there yet");
    expect([...dialog().querySelectorAll("[data-part='step-number']")].map((n) => n.textContent)).toEqual(["1", "2", "3"]);
  });

  it("cuts a long device name to 32 characters, and plural sessions", () => {
    setStatus({
      active: [active[0]],
      devices: [{ id: "d1", deviceName: "x".repeat(50), lastUsedAt: null }],
      running: 3,
    });
    renderDialog("claude-code");
    expect(signalValue("HOOKS")).toContain(`paired · ${"x".repeat(32)} ·`);
    expect(signalValue("HOOKS")).not.toContain("x".repeat(33));
    expect(signalValue("LIVE")).toContain("3 sessions running");
  });

  it("has no LAST CALL row and no source lines", () => {
    setStatus({ active });
    renderDialog();
    expect(dialog().textContent).not.toMatch(/LAST CALL|GET \/api|poll \/api/);
    expect(dialog().querySelectorAll("[data-part='signal-key']")).toHaveLength(3);
  });
});

describe("loading and errors (AC-20, D-19)", () => {
  it("pending read", () => {
    setStatus({ grants: "pending" });
    renderDialog();
    expect(statusLine()).toHaveTextContent("○ checking connections…");
  });

  it("failed read: status line and MCP signal, no toast", () => {
    setStatus({ grants: "error" });
    renderDialog();
    expect(statusLine()).toHaveTextContent("○ couldn't load connection status · retrying every 5s");
    expect(signalValue("MCP")).toContain("status unavailable");
    expect(notifyError).not.toHaveBeenCalled();
  });
});

describe("status announcement (AC-30)", () => {
  it("the status line is one polite live region that changes in place", () => {
    const view = renderDialog();
    const region = statusLine();
    expect(region).toHaveAttribute("role", "status");
    expect(region).toHaveAttribute("aria-live", "polite");
    setStatus({ active: [{ id: "g1", clientName: "Claude Code", createdAt: ago(1000) }] });
    view.rerender(
      <MemoryRouter initialEntries={["/projects"]}>
        <ConnectAgentDialog />
      </MemoryRouter>,
    );
    expect(statusLine()).toBe(region);
    expect(region).toHaveTextContent("● 1 agent connected");
    expect(dialog().querySelectorAll("[data-part='connect-status']")).toHaveLength(1);
  });
});

describe("closing (AC-22)", () => {
  it("Done, Close and Escape close the store", async () => {
    for (const close of [
      () => userEvent.click(within(dialog()).getByRole("button", { name: "Done" })),
      () => userEvent.click(within(dialog()).getByRole("button", { name: "Close" })),
      () => userEvent.keyboard("{Escape}"),
    ]) {
      const view = renderDialog();
      expect(connectStore.getState().open).toBe(true);
      await close();
      expect(connectStore.getState().open).toBe(false);
      view.unmount();
    }
  });

  it("returns focus to the control that opened it", async () => {
    const opener = document.createElement("button");
    opener.textContent = "open";
    document.body.append(opener);
    connectStore.openConnect({ opener });
    // As ConnectAgentMount does: the dialog exists only while the store is open.
    function Host() {
      return useConnectStore().open ? <ConnectAgentDialog /> : null;
    }
    render(
      <MemoryRouter>
        <Host />
      </MemoryRouter>,
    );
    await userEvent.click(within(dialog()).getByRole("button", { name: "Done" }));
    await vi.waitFor(() => expect(opener).toHaveFocus());
    opener.remove();
  });
});

describe("phone sheet (AC-28)", () => {
  beforeEach(() => {
    env.mobile = true;
  });

  it("renders full screen with chips, the setup card and the stacked signals", async () => {
    setStatus({ active: [{ id: "g1", clientName: "Claude Code", createdAt: ago(60_000) }] });
    renderDialog("codex");
    const d = within(dialog());
    expect(d.getByText("$ connect / Codex")).toBeInTheDocument();
    const close = d.getByRole("button", { name: "Close" });
    expect(close.className).toMatch(/connect-close-mobile/);
    expect(d.queryByText("// YOUR HARNESS")).toBeNull();
    expect(d.queryByRole("link", { name: "Full docs" })).toBeNull();
    for (const id of HARNESS_IDS) {
      expect(d.getByRole("button", { name: new RegExp(`^${HARNESS_NAMES[id]}`) })).toHaveAttribute("aria-pressed", String(id === "codex"));
    }
    const chips = [...dialog().querySelectorAll("button[aria-pressed]")].map((b) => b.textContent!.split(",")[0]);
    expect(chips).toEqual(["Claude Code", "Codex", "OpenCode", "Pi", "OMP", "OpenBot"]);
    expect(d.getByText("Setup runs on the computer where your agent lives.")).toBeInTheDocument();
    expect(statusLine()).toHaveTextContent("● 1 agent connected · Claude Code");
    expect(d.getByText("Initialize Allye", { exact: false })).toBeInTheDocument();
    expect(dialog().querySelectorAll("[data-part='signal-key']")).toHaveLength(3);
    await userEvent.click(d.getByRole("button", { name: /^Pi/ }));
    expect(d.getByText("$ connect / Pi")).toBeInTheDocument();
  });

  it("copy link writes an http(s) web URL of the current path and search with connect=<id>, and counts as a copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderDialog("opencode", "/projects?view=me&connect=pi");
    await act(async () => {
      fireEvent.click(within(dialog()).getByRole("button", { name: "Copy link" }));
    });
    const copied = new URL(writeText.mock.calls[0][0] as string);
    expect(["http:", "https:"]).toContain(copied.protocol);
    expect(copied.pathname.endsWith("/projects")).toBe(true);
    expect(copied.searchParams.get("view")).toBe("me");
    expect(copied.searchParams.getAll("connect")).toEqual(["opencode"]);
    expect(copied.hash).toBe("");
    expect(connectStore.getState().waiting).toBe("opencode");
  });

  it("the phone copy link reads 'copy link' with the link glyph, in the accent colour, and keeps the name Copy link (canvas)", () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    renderDialog("opencode");
    const button = within(dialog()).getByRole("button", { name: "Copy link" });
    expect(button).toHaveTextContent(/^copy link$/);
    expect(button.querySelector("svg")?.getAttribute("data-glyph")).toBe("link");
    expect(button.className).toMatch(/text-ay-a\b/);
  });
});
