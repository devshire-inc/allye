import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

import { toast } from "@v2/ui";

import { MarkdownField } from "../../group/MarkdownField";

// ALY-239.6 (AC-09): the comments composer (MarkdownField + the editor's base preset) shows the mapped
// PLAN_LIMIT_REACHED storage_mb message when an image upload is refused, and leaves no preview behind.

vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>();
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) };
});

const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
const refusal = () =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, {
    status: 403,
    statusText: "Forbidden",
    headers: {},
    config,
    data: { error: { message: { code: "PLAN_LIMIT_REACHED", message: "Plan limit reached", details: { feature: "storage_mb", limit: 500, current: 498 } } } },
  });

const SENTENCE = "Storage is full: used 498 of 500 MB. Delete attachments you no longer need, then try again.";

const pasteImage = (dom: Element) => {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files: [new File(["x"], "pic.png", { type: "image/png" })], getData: () => "", items: [], types: ["Files"] };
  act(() => {
    dom.dispatchEvent(event);
  });
};

afterEach(() => vi.clearAllMocks());

describe("comment image upload refused by the plan", () => {
  it("shows the mapped MB message, once per failure, and removes the preview", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: vi.fn() }));
    const upload = vi.fn(() => Promise.reject(refusal()));
    const { container } = render(<MarkdownField content="" onSave={vi.fn()} onImageUpload={upload} />);
    const dom = await waitFor(() => {
      const el = container.querySelector(".ProseMirror");
      expect(el).not.toBeNull();
      return el as Element;
    });
    pasteImage(dom);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    const [title, options] = vi.mocked(toast.error).mock.calls[0] as unknown as [string, { description?: string }];
    expect(title).toBe("Plan limit reached.");
    expect(options.description).toBe(SENTENCE);
    expect(container.querySelector("img")).toBeNull();

    pasteImage(dom);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    expect(container.querySelector("img")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("another upload error keeps its own copy", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: vi.fn() }));
    const { container } = render(<MarkdownField content="" onSave={vi.fn()} onImageUpload={() => Promise.reject(new Error("boom"))} />);
    const dom = await waitFor(() => {
      const el = container.querySelector(".ProseMirror");
      expect(el).not.toBeNull();
      return el as Element;
    });
    pasteImage(dom);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).not.toBe("Plan limit reached.");
    vi.unstubAllGlobals();
  });
});
