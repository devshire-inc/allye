import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import type { UserError } from "@v2/ui";

import { Document, type DocumentDockAction, type DocumentProps, type PropertyEditorProps, type PropertyItem } from "../..";

// Document (ALY-70.1, AC-01, AC-03, BR-07, D-06): cover strip, overlapping icon tile, mono title with the
// accent `_`, property pills (PropertyPanel popovers), the body through the lazily loaded MarkdownViewer and
// the floating dock. jsdom never loads TipTap: the editor module is mocked.

interface ViewerProps {
  content: string;
  onEdit?: () => void;
  kb?: unknown;
  anchors?: unknown;
}
/** Props of every MarkdownViewer render, newest last. */
const viewer = vi.hoisted(() => ({ props: [] as ViewerProps[] }));

vi.mock("../editor-module", () => ({
  EDITOR_CHUNK_MARKER: "mock-chunk-marker",
  MarkdownViewer: (props: ViewerProps) => {
    viewer.props.push(props);
    return (
      <div data-testid="markdown-viewer" data-has-edit={props.onEdit ? "yes" : "no"}>
        {props.content}
      </div>
    );
  },
  Editor: () => null,
}));

const lastViewer = () => viewer.props[viewer.props.length - 1];
afterEach(() => {
  viewer.props.length = 0;
});

