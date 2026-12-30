import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import { ImportWizard } from "../ImportWizard";
import { codedError } from "./harness";
import { makeImportResult, makeSpecFile, okText, PETSTORE_JSON, PETSTORE_YAML, stubFetch } from "./harness-import";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { importFromFile: vi.fn() } }));

const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderWizard() {
  const onOpenChange = vi.fn();
  const onImported = vi.fn();
  const view = renderWithProviders(<ImportWizard open onOpenChange={onOpenChange} onImported={onImported} />);
  return { ...view, onOpenChange, onImported };
}

const click = (name: string | RegExp, role = "button") => userEvent.click(screen.getByRole(role, { name }));

async function uploadAndValidate(file = makeSpecFile()) {
  await userEvent.upload(screen.getByLabelText("OpenAPI file"), file);
  const validate = screen.getByRole("button", { name: /Validate & Preview/ });
  await waitFor(() => expect(validate).toBeEnabled());
  await userEvent.click(validate);
}

async function pasteAndValidate(text: string) {
  await click("Paste", "tab");
  await userEvent.click(screen.getByLabelText("OpenAPI Specification"));
  await userEvent.paste(text);
  await userEvent.click(screen.getByRole("button", { name: /Validate & Preview/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  sudo.requestSudo.mockResolvedValue(true);
  svc.catalog.importFromFile.mockResolvedValue(makeImportResult());
});

afterEach(() => vi.unstubAllGlobals());

describe("ImportWizard", () => {
  it("offers the upload, URL and paste sources", async () => {
    renderWizard();
    expect(screen.getByRole("tab", { name: "Upload" })).toHaveAttribute("aria-selected", "true");
    const input = screen.getByLabelText("OpenAPI file") as HTMLInputElement;
    expect(input.accept).toBe(".json,.yaml,.yml");
    expect(screen.getByText("Drop your OpenAPI file here")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Validate & Preview/ })).toBeDisabled();

    await userEvent.upload(input, makeSpecFile(PETSTORE_JSON, "petstore.json"));
    expect(await screen.findByText("petstore.json")).toBeInTheDocument();
    expect(screen.getByText(/\d+(\.\d)? (B|KB)/)).toBeInTheDocument();
    await click("Remove file");
    expect(screen.getByText("Drop your OpenAPI file here")).toBeInTheDocument();

    await click("URL", "tab");
    expect(screen.getByLabelText("Specification URL")).toBeInTheDocument();
    await click("Paste", "tab");
    expect(screen.getByLabelText("OpenAPI Specification")).toBeInTheDocument();
  });

  it("fetches a spec URL with the chosen authentication", async () => {
    const fetchMock = stubFetch(() => okText(PETSTORE_JSON));
    renderWizard();
    await click("URL", "tab");
    await userEvent.type(screen.getByLabelText("Specification URL"), "https://api.example.com/openapi.json");
    await click("Authentication");
    await userEvent.selectOptions(screen.getByLabelText("Authentication type"), "bearer");
    await userEvent.type(screen.getByLabelText("Token"), "tok-1");
    await click(/Validate & Preview/);
    expect(await screen.findByText("Valid OpenAPI 3.0.3 specification")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("https://api.example.com/openapi.json", { headers: { Authorization: "Bearer tok-1" } });

    await click("Back");
    await userEvent.selectOptions(screen.getByLabelText("Authentication type"), "basic");
    await userEvent.type(screen.getByLabelText("Username"), "ann");
    await userEvent.type(screen.getByLabelText("Password"), "pw");
    await click(/Validate & Preview/);
    await screen.findByText("Valid OpenAPI 3.0.3 specification");
    expect(fetchMock).toHaveBeenLastCalledWith("https://api.example.com/openapi.json", { headers: { Authorization: `Basic ${btoa("ann:pw")}` } });

    await click("Back");
    await userEvent.selectOptions(screen.getByLabelText("Authentication type"), "apiKey");
    await userEvent.clear(screen.getByLabelText("Header name"));
    await userEvent.type(screen.getByLabelText("Header name"), "X-Key");
    await userEvent.type(screen.getByLabelText("API Key"), "k1");
    await click(/Validate & Preview/);
    await screen.findByText("Valid OpenAPI 3.0.3 specification");
    expect(fetchMock).toHaveBeenLastCalledWith("https://api.example.com/openapi.json", { headers: { "X-Key": "k1" } });
  });

  it("validates a pasted specification", async () => {
    renderWizard();
    await pasteAndValidate(PETSTORE_YAML);
    expect(await screen.findByText("Valid OpenAPI 3.0.3 specification")).toBeInTheDocument();
    expect(screen.getByText("Yaml API")).toBeInTheDocument();
  });

  it("shows the v1 validation messages", async () => {
    renderWizard();
    await pasteAndValidate("title: nothing here");
    expect(await screen.findByText('Invalid specification: missing "openapi" or "swagger" field')).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText("OpenAPI Specification"));
    await userEvent.click(screen.getByLabelText("OpenAPI Specification"));
    await userEvent.paste("{ broken");
    await click(/Validate & Preview/);
    expect(await screen.findByRole("alert")).toHaveTextContent(/JSON|Expected|position/i);

    await click("URL", "tab");
    await userEvent.type(screen.getByLabelText("Specification URL"), "https://x.test/spec");
    stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    await click(/Validate & Preview/);
    expect(await screen.findByText("Could not fetch the URL (likely blocked by CORS).")).toBeInTheDocument();
    expect(screen.getByText("Try downloading the file and using the Upload tab instead.")).toBeInTheDocument();
  });

  it("previews the specification before importing", async () => {
    renderWizard();
    await uploadAndValidate();
    expect(await screen.findByText("Valid OpenAPI 3.0.3 specification")).toBeInTheDocument();
    expect(screen.getByText("Petstore API")).toBeInTheDocument();
    expect(screen.getByText("2.1.0")).toBeInTheDocument();
    expect(screen.getByText("pets")).toBeInTheDocument();
    expect(screen.getByText("/pets/{id}")).toBeInTheDocument();
    expect(screen.getByText("deprecated")).toBeInTheDocument();
    expect(screen.getByText(/https:\/\/api.example.com\/v1/)).toBeInTheDocument();
    expect(svc.catalog.importFromFile).not.toHaveBeenCalled();
    await click("Back");
    expect(screen.getByText("petstore.json")).toBeInTheDocument();
  });

  it("walks the importing, success and error steps", async () => {
    let resolve!: (value: unknown) => void;
    svc.catalog.importFromFile.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const { onImported, onOpenChange } = renderWizard();
    await uploadAndValidate();
    await click("Import API");
    expect(await screen.findByText("Importing your API...")).toBeInTheDocument();
    const form = svc.catalog.importFromFile.mock.calls[0]![0] as FormData;
    expect((form.get("file") as File).name).toBe("petstore.json");
    resolve(makeImportResult());
    expect(await screen.findByText("API Imported Successfully!")).toBeInTheDocument();
    expect(screen.getByText(/Petstore API v2\.1\.0/)).toHaveTextContent("3 endpoints");

    await click("Import Another");
    expect(screen.getByText("Drop your OpenAPI file here")).toBeInTheDocument();

    svc.catalog.importFromFile.mockResolvedValueOnce(makeImportResult());
    await uploadAndValidate();
    await click("Import API");
    await click("View Documentation");
    expect(onImported).toHaveBeenCalledWith({ slug: "petstore-api", title: "Petstore API", version: "2.1.0" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("sends a fetched YAML URL as a yaml file", async () => {
    stubFetch(() => okText(PETSTORE_YAML));
    renderWizard();
    await click("URL", "tab");
    await userEvent.type(screen.getByLabelText("Specification URL"), "https://x.test/spec.yaml");
    await click(/Validate & Preview/);
    await click("Import API");
    await screen.findByText("API Imported Successfully!");
    const form = svc.catalog.importFromFile.mock.calls[0]![0] as FormData;
    const file = form.get("file") as File;
    expect([file.name, file.type]).toEqual(["openapi-spec.yaml", "application/x-yaml"]);
  });

  it("re-verifies and retries the import once on SUDO_REQUIRED", async () => {
    svc.catalog.importFromFile.mockRejectedValueOnce(codedError("Sudo required", 403, "SUDO_REQUIRED")).mockResolvedValueOnce(makeImportResult());
    renderWizard();
    await uploadAndValidate();
    await click("Import API");
    await screen.findByText("API Imported Successfully!");
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    expect(svc.catalog.importFromFile).toHaveBeenCalledTimes(2);
  });

  it("accepts a dropped file", async () => {
    renderWizard();
    const zone = screen.getByRole("button", { name: "Drop your OpenAPI file here" });
    fireEvent.dragOver(zone);
    fireEvent.drop(zone, { dataTransfer: { files: [makeSpecFile(PETSTORE_JSON, "dropped.json")] } });
    expect(await screen.findByText("dropped.json")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /Validate & Preview/ })).toBeEnabled());
  });

  it("shows Failed to read file when the file cannot be read", async () => {
    class BrokenReader {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsText() {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal("FileReader", BrokenReader);
    renderWizard();
    await userEvent.upload(screen.getByLabelText("OpenAPI file"), makeSpecFile());
    expect(await screen.findByText("Failed to read file")).toBeInTheDocument();
  });

  it.each([["[1]", "1://api.test/v1"], ["[null]", "null://api.test/v1"]])("previews a swagger 2.0 spec with schemes %s instead of hanging", async (schemes, url) => {
    renderWizard();
    await pasteAndValidate(`{"swagger":"2.0","host":"api.test","basePath":"/v1","schemes":${schemes},"info":{"title":"S","version":"1"},"paths":{}}`);
    expect(await screen.findByText("Valid Swagger 2.0 specification")).toBeInTheDocument();
    expect(screen.getByText(url)).toBeInTheDocument();
  });

  it("validates again after Back with the new content", async () => {
    renderWizard();
    await pasteAndValidate(PETSTORE_YAML);
    await screen.findByText("Yaml API");
    await click("Back");
    await userEvent.clear(screen.getByLabelText("OpenAPI Specification"));
    await userEvent.click(screen.getByLabelText("OpenAPI Specification"));
    await userEvent.paste(PETSTORE_JSON);
    await click(/Validate & Preview/);
    expect(await screen.findByText("Petstore API")).toBeInTheDocument();
    expect(screen.queryByText("Yaml API")).not.toBeInTheDocument();
  });

  it("resets the wizard and drops every typed value when it is closed and reopened", async () => {
    const fetchMock = stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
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
    await click("URL", "tab");
    await userEvent.type(screen.getByLabelText("Specification URL"), "https://x.test/spec.json");
    await click("Authentication");
    await userEvent.selectOptions(screen.getByLabelText("Authentication type"), "basic");
    await userEvent.type(screen.getByLabelText("Username"), "ann");
    await userEvent.type(screen.getByLabelText("Password"), "pw-secret");
    await click(/Validate & Preview/);
    await screen.findByText("Could not fetch the URL (likely blocked by CORS).");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await click("Cancel");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: "reopen" }));
    expect(screen.getByRole("tab", { name: "Upload" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Drop your OpenAPI file here")).toBeInTheDocument();
    await click("URL", "tab");
    expect(screen.getByLabelText("Specification URL")).toHaveValue("");
    await click("Authentication");
    expect(screen.getByLabelText("Authentication type")).toHaveValue("none");
    await userEvent.selectOptions(screen.getByLabelText("Authentication type"), "basic");
    expect(screen.getByLabelText("Username")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(document.body.textContent).not.toContain("pw-secret");

    // A loaded file is gone after the Close of the error step as well.
    await click("Upload", "tab");
    await userEvent.upload(screen.getByLabelText("OpenAPI file"), makeSpecFile());
    await waitFor(() => expect(screen.getByRole("button", { name: /Validate & Preview/ })).toBeEnabled());
    await click(/Validate & Preview/);
    svc.catalog.importFromFile.mockRejectedValueOnce(codedError("Bad spec", 422, "INVALID_OPENAPI"));
    await click("Import API");
    await screen.findByText(/Bad spec/);
    await click("Close");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "reopen" }));
    expect(screen.queryByText("petstore.json")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Validate & Preview/ })).toBeDisabled();
  });

  it("resends the same file on Try Again after a rejected import, and after a cancelled re-verification", async () => {
    svc.catalog.importFromFile
      .mockRejectedValueOnce(codedError("Bad spec", 422, "INVALID_OPENAPI"))
      .mockRejectedValueOnce(codedError("Sudo required", 403, "SUDO_REQUIRED"))
      .mockResolvedValueOnce(makeImportResult());
    sudo.requestSudo.mockResolvedValue(false);
    renderWizard();
    await uploadAndValidate();
    await click("Import API");
    await screen.findByText(/Bad spec/);
    await click("Try Again");
    await click("Import API");
    await screen.findByText(/Sudo required/);
    expect(sudo.requestSudo).toHaveBeenCalledTimes(1);
    await click("Try Again");
    sudo.requestSudo.mockResolvedValue(true);
    await click("Import API");
    await screen.findByText("API Imported Successfully!");
    const names = svc.catalog.importFromFile.mock.calls.map((c) => ((c[0] as FormData).get("file") as File).name);
    expect(names).toEqual(["petstore.json", "petstore.json", "petstore.json"]);
  });
});
