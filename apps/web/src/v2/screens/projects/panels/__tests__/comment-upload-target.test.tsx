import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bindKbAttachments } from "@/lib/kb-attachments";
import { getManagedImageResolver, resetManagedImageResolvers } from "@/lib/storage-images";
import api from "@/services/api";
import type { Comment } from "@/types/comment";
import { ManagedImagesProvider, type ManagedImages } from "@v2/patterns/editor/viewer/managed-images";
import { ConfirmProvider } from "@v2/ui";

import { MarkdownText } from "../../group/MarkdownField";

import { CommentsPanel } from "../CommentsPanel";

// ALY-334 (AC-01, AC-02, BR-01): an image pasted into a comment is uploaded for the thread's spec, epic or task, and the
// saved comment shows it. Real panel,
// editor, hooks and services; only the network and the image decoding jsdom lacks are faked.

vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Ana" }, hasPermission: () => true }),
}));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));

type EntityType = "spec" | "epic" | "task";

const ENTITY_ID = "3f0c1a52-8f1e-4c7b-9a53-0d6a2b9c4e11";
const IMAGE_ID = "7b9e4d20-1c3a-4f6d-8e25-5a1f0c8d2b34";
const IMAGE_PATH = `/api/storage/${IMAGE_ID}`;

const SIGNED_URL = "https://storage.example/storage/v1/object/sign/pic.png?token=t";
// The value the app shell provides.
const MANAGED: ManagedImages = {
  resolver: { url: (id, options) => getManagedImageResolver().url(id, options) },
  bind: bindKbAttachments,
};

const originalAdapter = api.defaults.adapter;

// jsdom has no layout: the editor asks for it when it scrolls to the caret.
const emptyRects = () => [] as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

/** A server holding one entity of `entityType`: an upload for anything else answers 404, as the API does. */
function fakeServer(entityType: EntityType, comments: Comment[] = []) {
  const uploads: { url: string; entityType: string; entityId: string }[] = [];
  const stored: { id: string; filename: string; url: string }[] = [];
  const signs: unknown[] = [];
  const answer = (config: InternalAxiosRequestConfig, data: unknown): AxiosResponse => ({
    config,
    status: 200,
    statusText: "OK",
    headers: {},
    data: { data: { statusCode: 200, data } },
  });
  const comment = (content: string): Comment =>
    ({ id: "c1", content, author: { id: "u1", name: "Ana" }, created_at: "2026-09-01T10:00:00Z", reactions: {} }) as Comment;

  const adapter: AxiosAdapter = async (config) => {
    const url = config.url ?? "";
    const method = config.method;
    const body = typeof config.data === "string" ? JSON.parse(config.data) : undefined;
    if (url === "/api/storage/signed-upload-url" || url === "/api/storage/attachments") {
      uploads.push({ url, entityType: body.entityType, entityId: body.entityId });
      if (body.entityType !== entityType || body.entityId !== ENTITY_ID) {
        const response = { ...answer(config, null), status: 404, statusText: "Not Found" };
        throw new AxiosError("Request failed with status code 404", "ERR_BAD_REQUEST", config, {}, response);
      }
      if (url === "/api/storage/signed-upload-url") {
        return answer(config, { signedUrl: "https://storage.example/put", token: "t", path: "p/pic.png" });
      }
      stored.push({ id: IMAGE_ID, filename: body.filename, url: IMAGE_PATH });
      return answer(config, stored.at(-1));
    }
    if (url === `/api/storage/attachments?entityType=${entityType}&entityId=${ENTITY_ID}`) return answer(config, [...stored]);
    if (url === "/api/storage/sign") {
      signs.push(body);
      return answer(config, { items: [{ id: IMAGE_ID, url: SIGNED_URL, expires_at: "2099-01-01T00:00:00Z" }] });
    }
    if (url.startsWith("/api/comments")) {
      if (method === "get") return answer(config, [...comments]);
      const saved = comment(body.content);
      comments.splice(0, comments.length, saved);
      return answer(config, saved);
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  };
  api.defaults.adapter = adapter;
  return { uploads, signs, comments, comment };
}

const mount = (entityType: EntityType, showAttachments = false) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ManagedImagesProvider value={MANAGED}>
        <ConfirmProvider>
          <CommentsPanel entityType={entityType} entityId={ENTITY_ID} showAttachments={showAttachments} />
        </ConfirmProvider>
      </ManagedImagesProvider>
    </QueryClientProvider>,
  );
};

