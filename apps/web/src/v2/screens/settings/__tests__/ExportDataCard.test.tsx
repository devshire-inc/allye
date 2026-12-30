import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeAuth, reauthRequiredError } from "./harness";

const FAKE_PASSWORD = "fake-password-for-tests";
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
const svc = vi.hoisted(() => ({
  mfa: { getStatus: vi.fn() },
  account: { exportData: vi.fn(), passwordReauth: vi.fn(), totpReauth: vi.fn() },
}));

vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/mfa.service", () => ({ mfaService: svc.mfa }));
vi.mock("@/services/account.service", () => ({ accountService: svc.account }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));

import { ExportDataCard } from "../ExportDataCard";

const downloads: Array<{ download: string; href: string }> = [];
let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;

function exportResult(filename: string | null = null) {
  return { blob: new Blob(['{"ok":true}'], { type: "application/json" }), filename };
}

function throttled(): AxiosError {
  const config = { headers: new AxiosHeaders(), url: "/api/account/export", method: "post" } as InternalAxiosRequestConfig;
  return new AxiosError("Too many", "ERR_BAD_REQUEST", config, {}, {
    status: 429,
    statusText: "",
    headers: {},
    config,
    data: { code: "EXPORT_RATE_LIMITED", retryAfterSeconds: 720 },
  });
}

const button = () => screen.getByRole("button", { name: /download my data|preparing/i });

beforeEach(() => {
  vi.clearAllMocks();
  downloads.length = 0;
  auth.current = makeAuth();
  svc.mfa.getStatus.mockResolvedValue({ enrolled: false });
  createObjectURL = vi.fn(() => "blob:fake-export");
  revokeObjectURL = vi.fn();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectURL });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeObjectURL });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ download: this.download, href: this.href });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ExportDataCard", () => {
  it("shows the card with an enabled Download my data button (AC-01)", () => {
    render(<ExportDataCard />);
    expect(screen.getByText("// EXPORT MY DATA")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download my data" })).toBeEnabled();
    expect(svc.account.exportData).not.toHaveBeenCalled();
  });

  it("calls the API once, disables the button with a visible reason while in flight, then re-enables (AC-02)", async () => {
    const user = userEvent.setup();
    let finish: (value: ReturnType<typeof exportResult>) => void = () => undefined;
    svc.account.exportData.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    render(<ExportDataCard />);
    await user.click(screen.getByRole("button", { name: "Download my data" }));
    const busy = await screen.findByRole("button", { name: "Preparing your data..." });
    expect(busy).toBeDisabled();
    expect(screen.getByText("Preparing your export. This can take a moment.")).toBeInTheDocument();
    await user.click(busy);
    expect(svc.account.exportData).toHaveBeenCalledTimes(1);
    finish(exportResult());
    await screen.findByText("Your data was downloaded.");
    expect(screen.getByRole("button", { name: "Download my data" })).toBeEnabled();
    expect(svc.account.exportData).toHaveBeenCalledTimes(1);
  });

  it("asks for re-authentication, then retries once and downloads (AC-02)", async () => {
    const user = userEvent.setup();
    svc.account.exportData.mockRejectedValueOnce(reauthRequiredError()).mockResolvedValueOnce(exportResult());
    svc.account.passwordReauth.mockResolvedValueOnce({ done: true });
    render(<ExportDataCard />);
    await user.click(screen.getByRole("button", { name: "Download my data" }));
    await user.type(await screen.findByLabelText("Password"), FAKE_PASSWORD);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Confirm" }));
    await screen.findByText("Your data was downloaded.");
    expect(svc.account.exportData).toHaveBeenCalledTimes(2);
    expect(downloads).toHaveLength(1);
  });

  it("saves the blob as allye-export-<date>.json from an object URL and revokes it later (AC-03)", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(2026, 9, 26, 12, 0, 0));
    svc.account.exportData.mockResolvedValueOnce(exportResult());
    render(<ExportDataCard />);
    fireEvent.click(screen.getByRole("button", { name: "Download my data" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("Your data was downloaded.")).toBeInTheDocument();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
    expect(downloads).toEqual([{ download: "allye-export-2026-10-26.json", href: "blob:fake-export" }]);
    expect(document.querySelector("a[download]")).toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:fake-export");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("prefers the file name the API suggested (AC-03)", async () => {
    const user = userEvent.setup();
    svc.account.exportData.mockResolvedValueOnce(exportResult("allye-export-2026-01-02.json"));
    render(<ExportDataCard />);
    await user.click(screen.getByRole("button", { name: "Download my data" }));
    await screen.findByText("Your data was downloaded.");
    expect(downloads[0].download).toBe("allye-export-2026-01-02.json");
  });

  it("shows the wait on a 429 inline as an alert and allows another try (AC-04)", async () => {
    const user = userEvent.setup();
    svc.account.exportData.mockRejectedValueOnce(throttled()).mockResolvedValueOnce(exportResult());
    render(<ExportDataCard />);
    await user.click(screen.getByRole("button", { name: "Download my data" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("You have requested too many exports. Try again in 12 minutes.");
    expect(logger.error).not.toHaveBeenCalled();
    expect(button()).toBeEnabled();
    await user.click(button());
    await screen.findByText("Your data was downloaded.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the generic message, logs once and retries on an unexpected error (AC-05)", async () => {
    const user = userEvent.setup();
    svc.account.exportData.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(exportResult());
    render(<ExportDataCard />);
    await user.click(screen.getByRole("button", { name: "Download my data" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toBeInTheDocument();
    expect(alert).not.toHaveTextContent("boom");
    await waitFor(() => expect(logger.error).toHaveBeenCalledTimes(1));
    expect(downloads).toHaveLength(0);
    await user.click(button());
    await screen.findByText("Your data was downloaded.");
    expect(svc.account.exportData).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe("ExportDataCard return from a provider sign-in (ALY-250.2)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    auth.current = makeAuth();
  });

  it("shows the press-again note and never downloads by itself", async () => {
    window.sessionStorage.setItem("allye:settings:reauth-return", '{"tab":"profile","action":"export"}');
    render(<ExportDataCard />);
    expect(await screen.findByRole("status")).toHaveTextContent("You are signed in again. Press Download my data again.");
    expect(svc.account.exportData).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("allye:settings:reauth-return")).toBeNull();
  });

  it("drops a stale delete intent silently", () => {
    window.sessionStorage.setItem("allye:settings:reauth-return", '{"tab":"security","action":"delete"}');
    render(<ExportDataCard />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem("allye:settings:reauth-return")).toBeNull();
  });
});
