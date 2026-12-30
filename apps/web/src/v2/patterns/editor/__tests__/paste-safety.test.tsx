import { act, waitFor } from "@testing-library/react";
import { Fragment, Slice } from "@tiptap/pm/model";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isSafeLinkHref } from "../menus/link-command";
import { md, mountEditor } from "./editor-harness";
import { validateKbAttachmentFile } from "@/lib/kb-attachments";

import { fakeAttachments, file, installIntersectionObserver } from "./kb-harness";

// Pasted and imported content stays inert (ALY-136.6; AC-09, AC-10, AC-11, BR-07, BR-08). Real paste events go
// through ProseMirror's clipboard parser into both presets; Markdown import is the editor's `value` parse.

installIntersectionObserver();

const PRESETS = ["base", "kb"] as const;
type Preset = (typeof PRESETS)[number];

function services(preset: Preset) {
  return preset === "kb" ? { attachments: fakeAttachments().service } : {};
}

function pasteData(editor: TiptapEditor, data: { html?: string; text?: string; files?: File[] }) {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  const types = [...(data.html ? ["text/html"] : []), ...(data.text ? ["text/plain"] : []), ...(data.files?.length ? ["Files"] : [])];
  Object.defineProperty(event, "clipboardData", {
    value: {
      files: data.files ?? [],
      types,
      items: [],
      getData: (type: string) => (type === "text/html" ? (data.html ?? "") : type === "text/plain" ? (data.text ?? "") : ""),
    },
  });
  act(() => {
    editor.commands.focus("end");
    editor.view.dom.dispatchEvent(event);
  });
  return event;
}

function linkHrefs(editor: TiptapEditor): string[] {
  const hrefs: string[] = [];
  editor.state.doc.descendants((node) => {
    for (const mark of node.marks) if (mark.type.name === "link") hrefs.push(String(mark.attrs.href));
  });
  return hrefs;
}

// What a browser would navigate to: tabs, newlines and leading controls are dropped from the scheme, `//` and `/\`
// start a protocol-relative URL. Percent-encoded variants are plain relative paths to a browser (inert).
// eslint-disable-next-line no-control-regex
const BROWSER_SCHEME = /^[\s\u0000-\u001f]*(javascript|data|vbscript):/i;
const isDangerous = (href: string) => {
  const seen = href.replace(/[\t\n\r]/g, ""); // a browser drops tab, LF and CR anywhere in a URL
  return BROWSER_SCHEME.test(seen) || /^(\/\/|\/\\)/.test(seen.trim());
};

