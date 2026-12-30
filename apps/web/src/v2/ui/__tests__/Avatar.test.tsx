import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Avatar } from "../Avatar";

describe("Avatar", () => {
  it("falls back to initials without src and exposes the name", () => {
    render(<Avatar name="Bento Ferreira" />);
    expect(screen.getByRole("img", { name: "Bento Ferreira" })).toHaveTextContent("BF");
  });

  it("single name gives one initial", () => {
    render(<Avatar name="ana" />);
    expect(screen.getByRole("img", { name: "ana" })).toHaveTextContent("A");
  });

  it("renders the image when src is given", () => {
    const { container } = render(<Avatar name="Ana Lima" src="/a.png" />);
    expect(container.querySelector("img")).toHaveAttribute("src", "/a.png");
  });

  it("falls back to initials when the image errors", () => {
    const { container } = render(<Avatar name="Ana Lima" src="/broken.png" />);
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "Ana Lima" })).toHaveTextContent("AL");
  });

  it("image has privacy and loading attributes", () => {
    const { container } = render(<Avatar name="Ana Lima" src="https://x.test/a.png" />);
    const img = container.querySelector("img")!;
    expect(img).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("decoding", "async");
  });

  it("rejects unsafe src schemes", () => {
    for (const src of ["javascript:alert(1)", "http://x.test/a.png", "//x.test/a.png", "ftp://x/a"]) {
      const { container, unmount } = render(<Avatar name="Ana Lima" src={src} />);
      expect(container.querySelector("img")).toBeNull();
      unmount();
    }
    const ok = render(<Avatar name="Ana" src="data:image/png;base64,AAAA" />);
    expect(ok.container.querySelector("img")).not.toBeNull();
  });

  it("blank name is unassigned with a ? and dashed border", () => {
    render(<Avatar name="   " />);
    const el = screen.getByRole("img", { name: "Unassigned" });
    expect(el).toHaveTextContent("?");
    expect(el.className).toContain("border-dashed");
    expect(el.className).not.toContain("bg-ay-as");
  });

  it("three-word and unicode names give at most two initials", () => {
    const { rerender } = render(<Avatar name="Ana Maria Lima" />);
    expect(screen.getByRole("img")).toHaveTextContent("AL");
    rerender(<Avatar name={"édith \u202Epiaf"} />);
    expect(screen.getByRole("img")).toHaveTextContent("ÉP");
  });

  it("a new src resets the failed state", () => {
    const { container, rerender } = render(<Avatar name="Ana" src="/a.png" />);
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    rerender(<Avatar name="Ana" src="/b.png" />);
    expect(container.querySelector("img")).toHaveAttribute("src", "/b.png");
  });

  it("system variant shows a glyph on r", () => {
    const { container } = render(<Avatar name="Allye" variant="system" />);
    expect(container.querySelector("[data-glyph]")).not.toBeNull();
    expect(screen.getByRole("img", { name: "Allye" }).className).toContain("bg-ay-r");
  });
});
