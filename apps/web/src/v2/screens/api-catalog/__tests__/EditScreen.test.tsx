import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { roleAuth } from "@v2/access/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { codedError, makeDetail, makeVersion, PETSTORE_SPEC } from "./harness";
import { renderEdit } from "./harness-edit";

const env = vi.hoisted(() => ({ mobile: false }));
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({ catalog: { getBySlug: vi.fn(), getVersions: vi.fn(), getOpenApiSpec: vi.fn(), update: vi.fn() } }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: svc.catalog }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

type Role = Parameters<typeof roleAuth>[0];

function setRole(role: Role = "admin") {
  auth.current = { ...roleAuth(role), user: { id: "u1", name: "Test User" } };
}

const V1 = makeVersion({ id: "v1", version: "1.0.0", is_current: true });
const V2 = makeVersion({ id: "v2", version: "2.0.0", is_current: false });

beforeEach(() => {
  vi.clearAllMocks();
  env.mobile = false;
  setRole();
  sudo.requestSudo.mockResolvedValue(true);
  svc.catalog.getBySlug.mockResolvedValue(makeDetail({ current_version_id: "v1", tags: ["pets", "store"] }));
  svc.catalog.getVersions.mockResolvedValue([V1, V2]);
  svc.catalog.getOpenApiSpec.mockResolvedValue(PETSTORE_SPEC);
  svc.catalog.update.mockResolvedValue(makeDetail());
});

describe("API Catalog edit", () => {
  it("shows the not-found state", async () => {
    svc.catalog.getBySlug.mockResolvedValue(null);
    renderEdit("missing");
    expect(await screen.findByText("API not found")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to Catalog" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog");
  });

  it("prefills the edit form", async () => {
    renderEdit();
    expect(await screen.findByLabelText("Title")).toHaveValue("Petstore");
    expect(screen.getByLabelText("Description")).toHaveValue("Pets and their owners");
    expect(screen.getByLabelText("Status")).toHaveValue("published");
    expect(screen.getByLabelText("Tags (comma-separated)")).toHaveValue("pets, store");
    expect(screen.getByLabelText("Version")).toHaveValue("v1");
    expect(screen.getAllByText("v1.0.0").length).toBeGreaterThan(0);
    expect((await screen.findAllByText("/pets")).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: /endpoints \(3\)/ })).toBeInTheDocument();
    // The version select drives the spec shown.
    await userEvent.selectOptions(screen.getByLabelText("Version"), "v2");
    await waitFor(() => expect(svc.catalog.getOpenApiSpec).toHaveBeenLastCalledWith("a1", "v2"));
  });

  it("saves the edited fields and toasts the success", async () => {
    renderEdit();
    const title = await screen.findByLabelText("Title");
    await userEvent.clear(title);
    await userEvent.type(title, "Pet shop");
    await userEvent.selectOptions(screen.getByLabelText("Status"), "deprecated");
    const tags = screen.getByLabelText("Tags (comma-separated)");
    await userEvent.clear(tags);
    await userEvent.type(tags, " a , ,b ,");
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("marked as deprecated");
    await userEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("API updated successfully"));
    expect(svc.catalog.update).toHaveBeenCalledWith("a1", {
      title: "Pet shop",
      description: "Pets and their owners",
      lifecycle_status: "deprecated",
      tags: ["a", "b"],
    });
  });

  it("shows Save only when the user may edit this API", async () => {
    const own = renderEdit();
    await screen.findByLabelText("Title");
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeInTheDocument();
    own.unmount();

    setRole("viewer");
    const viewer = renderEdit();
    await screen.findByLabelText("Title");
    expect(screen.queryByRole("button", { name: "Save Changes" })).not.toBeInTheDocument();
    viewer.unmount();

    setRole("member");
    svc.catalog.getBySlug.mockResolvedValue(makeDetail({ team_id: "team-other", team: { id: "team-other", name: "Other" } } as never));
    renderEdit();
    await screen.findByLabelText("Title");
    expect(screen.queryByRole("button", { name: "Save Changes" })).not.toBeInTheDocument();
  });

  it("disables Save while the update is pending", async () => {
    let resolve!: (v: unknown) => void;
    svc.catalog.update.mockReturnValue(new Promise((r) => (resolve = r)));
    renderEdit();
    await userEvent.click(await screen.findByRole("button", { name: "Save Changes" }));
    const saving = await screen.findByRole("button", { name: "Saving..." });
    expect(saving).toHaveAttribute("aria-busy", "true");
    await userEvent.click(saving);
    expect(svc.catalog.update).toHaveBeenCalledTimes(1);
    resolve(makeDetail());
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("API updated successfully"));
    expect(await screen.findByRole("button", { name: "Save Changes" })).toBeInTheDocument();
    expect(svc.catalog.update).toHaveBeenCalledTimes(1);
  });

  it("hides Save when the owner team is unknown", async () => {
    setRole("member");
    svc.catalog.getBySlug.mockResolvedValue(makeDetail({ team_id: undefined, team: undefined } as never));
    renderEdit();
    await screen.findByLabelText("Title");
    expect(screen.queryByRole("button", { name: "Save Changes" })).not.toBeInTheDocument();
  });

  it("keeps the form and reports the server message when a background refetch fails", async () => {
    svc.catalog.getBySlug.mockResolvedValueOnce(makeDetail({ current_version_id: "v1" }));
    svc.catalog.getBySlug.mockRejectedValue(codedError("Catalog is syncing"));
    renderEdit();
    const title = await screen.findByLabelText("Title");
    await userEvent.type(title, " X");
    await userEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Catalog is syncing", expect.anything()));
    expect(screen.getByLabelText("Title")).toHaveValue("Petstore X");
    expect(screen.queryByText("API not found")).not.toBeInTheDocument();
  });

  it("navigates back and cancels", async () => {
    const first = renderEdit();
    await userEvent.click(await screen.findByRole("button", { name: "Back" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog");
    first.unmount();

    renderEdit();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/api-catalog/petstore");
  });

  it("stacks the status and tags fields on mobile", async () => {
    env.mobile = true;
    renderEdit();
    const status = await screen.findByLabelText("Status");
    expect(status.closest(".grid")).toHaveClass("grid-cols-1");
    expect(within(document.body).getByRole("button", { name: "Save Changes" })).toBeInTheDocument();
  });
});