function expectInert(editor: TiptapEditor) {
  const dom = editor.view.dom as HTMLElement;
  expect(dom.querySelectorAll("script,iframe,object,embed,form,style,svg,link,meta,img")).toHaveLength(0);
  for (const el of Array.from(dom.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      expect(attr.name.startsWith("on"), `${el.tagName}.${attr.name}`).toBe(false);
      expect(attr.name, el.tagName).not.toBe("style");
    }
  }
  // Literal text such as "javascript:" is inert; what matters is a live target or handler.
  for (const el of Array.from(dom.querySelectorAll("[href],[src],[action],[formaction],[xlink\\:href]"))) {
    for (const name of ["href", "src", "action", "formaction"]) expect(isDangerous(el.getAttribute(name) ?? ""), `${el.tagName}.${name}`).toBe(false);
  }
  expect(dom.innerHTML).not.toMatch(/<[^>]*\son(error|load|click)\s*=/i);
  const json = JSON.stringify(editor.getJSON());
  expect(json).not.toMatch(/"type":"(html|rawHtml|script|iframe|svg)/i);
  expect(md(editor)).not.toMatch(/<\/?(script|iframe|svg|style)\b/i);
  expect(md(editor)).not.toMatch(/\bon(error|load)\s*=/i);
  expect(md(editor)).not.toMatch(/(?<!\\)\]\(\s*<?\s*(javascript|data|vbscript):/i);
}

function watchNetwork() {
  const created: string[] = [];
  const RealImage = window.Image;
  vi.stubGlobal(
    "Image",
    function ImageSpy(this: unknown, ...args: ConstructorParameters<typeof Image>) {
      created.push("new Image");
      return new RealImage(...args);
    },
  );
  const srcSet = vi.spyOn(HTMLImageElement.prototype, "src", "set");
  const fetchSpy = vi.fn(() => Promise.reject(new Error("blocked")));
  vi.stubGlobal("fetch", fetchSpy);
  return { created, srcSet, fetchSpy };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const HTML_ATTACKS: Array<[string, string]> = [
  ["img onerror", '<p>a</p><img src="x" onerror="alert(1)">'],
  ["script", "<p>a</p><script>alert(1)</script>"],
  ["iframe", '<p>a</p><iframe src="https://evil.example/x"></iframe>'],
  ["anchor javascript:", '<p><a href="javascript:alert(1)">x</a></p>'],
  ["style attribute", '<p style="background:url(javascript:alert(1))" onclick="alert(1)">styled</p>'],
  ["style element", "<style>body{background:url(http://evil.example/x)}</style><p>s</p>"],
  ["svg onload", '<p>a</p><svg onload="alert(1)"><circle r="1"/></svg>'],
  ["object and form", '<object data="http://evil.example/x"></object><form action="http://evil.example"><input name=a></form><p>f</p>'],
];

describe.each(PRESETS)("AC-10 pasted HTML is inert (%s preset)", (preset) => {
  it.each(HTML_ATTACKS)("%s", async (_name, html) => {
    const net = watchNetwork();
    const { editor } = await mountEditor("", { preset, services: services(preset) });
    pasteData(editor, { html });
    expectInert(editor);
    expect(linkHrefs(editor).filter(isDangerous)).toEqual([]);
    expect(net.created).toEqual([]);
    expect(net.srcSet).not.toHaveBeenCalled();
    expect(net.fetchSpy).not.toHaveBeenCalled();
  });

  it("a pasted <img src=http://remote> creates no remote-loading image", async () => {
    const net = watchNetwork();
    const { editor, container } = await mountEditor("", { preset, services: services(preset) });
    pasteData(editor, { html: '<p>pic</p><img src="http://remote.example/x.png" alt="r">' });
    for (const img of Array.from(container.querySelectorAll("img"))) {
      expect(img.getAttribute("src") ?? "").not.toMatch(/^https?:/i);
    }
    if (preset === "base") expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(net.created).toEqual([]);
    expect(net.srcSet).not.toHaveBeenCalled();
    expect(net.fetchSpy).not.toHaveBeenCalled();
  });

  it("stored markdown ![x](http://remote/x.png) never loads on open", async () => {
    const net = watchNetwork();
    const { container } = await mountEditor("![x](http://remote.example/x.png)\n", { preset, services: services(preset) });
    for (const img of Array.from(container.querySelectorAll("img"))) {
      expect(img.getAttribute("src") ?? "").not.toMatch(/^https?:/i);
    }
    expect(net.created).toEqual([]);
    expect(net.srcSet).not.toHaveBeenCalled();
    expect(net.fetchSpy).not.toHaveBeenCalled();
  });
});

const DANGEROUS_LINKS: Array<[string, string]> = [
  ["javascript:", "javascript:alert(1)"],
  ["mixed case scheme", "JaVaScRiPt:alert(1)"],
  ["entity colon", "javascript&colon;alert(1)"],
  ["data:", "data:text/html,x"],
  ["tab in scheme", "java\tscript:alert(1)"],
  ["newline in scheme", "java\nscript:alert(1)"],
  ["leading space", " javascript:x"],
  ["vbscript:", "vbscript:x"],
];
const PROTOCOL_RELATIVE: Array<[string, string]> = [
  ["//host", "//host/x"],
  ["/\\host", "/\\host/x"],
  ["%2f%2fhost", "%2f%2fhost/x"],
];

describe("AC-09 the shared validator refuses every dangerous and protocol-relative variant", () => {
  it.each([...DANGEROUS_LINKS, ...PROTOCOL_RELATIVE])("refuses %s", (_name, href) => {
    expect(isSafeLinkHref(href)).toBe(false);
  });
  it.each(["https://example.com/a", "mailto:a@b.co", "#frag", "kb-page:abcdefghjk"])("accepts %s", (href) => {
    expect(isSafeLinkHref(href)).toBe(true);
  });
});

// Browsers strip tab, LF and CR, so these are `//evil.example` to them.
const CONTROL_PROTOCOL_RELATIVE: Array<[string, string]> = [
  ["slash tab slash", "/\t/evil.example"],
  ["slash LF slash", "/\n/evil.example"],
  ["slash CR slash", "/\r/evil.example"],
  ["slash &#9; slash", "/&#9;/evil.example"],
  ["slash &#10; slash", "/&#10;/evil.example"],
  ["slash &#13; slash", "/&#13;/evil.example"],
];
const ALL_LINKS = [...DANGEROUS_LINKS, ...PROTOCOL_RELATIVE, ...CONTROL_PROTOCOL_RELATIVE];
/** Both browser-dangerous and percent-encoded protocol-relative spellings must not become a link when pasted. */
// A same-origin path (including `/%5Chost`, the parse-time form of `/\host`) is inert and kept as the stock policy keeps it.
const unsafeSurvivors = (editor: TiptapEditor) =>
  linkHrefs(editor).filter((href) => isDangerous(href) || !(isSafeLinkHref(href) || /^\/(?![/\\])/.test(href)));

describe.each(PRESETS)("AC-09 pasted links pass the shared validator (%s preset)", (preset) => {
  it.each(ALL_LINKS)("pasted <a href> with %s keeps no unsafe link", async (_name, href) => {
    const { editor } = await mountEditor("", { preset, services: services(preset) });
    pasteData(editor, { html: `<p><a href="${href.replace(/"/g, "&quot;")}">x</a></p>` });
    expect(unsafeSurvivors(editor)).toEqual([]);
    expectInert(editor);
  });

  it.each(ALL_LINKS)("pasted markdown text [x](%s) keeps no unsafe link", async (_name, href) => {
    const { editor } = await mountEditor("", { preset, services: services(preset) });
    pasteData(editor, { text: `[x](${href.replace(/\s/g, (c) => encodeURIComponent(c))})` });
    expect(unsafeSurvivors(editor)).toEqual([]);
    expectInert(editor);
  });

  it.each(["/a/b", "./x", "../x"])("a pasted same-origin path %s is kept (base) or dropped by D-08 (kb)", async (href) => {
    const { editor } = await mountEditor("", { preset, services: services(preset) });
    pasteData(editor, { html: `<p><a href="${href}">x</a></p>` });
    expect(linkHrefs(editor)).toEqual(preset === "kb" ? [] : [href]);
  });

  it("a pasted safe link is kept", async () => {
    const { editor } = await mountEditor("", { preset, services: services(preset) });
    pasteData(editor, { html: '<p><a href="https://example.com/a">ok</a></p>' });
    expect(linkHrefs(editor)).toEqual(["https://example.com/a"]);
  });
});

// Markdown import (the `value` parse) keeps the parse-time policy of ALY-143 (D-08), which preserves STORED content:
// no dangerous scheme ever becomes a link in either preset; the kb preset also refuses every protocol-relative
// spelling; the base preset keeps the stock policy (a stored `//host` or `/\host` link stays a link there).
describe.each(PRESETS)("AC-09 Markdown import (%s preset)", (preset) => {
  it.each(DANGEROUS_LINKS)("%s never survives as a link mark", async (_name, href) => {
    const target = href.replace(/[\s]/g, (c) => encodeURIComponent(c));
    const { editor } = await mountEditor(`[x](${target}) and [y](<${href.replace(/[\n\t]/g, "")}>)\n`, { preset, services: services(preset) });
    expect(linkHrefs(editor).filter(isDangerous)).toEqual([]);
    expectInert(editor);
  });

  it("protocol-relative spellings: neither preset keeps `//host` or `/\\host` as a link (ALY-167)", async () => {
    const { editor } = await mountEditor("[a](//host/x) [b](/\\host/x) [c](%2f%2fhost/x)\n", { preset, services: services(preset) });
    expect(linkHrefs(editor).filter(isDangerous)).toEqual([]);
    // A percent-encoded slash is not a separator to a browser: that one is a plain relative path, kept by the base preset only.
    expect(linkHrefs(editor)).toEqual(preset === "kb" ? [] : ["%2f%2fhost/x"]);
  });

  it("raw HTML in imported Markdown is text, never nodes or elements", async () => {
    const { editor } = await mountEditor('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<iframe src="http://e"></iframe>\n', {
      preset,
      services: services(preset),
    });
    const dom = editor.view.dom as HTMLElement;
    expect(dom.querySelectorAll("script,iframe,img,svg,style")).toHaveLength(0);
    for (const el of Array.from(dom.querySelectorAll("*"))) {
      for (const attr of Array.from(el.attributes)) expect(attr.name.startsWith("on")).toBe(false);
    }
  });

  it("stored relative and fragment links stay readable (ALY-143 base policy)", async () => {
    const { editor } = await mountEditor("[a](/a/b) [f](#frag)\n", { preset: "base" });
    expect(linkHrefs(editor)).toEqual(expect.arrayContaining(["/a/b", "#frag"]));
  });
});

describe("AC-11 image chosen through paste uses the upload validator", () => {
  // The REAL validator of the KB attachments (lib/kb-attachments.ts), injected as the attachments service's validate.
  it.each([
    ["png", "image/png", true],
    ["jpeg", "image/jpeg", true],
    ["gif", "image/gif", true],
    ["webp", "image/webp", true],
    ["svg", "image/svg+xml", false],
    ["wrong mime", "application/x-msdownload", false],
  ])("real validator: %s", async (_name, type, accepted) => {
    const fake = fakeAttachments({ validate: validateKbAttachmentFile });
    const { editor } = await mountEditor("", { preset: "kb", services: { attachments: fake.service } });
    pasteData(editor, { files: [file("a", type)] });
    if (accepted) await waitFor(() => expect(fake.uploads).toHaveLength(1));
    else {
      await new Promise((r) => setTimeout(r, 50));
      expect(fake.uploads).toHaveLength(0);
    }
  });

  it("real validator: an image over the maximum size is refused", async () => {
    const fake = fakeAttachments({ validate: validateKbAttachmentFile });
    const { editor } = await mountEditor("", { preset: "kb", services: { attachments: fake.service } });
    pasteData(editor, { files: [file("a", "image/png", 10 * 1024 * 1024 + 1)] });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.uploads).toHaveLength(0);
  });

  it("kb preset: png, jpeg, gif and webp are accepted", async () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      const fake = fakeAttachments();
      const { editor, unmount } = await mountEditor("", { preset: "kb", services: { attachments: fake.service } });
      pasteData(editor, { files: [file("a", type)] });
      await waitFor(() => expect(fake.uploads).toHaveLength(1), { timeout: 2000 });
      unmount();
    }
  });

  it.each([
    ["svg", "image/svg+xml", 100],
    ["wrong mime", "application/x-msdownload", 100],
    ["over max size", "image/png", 10 * 1024 * 1024 + 1],
    ["empty", "image/png", 0],
  ])("kb preset: %s is refused and never uploaded", async (_name, type, size) => {
    const fake = fakeAttachments();
    const { editor } = await mountEditor("", { preset: "kb", services: { attachments: fake.service } });
    pasteData(editor, { files: [file("a", type, size)] });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.uploads).toHaveLength(0);
    expect(editor.view.dom.querySelectorAll("img")).toHaveLength(0);
  });

  it("the base preset without services.upload ignores pasted image files (never base64, never fetched)", async () => {
    const net = watchNetwork();
    const { editor } = await mountEditor("", { preset: "base" });
    const event = pasteData(editor, { files: [file("a.png", "image/png")] });
    expect(event.defaultPrevented).toBe(true);
    expect(editor.getHTML()).not.toMatch(/<img|data:/);
    expect(net.fetchSpy).not.toHaveBeenCalled();
  });
});

