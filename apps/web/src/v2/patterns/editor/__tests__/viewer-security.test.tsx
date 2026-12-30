import { fireEvent, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import corpusFixture from "@/components/kb/__fixtures__/markdown-corpus.json";
import xss from "@/components/kb/__fixtures__/xss-fixtures.json";
import {
  KB_MAX_MARKDOWN_CHARS,
  inspectKbMarkdown,
  isAllowedKbImageTarget,
  isAllowedKbLinkTarget,
  parseKbLinkTarget,
  renderKbMarkdown,
  renderKbMarkdownHtml,
} from "@/components/kb/editor/sanitize";

import { MarkdownViewer } from "../viewer/MarkdownViewer";
import { ManagedImagesProvider } from "../viewer/managed-images";

// Security of the v2 viewer (ALY-73.13; AC-09, BR-02, BR-09). Ported from components/kb/__tests__/kb-security.test.ts:
// the xss fixtures render through the v2 MarkdownViewer under the strict `kb` policy, the link policy and the
// parser limits are those of the shared sanitize module the viewer renders with.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn().mockRejectedValue(new Error("mocked")) } }));

interface Fixture {
  name: string;
  markdown: string;
  rule?: string;
}

const SERVER_ONLY_RULES = ["secret.api_token"];
const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

describe("v2 viewer renders the reject fixtures without a live target, element or handler", () => {
  for (const fixture of xss.reject as Fixture[]) {
    it(`renders "${fixture.name}" safely`, () => {
      const { container, unmount } = render(<MarkdownViewer content={fixture.markdown} kb={{}} />);
      expect(container.querySelectorAll("script,iframe,object,embed,form,style,svg,img,link,meta,button,textarea,select").length).toBe(0);
      for (const el of Array.from(container.querySelectorAll("*"))) {
        for (const attr of Array.from(el.attributes)) {
          expect(attr.name.startsWith("on"), `${el.tagName}.${attr.name}`).toBe(false);
          expect(attr.name).not.toBe("style");
        }
      }
      for (const a of Array.from(container.querySelectorAll("a[href]"))) {
        const href = a.getAttribute("href") ?? "";
        expect(href).toMatch(/^(https?:|mailto:|#|\/kb\/)/i);
        expect(href).not.toMatch(/evil\.example/i);
      }
      unmount();
    });
  }
});

describe("KB content policy fixtures (shared module the viewer renders with)", () => {
  for (const fixture of (xss.reject as Fixture[]).filter((f) => !SERVER_ONLY_RULES.includes(f.rule ?? ""))) {
    it(`flags "${fixture.name}" as ${fixture.rule}`, () => {
      expect(inspectKbMarkdown(fixture.markdown).map((v) => v.rule)).toContain(fixture.rule);
    });
  }
  for (const fixture of xss.accept as Fixture[]) {
    it(`accepts "${fixture.name}"`, () => {
      expect(inspectKbMarkdown(fixture.markdown)).toEqual([]);
    });
  }
  for (const fixture of xss.rejectText as Fixture[]) {
    it(`flags "${fixture.name}" as ${fixture.rule}`, () => {
      expect(inspectKbMarkdown(fixture.markdown).map((v) => v.rule)).toContain(fixture.rule);
    });
  }
});

describe("link target policy (D-08)", () => {
  it.each(["https://example.com/a?b=c#d", "http://example.com", "mailto:person@example.com", "kb-page:abcdefghjk", "kb-page:abcdefghjk#section-one", "#heading"])(
    "allows %s",
    (target) => {
      expect(isAllowedKbLinkTarget(target)).toBe(true);
    },
  );

  it.each(["//evil.example", "/\\evil.example", "%2F%2Fevil.example", "%256Aavascript:alert(1)", "java\tscript:alert(1)", "../x", "/api/kb/pages", "", "data:text/html;base64,PHNjcmlwdD4=", "kb-page:short"])(
    "rejects %j",
    (target) => {
      expect(isAllowedKbLinkTarget(target)).toBe(false);
    },
  );

  it("images only accept kb-attachment targets", () => {
    expect(isAllowedKbImageTarget("kb-attachment:3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90")).toBe(true);
    expect(isAllowedKbImageTarget("https://example.com/a.png")).toBe(false);
  });

  it("parses kb-page targets into short id and fragment", () => {
    expect(parseKbLinkTarget("kb-page:k7Xp3mQ9ab#rollback")).toMatchObject({ kind: "kb-page", shortId: "k7Xp3mQ9ab", fragment: "rollback" });
  });
});

describe("v2 viewer rendering under the KB policy", () => {
  it("forces rel and target on external links", () => {
    const { container } = render(<MarkdownViewer content="[x](https://example.com/a)" kb={{}} />);
    const a = container.querySelector("a")!;
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("renders kb-page links as in-app links to the page route (pageHref)", () => {
    const { container } = render(
      <MarkdownViewer
        content="[g](kb-page:k7Xp3mQ9ab#rollback)"
        kb={{ pageHref: (shortId, fragment) => `/kb/ALY/page-${shortId}${fragment ? `#${fragment}` : ""}` }}
      />,
    );
    const a = container.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("/kb/ALY/page-k7Xp3mQ9ab#rollback");
    expect(a.getAttribute("data-kb-page")).toBe("k7Xp3mQ9ab");
    expect(a.getAttribute("target")).toBeNull();
  });

  it("renders raw HTML as text, never as elements", () => {
    const { container } = render(<MarkdownViewer content={'before <b onclick="x()">bold</b> <script>alert(1)</script>\n\n<div>block</div>'} kb={{}} />);
    expect(container.querySelector("b,script,[data-ay-editor] div")).toBeNull();
    expect(container.textContent).toContain("<script>");
  });

  it("keeps inputs only as disabled checkboxes (task lists)", () => {
    const { container } = render(<MarkdownViewer content={"- [ ] open\n- [x] done"} kb={{}} />);
    const inputs = Array.from(container.querySelectorAll("input"));
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      expect(input.getAttribute("type")).toBe("checkbox");
      expect(input.hasAttribute("disabled")).toBe(true);
    }
  });

  it("blocks remote images and renders attachment images as a placeholder until signed", () => {
    const { container } = render(
      <MarkdownViewer content={"![r](https://evil.example/p.png)\n\n![a](kb-attachment:3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90)"} kb={{}} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-kb-attachment-image]")?.getAttribute("data-kb-attachment-image")).toBe("3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90");
    expect(container.innerHTML).not.toContain("evil.example");
  });

  it("renders GitHub alert blockquotes as callouts", () => {
    const { container } = render(<MarkdownViewer content={"> [!WARNING]\n> Careful here.\n\n> plain quote"} kb={{}} />);
    const callout = container.querySelector("[data-callout]")!;
    expect(callout.getAttribute("data-callout")).toBe("warning");
    expect(callout.textContent).toContain("Careful here.");
    expect(container.querySelectorAll("blockquote")).toHaveLength(1);
  });

  it("applies the KB policy by default (the historical rendering needs the explicit `trusted` prop)", () => {
    const md = '<b id="raw">raw</b> ![r](https://evil.example/p.png) [x](https://example.com)';
    const plain = render(<MarkdownViewer content={md} trusted />);
    expect(plain.container.querySelector("b")).not.toBeNull();
    const dflt = render(<MarkdownViewer content={md} />);
    expect(dflt.container.querySelector("b#raw")).toBeNull();
    expect(dflt.container.querySelector("img")).toBeNull();
    dflt.unmount();
    plain.unmount();
    const strict = render(<MarkdownViewer content={md} kb={{}} />);
    expect(strict.container.querySelector("b#raw")).toBeNull();
    expect(strict.container.querySelector("img")).toBeNull();
    expect(strict.container.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

describe("v2 viewer clicks", () => {
  it("hands kb-page clicks to the router callback", () => {
    const onPageNavigate = vi.fn();
    const { container } = render(<MarkdownViewer content="[g](kb-page:k7Xp3mQ9ab#rollback)" kb={{ onPageNavigate }} />);
    fireEvent.click(container.querySelector("a[data-kb-page]")!);
    expect(onPageNavigate).toHaveBeenCalledWith("k7Xp3mQ9ab", "rollback");
  });

  it("leaves modified and non-primary clicks to the browser", () => {
    const onPageNavigate = vi.fn();
    const { container } = render(<MarkdownViewer content="[g](kb-page:k7Xp3mQ9ab)" kb={{ onPageNavigate }} />);
    const link = container.querySelector("a[data-kb-page]")!;
    // React handles the click at its root; this document listener sees whether the viewer prevented it, then
    // stops jsdom from "navigating".
    let prevented: boolean | undefined;
    const spy = (event: Event) => {
      prevented = event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener("click", spy);
    try {
      for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        prevented = undefined;
        fireEvent.click(link, init);
        expect(prevented, JSON.stringify(init)).toBe(false);
      }
    } finally {
      document.removeEventListener("click", spy);
    }
    expect(onPageNavigate).not.toHaveBeenCalled();
  });

  it("re-validates the navigation target of a click", () => {
    const onPageNavigate = vi.fn();
    const { container } = render(<MarkdownViewer content="[g](kb-page:k7Xp3mQ9ab#ok)" kb={{ onPageNavigate }} />);
    const link = container.querySelector("a[data-kb-page]")!;
    link.setAttribute("data-kb-fragment", '"><x');
    fireEvent.click(link);
    expect(onPageNavigate).not.toHaveBeenCalled();
  });
});

describe("kb-page fragments and ids", () => {
  it("encodes the fragment in the generated href and keeps ids out of the output", () => {
    const a = parse(renderKbMarkdownHtml("[g](kb-page:k7Xp3mQ9ab#implanta%C3%A7%C3%A3o)")).querySelector("a")!;
    expect(a.getAttribute("data-kb-fragment")).toBe("implantação");
    expect(a.getAttribute("href")).toBe("/kb/_/k7Xp3mQ9ab#implanta%C3%A7%C3%A3o");
    const { container } = render(<MarkdownViewer content={"# H\n\n<a id=\"x\">"} kb={{}} />);
    expect(container.querySelector("[id]")).toBeNull();
  });

  it.each(["a%2522b", "a%2Fb", "a.b", "a%20b", "a%3Cb", "%252e", "a%00b"])("rejects fragment %s", (fragment) => {
    expect(isAllowedKbLinkTarget(`kb-page:k7Xp3mQ9ab#${fragment}`)).toBe(false);
  });
});

describe("Mermaid fences become slots filled by the v2 Mermaid view", () => {
  it.each([
    ["plain fence", "```mermaid\ngraph TD\n```", 1],
    ["tilde fence", "~~~mermaid\ngraph TD\n~~~", 1],
    ["inside a quote", "> ```mermaid\n> graph TD\n> ```", 1],
    ["inside a list item", "- item\n\n  ```mermaid\n  graph TD\n  ```", 1],
    ["inside another fence", "````md\n```mermaid\ngraph TD\n```\n````", 0],
    ["after reference definitions", "[a]: https://example.com\n\n```mermaid\ngraph TD\n```", 1],
    ["indented code", "    ```mermaid\n    graph TD", 0],
  ])("%s", async (_name, markdown, count) => {
    expect(renderKbMarkdown(markdown).mermaid).toHaveLength(count);
    const { container } = render(<MarkdownViewer content={markdown} kb={{}} />);
    expect(container.querySelectorAll("[data-kb-mermaid-slot]")).toHaveLength(count);
    await waitFor(() => expect(container.querySelectorAll("[data-kb-mermaid-slot] [data-ay-mermaid]")).toHaveLength(count));
  });
});

describe("parser limits (hostile shapes never throw out of render or inspect)", () => {
  const text = (html: string) => parse(html).body.textContent ?? "";

  it.each([
    ["quotes", (n: number) => `${">".repeat(n)} deep`],
    ["bullets", (n: number) => "- ".repeat(n) + "deep"],
    ["quoted bullets", (n: number) => "> - ".repeat(n) + "deep"],
    ["ordered items", (n: number) => "1. ".repeat(n) + "deep"],
    ["indented bullets", (n: number) => Array.from({ length: Math.floor(n / 10) }, (_, i) => `${"  ".repeat(i)}- item ${i}`).join("\n")],
  ])("%s nested 3000 and 5000 deep render as escaped text without throwing", (_name, build) => {
    for (const depth of [3000, 5000]) {
      const input = build(depth);
      const { container, unmount } = render(<MarkdownViewer content={input} kb={{}} />);
      expect(container.querySelector("pre")).not.toBeNull();
      expect(text(container.innerHTML).length).toBeGreaterThan(depth);
      unmount();
      expect(() => inspectKbMarkdown(input)).not.toThrow();
      expect(inspectKbMarkdown(input).map((v) => v.rule).some((rule) => rule === "content.too_complex" || rule === "limit.content_size")).toBe(true);
    }
  });

  it("falls back for a document over the size cap, keeping its text escaped", () => {
    const input = `<script>alert(1)</script> ${"a".repeat(KB_MAX_MARKDOWN_CHARS)}`;
    const { container } = render(<MarkdownViewer content={input} kb={{}} />);
    expect(container.querySelector("pre")).not.toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(inspectKbMarkdown(input).map((v) => v.rule)).toContain("limit.content_size");
  });

  it("renders dense emphasis through the parser, links still working", () => {
    const { container } = render(<MarkdownViewer content={`${"*a ".repeat(2000)} [ok](https://example.com)`} kb={{}} />);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
  });

  it("renders a document nested within the limit normally", () => {
    const { container } = render(<MarkdownViewer content={`${"> ".repeat(20)}quoted\n\n${"  ".repeat(5)}- indented`} kb={{}} />);
    expect(container.querySelectorAll("blockquote")).toHaveLength(20);
  });

  it("renders every document of the agent-style corpus through the viewer without the fallback", () => {
    for (const doc of (corpusFixture as { documents: Array<{ id: string; markdown: string }> }).documents) {
      const { container, unmount } = render(<MarkdownViewer content={doc.markdown} kb={{}} />);
      expect(container.querySelector("pre.whitespace-pre-wrap"), doc.id).toBeNull();
      unmount();
    }
  });
});

describe("strict viewer (kb={{}}) keeps its own policy for untrusted markdown (ALY-136.6; AC-09, AC-11)", () => {
  it("opens a remote image without an <img> and without any request", () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error("blocked")));
    vi.stubGlobal("fetch", fetchSpy);
    const srcSet = vi.spyOn(HTMLImageElement.prototype, "src", "set");
    try {
      const { container } = render(<MarkdownViewer content={"![x](http://remote.example/x.png)\n\n![y](//remote.example/y.png)"} kb={{}} />);
      expect(container.querySelectorAll("img")).toHaveLength(0);
      expect(srcSet).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(["javascript:alert(1)", "JaVaScRiPt:alert(1)", "javascript&colon;alert(1)", "data:text/html,x", "java%09script:alert(1)", "//host/x", "/\\host/x", "%2f%2fhost/x"])(
    "renders [x](%s) without a live link",
    (href) => {
      const { container } = render(<MarkdownViewer content={`[x](${href}) [ok](https://ok.example)`} kb={{}} />);
      // Not vacuous: the label stays as text and a valid link next to it is a real anchor.
      expect(container.textContent).toContain("x");
      expect(container.querySelector('a[href="https://ok.example"]')).not.toBeNull();
      for (const a of Array.from(container.querySelectorAll("a[href]"))) {
        expect(a.getAttribute("href") ?? "").toMatch(/^(https?:|mailto:|#|\/kb\/)/i);
      }
    },
  );
});

// Managed images in the trusted viewer (ALY-220.3; AC-05, BR-03, D-22): only an exact lowercase `/api/storage/<uuid>`
// becomes a placeholder resolved by the injected resolver; every other src is left exactly as it is.
describe("trusted viewer resolves managed images (AC-05)", () => {
  const ID = "0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10";
  const SIGNED = "https://storage.example.test/storage/v1/object/sign/uploads/x?token=fake";
  const HOSTILE = [
    `/api/storage/${ID.toUpperCase()}`,
    `/api/storage/${ID}/../x`,
    `/api/storage/${ID}?x=1`,
    `/api/storage/${ID}#f`,
    `/api/storage/${ID}/`,
    `//evil.example/api/storage/${ID}`,
    `https://evil.example/api/storage/${ID}`,
    "/api/storage/not-a-uuid",
    "https://storage.example.test/storage/v1/object/public/uploads/t/p/legacy.png",
  ];

  function setup(ui: (content: string) => React.ReactElement, content: string) {
    const url = vi.fn(async (_id: string) => SIGNED);
    const bind = vi.fn((root: HTMLElement, resolver: { url: typeof url }) => {
      const slots = root.querySelectorAll("span[data-kb-attachment-image]");
      slots.forEach((slot) => void resolver.url(slot.getAttribute("data-kb-attachment-image") as string));
      return () => undefined;
    });
    const view = render(<ManagedImagesProvider value={{ resolver: { url }, bind }}>{ui(content)}</ManagedImagesProvider>);
    return { ...view, url, bind };
  }

  it.each([
    ["trusted", (c: string) => <MarkdownViewer content={c} trusted />],
    ["anchors", (c: string) => <MarkdownViewer content={c} anchors={{}} />],
  ])("replaces an exact managed img with a placeholder and resolves it (%s)", async (_name, ui) => {
    const { container, url } = setup(ui, `![shot](/api/storage/${ID})`);
    expect(container.querySelector("img")).toBeNull();
    const slot = container.querySelector("span[data-kb-attachment-image]");
    expect(slot?.getAttribute("data-kb-attachment-image")).toBe(ID);
    expect(slot?.getAttribute("aria-label")).toBe("shot");
    await waitFor(() => expect(url).toHaveBeenCalledWith(ID));
  });

  it("resolves a managed image next to a mermaid fence (mixed rendering)", async () => {
    const { container, url } = setup((c) => <MarkdownViewer content={c} trusted />, `![a](/api/storage/${ID})\n\n\`\`\`mermaid\ngraph TD; A-->B\n\`\`\``);
    expect(container.querySelector("span[data-kb-attachment-image]")).not.toBeNull();
    await waitFor(() => expect(url).toHaveBeenCalledWith(ID));
  });

  it.each(HOSTILE)("never resolves %s, and loads it only from the app itself (ALY-368)", (src) => {
    const { container, url } = setup((c) => <MarkdownViewer content={c} trusted />, `<img src="${src}" alt="x">`);
    expect(container.querySelector("span[data-kb-attachment-image]")).toBeNull();
    expect(container.querySelector("img")?.getAttribute("src")).toBe(/^(https:)?\/\//.test(src) ? undefined : src);
    expect(url).not.toHaveBeenCalled();
  });

  it("does nothing without the provider", () => {
    const { container } = render(<MarkdownViewer content={`![x](/api/storage/${ID})`} trusted />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(`/api/storage/${ID}`);
  });

  it("never changes the strict policy: inert, no placeholder, no resolve (AC-10, BR-04)", () => {
    const { container, url, bind } = setup((c) => <MarkdownViewer content={c} kb={{}} />, `![x](/api/storage/${ID})`);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("span[data-kb-attachment-image]")).toBeNull();
    expect(container.textContent).toContain("x");
    expect(url).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });
});
