import { ConfirmProvider } from "@v2/ui";
import { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fetchLiveSnapshotMerged } from "@/hooks/use-live";
import { queryKeys } from "@/lib/query-keys";
import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { makeAuth } from "./harness";

// ALY-259.8 (AC-13, AC-26, BR-10, D-48, ALY-257 D-04): the Detailed Live switch in Settings -> Devices.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const http = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), delete: vi.fn() }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/pat.service", () => ({ patService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/api", () => ({ default: http }));

const SETTINGS_URL = "/api/user-settings";
const settingsBody = (body: Record<string, unknown>) => ({ data: { data: body } });
const httpError = (status: number, data: unknown = {}) =>
  new AxiosError("fail", "ERR_BAD_RESPONSE", undefined, {}, { status, data, headers: {}, statusText: "", config: {} as never });

/** GET routed by URL: devices are empty, user settings come from `settings` (or a rejection). */
function routeGets(settings: () => Promise<unknown>) {
  http.get.mockImplementation((url: string) =>
    url === SETTINGS_URL ? settings() : Promise.resolve({ data: { data: { items: [] } } }),
  );
}
const settingsGets = () => http.get.mock.calls.filter(([url]) => url === SETTINGS_URL).length;

function makeClient() {
  // gcTime Infinity so the seeded Live caches (no observers) survive until the assertions.
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
}

// The cached run is NEWER than the server snapshot: without an authoritative fetch the merge would keep it (ALY-260 D-01).
const CACHED_LAST_EVENT_AT = "2026-10-28T10:00:30.000Z";
const SERVER_LAST_EVENT_AT = "2026-10-28T10:00:00.000Z";
const SNAPSHOT_URL = "/api/live";

function serverSnapshot() {
  return {
    data: {
      data: {
        serverTime: "2026-10-28T10:01:00.000Z",
        runs: [
          {
            id: "run-1",
            shortId: "abcd",
            agentKind: "claude",
            deviceName: "laptop",
            role: "session",
            mode: null,
            state: "idle",
            stateSince: SERVER_LAST_EVENT_AT,
            startedAt: "2026-10-28T09:00:00.000Z",
            lastEventAt: SERVER_LAST_EVENT_AT,
            endedAt: null,
            endReason: null,
            stale: false,
            tool: null,
            noteCode: null,
            attention: null,
            binding: null,
            gates: [],
            returnedCount: 0,
            subagents: [
              {
                id: "s1",
                type: null,
                role: null,
                taskKey: null,
                state: "ended",
                outcome: null,
                outcomeCode: null,
                startedAt: "2026-10-28T09:30:00.000Z",
                endedAt: SERVER_LAST_EVENT_AT,
                tool: null,
              },
            ],
          },
        ],
        specs: [],
        events: [],
      },
    },
  };
}

type SnapshotRun = {
  state: string;
  tool: string | null;
  lastEventAt: string;
  trail?: unknown;
  summary?: string | null;
  subagents: Array<{ state: string; trail?: unknown; summary?: string | null }>;
};

/** Saves Detailed Live, then runs the first snapshot fetch the way the refetch after the save does. */
async function saveThenFetchSnapshot(clickInitiallyOn: boolean) {
  http.patch.mockResolvedValue(settingsBody({ theme: "allye", detailedLive: clickInitiallyOn }));
  routeGets(() => Promise.resolve(settingsBody({ theme: "allye", detailedLive: !clickInitiallyOn })));
  const queryClient = makeClient();
  seedLive(queryClient);
  renderDevices(queryClient);
  const toggle = await findSwitch();
  await waitFor(() => expect(toggle).not.toBeDisabled());
  await userEvent.click(toggle);
  await waitFor(() => expect(http.patch).toHaveBeenCalledWith(SETTINGS_URL, { detailedLive: clickInitiallyOn }));
  await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", String(clickInitiallyOn)));
  http.get.mockImplementation((url: string) =>
    url === SNAPSHOT_URL ? Promise.resolve(serverSnapshot()) : Promise.resolve({ data: { data: { items: [] } } }),
  );
  const merged = await fetchLiveSnapshotMerged(queryClient);
  return merged.runs[0] as unknown as SnapshotRun;
}

function seedLive(queryClient: QueryClient) {
  queryClient.setQueryData(queryKeys.live.runEvents("run-1"), { pages: [{ events: [], nextBefore: null }], pageParams: [null] });
  queryClient.setQueryData(queryKeys.live.runTail("run-1"), []);
  queryClient.setQueryData(queryKeys.live.snapshot(), {
    serverTime: "2026-10-28T10:00:00.000Z",
    runs: [
      {
        id: "run-1",
        state: "working",
        tool: "Edit",
        lastEventAt: CACHED_LAST_EVENT_AT,
        // ALY-264 D-06, D-12: the trails (stored and pushed phrases) are the only activity texts; stateFlips is metadata and stays.
        trail: { items: [{ at: "2026-10-28T10:00:00.000Z", text: "Read spec ALY-2" }], verbs: [], count: 1 },
        stateFlips: 3,
        subagents: [
          {
            id: "s1",
            state: "running",
            trail: { items: [{ at: "2026-10-28T10:00:00.000Z", text: "Run vitest" }], verbs: [], count: 1 },
          },
        ],
      },
    ],
    specs: [],
    events: [],
  });
}

