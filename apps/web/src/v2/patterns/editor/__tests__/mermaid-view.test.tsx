import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MERMAID_RENDER_TIMEOUT_MS } from "@/components/ui/mermaid-block";

import { MermaidView } from "../mermaid/MermaidView";
import { resetMermaidRuntime } from "../mermaid/render";

// MermaidView behaviors (ALY-73.13; AC-09, NFR-01). Ported from components/ui/__tests__/mermaid-block.test.tsx
// (MermaidBlock): rendering, hardened mode, caps, the strict SVG sanitizer through the view, the render timeout
// guard and lazy loading. The pure sanitizer functions are tested where they live; the real Mermaid 11 SVG
// fixtures of that file are not reachable from v2 test code (lint allows only the KB fixtures).

const mermaidMock = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaidMock }));

const SAFE_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><g><text>hello</text></g></svg>';
const KB = { hardened: true, maxTextSize: 50_000, maxEdges: 500 } as const;

beforeEach(() => {
  mermaidMock.initialize.mockReset();
  mermaidMock.render.mockReset();
  resetMermaidRuntime();
});

describe("MermaidView (default mode)", () => {
  it("renders the SVG produced by mermaid inside the preview frame", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container } = render(<MermaidView code={"graph TD\n A-->B"} theme="light" />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg text")?.textContent).toBe("hello"));
    expect(mermaidMock.render.mock.calls[0][1]).toBe("graph TD\n A-->B");
  });

  it("initializes strict with the base theme, the light or dark theme setting only darkMode (ALY-255 D-11)", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const light = render(<MermaidView code="graph TD; A-->B" theme="light" />);
    await waitFor(() => expect(light.container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ startOnLoad: false, securityLevel: "strict", theme: "base", darkMode: false }),
    );
    light.unmount();
    render(<MermaidView code="graph TD; A-->B" theme="dark" />);
    await waitFor(() => expect(mermaidMock.initialize).toHaveBeenCalledTimes(2));
    expect(mermaidMock.initialize.mock.calls[1][0]).toMatchObject({ theme: "base", darkMode: true });
  });

  it("strips scripts and event handlers from the SVG", async () => {
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><g onclick="alert(2)"><text>x</text></g></svg>',
    });
    const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).not.toContain("onclick");
  });

  it("shows the error above the source when rendering fails, without throwing", async () => {
    mermaidMock.render.mockRejectedValue(new Error("Parse error on line 1"));
    const { container } = render(<MermaidView code="not a diagram" theme="light" />);
    await waitFor(() => expect(screen.getByText(/Parse error on line 1/)).toBeInTheDocument());
    expect(container.querySelector("pre code")?.textContent).toBe("not a diagram");
    expect(container.querySelector("[data-ay-mermaid-svg]")).toBeNull();
    // AC-19: the dot surface is drawn behind a diagram only, never behind the code fallback.
    expect(container.querySelector("[data-ay-mermaid-grid]")).toBeNull();
  });

  it("reports empty code without calling mermaid", async () => {
    const { container } = render(<MermaidView code="   " theme="light" />);
    await waitFor(() => expect(container.querySelector("[data-state='error']")).not.toBeNull());
    expect(mermaidMock.render).not.toHaveBeenCalled();
  });

  it("renders the code / preview toggle only when asked", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container, rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<MermaidView code="graph TD; A-->B" theme="light" showToggle />);
    const toggle = await screen.findByRole("button", { name: "Code" });
    fireEvent.click(toggle);
    expect(container.querySelector("pre code")?.textContent).toBe("graph TD; A-->B");
    expect(container.querySelector("[data-ay-mermaid-grid]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg]")).not.toBeNull());
  });

  it("leaves hardening off: no caps, no htmlLabels override", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    const config = mermaidMock.initialize.mock.calls[0][0];
    expect(config).not.toHaveProperty("maxTextSize");
    expect(config).not.toHaveProperty("maxEdges");
    expect(config).not.toHaveProperty("htmlLabels");
  });
});

