import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import { ImportWizard } from "../ImportWizard";
import { codedError } from "./harness";
import { makeImportResult, makeSpecFile, PETSTORE_JSON, stubFetch } from "./harness-import";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { importFromFile: vi.fn() } }));

const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

async function reachImportError(error: unknown) {
  svc.catalog.importFromFile.mockRejectedValue(error);
  renderWithProviders(<ImportWizard open onOpenChange={vi.fn()} />);
  await userEvent.upload(screen.getByLabelText("OpenAPI file"), makeSpecFile());
  const validate = screen.getByRole("button", { name: /Validate & Preview/ });
  await waitFor(() => expect(validate).toBeEnabled());
  await userEvent.click(validate);
  await userEvent.click(await screen.findByRole("button", { name: "Import API" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  sudo.requestSudo.mockResolvedValue(true);
  svc.catalog.importFromFile.mockResolvedValue(makeImportResult());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ImportWizard errors", () => {
  it("shows the server validation message for an invalid import file", async () => {
    await reachImportError(codedError("paths./pets.get.responses is required", 422, "INVALID_OPENAPI"));
    expect(await screen.findByText(/paths\.\/pets\.get\.responses is required/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try Again" }));
    expect(screen.getByRole("button", { name: "Import API" })).toBeInTheDocument();
  });

  it("names the missing permission when importing is forbidden", async () => {
    await reachImportError(codedError("Missing permission: api_catalog:insert", 403, "MISSING_PERMISSION"));
    expect(await screen.findByText(/api_catalog:insert/)).toBeInTheDocument();
  });

  it("shows the URL fetch failure in the wizard", async () => {
    stubFetch(() => Promise.resolve({ ok: false, status: 404, statusText: "Not Found" }));
    renderWithProviders(<ImportWizard open onOpenChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("tab", { name: "URL" }));
    await userEvent.type(screen.getByLabelText("Specification URL"), "https://x.test/spec.json");
    await userEvent.click(screen.getByRole("button", { name: /Validate & Preview/ }));
    expect(await screen.findByText("Failed to fetch: 404 Not Found")).toBeInTheDocument();
  });

  it("keeps import credentials out of toasts, errors and the console", async () => {
    const secrets = ["s3cr3t-bearer", "s3cr3t-pass", "s3cr3t-apikey"];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const fetchMock = stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    renderWithProviders(<ImportWizard open onOpenChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("tab", { name: "URL" }));
    await userEvent.type(screen.getByLabelText("Specification URL"), "https://x.test/spec.json");
    await userEvent.click(screen.getByRole("button", { name: "Authentication" }));
    for (const [type, fill] of [
      ["bearer", async () => userEvent.type(screen.getByLabelText("Token"), secrets[0]!)],
      ["basic", async () => { await userEvent.type(screen.getByLabelText("Username"), "ann"); await userEvent.type(screen.getByLabelText("Password"), secrets[1]!); }],
      ["apiKey", async () => userEvent.type(screen.getByLabelText("API Key"), secrets[2]!)],
    ] as const) {
      await userEvent.selectOptions(screen.getByLabelText("Authentication type"), type);
      await fill();
      await userEvent.click(screen.getByRole("button", { name: /Validate & Preview/ }));
      await screen.findByText("Could not fetch the URL (likely blocked by CORS).");
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const text = document.body.textContent ?? "";
    const surfaces = JSON.stringify([toasts.success.mock.calls, toasts.error.mock.calls, ...spies.map((s) => s.mock.calls)]);
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
      expect(surfaces).not.toContain(secret);
      expect(JSON.stringify(Object.entries(localStorage))).not.toContain(secret);
    }
    spies.forEach((s) => s.mockRestore());
  });

  it("keeps credentials out of the page, toasts and console after an HTTP 401, Back and a reopen", async () => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    stubFetch(() => Promise.resolve({ ok: false, status: 401, statusText: "Unauthorized" }));
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>reopen</button>
          <ImportWizard open={open} onOpenChange={setOpen} />
        </>
      );
    }
    renderWithProviders(<Host />);
    const secrets = ["tok-401-secret", "pw-401-secret"];
    const leaks = () => {
      const surfaces = JSON.stringify([toasts.success.mock.calls, toasts.error.mock.calls, ...spies.map((s) => s.mock.calls)]);
      for (const secret of secrets) {
        expect(document.body.textContent).not.toContain(secret);
        expect(surfaces).not.toContain(secret);
      }
    };
    await userEvent.click(screen.getByRole("tab", { name: "URL" }));
    await userEvent.type(screen.getByLabelText("Specification URL"), "https://x.test/spec.json");
    await userEvent.click(screen.getByRole("button", { name: "Authentication" }));
    await userEvent.selectOptions(screen.getByLabelText("Authentication type"), "bearer");
    await userEvent.type(screen.getByLabelText("Token"), secrets[0]!);
    await userEvent.selectOptions(screen.getByLabelText("Authentication type"), "basic");
    await userEvent.type(screen.getByLabelText("Username"), "ann");
    await userEvent.type(screen.getByLabelText("Password"), secrets[1]!);
    await userEvent.click(screen.getByRole("button", { name: /Validate & Preview/ }));
    expect(await screen.findByText("Failed to fetch: 401 Unauthorized")).toBeInTheDocument();
    leaks();
    await userEvent.click(screen.getByRole("tab", { name: "Paste" }));
    await userEvent.click(screen.getByRole("tab", { name: "URL" }));
    leaks();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "reopen" }));
    leaks();
    expect(screen.getByRole("tab", { name: "Upload" })).toHaveAttribute("aria-selected", "true");
  });
});