// The paste filter itself, fed raw hrefs (the clipboard sanitizer percent-encodes a tab or newline before it runs, so
// the real paste path never shows them; the filter must not depend on that).
describe.each(PRESETS)("AC-09 the paste link filter judges the browser-normalized href (%s preset)", (preset) => {
  const filtered = async (href: string) => {
    const { editor } = await mountEditor("", { preset, services: services(preset) });
    const { schema } = editor;
    const link = schema.marks.link!.create({ href });
    const slice = new Slice(Fragment.from(schema.nodes.paragraph!.create(null, schema.text("x", [link]))), 0, 0);
    const out = editor.view.someProp("transformPasted", (f) => f(slice, editor.view, false)) as Slice;
    const hrefs: string[] = [];
    out.content.descendants((node) => void node.marks.forEach((m) => m.type.name === "link" && hrefs.push(String(m.attrs.href))));
    return { hrefs, text: out.content.textBetween(0, out.content.size, " ") };
  };

  it.each(["/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "/\u200b/evil.example", "/\u2028/evil.example", "//evil.example", "/\\evil.example", "/ /evil.example"])(
    "drops the link of %j and keeps its text",
    async (href) => {
      const { hrefs, text } = await filtered(href);
      expect(hrefs).toEqual([]);
      expect(text).toBe("x");
    },
  );

  it("keeps a plain same-origin path", async () => {
    expect((await filtered("/a/b")).hrefs).toEqual(["/a/b"]);
  });
});