const original = window.matchMedia;
/** jsdom has no layout: answer the md breakpoint query explicitly (desktop = md and up). */
function setViewport(desktop: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktop : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
afterEach(() => {
  window.matchMedia = original;
});

function picker({ draft, save }: PropertyEditorProps) {
  return (
    <div role="listbox" aria-label="Priorities">
      {["High", "Low"].map((value) => (
        <button key={value} type="button" role="option" aria-selected={draft === value} onClick={() => save(value)}>
          {value}
        </button>
      ))}
    </div>
  );
}

function priority(onSave: (draft: string) => void | Promise<unknown> = vi.fn()): PropertyItem {
  return { id: "priority", label: "Priority", value: "High", editable: true, renderEditor: picker, onSave };
}

const STATUS: PropertyItem = { id: "status", label: "Status", value: "Published", editable: false, tone: "accent" };

function base(overrides: Partial<DocumentProps> = {}): DocumentProps {
  return {
    title: "Gestão de Unidades",
    icon: { text: "GU" },
    value: "# Hello\n\nBody text",
    properties: [STATUS],
    ...overrides,
  };
}

const DOCK: DocumentDockAction[] = [
  { id: "links", label: "Links", count: 4, onSelect: vi.fn() },
  { id: "comments", label: "Comments", count: 2, onSelect: vi.fn() },
  { id: "history", label: "History", count: "v12", onSelect: vi.fn() },
];

describe("Document layout (AC-01)", () => {
  it("shows the cover strip with the caller's bar, the overlapping icon tile and the mono title with `_`", async () => {
    setViewport(true);
    const ref = createRef<HTMLDivElement>();
    const { container } = render(<Document ref={ref} {...base({ readOnly: true, cover: { bar: <a href="/kb">kb › SHOP</a> } })} />);
    expect(ref.current).toBe(container.firstChild);
    const cover = container.querySelector<HTMLElement>('[data-part="cover"]');
    expect(cover).not.toBeNull();
    expect(within(cover!).getByRole("link", { name: "kb › SHOP" })).toBeInTheDocument();
    const tile = container.querySelector<HTMLElement>('[data-part="tile"]');
    expect(tile).toHaveTextContent("GU");
    expect(tile).toHaveAttribute("aria-hidden", "true");
    // The tile overlaps the strip: it follows the cover and pulls itself up with a negative top margin.
    expect(tile?.className).toMatch(/(^|\s)-mt-ay-24(\s|$)/);
    const heading = screen.getByRole("heading", { level: 1, name: "Gestão de Unidades" });
    const cursor = heading.querySelector("[aria-hidden='true']");
    expect(cursor).toHaveTextContent("_");
    expect(cursor?.className).toMatch(/text-ay-a/);
    await screen.findByTestId("markdown-viewer");
  });

  it("renders a glyph icon as a PixelIcon inside the tile", async () => {
    setViewport(true);
    const { container } = render(<Document {...base({ icon: { glyph: "docs" } })} />);
    expect(container.querySelector('[data-part="tile"] svg[data-glyph="docs"]')).not.toBeNull();
    await screen.findByTestId("markdown-viewer");
  });

  it("renders the body through the lazily loaded MarkdownViewer, with the viewer's markup (no skeleton) while it loads", async () => {
    setViewport(true);
    const { container } = render(<Document {...base({ readOnly: true })} />);
    const body = container.querySelector<HTMLElement>('[data-part="body"]');
    expect(body).toHaveAttribute("aria-busy", "true");
    const viewer = await screen.findByTestId("markdown-viewer");
    expect(viewer).toHaveTextContent("# Hello Body text");
    expect(body).toHaveAttribute("aria-busy", "false");
  });

  it("shows no edit affordance in read-only mode, even for editable properties or with handlers", async () => {
    setViewport(true);
    const onTitleChange = vi.fn();
    render(
      <Document {...base({ readOnly: true, onTitleChange, onChange: vi.fn(), properties: [STATUS, priority()] })} />,
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Priority/ })).not.toBeInTheDocument();
    expect(screen.getByText("High")).toBeInTheDocument();
    expect(screen.getByText("Published")).toBeInTheDocument();
    expect((await screen.findByTestId("markdown-viewer")).dataset.hasEdit).toBe("no");
  });

  it("keeps the title a heading when editable but without onTitleChange", async () => {
    setViewport(true);
    render(<Document {...base()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Gestão de Unidades" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await screen.findByTestId("markdown-viewer");
  });

  /** A Document whose title is the caller's state; every change is also reported to `onTitleChange`. */
  function TitleHarness({ onTitleChange }: { onTitleChange: (next: string) => void }) {
    const [title, setTitle] = useState("Notes");
    return (
      <Document
        {...base({ title })}
        onTitleChange={(next) => {
          onTitleChange(next);
          setTitle(next);
        }}
      />
    );
  }

  it("edits the title in a mono textbox that reports changes and never inserts a line break", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    render(<TitleHarness onTitleChange={onTitleChange} />);
    const input = screen.getByRole("textbox", { name: "Title" });
    expect(input).toHaveValue("Notes");
    await user.type(input, " v2{Enter}");
    expect(input).toHaveValue("Notes v2");
    expect(onTitleChange).toHaveBeenLastCalledWith("Notes v2");
    // The accent `_` still follows the text (decorative mirror behind the textbox, sized by the same text).
    const heading = screen.getByRole("heading", { level: 1 });
    const mirror = heading.querySelector("[aria-hidden='true']");
    expect(mirror?.textContent).toBe("Notes v2_");
    expect(mirror?.querySelector(".text-ay-a")).toHaveTextContent("_");
    await screen.findByTestId("markdown-viewer");
  });

  it("turns pasted line breaks into spaces", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onTitleChange = vi.fn();
    render(<TitleHarness onTitleChange={onTitleChange} />);
    const input = screen.getByRole("textbox", { name: "Title" });
    await user.clear(input);
    await user.paste("a\nb\r\nc");
    expect(onTitleChange).toHaveBeenLastCalledWith("a b c");
    expect(input).toHaveValue("a b c");
    await screen.findByTestId("markdown-viewer");
  });

  it("leaves an Enter that commits an IME composition alone and blocks a plain Enter", async () => {
    setViewport(true);
    render(<TitleHarness onTitleChange={vi.fn()} />);
    const input = screen.getByRole("textbox", { name: "Title" });
    // fireEvent returns false when the default action was prevented.
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    await screen.findByTestId("markdown-viewer");
  });

  it("opens PropertyPanel popovers from editable pills and reports the save", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onSave = vi.fn(() => Promise.resolve());
    render(<Document {...base({ properties: [STATUS, priority(onSave)] })} />);
    expect(screen.getByRole("group", { name: "Properties" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    await user.click(within(popover).getByRole("option", { name: "Low" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("Low");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("shows the caller's UserError in the popover of the rejected property save", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const rejected: UserError = { title: "Could not save the priority", isUnexpected: false };
    function Harness() {
      const [error, setError] = useState<UserError | undefined>();
      const onSave = () => {
        setError(rejected);
        return Promise.reject(new Error("409"));
      };
      return <Document {...base({ properties: [priority(onSave)], error })} />;
    }
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const popover = await screen.findByRole("dialog", { name: "Priority" });
    await user.click(within(popover).getByRole("option", { name: "Low" }));
    expect(await within(popover).findByText("Could not save the priority")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Priority" })).toBeInTheDocument();
  });

  it("shows a rejected save's error only in that property's popover, never in another one", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const rejected: UserError = { title: "Could not save the priority", isUnexpected: false };
    function Harness() {
      const [error, setError] = useState<UserError | undefined>();
      const failing: PropertyItem = {
        ...priority(() => {
          setError(rejected);
          return Promise.reject(new Error("409"));
        }),
      };
      const size: PropertyItem = { id: "size", label: "Size", value: "Low", editable: true, renderEditor: picker, onSave: vi.fn() };
      return <Document {...base({ properties: [failing, size], error })} />;
    }
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Priority: High" }));
    const first = await screen.findByRole("dialog", { name: "Priority" });
    await user.click(within(first).getByRole("option", { name: "Low" }));
    expect(await within(first).findByRole("alert")).toHaveTextContent("Could not save the priority");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Size: Low" }));
    const second = await screen.findByRole("dialog", { name: "Size" });
    expect(within(second).queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Could not save the priority")).not.toBeInTheDocument();
  });

  it("omits the properties row without properties", async () => {
    setViewport(true);
    render(<Document {...base({ properties: [] })} />);
    expect(screen.queryByRole("group", { name: "Properties" })).not.toBeInTheDocument();
    await screen.findByTestId("markdown-viewer");
  });
});

describe("Document phone containment (ALY-175 BR-01, BR-03, BR-05)", () => {
  it("clips horizontal overflow on the scroller and keeps the dock opaque and the pills wrapping", async () => {
    const { container } = render(<Document {...base({ dockActions: DOCK, properties: [STATUS] })} />);
    const scroller = container.querySelector('[data-part="scroll"]') as HTMLElement;
    expect(scroller).toHaveClass("overflow-x-hidden", "overflow-y-auto");
    const dockEl = await screen.findByRole("toolbar");
    expect(dockEl).toHaveAttribute("data-part", "dock");
    expect(dockEl).toHaveClass("bg-ay-r");
    expect(dockEl.className).not.toMatch(/bg-ay-r\//);
  });

});

describe("Document dock (AC-03)", () => {
  it("renders the caller's actions in a toolbar outside the scrolling region", async () => {
    setViewport(true);
    const { container } = render(<Document {...base({ dockActions: DOCK })} />);
    const toolbar = screen.getByRole("toolbar", { name: "Panels" });
    expect(within(toolbar).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Links4",
      "Comments2",
      "Historyv12",
    ]);
    // The dock is anchored to the root, not to the content that scrolls: it stays put while scrolling.
    const root = container.firstChild as HTMLElement;
    const scroller = container.querySelector<HTMLElement>('[data-part="scroll"]')!;
    const classes = (element: Element) => element.className.split(/\s+/);
    expect(classes(root)).toEqual(expect.arrayContaining(["relative", "h-full", "overflow-hidden"]));
    expect(classes(scroller)).toEqual(expect.arrayContaining(["absolute", "inset-0", "overflow-y-auto"]));
    expect(scroller.contains(toolbar)).toBe(false);
    expect(toolbar.parentElement).toBe(root);
    expect(classes(toolbar)).toContain("absolute");
    // Stacking: the scroller is its own stacking context (sticky editor bars inside it stay below) and the
    // dock sits above it.
    expect(classes(scroller)).toContain("isolate");
    expect(classes(toolbar)).toContain("z-10");
    // Scrolling to a focused element keeps it clear of the dock (scroll-padding = the body clearance).
    expect(classes(scroller)).toContain("scroll-pb-ay-dock-clear");
    await screen.findByTestId("markdown-viewer");
  });

  it("forwards onScroll to the scrolling region (the ref stays the root)", async () => {
    setViewport(true);
    const onScroll = vi.fn();
    const ref = createRef<HTMLDivElement>();
    const { container } = render(<Document ref={ref} {...base({ onScroll })} />);
    const scroller = container.querySelector<HTMLElement>('[data-part="scroll"]')!;
    fireEvent.scroll(scroller);
    expect(onScroll).toHaveBeenCalledTimes(1);
    fireEvent.scroll(ref.current!);
    expect(onScroll).toHaveBeenCalledTimes(1);
    await screen.findByTestId("markdown-viewer");
  });

  it("calls onSelect on click and exposes toggles through aria-pressed", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <Document
        {...base({
          dockActions: [
            { id: "links", label: "Links", active: true, onSelect },
            { id: "allye", label: "Allye", icon: "bot", onSelect: vi.fn() },
          ],
        })}
      />,
    );
    const links = screen.getByRole("button", { name: "Links" });
    expect(links).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Allye" })).not.toHaveAttribute("aria-pressed");
    expect(screen.getByRole("button", { name: "Allye" }).querySelector('svg[data-glyph="bot"]')).not.toBeNull();
    await user.click(links);
    expect(onSelect).toHaveBeenCalledTimes(1);
    await screen.findByTestId("markdown-viewer");
  });

  it("is one tab stop with roving focus: arrows wrap, Home/End jump, disabled actions are skipped", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const actions: DocumentDockAction[] = [
      { id: "tasks", label: "Tasks", onSelect },
      { id: "deps", label: "Deps", disabled: true, onSelect: vi.fn() },
      { id: "activity", label: "Activity", onSelect: vi.fn() },
      { id: "history", label: "History", onSelect: vi.fn() },
    ];
    render(
      <>
        <button type="button">before</button>
        <Document {...base({ properties: [], dockActions: actions })} />
        <button type="button">after</button>
      </>,
    );
    await screen.findByTestId("markdown-viewer");
    const [tasks, deps, activity, history] = ["Tasks", "Deps", "Activity", "History"].map((name) =>
      screen.getByRole("button", { name }),
    );
    expect(deps).toBeDisabled();
    const after = screen.getByRole("button", { name: "after" });
    await user.click(screen.getByRole("button", { name: "before" }));
    await user.tab();
    expect(tasks).toHaveFocus();
    // One tab stop: the next Tab leaves the toolbar, Shift+Tab comes back to the same action.
    await user.tab();
    expect(after).toHaveFocus();
    await user.tab({ shift: true });
    expect(tasks).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(activity).toHaveFocus();
    await user.keyboard("{End}");
    expect(history).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tasks).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(history).toHaveFocus();
    await user.keyboard("{Home}");
    expect(tasks).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledTimes(1);
    // The tab stop follows the last focused action.
    await user.keyboard("{ArrowLeft}");
    await user.tab();
    expect(after).toHaveFocus();
    await user.tab({ shift: true });
    expect(history).toHaveFocus();
  });

  it("renders no toolbar and no dock scroll padding without dock actions", async () => {
    setViewport(true);
    const { container } = render(<Document {...base()} />);
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
    expect(container.querySelector('[data-part="scroll"]')?.className).not.toMatch(/scroll-pb-/);
    await screen.findByTestId("markdown-viewer");
  });
});

describe("Document desktop and mobile layouts (BR-07)", () => {
  function parts(container: HTMLElement) {
    const get = (part: string) => container.querySelector<HTMLElement>(`[data-part="${part}"]`)?.className ?? "";
    return {
      cover: get("cover"),
      coverBar: get("cover-bar"),
      scroll: get("scroll"),
      tile: get("tile"),
      column: get("column"),
      properties: get("properties"),
      title: screen.getByRole("heading", { level: 1, name: "Gestão de Unidades" }).className,
      dock: screen.getByRole("toolbar").className,
      item: within(screen.getByRole("toolbar")).getAllByRole("button")[0].className,
    };
  }
  const has = (classes: string, token: string) => new RegExp(`(^|\\s)${token}(\\s|$)`).test(classes);

  it("uses the desktop sizes at md and up: 76 strip, 56 tile, 720 column, floating dock 22 above the edge", async () => {
    setViewport(true);
    const { container } = render(<Document {...base({ dockActions: DOCK, cover: { bar: <span>bar</span> } })} />);
    const p = parts(container);
    expect(has(p.cover, "h-ay-cover")).toBe(true);
    expect(has(p.cover, "border-b")).toBe(true);
    expect(has(p.coverBar, "top-ay-12")).toBe(true);
    expect(has(p.scroll, "scroll-pb-ay-dock-clear")).toBe(true);
    expect(has(p.tile, "size-ay-tile")).toBe(true);
    expect(has(p.column, "max-w-ay-doc")).toBe(true);
    expect(has(p.column, "pb-ay-dock-clear")).toBe(true);
    expect(has(p.properties, "flex-wrap")).toBe(true);
    expect(has(p.title, "text-ay-4xl")).toBe(true);
    expect(has(p.dock, "bottom-ay-dock-offset")).toBe(true);
    expect(has(p.dock, "rounded-ay-pill")).toBe(true);
    expect(has(p.dock, "bg-ay-r")).toBe(true);
    expect(has(p.dock, "border-ay-b2")).toBe(true);
    expect(has(p.item, "h-ay-dock-item")).toBe(true);
    await screen.findByTestId("markdown-viewer");
  });

  it("uses the mobile sizes below md: 104 strip, bar at 48, 48 tile, scrolling pills, bottom toolbar at 30", async () => {
    setViewport(false);
    const { container } = render(<Document {...base({ dockActions: DOCK, cover: { bar: <span>bar</span> } })} />);
    const p = parts(container);
    expect(has(p.cover, "h-ay-cover-mobile")).toBe(true);
    // PM-Spec / PM-Task (the majority mobile copy) draw no bottom border under the strip.
    expect(has(p.cover, "border-b")).toBe(false);
    expect(has(p.coverBar, "top-ay-cover-bar-mobile")).toBe(true);
    expect(has(p.scroll, "scroll-pb-ay-dock-clear")).toBe(true);
    expect(has(p.tile, "size-ay-tile-mobile")).toBe(true);
    expect(has(p.column, "max-w-ay-doc")).toBe(false);
    expect(has(p.column, "pb-ay-dock-clear")).toBe(true);
    expect(has(p.properties, "overflow-x-auto")).toBe(true);
    expect(has(p.properties, "hide-scrollbar")).toBe(true);
    expect(has(p.dock, "hide-scrollbar")).toBe(true);
    expect(has(p.title, "text-ay-2xl")).toBe(true);
    expect(has(p.dock, "bottom-ay-dock-offset-mobile")).toBe(true);
    expect(has(p.item, "h-ay-dock-item-mobile")).toBe(true);
    await screen.findByTestId("markdown-viewer");
  });
});

describe("Document body content policy", () => {
  it("renders the body under the strict KB policy when the caller passes no policy", async () => {
    setViewport(true);
    render(<Document {...base()} />);
    await screen.findByTestId("markdown-viewer");
    expect(lastViewer().kb).toEqual({});
    expect(lastViewer().anchors).toBeUndefined();
  });

  it("forwards the caller's KB page policy", async () => {
    setViewport(true);
    const kb = { pageHref: (shortId: string) => `/kb/${shortId}`, onPageNavigate: vi.fn() };
    render(<Document {...base({ kb })} />);
    await screen.findByTestId("markdown-viewer");
    expect(lastViewer().kb).toBe(kb);
    expect(lastViewer().anchors).toBeUndefined();
  });

  it("forwards spec anchors in place of the strict policy", async () => {
    setViewport(true);
    const anchors = { onAnchorClick: vi.fn(), highlightClarifications: true };
    render(<Document {...base({ anchors })} />);
    await screen.findByTestId("markdown-viewer");
    expect(lastViewer().anchors).toBe(anchors);
    expect(lastViewer().kb).toBeUndefined();
  });

  it("uses the viewer's default rendering only when the caller opts in explicitly", async () => {
    setViewport(true);
    render(<Document {...base({ kb: "default" })} />);
    await screen.findByTestId("markdown-viewer");
    expect(lastViewer().kb).toBeUndefined();
    expect(lastViewer().anchors).toBeUndefined();
  });
});

describe("Document footer (ALY-73.12)", () => {
  it("renders the footer inside the doc column, directly after the body, with no wrapper", async () => {
    setViewport(true);
    const { container } = render(<Document {...base()} footer={<section data-testid="footer">Specs</section>} />);
    await screen.findByTestId("markdown-viewer");
    const column = container.querySelector<HTMLElement>('[data-part="column"]')!;
    const footer = screen.getByTestId("footer");
    expect(footer.parentElement).toBe(column);
    expect(column.lastElementChild).toBe(footer);
    expect(footer.previousElementSibling).toBe(container.querySelector('[data-part="body"]'));
  });

  it("renders the footer in read-only mode too", async () => {
    setViewport(true);
    render(<Document {...base({ readOnly: true })} footer={<p>Read-only footer</p>} />);
    await screen.findByTestId("markdown-viewer");
    expect(screen.getByText("Read-only footer")).toBeInTheDocument();
  });

  it("renders the footer in editable mode", async () => {
    setViewport(true);
    render(<Document {...base()} onChange={vi.fn()} footer={<p>Editable footer</p>} />);
    expect(await screen.findByText("Editable footer")).toBeInTheDocument();
  });

  it("adds no DOM without a footer: the body stays the last child of the column", async () => {
    setViewport(true);
    const { container } = render(<Document {...base()} />);
    await screen.findByTestId("markdown-viewer");
    const column = container.querySelector<HTMLElement>('[data-part="column"]')!;
    expect(column.lastElementChild).toBe(container.querySelector('[data-part="body"]'));
  });

  it("exports the footer prop type through DocumentProps", () => {
    const props: Pick<DocumentProps, "footer"> = { footer: "x" };
    expect(props.footer).toBe("x");
  });
});
