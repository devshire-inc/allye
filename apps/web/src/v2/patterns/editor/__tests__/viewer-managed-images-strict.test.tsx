import { render, screen, waitFor } from "@testing-library/react";
import type { AxiosAdapter } from "axios";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bindKbAttachments } from "@/lib/kb-attachments";
import { getManagedImageResolver, resetManagedImageResolvers } from "@/lib/storage-images";
import api from "@/services/api";

import { MarkdownViewer } from "../viewer/MarkdownViewer";
import { ManagedImagesProvider, type ManagedImages } from "../viewer/managed-images";

// ALY-334.3 (AC-02, BR-02, D-02): the strict viewer's opt-in for images stored by Allye. Real viewer, sanitizer, binder
// and resolver; only the network is faked.

const STORED = "7b9e4d20-1c3a-4f6d-8e25-5a1f0c8d2b34";
const OTHER = "c41d8a17-92b5-4e0c-a6f3-1d7e5b904a68";
const signedUrl = (id: string) => `https://storage.example/storage/v1/object/sign/${id}?token=t`;

// The value the app shell provides.
const MANAGED: ManagedImages = {
  resolver: { url: (id, options) => getManagedImageResolver().url(id, options) },
  bind: bindKbAttachments,
};

const originalAdapter = api.defaults.adapter;
let signed: string[][] = [];

beforeEach(() => {
  signed = [];
  resetManagedImageResolvers();
  const adapter: AxiosAdapter = async (config) => {
    if (config.url !== "/api/storage/sign") throw new Error(`Unexpected request ${config.url}`);
    const { ids } = JSON.parse(config.data as string) as { ids: string[] };
    signed.push(ids);
    const items = ids.map((id) => ({ id, url: signedUrl(id), expires_at: "2099-01-01T00:00:00Z" }));
    return { config, status: 200, statusText: "OK", headers: {}, data: { data: { statusCode: 200, data: { items } } } };
  };
  api.defaults.adapter = adapter;
});

afterEach(() => {
  api.defaults.adapter = originalAdapter;
});

const view = (content: string, kb: { managedImages?: boolean }) =>
  render(
    <ManagedImagesProvider value={MANAGED}>
      <MarkdownViewer content={content} kb={kb} />
    </ManagedImagesProvider>,
  );

/** Longer than the resolver's batching window, so a wrong sign call would have gone out. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

const sources = (root: Element) => Array.from(root.querySelectorAll("img"), (img) => img.getAttribute("src"));

describe("strict viewer with stored images on", () => {
  it("shows a stored image with its signed URL and blocks every other image", async () => {
    const { container } = view(
      [
        `![stored](/api/storage/${STORED})`,
        "![remote](https://evil.example/p.png)",
        `![absolute](https://evil.example/api/storage/${OTHER})`,
        `![uppercase](/api/storage/${OTHER.toUpperCase()})`,
        `![query](/api/storage/${OTHER}?x=1)`,
        `<img src="/api/storage/${OTHER}" alt="raw">`,
        `<span data-kb-attachment-image="${OTHER}">forged</span>`,
      ].join("\n\n"),
      { managedImages: true },
    );
    await waitFor(() => expect(screen.getByRole("img", { name: "stored" })).toHaveAttribute("src", signedUrl(STORED)));
    await settle();
    expect(sources(container)).toEqual([signedUrl(STORED)]);
    expect(signed).toEqual([[STORED]]);
  });

  it("keeps kb-attachment images and links as text that is never signed", async () => {
    const { container } = view(
      [`![picture](kb-attachment:${OTHER})`, `[document](kb-attachment:${OTHER})`, `![stored](/api/storage/${STORED})`].join("\n\n"),
      { managedImages: true },
    );
    await waitFor(() => expect(sources(container)).toEqual([signedUrl(STORED)]));
    await settle();
    expect(screen.getByText("picture")).toBeInTheDocument();
    expect(screen.getByText("document")).toBeInTheDocument();
    expect(container.querySelector("a, button, [data-kb-attachment], [data-kb-attachment-image]")).toBeNull();
    expect(signed).toEqual([[STORED]]);
  });

  it("follows the option when it changes on the same content", async () => {
    const content = `![stored](/api/storage/${STORED})`;
    const { container, rerender } = view(content, {});
    await settle();
    expect(sources(container)).toEqual([]);
    rerender(
      <ManagedImagesProvider value={MANAGED}>
        <MarkdownViewer content={content} kb={{ managedImages: true }} />
      </ManagedImagesProvider>,
    );
    await waitFor(() => expect(sources(container)).toEqual([signedUrl(STORED)]));
  });
});

describe("strict viewer by default", () => {
  it("shows the alt text of a stored image and signs nothing", async () => {
    const { container } = view(`![stored](/api/storage/${STORED})`, {});
    await settle();
    expect(screen.getByText("stored")).toBeInTheDocument();
    expect(sources(container)).toEqual([]);
    expect(signed).toEqual([]);
  });
});
