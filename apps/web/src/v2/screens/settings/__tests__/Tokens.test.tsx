import { hasDirtyWork } from "@v2/patterns/shared/dirty-work";
import { paletteStore } from "@v2/shell/palette-store";
import { ConfirmProvider } from "@v2/ui";
import { isValidElement } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { codedError, makeAuth, makePat, sudoRequiredError } from "./harness";

const TOKEN = "pat_SECRETVALUE0123456789";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), message: vi.fn() }));
const svc = vi.hoisted(() => ({
  pats: { list: vi.fn(), create: vi.fn(), revoke: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/pat.service", () => ({ patService: svc.pats }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderTokens() {
  return renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
    </ConfirmProvider>,
    { routerProps: { initialEntries: ["/settings?tab=pat"] } },
  );
}

/** JSON with Errors and React elements rendered, so a secret hidden in an element's props or an error is found. */
function dump(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
    if (isValidElement(v)) return { type: typeof v.type === "string" ? v.type : "component", props: v.props };
    return v;
  });
}

function cachesDump(client: { getQueryCache: () => { getAll: () => { queryKey: unknown; state: unknown }[] }; getMutationCache: () => { getAll: () => { options: unknown; state: unknown }[] } }) {
  return dump([
    client.getQueryCache().getAll().map((q) => [q.queryKey, q.state]),
    client.getMutationCache().getAll().map((m) => [m.options, m.state]),
  ]);
}

async function fillAndCreate(user: ReturnType<typeof userEvent.setup>, name = "Deploy bot") {
  await user.type(await screen.findByRole("textbox", { name: "Name *" }), name);
  await user.click(screen.getByRole("checkbox", { name: "Read Memories" }));
  await user.click(screen.getByRole("button", { name: "Create Token" }));
}

