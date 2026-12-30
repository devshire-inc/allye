import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { forwardRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import {
  Sheet,
  SheetClose,
  SheetCloseButton,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "../Sheet";

// Real vaul, but record the props its Root receives (dismissible is what gates swipe-down closing).
const rootProps = vi.hoisted(() => ({ last: null as null | { dismissible?: boolean } }));
// jsdom drops `touch-action`, so the style is read from the props vaul's Content receives.
const contentStyle = vi.hoisted(() => ({ last: undefined as React.CSSProperties | undefined }));
vi.mock("vaul", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vaul")>();
  const ActualRoot = actual.Drawer.Root;
  const Root = (props: React.ComponentProps<typeof ActualRoot>) => {
    rootProps.last = { dismissible: props.dismissible };
    return <ActualRoot {...props} />;
  };
  const ActualContent = actual.Drawer.Content;
  const Content = forwardRef<HTMLDivElement, React.ComponentProps<typeof ActualContent>>(function Content(props, ref) {
    contentStyle.last = props.style;
    return <ActualContent ref={ref} {...props} />;
  });
  return { ...actual, Drawer: { ...actual.Drawer, Root, Content } };
});

const original = window.matchMedia;
const listeners = new Set<(event: { matches: boolean }) => void>();
const queries: string[] = [];
let wideNow = true;

function setViewport(wide: boolean) {
  wideNow = wide;
  window.matchMedia = ((query: string) => {
    queries.push(query);
    return {
      matches: wideNow,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (_: string, handler: (event: { matches: boolean }) => void) => listeners.add(handler),
      removeEventListener: (_: string, handler: (event: { matches: boolean }) => void) => listeners.delete(handler),
      dispatchEvent: () => false,
    };
  }) as unknown as typeof window.matchMedia;
}

/** Changes the viewport after mount and notifies useMediaQuery subscribers. */
function resizeTo(wide: boolean) {
  wideNow = wide;
  act(() => listeners.forEach((l) => l({ matches: wide })));
}

function Example({ root = false, content = false }: { root?: boolean; content?: boolean }) {
  return (
    <Sheet modalRequired={root}>
      <SheetTrigger>Open</SheetTrigger>
      <SheetContent modalRequired={content}>
        <SheetHeader>
          <SheetTitle>Details</SheetTitle>
          <SheetDescription>Item details</SheetDescription>
        </SheetHeader>
        <SheetFooter>
          <SheetClose>Close</SheetClose>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

// vaul closes with its own CSS exit animation (slideToBottom), which Radix Presence waits for; jsdom
// never fires animationend, so the test ends it.
async function expectClosed() {
  await waitFor(() => {
    const dialog = screen.queryByRole("dialog");
    if (dialog && dialog.getAttribute("data-state") === "closed") {
      // jsdom has no AnimationEvent: build a plain event carrying animationName.
      const end = new Event("animationend", { bubbles: true });
      Object.defineProperty(end, "animationName", { value: getComputedStyle(dialog).animationName });
      act(() => {
        dialog.dispatchEvent(end);
      });
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
}

beforeEach(() => {
  listeners.clear();
  queries.length = 0;
  rootProps.last = null;
  setViewport(true);
});
afterEach(() => {
  window.matchMedia = original;
});

describe.each([
  ["drawer (md and above)", true],
  ["bottom sheet (below md)", false],
] as const)("Sheet as %s", (_name, wide) => {
  beforeEach(() => setViewport(wide));

  it("switches on the shared md media query and wires title/description", async () => {
    const user = userEvent.setup();
    render(<Example />);
    expect(queries).toContain(MD_MEDIA_QUERY);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog", { name: "Details" });
    expect(dialog).toHaveAccessibleDescription("Item details");
    expect(dialog.className).not.toMatch(/transition-(all|colors)|animate-in|slide-in|backdrop-/);
  });

  it("closes on Escape and restores focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<Example />);
    const trigger = screen.getByRole("button", { name: "Open" });
    await user.click(trigger);
    await user.keyboard("{Escape}");
    await expectClosed();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("closes on outside click", async () => {
    const user = userEvent.setup();
    const { baseElement } = render(<Example />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.click(baseElement.querySelector(".bg-ay-scrim") as Element);
    await expectClosed();
  });

  it.each([
    ["on the root", { root: true }],
    ["on the content", { content: true }],
  ] as const)("modalRequired %s keeps it open on Escape and scrim; SheetClose closes", async (_where, props) => {
    const user = userEvent.setup();
    const { baseElement } = render(<Example {...props} />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(baseElement.querySelector(".bg-ay-scrim") as Element);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await expectClosed();
  });
});

describe("Sheet variants", () => {

  it("passes dismissible=false to the vaul root only when modalRequired", async () => {
    const user = userEvent.setup();
    setViewport(false);
    const first = render(<Example />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(rootProps.last?.dismissible).toBe(true);
    first.unmount();
    render(<Example root />);
    expect(rootProps.last?.dismissible).toBe(false);
  });

  it("modalRequired on the content also makes the vaul root non-dismissible", async () => {
    const user = userEvent.setup();
    setViewport(false);
    render(<Example content />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(rootProps.last?.dismissible).toBe(false));
  });

  it("content-level modalRequired is applied before paint on a sheet that opens already open", () => {
    setViewport(false);
    render(
      <Sheet defaultOpen>
        <SheetContent modalRequired>
          <SheetTitle>T</SheetTitle>
          <SheetDescription>D</SheetDescription>
        </SheetContent>
      </Sheet>,
    );
    // Synchronously after the initial render (layout effects flushed): no dismissible=true window left.
    expect(rootProps.last?.dismissible).toBe(false);
  });

  it("keeps the mode and children state when the viewport changes while open", async () => {
    const user = userEvent.setup();
    function Counter() {
      const [n, setN] = useState(0);
      return (
        <button type="button" onClick={() => setN(n + 1)}>
          count {n}
        </button>
      );
    }
    render(
      <Sheet>
        <SheetTrigger>Open</SheetTrigger>
        <SheetContent>
          <SheetTitle>T</SheetTitle>
          <SheetDescription>D</SheetDescription>
          <Counter />
        </SheetContent>
      </Sheet>,
    );
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.click(screen.getByRole("button", { name: "count 0" }));
    resizeTo(false);
    expect(screen.getByRole("button", { name: "count 1" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveClass("right-ay-0");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // After closing, the new viewport applies.
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog")).toHaveClass("bottom-ay-0");
  });
});

describe("Sheet bounded layout (ALY-176)", () => {
  function Bounded() {
    return (
      <Sheet>
        <SheetTrigger>Open</SheetTrigger>
        <SheetContent aria-describedby={undefined}>
          <SheetHeader sticky data-testid="head">
            <SheetTitle>Filters</SheetTitle>
            <SheetCloseButton />
          </SheetHeader>
          <p>body</p>
          <SheetFooter sticky data-testid="foot">
            <button type="button">Show 290 specs</button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    );
  }

  // ALY-272.6 (AC-13, BR-05): the primitive carries the insets; jsdom cannot compute env(), so the class on each
  // surface is the proof (each resolves to the old padding at zero insets, pinned in tailwind-config.test.ts).
  it("renders a labelled close button that closes the sheet (AC-02, BR-02)", async () => {
    setViewport(false);
    const user = userEvent.setup();
    render(<Bounded />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    // fireEvent: vaul's pointer-up release math needs a computed transform jsdom does not provide.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await expectClosed();
  });

  it("lets a finger scroll a long bottom sheet: vaul's touch-action none would block the pan, for every sheet", async () => {
    setViewport(false);
    const user = userEvent.setup();
    render(
      <Sheet>
        <SheetTrigger>Open</SheetTrigger>
        <SheetContent aria-label="Long" style={{ color: "red" }}>
          <SheetTitle>Long</SheetTitle>
        </SheetContent>
      </Sheet>,
    );
    await user.click(screen.getByRole("button", { name: "Open" }));
    const sheet = screen.getByRole("dialog");
    expect(contentStyle.last).toEqual({ color: "red", touchAction: "pan-y" });
    expect(sheet).toHaveClass("max-h-ay-sheet", "overflow-y-auto", "overscroll-contain", "after:!hidden");
  });
});
