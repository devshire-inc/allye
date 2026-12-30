import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Document, type DocumentProps } from "../..";

// Document KB integration props (ALY-73.21; AC-02, BR-04, D-07): modes, save hooks, slots, data attributes and the
// body ref, forwarded to a mocked Editor / viewer. The real kb editor is covered in kb-real-editor.test.tsx.

interface CapturedEditor {
  [key: string]: unknown;
}
const captured = vi.hoisted(() => ({ editor: [] as CapturedEditor[], viewer: [] as CapturedEditor[] }));

vi.mock("../editor-module", () => ({
  EDITOR_CHUNK_MARKER: "mock-chunk-marker",
  MarkdownViewer: (props: CapturedEditor) => {
    captured.viewer.push(props);
    return <div data-testid="body-content">viewer</div>;
  },
  Editor: (props: CapturedEditor) => {
    captured.editor.push(props);
    return <div data-testid="body-content">editor</div>;
  },
}));

afterEach(() => {
  captured.editor.length = 0;
  captured.viewer.length = 0;
});

const lastEditor = () => captured.editor[captured.editor.length - 1];

function base(overrides: Partial<DocumentProps> = {}): DocumentProps {
  return { title: "Doc", icon: { text: "DO" }, value: "Body", ...overrides };
}

async function editable(overrides: Partial<DocumentProps> = {}) {
  const view = render(<Document {...base({ onChange: vi.fn(), ...overrides })} />);
  await screen.findByText("editor");
  return view;
}

