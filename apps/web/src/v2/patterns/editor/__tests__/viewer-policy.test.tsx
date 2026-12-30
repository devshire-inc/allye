import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MarkdownViewer } from "../viewer/MarkdownViewer";

import type { ViewerAttachmentBinder } from "../types";

// The three viewer policies as Document maps them (ALY-73.13; AC-02, BR-02): strict (`kb: {}`), the `kb` page
// policy, the trusted `kb="default"` / `anchors` rendering (spec content). Equivalent to the document tests.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn().mockRejectedValue(new Error("mocked")) } }));

const MD = 'raw <b id="raw" onclick="x()">html</b> ![pic](https://evil.example/p.png) [site](https://example.com)';

describe("strict policy (kb: {})", () => {
  it("shows raw HTML as text, never an <img>, forced rel/target on links", () => {
    const { container } = render(<MarkdownViewer content={MD} kb={{}} />);
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<b");
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("evil.example");
    const link = container.querySelector("a")!;
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("is the policy wherever `kb` is an object, anchors ignored", () => {
    const { container } = render(<MarkdownViewer content="[AC-01] does it" kb={{}} anchors={{}} />);
    expect(container.querySelector("[data-anchor]")).toBeNull();
  });
});

describe("kb page policy", () => {
  it("calls onPageNavigate with the short id and fragment", () => {
    const onPageNavigate = vi.fn();
    const { container } = render(<MarkdownViewer content="[p](kb-page:k7Xp3mQ9ab#intro)" kb={{ onPageNavigate }} />);
    fireEvent.click(container.querySelector("a[data-kb-page]")!);
    expect(onPageNavigate).toHaveBeenCalledWith("k7Xp3mQ9ab", "intro");
  });

  it("binds attachments through the injected binder only when a resolver is given, and cleans up", () => {
    const cleanup = vi.fn();
    const bindAttachments = vi.fn<ViewerAttachmentBinder>(() => cleanup);
    const attachments = { url: vi.fn().mockResolvedValue("https://signed.example/x") };
    const onAttachmentError = vi.fn();
    const content = "![a](kb-attachment:3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90)";
    const inert = render(<MarkdownViewer content={content} kb={{ bindAttachments }} />);
    expect(bindAttachments).not.toHaveBeenCalled();
    inert.unmount();
    const bound = render(<MarkdownViewer content={content} kb={{ attachments, bindAttachments, onAttachmentError }} />);
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    const [root, resolver, options] = bindAttachments.mock.calls[0];
    expect(root.querySelector("[data-kb-attachment-image]")).not.toBeNull();
    expect(resolver).toBe(attachments);
    expect(options.onFileError).toBe(onAttachmentError);
    bound.unmount();
    expect(cleanup).toHaveBeenCalled();
  });

  it("wins over anchors", () => {
    const { container } = render(<MarkdownViewer content="[AC-01] x" kb={{}} anchors={{}} />);
    expect(container.querySelector("[data-anchor]")).toBeNull();
  });
});

describe("default policy (no kb, anchors or trusted)", () => {
  const MD = '**b** <script>alert(1)</script> <b id="raw">raw</b> ![r](https://evil.example/p.png) [x](https://example.com)';

  it("is strict: identical to kb={{}} (raw HTML as text, no img, forced rel)", () => {
    const plain = render(<MarkdownViewer content={MD} />);
    const plainHtml = plain.container.innerHTML;
    expect(plain.container.querySelector("script")).toBeNull();
    expect(plain.container.querySelector("b#raw")).toBeNull();
    expect(plain.container.querySelector("img")).toBeNull();
    expect(plain.container.textContent).toContain("<script>");
    expect(plain.container.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
    plain.unmount();
    const strict = render(<MarkdownViewer content={MD} kb={{}} />);
    expect(plainHtml).toBe(strict.container.innerHTML);
  });

  it("does not take the trusted path: explicit `trusted` selects the historical rendering", () => {
    const trusted = render(<MarkdownViewer content={MD} trusted />);
    expect(trusted.container.querySelector("b#raw")).not.toBeNull();
    expect(trusted.container.querySelector("script")).toBeNull();
  });

  it("`kb` wins over `trusted`", () => {
    const { container } = render(<MarkdownViewer content={MD} kb={{}} trusted />);
    expect(container.querySelector("b#raw")).toBeNull();
  });

  it("Mermaid fences without `trusted` go through the strict KB slots", () => {
    const { container } = render(<MarkdownViewer content={"a\n\n```mermaid\ngraph TD\n A-->B\n```\n"} />);
    expect(container.querySelector("[data-kb-mermaid-slot]")).not.toBeNull();
  });
});

describe("trusted rendering (explicit `trusted`, or spec `anchors`)", () => {
  it("renders the historical Markdown with DOMPurify (no scripts or handlers)", () => {
    const { container } = render(<MarkdownViewer content={'**bold** <script>alert(1)</script> <i onclick="x()">i</i>'} trusted />);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).not.toContain("onclick");
  });

  it("anchors: chips, clarification marks, callbacks, no class or style attributes (H3)", () => {
    const onAnchorClick = vi.fn();
    const onAnchorHover = vi.fn();
    const { container } = render(
      <MarkdownViewer
        content={"- [AC-01] WHEN x THE SYSTEM SHALL y\n- [AC-02] old\n- [Q-01] (resolved) why\n\nOpen [NEEDS CLARIFICATION] here"}
        anchors={{ deprecated: new Set(["AC-02"]), resolved: new Set(["Q-01"]), onAnchorClick, onAnchorHover }}
      />,
    );
    expect(container.querySelector('[data-anchor="AC-01"]')).not.toBeNull();
    expect(container.querySelector('[data-anchor="AC-02"][data-deprecated="true"]')).not.toBeNull();
    expect(container.querySelector('[data-anchor="Q-01"][data-resolved="true"]')).not.toBeNull();
    expect(container.querySelector("mark[data-clarification]")?.textContent).toBe("[NEEDS CLARIFICATION]");
    expect(container.querySelector("[class]:not([data-ay-editor])")).toBeNull();
    expect(container.querySelector("[style]")).toBeNull();
    fireEvent.click(container.querySelector("a[data-anchor-link]")!);
    expect(onAnchorClick).toHaveBeenCalledWith("AC-01", expect.any(HTMLElement));
    fireEvent.mouseOver(container.querySelector('[data-anchor="AC-01"]')!);
    expect(onAnchorHover).toHaveBeenCalledWith("AC-01", expect.any(HTMLElement));
  });

  it("forbids class and style attributes of trusted content (DOMPurify FORBID_ATTR)", () => {
    const { container } = render(<MarkdownViewer content={'<span class="text-red-500" style="color:red" data-x="1">t</span>'} trusted />);
    const span = container.querySelector("span")!;
    expect(span.hasAttribute("class")).toBe(false);
    expect(span.hasAttribute("style")).toBe(false);
    expect(span.getAttribute("data-x")).toBe("1");
  });

  it("splits Mermaid fences from the text and renders the view for each", async () => {
    const { container } = render(<MarkdownViewer content={"intro\n\n```mermaid\ngraph TD\n A-->B\n```\n\noutro"} trusted />);
    expect(container.querySelector("[data-ay-mermaid]")).not.toBeNull();
    expect(container.textContent).toContain("intro");
    expect(container.textContent).toContain("outro");
  });
});

describe("Mermaid in the read-only viewer (ALY-255.1; BR-05, AC-08)", () => {
  // The render mock rejects: the viewer shows the source as code with the error, and never the editor's view group.
  it.each([
    ["strict KB slots", {}],
    ["trusted content", { trusted: true }],
  ] as const)("%s: diagram only, no view toggle, the source as code with the error on failure", async (_label, props) => {
    const { container } = render(<MarkdownViewer content={"a\n\n```mermaid\ngraph TD\n A-->B\n```\n"} {...props} />);
    await waitFor(() => expect(container.querySelector('[data-ay-mermaid][data-state="error"]')).not.toBeNull(), { timeout: 3000 });
    const diagram = container.querySelector("[data-ay-mermaid]")!;
    expect(diagram.querySelector("pre code")?.textContent).toBe("graph TD\n A-->B");
    expect(diagram.querySelector("[data-ay-mermaid-error]")?.textContent).toContain("mocked");
    expect(container.querySelector('[role="group"][aria-label="Diagram view"]')).toBeNull();
    expect(container.querySelector("[data-kb-mermaid-view]")).toBeNull();
    expect(diagram.querySelector("button")).toBeNull();
  });
});

describe("buttons inside trusted content", () => {
  it.each([["trusted", { trusted: true }], ["anchors", { anchors: {} }]] as const)("%s: cannot open or close anything on the page", (_label, props) => {
    const raw = '<button command="show-modal" commandfor="d" popovertarget="d" popovertargetaction="show">x</button>';
    const { container } = render(<MarkdownViewer content={raw} {...props} />);
    expect(container.textContent).toContain("x");
    expect(container.innerHTML).not.toMatch(/command|popovertarget/);
  });
});

describe("forms and style sheets inside trusted content", () => {
  it.each([["trusted", { trusted: true }], ["anchors", { anchors: {} }]] as const)("%s: only the check boxes of task lists stay, disabled", (_label, props) => {
    const raw = '- [x] done\n\n<form action="https://x.example"><input name="p" type="password"><textarea>t</textarea><select><option>o</option></select><input type="CHECKBOX"><button>Go</button></form><style>body{display:none}</style>';
    const { container } = render(<MarkdownViewer content={raw} {...props} />);
    expect(container.querySelector("form, button, select, textarea, style")).toBeNull();
    const inputs = [...container.querySelectorAll("input")];
    expect(inputs.map((input) => input.type)).toEqual(["checkbox", "checkbox"]);
    expect(inputs.every((input) => input.disabled)).toBe(true);
  });
});

describe("viewer chrome", () => {

  it("shows the empty text for blank content", () => {
    render(<MarkdownViewer content="   " emptyText="Nothing here" />);
    expect(screen.getByText("Nothing here")).toBeInTheDocument();
  });
});