describe("diagram surface (ALY-255 AC-19, D-15)", () => {
  it.each([
    ["viewer", {}],
    ["editor (keepLastValid)", { keepLastValid: true }],
  ])("draws the %s surface: bg frame, 1-unit b border, rounded-ay-16 and tone-b dots behind the diagram", async (_name, extra) => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" {...KB} {...extra} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    const root = container.querySelector("[data-ay-mermaid]") as HTMLElement;
    for (const name of ["relative", "isolate", "rounded-ay-16", "border", "border-ay-b", "bg-ay-bg", "font-mono"]) {
      expect(root.classList).toContain(name);
    }
    const grid = root.querySelector(":scope > svg[data-ay-mermaid-grid]") as SVGSVGElement;
    expect(grid).not.toBeNull();
    expect(grid.getAttribute("aria-hidden")).toBe("true");
    expect(grid.getAttribute("focusable")).toBe("false");
    for (const name of ["pointer-events-none", "absolute", "inset-0", "-z-10"]) expect(grid.classList).toContain(name);
    // The dots: a 22 tile pattern with a tone-b circle, filling the layer (amended D-15: SVG, no inline style).
    const pattern = grid.querySelector("defs > pattern") as SVGPatternElement;
    expect(pattern.getAttribute("patternUnits")).toBe("userSpaceOnUse");
    expect(pattern.getAttribute("width")).toBe("22");
    expect(pattern.getAttribute("height")).toBe("22");
    expect(pattern.querySelector("circle")?.getAttribute("fill")).toBe("var(--ay-b)");
    expect(grid.querySelector("rect")?.getAttribute("fill")).toBe(`url(#${pattern.id})`);
    // KB security (expectInert): no style attribute anywhere in the view.
    expect(root.querySelector("[style]")).toBeNull();
    expect(root.hasAttribute("style")).toBe(false);
    // A sibling layer of the svg container, never inside it.
    const svgFrame = container.querySelector("[data-ay-mermaid-svg]") as HTMLElement;
    expect(svgFrame.parentElement).toBe(root);
    expect(svgFrame.contains(grid)).toBe(false);
    expect(svgFrame.querySelector("svg")?.parentElement).toBe(svgFrame);
  });

  it("gives each view its own dot pattern id", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container } = render(
      <>
        <MermaidView code="graph TD; A-->B" theme="light" {...KB} />
        <MermaidView code="graph TD; A-->C" theme="light" {...KB} />
      </>,
    );
    await waitFor(() => expect(container.querySelectorAll("[data-ay-mermaid-svg] svg")).toHaveLength(2));
    const ids = [...container.querySelectorAll("[data-ay-mermaid-grid] pattern")].map((pattern) => pattern.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^[\w-]+$/);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("MermaidView hardened mode (KB)", () => {
  it("initializes strict with htmlLabels off and the caps", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        securityLevel: "strict",
        htmlLabels: false,
        maxTextSize: 50_000,
        maxEdges: 500,
        flowchart: expect.objectContaining({ htmlLabels: false }),
      }),
    );
  });

  it("initializes once, not on every render", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container, rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    rerender(<MermaidView code="graph TD; A-->C" theme="light" {...KB} />);
    await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(2));
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1);
  });

  it("strips %%{init}%% directives so the diagram cannot override the security level", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const code = '%%{init: {"securityLevel":"loose","flowchart":{"htmlLabels":true}}}%%\ngraph TD\n A-->B';
    const { container } = render(<MermaidView code={code} theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    const sent = mermaidMock.render.mock.calls[0][1] as string;
    expect(sent).not.toMatch(/%%\{/);
    expect(sent).not.toContain("securityLevel");
    expect(sent).toContain("graph TD");
  });

  it("strips a front-matter config block", async () => {
    mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
    const { container } = render(<MermaidView code={"---\nconfig:\n  securityLevel: loose\n---\ngraph TD\n A-->B"} theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(mermaidMock.render.mock.calls[0][1]).not.toContain("securityLevel");
  });

  it("shows an alert above the source when the text exceeds maxTextSize, without rendering", async () => {
    const code = "graph TD\n" + "A-->B\n".repeat(9000);
    expect(code.length).toBeGreaterThan(50_000);
    const { container } = render(<MermaidView code={code} theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(mermaidMock.render).not.toHaveBeenCalled();
    const alert = container.querySelector('[role="alert"]') as Element;
    const pre = container.querySelector("pre") as Element;
    expect(alert.compareDocumentPosition(pre) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the syntax error and keeps the page alive on invalid diagrams", async () => {
    mermaidMock.render.mockRejectedValue(new Error("Parse error on line 2"));
    const { container } = render(<MermaidView code={"graph TD\n A--"} theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Parse error on line 2"));
  });

  it("passes the SVG through the strict sanitizer", async () => {
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div onclick="x()">h</div></foreignObject><text>ok</text></svg>',
    });
    const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(container.querySelector("foreignObject")).toBeNull();
    expect(container.querySelector("text")?.textContent).toBe("ok");
  });

  const MALICIOUS =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">' +
    "<script>alert(2)</script>" +
    '<a xlink:href="javascript:alert(3)"><text>link</text></a>' +
    '<image href="https://evil.example/pixel.png"/>' +
    '<use href="https://evil.example/x.svg#a"/>' +
    '<foreignObject><iframe src="https://evil.example"></iframe><img src=x onerror="alert(4)"></foreignObject>' +
    '<rect style="fill:url(https://evil.example/p)" width="1" height="1"/>' +
    '<text onclick="alert(5)">kept</text></svg>';

  it("neutralizes a malicious SVG from the render", async () => {
    mermaidMock.render.mockResolvedValue({ svg: MALICIOUS });
    const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    const out = container.innerHTML;
    for (const bad of ["<script", "onload", "onclick", "onerror", "javascript:", "evil.example", "iframe", "foreignObject", "<image"]) {
      expect(out).not.toContain(bad);
    }
    expect(out).toContain("kept");
  });

  it.each([
    ["image-set in a style attribute", `<rect style="background-image:image-set('https://evil.example/x.png' 1x)" width="1"/>`],
    ["unscoped body selector", `<style>body{display:none} *{visibility:hidden}</style><rect/>`],
    ["escaped url in a style attribute", '<rect style="cursor:\\75rl(https://evil.example/c)" width="1"/>'],
    ["root layout escape", `<style>#mermaid-x{position:fixed;inset:0;z-index:99999;background:#fff}</style><rect/>`],
    ["anchor target", '<a href="#x" target="_blank"><text>t</text></a>'],
  ])("drops %s", async (_name, inner) => {
    mermaidMock.render.mockResolvedValue({ svg: `<svg id="mermaid-x" xmlns="http://www.w3.org/2000/svg">${inner}</svg>` });
    const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    expect(container.innerHTML).not.toMatch(/evil\.example|image-set|display:none|visibility:hidden|position:fixed|z-index:99999|target=|\\75rl/i);
  });
});

describe("render timeout guard", () => {
  it("lets later diagrams render after a hung one", async () => {
    vi.useFakeTimers();
    try {
      mermaidMock.render.mockImplementationOnce(() => new Promise(() => undefined));
      mermaidMock.render.mockResolvedValue({ svg: SAFE_SVG });
      const { container, rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      rerender(<MermaidView code="graph TD; A-->C" theme="light" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(container.querySelector("[data-ay-mermaid-svg] svg")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MERMAID_RENDER_TIMEOUT_MS + 10);
      });
      expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("keepLastValid (ALY-138.3)", () => {
  const OK = { svg: SAFE_SVG };

  it("keeps the last valid sanitized diagram, dimmed, and pins the error under it", async () => {
    mermaidMock.render.mockResolvedValueOnce(OK).mockRejectedValueOnce(new Error("Parse error on line 2"));
    const { container, rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    rerender(<MermaidView code={"graph TD; A--"} theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Parse error on line 2"));
    const frame = container.querySelector("[data-ay-mermaid-svg]") as Element;
    expect(frame.querySelector("svg text")?.textContent).toBe("hello");
    expect(frame.className).toContain("opacity-50");
    expect(container.querySelector("pre")).toBeNull();
    const alert = container.querySelector('[role="alert"]') as Element;
    expect(frame.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Recovery: a valid source clears the pin and the dimming.
    mermaidMock.render.mockResolvedValueOnce(OK);
    rerender(<MermaidView code={"graph TD; A-->C"} theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')).toBeNull());
    expect((container.querySelector("[data-ay-mermaid-svg]") as Element).className).not.toContain("opacity-50");
  });

  it("shows the pin and an empty preview when the source was never valid", async () => {
    mermaidMock.render.mockRejectedValue(new Error("Parse error"));
    const { container } = render(<MermaidView code="nope" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector("[data-ay-mermaid-svg] svg")).toBeNull();
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelector("[data-ay-mermaid-svg]")?.innerHTML).toBe("");
  });

  it("stores only sanitized SVG as the last valid one", async () => {
    mermaidMock.render
      .mockResolvedValueOnce({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><g onclick="x()"><text>safe</text></g></svg>' })
      .mockRejectedValueOnce(new Error("bad"));
    const { container, rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    rerender(<MermaidView code="graph TD; A--" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.innerHTML).not.toMatch(/<script|onclick/);
    expect(container.querySelector("svg text")?.textContent).toBe("safe");
  });

  it("renders a hostile error message as inert text", async () => {
    mermaidMock.render.mockRejectedValue(new Error("<img src=x onerror=alert(1)>"));
    const { container } = render(<MermaidView code="x" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("keeps the last valid diagram when the source goes over the size cap or empty", async () => {
    mermaidMock.render.mockResolvedValue(OK);
    const { container, rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
    rerender(<MermaidView code={"graph TD\n" + "A-->B\n".repeat(9000)} theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull();
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
  });

  it("is off by default: the viewer still shows the source as code with the error", async () => {
    mermaidMock.render.mockRejectedValue(new Error("Parse error"));
    const { container } = render(<MermaidView code="nope" theme="light" {...KB} />);
    await waitFor(() => expect(container.querySelector("pre code")?.textContent).toBe("nope"));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("ignores a stale render that settles after a newer one", async () => {
    let resolveFirst: (v: { svg: string }) => void = () => undefined;
    mermaidMock.render
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>second</text></svg>' });
    const { container, rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(1));
    rerender(<MermaidView code="graph TD; A-->C" theme="light" keepLastValid {...KB} />);
    // Renders are serialized: the second starts once the first has settled, and the first result is dropped.
    await act(async () => resolveFirst({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>first</text></svg>' }));
    await waitFor(() => expect(container.querySelector("svg text")?.textContent).toBe("second"));
    expect(mermaidMock.render).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).not.toContain("first");
  });

  it("uses a unique render id per render and removes orphan d<id> elements, also after a failure", async () => {
    mermaidMock.render.mockImplementation(async (id: string) => {
      const orphan = document.createElement("div");
      orphan.id = `d${id}`;
      document.body.appendChild(orphan);
      if (id.endsWith("x")) throw new Error("bad");
      return OK;
    });
    const { rerender } = render(<MermaidView code="graph TD; A-->B" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(1));
    rerender(<MermaidView code="graph TD; A-->C" theme="light" keepLastValid {...KB} />);
    await waitFor(() => expect(mermaidMock.render).toHaveBeenCalledTimes(2));
    const ids = mermaidMock.render.mock.calls.map((call) => call[0] as string);
    expect(new Set(ids).size).toBe(2);
    await waitFor(() => expect(document.querySelectorAll('body > [id^="dmermaid-"]')).toHaveLength(0));
  });

  it("renders only visible diagrams (IntersectionObserver)", async () => {
    mermaidMock.render.mockResolvedValue(OK);
    let notify: (visible: boolean) => void = () => undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          notify = (isIntersecting) => callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const { container } = render(<MermaidView code="graph TD; A-->B" theme="light" keepLastValid {...KB} />);
      await act(async () => undefined);
      expect(mermaidMock.render).not.toHaveBeenCalled();
      await act(async () => notify(true));
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull());
      expect(mermaidMock.render).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
