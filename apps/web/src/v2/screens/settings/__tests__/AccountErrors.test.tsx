import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { codedError, makeAuth, makePat, mockDesktopMedia, sudoRequiredError } from "./harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
const svc = vi.hoisted(() => ({
  pats: { list: vi.fn(), create: vi.fn(), revoke: vi.fn() },
  profile: { updateProfile: vi.fn(), updateLanguage: vi.fn(), changePassword: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
// What follows a password change has its own test (PasswordSignOut).
vi.mock("../leave-after-password-change", () => ({ leaveAfterPasswordChange: async () => undefined }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/pat.service", () => ({ patService: svc.pats }));
vi.mock("@/services/profile.service", () => ({ profileService: svc.profile }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderTab(tab: string) {
  return renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [`/settings?tab=${tab}`] } },
  );
}

type User = ReturnType<typeof userEvent.setup>;

const createToken = async (user: User) => {
  await user.click(await screen.findByRole("button", { name: "+ create token" }));
  await user.type(await screen.findByRole("textbox", { name: "Name *" }), "Deploy bot");
  await user.click(screen.getByRole("checkbox", { name: "Read Memories" }));
  await user.click(screen.getByRole("button", { name: "Create Token" }));
};
const revokeToken = async (user: User) => {
  await user.click(await screen.findByRole("button", { name: "Actions for CLI token" }));
  await user.click(await screen.findByRole("menuitem", { name: "Revoke" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke Token" }));
};
const editName = async (user: User) => {
  await user.click(await screen.findByRole("button", { name: "Edit name" }));
  const input = screen.getByRole("textbox", { name: "Name" });
  await user.clear(input);
  await user.type(input, "Bento F.{Enter}");
};
const changeLanguage = async (user: User) =>
  user.selectOptions(await screen.findByRole("combobox", { name: "Language" }), "pt-BR");
const changePassword = async (user: User) => {
  await user.click(await screen.findByRole("button", { name: "Change" }));
  await user.type(await screen.findByLabelText("Current Password"), "old-secret");
  await user.type(screen.getByLabelText("New Password"), "new-secret-1");
  await user.type(screen.getByLabelText("Confirm New Password"), "new-secret-1");
  await user.click(screen.getByRole("button", { name: "Change Password" }));
};

const MUTATIONS = [
  { name: "token create", tab: "pat", mock: () => svc.pats.create, ok: () => ({ token: "pat_x", pat: makePat() }), act: createToken },
  { name: "token revoke", tab: "pat", mock: () => svc.pats.revoke, ok: () => undefined, act: revokeToken },
  { name: "profile name", tab: "profile", mock: () => svc.profile.updateProfile, ok: () => ({}), act: editName },
  { name: "profile language", tab: "profile", mock: () => svc.profile.updateLanguage, ok: () => ({}), act: changeLanguage },
  { name: "change password", tab: "profile", mock: () => svc.profile.changePassword, ok: () => ({}), act: changePassword },
];

describe("Tokens and profile errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDesktopMedia();
    auth.current = makeAuth();
    sudo.requestSudo.mockResolvedValue(true);
    svc.pats.list.mockResolvedValue([makePat()]);
    svc.pats.create.mockResolvedValue({ token: "pat_x", pat: makePat() });
    svc.pats.revoke.mockResolvedValue(undefined);
    svc.profile.updateProfile.mockResolvedValue({});
    svc.profile.updateLanguage.mockResolvedValue({});
    svc.profile.changePassword.mockResolvedValue({});
  });

  it("shows the server message when a settings query rejects", async () => {
    svc.pats.list.mockRejectedValue(codedError("Token store is offline"));
    renderTab("pat");
    expect(await screen.findByText("Token store is offline")).toBeInTheDocument();
    svc.pats.list.mockResolvedValue([makePat()]);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("pat_6e4a...")).toBeInTheDocument();
  });

  it("shows the server message when creating a token fails", async () => {
    const user = userEvent.setup();
    svc.pats.create.mockRejectedValue(codedError("Token limit reached"));
    renderTab("pat");
    await createToken(user);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Token limit reached", expect.anything()));
    expect(toasts.error).toHaveBeenCalledTimes(1);
    // the form stays open
    expect(screen.getByRole("dialog", { name: "Create Personal Access Token" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Name *" })).toHaveValue("Deploy bot");
    // a 403 shows the server's own text, which names the missing permission
    svc.pats.create.mockRejectedValue(codedError("Missing permission tokens:insert", 403, "MISSING_PERMISSION"));
    await user.click(screen.getByRole("button", { name: "Create Token" }));
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ description: "Missing permission tokens:insert" })),
    );
  });

  it("shows the API's words when the password changed but sessions did not all end", async () => {
    const user = userEvent.setup();
    svc.profile.changePassword.mockRejectedValue(codedError("Your password was changed, but not every session ended", 503, "SESSION_END_FAILED"));
    renderTab("profile");
    await changePassword(user);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Your password was changed, but not every session ended"));
  });

  it("shows the server message when revoking a token fails", async () => {
    const user = userEvent.setup();
    svc.pats.revoke.mockRejectedValue(codedError("Token is pinned"));
    renderTab("pat");
    await revokeToken(user);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Token is pinned", expect.anything()));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(await screen.findByText("pat_6e4a...")).toBeInTheDocument();
  });

  it("rolls back and shows the server message when a profile update fails", async () => {
    const user = userEvent.setup();
    let reject!: (e: unknown) => void;
    svc.profile.updateProfile.mockReturnValue(new Promise((_, r) => (reject = r)));
    renderTab("profile");
    await editName(user);
    expect(await screen.findByText("Bento F.")).toBeInTheDocument();
    reject(codedError("Name rejected"));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Name rejected", expect.anything()));
    expect(await screen.findByText("Bento Ferreira")).toBeInTheDocument();
    expect(screen.queryByText("Bento F.")).not.toBeInTheDocument();

    svc.profile.updateLanguage.mockRejectedValue(codedError("Language unsupported"));
    await changeLanguage(user);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Language unsupported", expect.anything()));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Language" })).toHaveValue("en-US"));
    expect(screen.getByRole("combobox", { name: "Language" })).toBeEnabled();
  });

  it("shows the server message when the password change fails", async () => {
    const user = userEvent.setup();
    svc.profile.changePassword.mockRejectedValue(codedError("Current password is incorrect"));
    const view = renderTab("profile");
    await changePassword(user);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Current password is incorrect", expect.anything()));
    expect(JSON.stringify(view.queryClient.getMutationCache().getAll().map((m) => [m.options, m.state]))).not.toContain("secret");
    expect(screen.getByRole("dialog", { name: "Change Password" })).toBeInTheDocument();
    expect(JSON.stringify([...toasts.error.mock.calls, ...toasts.success.mock.calls])).not.toContain("secret");
  });

  it("shows the generic message and logs an unexpected error", async () => {
    const user = userEvent.setup();
    svc.pats.create.mockRejectedValue(new Error("boom pat_LEAK"));
    renderTab("pat");
    await createToken(user);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(toasts.error.mock.calls)).not.toContain("boom");
    expect(logger.error).toHaveBeenCalled();
  });

  describe("SUDO_REQUIRED", () => {
    it.each(MUTATIONS)("re-verifies and retries the token and profile mutations once on SUDO_REQUIRED ($name)", async (c) => {
      const user = userEvent.setup();
      const mutation = c.mock();
      mutation.mockRejectedValueOnce(sudoRequiredError());
      mutation.mockResolvedValueOnce(c.ok());
      renderTab(c.tab);
      await c.act(user);
      await waitFor(() => expect(mutation).toHaveBeenCalledTimes(2));
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it.each(MUTATIONS)("shows the server message and stops when sudo is cancelled ($name)", async (c) => {
      const user = userEvent.setup();
      const mutation = c.mock();
      mutation.mockRejectedValue(sudoRequiredError());
      sudo.requestSudo.mockResolvedValue(false);
      renderTab(c.tab);
      await c.act(user);
      await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Re-verify your identity", expect.anything()));
      expect(mutation).toHaveBeenCalledTimes(1);
      expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    });
  });
});