describe("Document KB props forwarded to the Editor", () => {
  it("keeps the existing defaults when none is passed", async () => {
    await editable();
    expect(lastEditor()).toMatchObject({ mode: "controlled", preset: "base", changeDebounceMs: 300 });
    expect(lastEditor().services).toBeUndefined();
    expect(lastEditor().onEscape).toBeUndefined();
    expect(lastEditor().onEditorReady).toBeUndefined();
  });

  it("forwards preset kb, services, mode, changeDebounceMs 0, onEscape and onEditorReady", async () => {
    const services = { hostPersonal: true };
    const onEscape = vi.fn();
    const onEditorReady = vi.fn();
    await editable({ preset: "kb", services, mode: "uncontrolled", changeDebounceMs: 0, onEscape, onEditorReady });
    expect(lastEditor()).toMatchObject({ preset: "kb", services, mode: "uncontrolled", changeDebounceMs: 0, onEscape, onEditorReady });
  });

  it("calls onSave on the Editor's save hook (after its flush) and swallows a rejection", async () => {
    const onSave = vi.fn(() => Promise.reject(new Error("nope")));
    await editable({ onSave });
    const save = lastEditor().onSave as () => Promise<void>;
    await expect(save()).rejects.toThrow("nope"); // the Editor swallows it; the Document does not hide the caller's error
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("defaults to a flush-only save when onSave is omitted", async () => {
    await editable();
    await expect((lastEditor().onSave as () => Promise<void>)()).resolves.toBeUndefined();
  });

  it("passes the Editor `images` option: strict by default, trusted for kb=\"default\", anchors and the kb preset", async () => {
    await editable({ preset: "kb", kb: { pageHref: () => "#" } });
    expect(lastEditor().images).toBe("trusted");
    expect(lastEditor().extensions).toBeUndefined();
    cleanup();
    await editable({ preset: "base", kb: {} });
    expect(lastEditor().images).toBe("strict");
    cleanup();
    await editable({ preset: "base" });
    expect(lastEditor().images).toBe("strict");
    cleanup();
    await editable({ preset: "base", kb: "default" });
    expect(lastEditor().images).toBe("trusted");
    cleanup();
    await editable({ preset: "base", anchors: {} });
    expect(lastEditor().images).toBe("trusted");
  });

  it("keeps the viewer on the kb policy object in read-only mode", async () => {
    const kb = { pageHref: () => "#" };
    render(<Document {...base({ readOnly: true, preset: "kb", kb })} />);
    await screen.findByText("viewer");
    expect(captured.viewer[captured.viewer.length - 1]).toMatchObject({ kb });
  });
});

describe("Document body slots", () => {
  const order = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("[data-testid]"))
      .map((el) => el.getAttribute("data-testid"))
      .filter((id) => ["before", "body-content", "after", "footer"].includes(id ?? ""));

  it("renders bodyBefore, body, bodyAfter, footer in that order", async () => {
    const { container } = await editable({
      bodyBefore: <div data-testid="before" />,
      bodyAfter: <div data-testid="after" />,
      footer: <div data-testid="footer" />,
    });
    expect(order(container)).toEqual(["before", "body-content", "after", "footer"]);
  });

  it("adds no extra DOM when the slots are absent", async () => {
    const withSlots = await editable({ bodyBefore: <i />, bodyAfter: <i /> });
    const column = withSlots.container.querySelector("[data-part=column]") as HTMLElement;
    const withCount = column.children.length;
    withSlots.unmount();
    const bare = await editable();
    const bareColumn = bare.container.querySelector("[data-part=column]") as HTMLElement;
    expect(bareColumn.children.length).toBe(withCount - 2);
  });

  it("renders the slots in read-only mode too", async () => {
    const { container } = render(
      <Document {...base({ readOnly: true, bodyBefore: <div data-testid="before" />, bodyAfter: <div data-testid="after" /> })} />,
    );
    await screen.findByText("viewer");
    expect(order(container)).toEqual(["before", "body-content", "after"]);
  });
});

describe("Document bodyProps and bodyRef", () => {
  const body = (container: HTMLElement) => container.querySelector("[data-part=body]") as HTMLElement;

  it("applies data-*, role and aria-* to the body root", async () => {
    const { container } = await editable({
      bodyProps: { "data-kb-page-content": "p1", role: "group", "aria-label": "Page content" },
    });
    expect(body(container)).toHaveAttribute("data-kb-page-content", "p1");
    expect(body(container)).toHaveAttribute("role", "group");
    expect(body(container)).toHaveAttribute("aria-label", "Page content");
  });

  it("drops anything else at runtime (className, style, handlers, html) and never overrides its own attributes", async () => {
    const onClick = vi.fn();
    const hostile = {
      "data-ok": "1",
      className: "evil",
      style: { color: "red" },
      onClick,
      dangerouslySetInnerHTML: { __html: "<b>x</b>" },
      id: "x",
      "data-part": "hijack",
      "aria-busy": "true",
    } as unknown as NonNullable<DocumentProps["bodyProps"]>;
    const { container } = await editable({ bodyProps: hostile });
    const el = body(container);
    expect(el).toHaveAttribute("data-ok", "1");
    expect(el).not.toHaveClass("evil");
    expect(el).not.toHaveAttribute("style");
    expect(el).not.toHaveAttribute("id");
    expect(el.innerHTML).not.toContain("<b>x</b>");
    expect(el).toHaveAttribute("data-part", "body");
    expect(el).toHaveAttribute("aria-busy", "false");
    el.click();
    expect(onClick).not.toHaveBeenCalled();
  });

  it("types only data-*, role and aria-*", () => {
    const ok: DocumentProps["bodyProps"] = { "data-a": 1, role: "region", "aria-label": "x" };
    // @ts-expect-error className is not allowed
    const bad1: DocumentProps["bodyProps"] = { className: "x" };
    // @ts-expect-error handlers are not allowed
    const bad2: DocumentProps["bodyProps"] = { onClick: () => undefined };
    expect([ok, bad1, bad2]).toHaveLength(3);
  });

  it("bodyRef receives the body root in editable and read-only modes", async () => {
    const editableRef = createRef<HTMLDivElement>();
    const first = await editable({ bodyRef: editableRef });
    expect(editableRef.current).toBe(body(first.container));
    first.unmount();
    const readOnlyRef = vi.fn();
    const second = render(<Document {...base({ readOnly: true, bodyRef: readOnlyRef })} />);
    await waitFor(() => expect(screen.getByText("viewer")).toBeInTheDocument());
    expect(readOnlyRef).toHaveBeenCalledWith(body(second.container));
  });
});
