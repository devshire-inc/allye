import { ConfirmProvider, toast } from "@v2/ui";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { makeAuth } from "./harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const http = vi.hoisted(() => ({ get: vi.fn(), delete: vi.fn() }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/pat.service", () => ({ patService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/api", () => ({ default: http }));
// The Detailed Live switch of the same tab has its own suite (DetailedLive.test.tsx); keep its GET off `http`.
vi.mock("@/services/settings.service", () => ({ settingsService: { get: vi.fn().mockResolvedValue({ detailedLive: true }), update: vi.fn() } }));

const device = (over: Record<string, unknown> = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  deviceName: "work-laptop",
  clientKind: "claude-code",
  clientName: "Claude Desktop",
  tenantId: "t1",
  tenantName: "Acme Dev",
  createdAt: "2026-10-01T10:00:00.000Z",
  lastUsedAt: null,
  expiresAt: "2026-10-31T10:00:00.000Z",
  ...over,
});
const B = device({ id: "22222222-2222-4222-8222-222222222222", deviceName: "work-box", tenantName: "Other Org", clientKind: "other-kind", lastUsedAt: "2026-10-05T10:00:00.000Z" });
const envelope = (items: unknown[]) => ({ data: { data: { items } } });
const httpError = (status: number) =>
  new AxiosError("fail", "ERR_BAD_RESPONSE", undefined, {}, { status, data: {}, headers: {}, statusText: "", config: {} as never });

function renderDevices() {
  return renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
    </ConfirmProvider>,
    { routerProps: { initialEntries: ["/settings?tab=devices"] } },
  );
}

async function clickRevoke(name: string) {
  await userEvent.click(await screen.findByRole("button", { name: `Revoke ${name}` }));
}
const confirmRevoke = () => userEvent.click(screen.getByRole("button", { name: "Revoke device" }));

const toasts = { success: undefined as unknown as ReturnType<typeof vi.spyOn> };

