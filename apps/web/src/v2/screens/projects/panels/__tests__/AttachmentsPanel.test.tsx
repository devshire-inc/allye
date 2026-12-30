import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";

const ID = "0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10";
const LEGACY_ID = "1c7b4a2f-8d2e-4a7f-8b3c-6e9d5f4a3b21";
const SIGNED = "https://storage.example.test/storage/v1/object/sign/uploads/x?token=fake";

const attachments = [
  { id: ID, entityType: "task", entityId: "t1", storagePath: "tn/tk/a.png", filename: "a.png", mimeType: "image/png", sizeBytes: 1, url: `/api/storage/${ID}`, createdBy: "u", createdAt: "" },
  { id: LEGACY_ID, entityType: "task", entityId: "t1", storagePath: "tn/tk/b.png", filename: "b.png", mimeType: "image/png", sizeBytes: 1, url: "https://storage.example.test/storage/v1/object/public/uploads/tn/tk/b.png", createdBy: "u", createdAt: "" },
];
const mutate = vi.fn();
const url = vi.fn(async () => SIGNED);

vi.mock("../use-attachments", () => ({
  useAttachmentList: () => ({ data: attachments, isLoading: false }),
  useRemoveAttachment: () => ({ mutate }),
}));
vi.mock("@/lib/storage-images", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage-images")>()),
  getManagedImageResolver: () => ({ url }),
}));

import { AttachmentsPanel } from "../AttachmentsPanel";

const renderPanel = (onImageRemoved?: (id: string, storagePath?: string) => void) =>
  render(
    <ConfirmProvider>
      <AttachmentsPanel entityType="task" entityId="t1" onImageRemoved={onImageRemoved} />
    </ConfirmProvider>,
  );

beforeEach(() => {
  mutate.mockReset();
  url.mockClear();
});

describe("AttachmentsPanel managed images (AC-02, AC-08)", () => {
  it("shows a managed image through the resolver and leaves a legacy URL as it was", async () => {
    renderPanel();
    await waitFor(() => expect(document.querySelector(`img[src="${SIGNED}"]`)).not.toBeNull());
    expect(document.querySelector(`img[src="${SIGNED}"]`)).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(url).toHaveBeenCalledWith(ID, { fresh: false });
    expect(url).not.toHaveBeenCalledWith(LEGACY_ID, expect.anything());
    const legacy = screen.getByRole("link", { name: "Open b.png" });
    expect(legacy).toHaveAttribute("href", attachments[1].url);
  });

  it("opens a fresh signed URL in a new tab without opener or referrer", async () => {
    const clicks: Array<{ href: string; target: string; rel: string }> = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, target: this.target, rel: this.rel });
    });
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Open a.png" }));
    await waitFor(() => expect(clicks).toHaveLength(1));
    expect(url).toHaveBeenCalledWith(ID, { fresh: true });
    expect(clicks[0]).toEqual({ href: SIGNED, target: "_blank", rel: "noopener noreferrer" });
    spy.mockRestore();
  });

  it("Retry on a failed image does not open the attachment (no nested controls)", async () => {
    url.mockRejectedValueOnce(new Error("x"));
    const clicks: HTMLAnchorElement[] = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this);
    });
    renderPanel();
    const retry = await screen.findByRole("button", { name: "Retry loading a.png" });
    expect(retry.closest("button:not([aria-label^=Retry])")).toBeNull();
    fireEvent.click(retry);
    await waitFor(() => expect(document.querySelector(`img[src="${SIGNED}"]`)).not.toBeNull());
    expect(clicks).toHaveLength(0);
    spy.mockRestore();
  });

  it("calls onImageRemoved with the attachment id after a confirmed delete", async () => {
    const onImageRemoved = vi.fn();
    renderPanel(onImageRemoved);
    fireEvent.click(screen.getByRole("button", { name: "Delete a.png" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onImageRemoved).toHaveBeenCalledWith(ID, "tn/tk/a.png"));
    expect(mutate).toHaveBeenCalledWith({ id: ID, entityType: "task", entityId: "t1" });
  });
});
