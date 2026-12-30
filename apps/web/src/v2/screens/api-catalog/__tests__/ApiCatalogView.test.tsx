import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfirmProvider } from "@v2/ui";
import { roleAuth } from "@v2/access/testing";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import ApiCatalogViewScreen from "../ApiCatalogViewScreen";
import { makeDetail, makeEnvironment, makeVersion, PETSTORE_SPEC } from "./harness";
import { LocationProbe } from "./LocationProbe";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const svc = vi.hoisted(() => ({
  catalog: { getBySlug: vi.fn(), getVersions: vi.fn(), getEnvironments: vi.fn(), getOpenApiSpec: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));

type Role = Parameters<typeof roleAuth>[0];

function renderView(role: Role = "admin", { mobile = false, url = "/api-catalog/petstore" } = {}) {
  env.mobile = mobile;
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
  return renderWithProviders(
    <ConfirmProvider>
      <Routes>
        <Route path="/api-catalog/:slug" element={<ApiCatalogViewScreen />} />
        <Route path="*" element={null} />
      </Routes>
      <LocationProbe />
    </ConfirmProvider>,
    { routerProps: { initialEntries: [url] } },
  );
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

const V1 = makeVersion({ id: "v1", version: "1.0.0", is_current: true });
const V2 = makeVersion({ id: "v2", version: "2.0.0", is_current: false });

beforeEach(() => {
  vi.clearAllMocks();
  svc.catalog.getBySlug.mockResolvedValue(makeDetail());
  svc.catalog.getVersions.mockResolvedValue([V1]);
  svc.catalog.getEnvironments.mockResolvedValue([makeEnvironment()]);
  svc.catalog.getOpenApiSpec.mockResolvedValue(PETSTORE_SPEC);
});

afterEach(() => vi.restoreAllMocks());

describe("API Catalog view", () => {
  it("shows the loading and not-found states", async () => {
    svc.catalog.getBySlug.mockReturnValue(new Promise(() => {}));
    const loading = renderView();
    expect(screen.getByRole("status", { name: "Loading API documentation..." })).toBeInTheDocument();
    loading.unmount();

    svc.catalog.getBySlug.mockResolvedValue(null);
    renderView();
    expect(await screen.findByText("API not found")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to Catalog" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog");
  });

  it("shows the header with the status, team and endpoints", async () => {
    svc.catalog.getBySlug.mockResolvedValue(makeDetail({ lifecycle_status: "deprecated" }));
    renderView();
    expect(await screen.findByRole("heading", { level: 1, name: /Petstore/ })).toBeInTheDocument();
    expect(screen.getByText("Own team · 2 endpoints")).toBeInTheDocument();
    expect(screen.getByText("Deprecated")).toBeInTheDocument();
    expect(screen.getByText("This API is deprecated. Consider migrating to a newer version.")).toBeInTheDocument();
    expect(screen.getByText("Production")).toBeInTheDocument();
    expect(screen.getByText("https://api.example.com")).toBeInTheDocument();
  });

  it("shows the retired banner", async () => {
    svc.catalog.getBySlug.mockResolvedValue(makeDetail({ lifecycle_status: "retired" }));
    renderView();
    expect(await screen.findByText("This API has been retired and is no longer available for use.")).toBeInTheDocument();
    expect(screen.getByText("Retired")).toBeInTheDocument();
    expect(screen.queryByText(/is deprecated/)).not.toBeInTheDocument();
  });

  it("switches the viewed version", async () => {
    svc.catalog.getVersions.mockResolvedValue([V1, V2]);
    renderView("admin", { url: "/api-catalog/petstore" });
    const select = await screen.findByRole("combobox", { name: "Version" });
    expect(select).toHaveValue("1.0.0");
    await waitFor(() => expect(svc.catalog.getOpenApiSpec).toHaveBeenCalledWith("a1", "v1"));
    await userEvent.selectOptions(select, "2.0.0");
    await waitFor(() => expect(svc.catalog.getOpenApiSpec).toHaveBeenCalledWith("a1", "v2"));
    expect(screen.getByRole("combobox", { name: "Version" })).toHaveValue("2.0.0");
  });

  it("starts on the version of the query string", async () => {
    svc.catalog.getVersions.mockResolvedValue([V1, V2]);
    renderView("admin", { url: "/api-catalog/petstore?version=2.0.0" });
    expect(await screen.findByRole("combobox", { name: "Version" })).toHaveValue("2.0.0");
    await waitFor(() => expect(svc.catalog.getOpenApiSpec).toHaveBeenCalledWith("a1", "v2"));
  });

  it("renders the OpenAPI spec of the selected version", async () => {
    renderView();
    const spec = await screen.findByRole("article", { name: "OpenAPI specification" });
    expect(within(spec).getByRole("heading", { name: "Petstore API" })).toBeInTheDocument();
    expect(await within(spec).findByText("A sample pet store")).toBeInTheDocument();
    expect(within(spec).getByText("OpenAPI 3.0.3")).toBeInTheDocument();
    expect(within(spec).getByText("https://api.example.com/v1")).toBeInTheDocument();
    expect(within(spec).getAllByText("/pets")).toHaveLength(2);
    expect(within(spec).getByText("/store/order")).toBeInTheDocument();
  });

  it("shows Edit only when the user may edit this API", async () => {
    // own team + update permission
    const member = renderView("member");
    expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/petstore/edit");
    member.unmount();

    // read only
    const viewer = renderView("viewer");
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    viewer.unmount();

    // another team: needs api_catalog:manage
    svc.catalog.getBySlug.mockResolvedValue(makeDetail({ team_id: "team-other", team: { id: "team-other", name: "Other" } }));
    const other = renderView("member");
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    other.unmount();
    const admin = renderView("admin");
    expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
    admin.unmount();

    // unknown owner team fails closed for a member, the manage override still allows
    svc.catalog.getBySlug.mockResolvedValue(makeDetail({ team_id: undefined, team: undefined } as never));
    const unknown = renderView("member");
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    unknown.unmount();
  });

  it("reads the owner team from the team relation when team_id is missing", async () => {
    svc.catalog.getBySlug.mockResolvedValue(makeDetail({ team_id: undefined } as never));
    renderView("member");
    expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
  });

  it("offers JSON and YAML downloads", async () => {
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return "blob:x";
    });
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderView();
    await screen.findByRole("article", { name: "OpenAPI specification" });
    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    await userEvent.click(await screen.findByRole("button", { name: "Download JSON" }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readBlob(blobs[0]!))).toEqual(PETSTORE_SPEC);
    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    await userEvent.click(await screen.findByRole("button", { name: "Download YAML" }));
    expect(click).toHaveBeenCalledTimes(2);
    expect(await readBlob(blobs[1]!)).toContain('"openapi": "3.0.3"');
  });

  it("shows the mobile action bar", async () => {
    const member = renderView("member", { mobile: true });
    await screen.findByRole("article", { name: "OpenAPI specification" });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(await screen.findByRole("button", { name: "Download JSON" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download YAML" })).toBeInTheDocument();
    member.unmount();

    renderView("viewer", { mobile: true });
    await screen.findByRole("article", { name: "OpenAPI specification" });
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });
});