const editorIn = (root: Element) =>
  waitFor(() => {
    const el = root.querySelector(".ProseMirror");
    expect(el).not.toBeNull();
    return el as Element;
  });

const pasteImage = (dom: Element) => {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files: [new File(["x"], "pic.png", { type: "image/png" })], getData: () => "", items: [], types: ["Files"] };
  act(() => {
    dom.dispatchEvent(event);
  });
};

const uploadedFor = (entityType: EntityType) => [
  { url: "/api/storage/signed-upload-url", entityType, entityId: ENTITY_ID },
  { url: "/api/storage/attachments", entityType, entityId: ENTITY_ID },
];

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: vi.fn() }));
  vi.stubGlobal(
    "Image",
    class {
      naturalWidth = 4;
      naturalHeight = 4;
      onload?: () => void;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
});

afterEach(() => {
  api.defaults.adapter = originalAdapter;
  resetManagedImageResolvers();
  vi.unstubAllGlobals();
});

describe("comment image upload target", () => {
  it.each(["spec", "epic", "task"] as const)("a new comment of a %s stores the image under it and shows it after a reload", async (entityType) => {
    const server = fakeServer(entityType);
    const user = userEvent.setup();
    const first = mount(entityType);
    pasteImage(await editorIn(first.container));
    await waitFor(() => expect(server.uploads).toEqual(uploadedFor(entityType)));
    const send = screen.getByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());
    await user.click(send);
    await waitFor(() => expect(server.comments[0]?.content).toContain(IMAGE_PATH));
    first.unmount();

    mount(entityType);
    const list = await screen.findByRole("list", { name: "Comments" });
    await waitFor(() => expect(within(list).getByRole("img", { name: "pic.png" })).toHaveAttribute("src", SIGNED_URL));
  });

  it("an edited comment stores the image under the thread's entity", async () => {
    const server = fakeServer("epic");
    server.comments.push(server.comment("Old text"));
    const user = userEvent.setup();
    mount("epic");
    await user.click(await screen.findByRole("button", { name: "Comment actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const row = screen.getByRole("button", { name: "Save" }).closest("li") as Element;
    pasteImage(await editorIn(row));
    await waitFor(() => expect(server.uploads).toEqual(uploadedFor("epic")));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.comments[0].content).toContain(IMAGE_PATH));
  });

  it("the attachments list shows the image once it is uploaded", async () => {
    const server = fakeServer("task");
    const { container } = mount("task", true);
    const editor = await editorIn(container);
    expect(screen.queryByRole("region", { name: "Attachments" })).toBeNull();
    pasteImage(editor);
    await waitFor(() => expect(server.uploads).toEqual(uploadedFor("task")));
    expect(await screen.findByRole("button", { name: "Delete pic.png" })).toBeInTheDocument();
    // The thumbnail has signed its URL before the test ends, so no request is left for the next one.
    const list = screen.getByRole("region", { name: "Attachments" });
    await waitFor(() => expect(within(list).getByRole("img", { name: "pic.png" })).toHaveAttribute("src", SIGNED_URL));
  });
});

// AC-02: stored images are on for comments only; MarkdownText's other users (notes, descriptions) keep them off.
describe("MarkdownText by default", () => {
  it("shows the alt text of a stored image and signs nothing", async () => {
    const server = fakeServer("spec");
    const { container } = render(
      <ManagedImagesProvider value={MANAGED}>
        <MarkdownText content={`![pic.png](${IMAGE_PATH})`} />
      </ManagedImagesProvider>,
    );
    expect(await screen.findByText("pic.png")).toBeInTheDocument();
    // Longer than the resolver's batching window, so a wrong sign call would have gone out.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(container.querySelector("img")).toBeNull();
    expect(server.signs).toEqual([]);
  });
});