describe("Tokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sudo.requestSudo.mockResolvedValue(true);
    auth.current = makeAuth();
    svc.pats.list.mockResolvedValue([makePat()]);
    svc.pats.create.mockResolvedValue({ token: TOKEN, pat: makePat({ id: "pat2", name: "Deploy bot" }) });
    svc.pats.revoke.mockResolvedValue(undefined);
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists personal access tokens with prefix, source, expiry and last use", async () => {
    svc.pats.list.mockResolvedValue([
      makePat({ expires_at: "2099-01-15T12:00:00Z" }),
      makePat({ id: "pat9", name: "Old", prefix: "ffff", source: "", last_used_at: new Date(Date.now() - 3600_000).toISOString() }),
    ]);
    renderTokens();
    expect(await screen.findByText("Personal Access Tokens")).toBeInTheDocument();
    expect(screen.getByText("2 tokens created")).toBeInTheDocument();
    const rows = screen.getAllByRole("row");
    const first = within(rows[1]!);
    expect(first.getByText("CLI token")).toBeInTheDocument();
    expect(first.getByText("Terminal")).toBeInTheDocument();
    expect(first.getByText("pat_6e4a...")).toBeInTheDocument();
    expect(first.getByText("Jan 15, 2099")).toBeInTheDocument();
    expect(first.getByText("Active")).toBeInTheDocument();
    const second = within(rows[2]!);
    expect(second.getByText("pat_ffff...")).toBeInTheDocument();
    expect(second.getByText("about 1 hour ago")).toBeInTheDocument();
    expect(second.getByText("Never")).toBeInTheDocument();
  });

  it("shows the empty state and opens the create dialog", async () => {
    svc.pats.list.mockResolvedValue([]);
    renderTokens();
    expect(await screen.findByText("No tokens created yet")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Create your first token" }));
    expect(await screen.findByRole("dialog", { name: "Create Personal Access Token" })).toBeInTheDocument();
  });

  it("validates the token form and sends name, source and expiry", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await user.click(await screen.findByRole("checkbox", { name: "Read Memories" }));
    await user.click(await screen.findByRole("button", { name: "Create Token" }));
    expect(await screen.findByText("Name is required")).toBeInTheDocument();
    expect(svc.pats.create).not.toHaveBeenCalled();

    await user.type(screen.getByRole("textbox", { name: "Name *" }), "  Deploy bot ");
    await user.type(screen.getByRole("textbox", { name: "Source (optional)" }), "GitHub Actions");
    await user.click(screen.getByRole("button", { name: "Create Token" }));
    await waitFor(() => expect(svc.pats.create).toHaveBeenCalledTimes(1));
    const sent = svc.pats.create.mock.calls[0]![0] as { name: string; source: string; expiresAt: string };
    expect(sent.name).toBe("Deploy bot");
    expect(sent.source).toBe("GitHub Actions");
    const days = (new Date(sent.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThan(91.1);
  });

  it("requires at least one scope, sends the selection and auto-selects read with write", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await user.type(await screen.findByRole("textbox", { name: "Name *" }), "Deploy bot");
    expect(screen.getByRole("button", { name: "Create Token" })).toBeDisabled();
    expect(screen.getByText("Select at least one scope")).toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: "Write Projects" }));
    expect(screen.getByRole("checkbox", { name: "Read Projects" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Write Projects" })).toBeChecked();
    expect(screen.queryByText("Select at least one scope")).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Read Projects" }));
    expect(screen.getByRole("checkbox", { name: "Write Projects" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Create Token" })).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: "Write Projects" }));
    await user.click(screen.getByRole("checkbox", { name: "Read Live (agent runs)" }));
    expect(screen.queryByRole("checkbox", { name: "Write Live (agent runs)" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create Token" }));
    await waitFor(() => expect(svc.pats.create).toHaveBeenCalledTimes(1));
    const sent = svc.pats.create.mock.calls[0]![0] as { scopes: string[] };
    expect(sent.scopes).toEqual(["read:projects", "write:projects", "read:agent_runs"]);
    expect(JSON.stringify(svc.pats.create.mock.calls)).not.toContain("modes");
  });

  it("offers only the canonical vocabulary and states the expiry limits", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    const dialog = await screen.findByRole("dialog");
    const names = within(dialog).getAllByRole("checkbox").map((c) => c.getAttribute("aria-label")).filter(Boolean);
    expect(names).toHaveLength(15);
    expect(names.join(" ")).not.toMatch(/modes/i);
    expect(within(dialog).getByText("Tokens expire after 90 days by default; maximum 365 days")).toBeInTheDocument();
  });

  it("shows token scopes and the legacy badge", async () => {
    svc.pats.list.mockResolvedValue([
      makePat({ id: "a", name: "Scoped", scopes: ["read:memories", "write:projects"], legacy: false }),
      makePat({ id: "b", name: "Old one", scopes: [], legacy: true }),
    ]);
    renderTokens();
    const rows = await screen.findAllByRole("row");
    const scoped = within(rows[1]!);
    expect(scoped.getByText("read:memories")).toBeInTheDocument();
    expect(scoped.getByText("write:projects")).toBeInTheDocument();
    expect(scoped.queryByText("Legacy · full access")).not.toBeInTheDocument();
    expect(within(rows[2]!).getByText("Legacy · full access")).toBeInTheDocument();
  });

  it("always sends an expiry, 90 days by default", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    expect(screen.queryByRole("checkbox", { name: "No expiration" })).not.toBeInTheDocument();
    await fillAndCreate(user);
    await waitFor(() => expect(svc.pats.create).toHaveBeenCalledTimes(1));
    const sent = svc.pats.create.mock.calls[0]![0] as { expiresAt?: string };
    const days = (new Date(sent.expiresAt!).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThan(91.1);
  });

  it("accepts the last allowed day and rejects a later typed date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-10T23:30:00"));
    try {
      const user = userEvent.setup();
      renderTokens();
      await user.click(await screen.findByRole("button", { name: "+ create token" }));
      const date = screen.getByLabelText("Expiration date");
      expect(date).toHaveAttribute("max", "2031-01-09");
      await user.click(screen.getByRole("checkbox", { name: "Read Memories" }));
      await user.type(screen.getByRole("textbox", { name: "Name *" }), "Deploy bot");

      fireEvent.change(date, { target: { value: "2031-01-10" } });
      await user.click(screen.getByRole("button", { name: "Create Token" }));
      expect(await screen.findByText("Maximum 365 days")).toBeInTheDocument();
      expect(svc.pats.create).not.toHaveBeenCalled();

      fireEvent.change(date, { target: { value: "2031-01-09" } });
      await user.click(screen.getByRole("button", { name: "Create Token" }));
      await waitFor(() => expect(svc.pats.create).toHaveBeenCalledTimes(1));
      const sent = svc.pats.create.mock.calls[0]![0] as { expiresAt: string };
      expect(new Date(sent.expiresAt).getTime() - Date.now()).toBeLessThan(365 * 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reveals the token once with copy and clears it on close", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user);
    expect(await screen.findByTestId("created-token")).toHaveTextContent(TOKEN);
    expect(screen.getByText("This token will not be shown again. Please copy it now.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy token" }));
    expect(writeText).toHaveBeenCalledWith(TOKEN);
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.textContent).not.toContain(TOKEN);

    // reopening starts from a blank form: the old token is gone
    await user.click(screen.getByRole("button", { name: "+ create token" }));
    expect(await screen.findByRole("textbox", { name: "Name *" })).toHaveValue("");
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("toasts the creation without the token value", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user);
    await screen.findByTestId("created-token");
    expect(toasts.success).toHaveBeenCalledWith("Token created successfully");
    expect(JSON.stringify(toasts.success.mock.calls)).not.toContain(TOKEN);
  });

  it("copies the token prefix", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "Actions for CLI token" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy prefix" }));
    expect(writeText).toHaveBeenCalledWith("pat_6e4a...");
    expect(toasts.success).toHaveBeenCalledWith("Token prefix copied");
  });

  it("revokes a token after confirming", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "Actions for CLI token" }));
    await user.click(await screen.findByRole("menuitem", { name: "Revoke" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Revoke Token?")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("This will permanently revoke CLI token. Any applications using this token will lose access.");
    await user.click(within(dialog).getByRole("button", { name: "Revoke Token" }));
    await waitFor(() => expect(svc.pats.revoke).toHaveBeenCalledWith("pat1"));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Token revoked successfully"));
    expect(toasts.success).toHaveBeenCalledTimes(1);
  });

  it("does not revoke when the confirmation is cancelled", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "Actions for CLI token" }));
    await user.click(await screen.findByRole("menuitem", { name: "Revoke" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(svc.pats.revoke).not.toHaveBeenCalled();
  });

  it("keeps the created token out of toasts, confirms, console and palette recents", async () => {
    const user = userEvent.setup();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    svc.pats.revoke.mockRejectedValue(codedError("Revoke is offline"));
    const view = renderTokens();

    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user);
    expect(await screen.findByTestId("created-token")).toHaveTextContent(TOKEN);
    await user.click(screen.getByRole("button", { name: "I have copied the token" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // a later step fails: revoking shows the confirm, then the error
    await user.click(await screen.findByRole("button", { name: "Actions for CLI token" }));
    await user.click(await screen.findByRole("menuitem", { name: "Revoke" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).not.toContain(TOKEN);
    await user.click(within(confirm).getByRole("button", { name: "Revoke Token" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());

    const toastCalls = dump(Object.values(toasts).map((fn) => fn.mock.calls));
    expect(toastCalls).not.toContain(TOKEN);
    expect(dump(consoleSpies.map((spy) => spy.mock.calls))).not.toContain(TOKEN);
    expect(JSON.stringify(setItem.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(paletteStore.getState())).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(TOKEN);
    const cache = view.queryClient;
    expect(JSON.stringify(cache.getQueryCache().getAll().map((q) => [q.queryKey, q.state.data]))).not.toContain(TOKEN);
    expect(JSON.stringify(cache.getMutationCache().getAll().map((m) => [m.options.mutationKey, m.state.data]))).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
  });

  it("keeps the token only in the reveal area while it is open", async () => {
    const user = userEvent.setup();
    const view = renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user);
    const reveal = await screen.findByTestId("created-token");
    expect(reveal).toHaveTextContent(TOKEN);
    expect(document.body.textContent?.split(TOKEN).length).toBe(2); // exactly one occurrence, the reveal
    expect(screen.getByRole("dialog")).toContainElement(reveal);
    await waitFor(() => expect(view.queryClient.getMutationCache().getAll()).toHaveLength(0));
    expect(cachesDump(view.queryClient)).not.toContain(TOKEN);
    expect(dump(Object.values(toasts).map((fn) => fn.mock.calls))).not.toContain(TOKEN);
  });

  it("keeps the token and the request out of every surface when creating fails or sudo is denied", async () => {
    const user = userEvent.setup();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    svc.pats.create.mockRejectedValueOnce(codedError("Token limit reached"));
    const view = renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user, "Secret-named bot");
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    svc.pats.create.mockRejectedValue(sudoRequiredError());
    sudo.requestSudo.mockResolvedValue(false);
    await user.click(screen.getByRole("button", { name: "Create Token" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.queryClient.getMutationCache().getAll()).toHaveLength(0));
    for (const surface of [
      dump(Object.values(toasts).map((fn) => fn.mock.calls)),
      dump(consoleSpies.map((spy) => spy.mock.calls)),
      cachesDump(view.queryClient),
    ]) {
      expect(surface).not.toContain(TOKEN);
      expect(surface).not.toContain("Secret-named bot");
    }
  });

  it("shows the copy failure without the token and keeps the reveal", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("clipboard denied"));
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user);
    await user.click(await screen.findByRole("button", { name: "Copy token" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(dump(toasts.error.mock.calls)).not.toContain(TOKEN);
    expect(screen.getByTestId("created-token")).toHaveTextContent(TOKEN);
  });

  it("ignores Esc, outside click and Cancel while the token is being created and still reveals it", async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => {};
    svc.pats.create.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user);
    await waitFor(() => expect(screen.getByRole("button", { name: "Creating..." })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    finish({ token: TOKEN, pat: makePat({ id: "pat2" }) });
    expect(await screen.findByTestId("created-token")).toHaveTextContent(TOKEN);
  });

  it("keeps the reveal open on Esc and outside click until the explicit button", async () => {
    const user = userEvent.setup();
    renderTokens();
    await user.click(await screen.findByRole("button", { name: "+ create token" }));
    await fillAndCreate(user);
    await screen.findByTestId("created-token");
    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    expect(screen.getByTestId("created-token")).toHaveTextContent(TOKEN);
    await user.click(screen.getByRole("button", { name: "I have copied the token" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  // ALY-292.2 (AC-04, D-03): a name or source typed into the create form holds the stale-chunk reload back.
  describe("create dialog dirty work", () => {
    it("is dirty while the name or source has text and clean when emptied, closed or unmounted", async () => {
      const user = userEvent.setup();
      const view = renderTokens();
      await user.click(await screen.findByRole("button", { name: "+ create token" }));
      const name = await screen.findByRole("textbox", { name: "Name *" });
      expect(hasDirtyWork()).toBe(false);
      await user.type(name, "Deploy bot");
      expect(hasDirtyWork()).toBe(true);
      await user.clear(name);
      expect(hasDirtyWork()).toBe(false);
      await user.type(screen.getByRole("textbox", { name: "Source (optional)" }), "GitHub Actions");
      expect(hasDirtyWork()).toBe(true);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(hasDirtyWork()).toBe(false);
      await user.click(screen.getByRole("button", { name: "+ create token" }));
      await user.type(await screen.findByRole("textbox", { name: "Name *" }), "again");
      expect(hasDirtyWork()).toBe(true);
      view.unmount();
      expect(hasDirtyWork()).toBe(false);
    });
  });
});