describe("Settings Devices tab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.current = makeAuth();
    http.get.mockResolvedValue(envelope([device(), B]));
    http.delete.mockResolvedValue({ status: 204 });
    toasts.success = vi.spyOn(toast, "success").mockImplementation(() => 1);
  });

  it("selects the tab and lists one card per device with the BR-02 fields (AC-01)", async () => {
    renderDevices();
    expect(await screen.findByRole("tab", { name: "Devices" })).toHaveAttribute("aria-selected", "true");
    const card = await screen.findByTestId("device-11111111-1111-4111-8111-111111111111");
    expect(within(card).getByText("work-laptop")).toBeInTheDocument();
    expect(within(card).getByText("Acme Dev")).toBeInTheDocument();
    expect(within(card).getByText("Claude Desktop")).toBeInTheDocument();
    expect(within(card).getByText("Claude Code")).toBeInTheDocument();
    expect(within(card).getByText("Never")).toBeInTheDocument();
    expect(within(card).getByText(/Oct 1, 2026/)).toBeInTheDocument();
    expect(within(card).getByText(/Oct 31, 2026/)).toBeInTheDocument();
    const other = screen.getByTestId("device-22222222-2222-4222-8222-222222222222");
    expect(within(other).getByText("other-kind")).toBeInTheDocument();
    expect(within(other).queryByText("Never")).not.toBeInTheDocument();
    expect(http.get).toHaveBeenCalledTimes(1);
    expect(http.get).toHaveBeenCalledWith("/api/hook-credentials");
  });

  it("names Codex and OpenCode devices and keeps the raw text of an unknown kind (ALY-353 AC-01)", async () => {
    http.get.mockResolvedValue(
      envelope([
        device({ id: "c", deviceName: "codex-box", clientKind: "codex", clientName: "codex-cli" }),
        device({ id: "o", deviceName: "opencode-box", clientKind: "opencode", clientName: "opencode-cli" }),
        device({ id: "u", deviceName: "odd-box", clientKind: "constructor", clientName: "odd-cli" }),
      ]),
    );
    renderDevices();
    const client = async (id: string) => within(await screen.findByTestId(`device-${id}`)).getByText("Client").parentElement;
    expect(await client("c")).toHaveTextContent(/^Client\s*Codex$/);
    expect(await client("o")).toHaveTextContent(/^Client\s*OpenCode$/);
    expect(await client("u")).toHaveTextContent(/^Client\s*constructor$/);
  });

  it("names no single tool in the list subtitle (ALY-353 AC-02)", async () => {
    renderDevices();
    expect(await screen.findByText("Review and revoke the devices paired to your Allye account.")).toBeInTheDocument();
  });

  it("shows the empty state (AC-02)", async () => {
    http.get.mockResolvedValue(envelope([]));
    renderDevices();
    expect(await screen.findByText("No paired devices")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Run /allye:hooks pair in Claude Code to start every session with your Allye preferences. For other tools, the guided setup offers pairing where the tool supports it.",
      ),
    ).toBeInTheDocument();
  });

  it("revokes after confirmation, removes only that card and toasts (AC-03)", async () => {
    let release: (value: unknown) => void = () => {};
    http.delete.mockReturnValue(new Promise((resolve) => (release = resolve)));
    http.get.mockResolvedValueOnce(envelope([device(), B])).mockResolvedValue(envelope([B]));
    renderDevices();
    await clickRevoke("work-laptop");
    expect(http.delete).not.toHaveBeenCalled();
    await confirmRevoke();
    await waitFor(() => expect(http.delete).toHaveBeenCalledTimes(1));
    expect(http.delete).toHaveBeenCalledWith("/api/hook-credentials/11111111-1111-4111-8111-111111111111");
    expect(screen.getByRole("button", { name: "Revoke work-laptop" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Revoke work-box" })).not.toHaveAttribute("aria-disabled");
    await act(async () => release({ status: 204 }));
    await waitFor(() => expect(screen.queryByText("work-laptop")).not.toBeInTheDocument());
    expect(screen.getByText("work-box")).toBeInTheDocument();
    expect(toasts.success).toHaveBeenCalledWith("Device revoked");
  });

  it("calls nothing when the confirmation is cancelled (AC-03)", async () => {
    renderDevices();
    await clickRevoke("work-laptop");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(http.delete).not.toHaveBeenCalled();
    expect(screen.getByText("work-laptop")).toBeInTheDocument();
  });

  it("a list refetch in flight cannot bring the revoked card back (AC-03)", async () => {
    const { queryClient } = renderDevices();
    await screen.findByText("work-laptop");
    let releaseList: (value: unknown) => void = () => {};
    http.get.mockReturnValueOnce(new Promise((resolve) => (releaseList = resolve)));
    // start a refetch that stays pending (window focus style)
    void queryClient.refetchQueries({ queryKey: ["devices", "list"] });
    await waitFor(() => expect(http.get).toHaveBeenCalledTimes(2));
    // the post-revoke refetch never answers, so only cancelQueries can keep the stale response out
    http.get.mockReturnValue(new Promise(() => {}));
    await clickRevoke("work-laptop");
    await confirmRevoke();
    await waitFor(() => expect(screen.queryByText("work-laptop")).not.toBeInTheDocument());
    // the stale answer still contains the revoked device
    await act(async () => releaseList(envelope([device(), B])));
    expect(queryClient.getQueryData(["devices", "list"])).toEqual([B]);
    expect(screen.queryByText("work-laptop")).not.toBeInTheDocument();
    expect(screen.getByText("work-box")).toBeInTheDocument();
  });

  it("keeps one card busy while another revoke settles (concurrent revokes)", async () => {
    const a = device().id;
    const pending: Record<string, (value: unknown) => void> = {};
    http.delete.mockImplementation((url: string) => new Promise((resolve) => (pending[url.split("/").pop()!] = resolve)));
    renderDevices();
    await clickRevoke("work-laptop");
    await confirmRevoke();
    await waitFor(() => expect(pending[a]).toBeDefined());
    await clickRevoke("work-box");
    await confirmRevoke();
    await waitFor(() => expect(Object.keys(pending)).toHaveLength(2));
    http.get.mockResolvedValue(envelope([device()]));
    await act(async () => pending[B.id as string]({ status: 204 }));
    await waitFor(() => expect(screen.queryByText("work-box")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Revoke work-laptop" })).toHaveAttribute("aria-busy", "true");
  });

  it("treats a 404 on revoke as success (AC-04)", async () => {
    http.delete.mockRejectedValue(httpError(404));
    http.get.mockResolvedValueOnce(envelope([device(), B])).mockResolvedValue(envelope([B]));
    renderDevices();
    await clickRevoke("work-laptop");
    await confirmRevoke();
    await waitFor(() => expect(screen.queryByText("work-laptop")).not.toBeInTheDocument());
    expect(toasts.success).toHaveBeenCalledWith("Device revoked");
  });

  it("keeps the card and shows an inline error when revoke fails otherwise (AC-04)", async () => {
    http.delete.mockRejectedValue(httpError(500));
    renderDevices();
    await clickRevoke("work-laptop");
    await confirmRevoke();
    expect(await screen.findByText("Device could not be revoked")).toBeInTheDocument();
    expect(screen.getByText("work-laptop")).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("shows ErrorState on load failure and Retry refetches (AC-04)", async () => {
    http.get.mockRejectedValueOnce(httpError(500));
    renderDevices();
    expect(await screen.findByText("Devices could not be loaded")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText("work-laptop")).toBeInTheDocument();
    expect(http.get).toHaveBeenCalledTimes(2);
  });

  // ALY-272.8 (AC-17, AC-19, AC-21): the real install store, no mock of lib/pwa. jsdom has no install prompt and
  // no iOS user agent, so the state is `manual` until the test fires `beforeinstallprompt`.
  describe("Install app section (ALY-272)", () => {
    afterEach(() => {
      delete window.electronAPI;
    });

    it("shows the manual copy below the paired devices and the Detailed Live switch (AC-17)", async () => {
      renderDevices();
      const section = await screen.findByRole("region", { name: "Install app" });
      expect(within(section).getByText("Use your browser's menu to install Allye, if it offers it.")).toBeInTheDocument();
      const detailed = screen.getByRole("region", { name: "Detailed Live" });
      expect(detailed.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("renders no install section in Electron (AC-21)", async () => {
      window.electronAPI = {} as typeof window.electronAPI;
      renderDevices();
      await screen.findByRole("region", { name: "Detailed Live" });
      expect(screen.queryByRole("region", { name: "Install app" })).not.toBeInTheDocument();
      expect(screen.queryByText("Install app")).not.toBeInTheDocument();
    });

    it("keeps the captured event until the press, then prompts once (AC-19, BR-03)", async () => {
      renderDevices();
      await screen.findByRole("region", { name: "Install app" });
      const prompt = vi.fn(() => Promise.resolve());
      const event = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
        prompt: typeof prompt;
        userChoice: Promise<{ outcome: "dismissed" }>;
      };
      event.prompt = prompt;
      event.userChoice = Promise.resolve({ outcome: "dismissed" });
      act(() => {
        window.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      const button = await screen.findByRole("button", { name: "Install Allye" });
      expect(prompt).not.toHaveBeenCalled();
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Install Allye" })).not.toBeInTheDocument());
      expect(prompt).toHaveBeenCalledTimes(1);
    });
  });
});