function renderDevices(queryClient = makeClient()) {
  return renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
    </ConfirmProvider>,
    { queryClient, routerProps: { initialEntries: ["/settings?tab=devices"] } },
  );
}

const findSwitch = () => screen.findByRole("switch", { name: "Detailed Live" });

describe("Settings Devices: Detailed Live", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.current = makeAuth();
    routeGets(() => Promise.resolve(settingsBody({ theme: "allye", detailedLive: false })));
  });

  it("reflects the saved value and shows the truthful consent copy (AC-13, BR-10)", async () => {
    renderDevices();
    const toggle = await findSwitch();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(toggle).not.toBeDisabled();
    const region = screen.getByRole("region", { name: "Detailed Live" });
    const copy = region.textContent ?? "";
    // who the lines are about (ALY-284 AC-55)
    expect(copy).toContain("Detailed Live shows the agents' and the Commander's short action lines.");
    // what is sent (ALY-257 D-01; ALY-262 D-02, D-04, D-06, AC-07, AC-11)
    expect(copy).toContain("Choose what Live receives about each agent session and step of your paired devices.");
    expect(copy).toContain(
      "When on, your paired devices send short lines written by the agent: for each agent step, a description of the task it was given, what it is doing and a summary of what it returned, and for the session, what it is doing.",
    );
    // the label is not agent-written (ALY-263 live-report.sh lblc: ALLYE_SESSION_LABEL, custom title, then ai-title)
    expect(copy).toContain(
      "They also send a label that names the session (a name you set, or the title your coding tool gave the conversation), with the name of its working folder.",
    );
    expect(copy).toContain(
      "Each line is at most 140 characters and the label at most 60. An activity line may name a file or a tool.",
    );
    // best-effort scrubbing (ALY-257 D-03, D-29; ALY-262 BR-03)
    expect(copy).toContain(
      "The server scrubs them as a best effort, with no guarantee, so a secret that slips through stays visible to you for as long as the text is kept. Do not let agents put secrets in their output.",
    );
    // who sees it (ALY-257 BR-04, AC-16; ALY-262 AC-05, AC-11) and what is stored for how long
    // (ALY-262 AC-03, D-02, D-11, D-15; ALY-257 D-09, AC-12)
    expect(copy).toContain("Only you can see them in Allye.");
    expect(copy).toContain(
      "Allye stores them with their session: the description and summary of each step, the newest 50 activity lines of each step and of the session, and the label with the folder name.",
    );
    expect(copy).toContain("They are deleted with the session 30 days after it ends.");
    // switching off (ALY-257 AC-06, AC-17; ALY-262 AC-04)
    expect(copy).toContain(
      "When off, the server drops these lines on arrival and Live keeps and shows only structured details such as roles, states, task keys and result chips.",
    );
    expect(copy).toContain(
      "Turning it off deletes every line, label and folder name already stored, and turning it on again does not bring them back.",
    );
    // what never leaves (ALY-262 D-08, D-15: one path component, never a path)
    expect(copy).toContain(
      "Your full prompts, full commands, file contents, tool output and folder paths are not sent, on or off. Only the short lines above are.",
    );
    // ALY-262 stores the activity lines: the old claim is false now
    expect(copy).not.toMatch(/never stored/i);
    expect(copy).not.toMatch(/three short lines/i);
    // no overclaim: scrubbing is best effort, and nobody else reads them (ALY-257 D-03, D-29)
    expect(copy).not.toMatch(/guaranteed|never contains? secrets|always removed|fully (safe|private)/i);
    expect(copy).not.toMatch(/your team|teammates/i);
  });

  it("defaults to on when the server does not say (D-04 default true)", async () => {
    routeGets(() => Promise.resolve(settingsBody({ theme: "allye" })));
    renderDevices();
    const toggle = await findSwitch();
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  it("PATCHes only {detailedLive}, is not optimistic, then reflects the saved value and resets the Live caches (AC-13, AC-26)", async () => {
    let release: (value: unknown) => void = () => {};
    http.patch.mockReturnValue(new Promise((resolve) => (release = resolve)));
    routeGets(() => Promise.resolve(settingsBody({ theme: "allye", detailedLive: true })));
    const queryClient = makeClient();
    seedLive(queryClient);
    renderDevices(queryClient);
    const toggle = await findSwitch();
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute("aria-checked", "true");

    await userEvent.click(toggle);
    expect(http.patch).toHaveBeenCalledTimes(1);
    expect(http.patch).toHaveBeenCalledWith(SETTINGS_URL, { detailedLive: false });
    // pending: disabled and still showing the saved value (no optimistic update)
    await waitFor(() => expect(toggle).toBeDisabled());
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(queryClient.getQueryData(queryKeys.live.runEvents("run-1"))).toBeDefined();

    await act(async () => release(settingsBody({ theme: "allye", detailedLive: false })));
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(queryClient.getQueryData(queryKeys.live.runEvents("run-1"))).toBeUndefined();
    expect(queryClient.getQueryData(queryKeys.live.runTail("run-1"))).toBeUndefined();
    const snapshot = queryClient.getQueryData<{
      runs: Array<{ trail: unknown; stateFlips: unknown; subagents: Array<{ trail: unknown }> }>;
    }>(queryKeys.live.snapshot());
    expect(snapshot?.runs[0]?.trail).toBeNull();
    expect(snapshot?.runs[0]?.subagents[0]?.trail).toBeNull();
    expect(snapshot?.runs[0]?.stateFlips).toBe(3);
    expect(queryClient.getQueryState(queryKeys.live.snapshot())?.isInvalidated).toBe(true);
    expect(settingsGets()).toBe(1);
  });

  it("OFF save: the first snapshot response replaces the cached run even when the cache is newer (ALY-260 AC-01)", async () => {
    const run = await saveThenFetchSnapshot(false);
    expect(run.lastEventAt).toBe(SERVER_LAST_EVENT_AT);
    expect(run.state).toBe("idle");
    expect(run.tool).toBeNull();
    expect(run.subagents[0]?.state).toBe("ended");
    expect(run.trail ?? null).toBeNull();
    expect(run.summary ?? null).toBeNull();
    expect(run.subagents[0]?.trail ?? null).toBeNull();
    expect(run.subagents[0]?.summary ?? null).toBeNull();
  });

  it("ON save: the server run replaces the cached one on the first snapshot response (ALY-260 AC-02)", async () => {
    const run = await saveThenFetchSnapshot(true);
    expect(run.lastEventAt).toBe(SERVER_LAST_EVENT_AT);
    expect(run.state).toBe("idle");
    expect(run.subagents[0]?.state).toBe("ended");
    expect(run.trail ?? null).toBeNull();
  });

  it("refetches the setting when the PATCH response has no boolean (AC-13)", async () => {
    http.patch.mockResolvedValue(settingsBody({ theme: "allye" }));
    let value = false;
    routeGets(() => Promise.resolve(settingsBody({ detailedLive: value })));
    renderDevices();
    const toggle = await findSwitch();
    await waitFor(() => expect(toggle).not.toBeDisabled());
    value = true;
    await userEvent.click(toggle);
    expect(http.patch).toHaveBeenCalledWith(SETTINGS_URL, { detailedLive: true });
    await waitFor(() => expect(settingsGets()).toBe(2));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("keeps the saved value, the Live caches and shows a specific inline error when the PATCH fails (AC-13)", async () => {
    http.patch.mockRejectedValue(httpError(400, { message: { code: "VALIDATION_ERROR", message: "detailedLive must be a boolean" } }));
    const queryClient = makeClient();
    seedLive(queryClient);
    renderDevices(queryClient);
    const toggle = await findSwitch();
    await waitFor(() => expect(toggle).not.toBeDisabled());
    await userEvent.click(toggle);
    expect(await screen.findByText("Detailed Live could not be saved")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).not.toBeDisabled();
    expect(queryClient.getQueryData(queryKeys.live.runEvents("run-1"))).toBeDefined();
    expect(queryClient.getQueryState(queryKeys.live.snapshot())?.isInvalidated).toBe(false);
  });

  it("keeps the switch and the cached value when a background refetch fails", async () => {
    let fail = false;
    routeGets(() => (fail ? Promise.reject(httpError(500)) : Promise.resolve(settingsBody({ detailedLive: false }))));
    const { queryClient } = renderDevices();
    const toggle = await findSwitch();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    fail = true;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.userSettings.detail() });
      // let the observer's batched notification (scheduled on a timer) re-render the switch
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(queryClient.getQueryState(queryKeys.userSettings.detail())?.status).toBe("error");
    expect(screen.queryByText("Detailed Live setting could not be loaded")).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Detailed Live" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("switch", { name: "Detailed Live" })).not.toBeDisabled();
  });

  it("shows an inline error with retry when the setting cannot be loaded, and no switch", async () => {
    let fail = true;
    routeGets(() => (fail ? Promise.reject(httpError(500)) : Promise.resolve(settingsBody({ detailedLive: true }))));
    renderDevices();
    expect(await screen.findByText("Detailed Live setting could not be loaded")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Detailed Live" })).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    const toggle = await findSwitch();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });
});
