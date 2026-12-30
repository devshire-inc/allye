import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AuthImage } from "../AuthImage";

const ID = "0b6a3f1e-7c1d-4f6e-9a2b-5d8c4e3f2a10";

describe("AuthImage", () => {
  it("is aria-busy while resolving, then renders the signed url with no referrer", async () => {
    let resolve: (url: string) => void = () => undefined;
    const resolver = { url: vi.fn(() => new Promise<string>((r) => (resolve = r))) };
    render(<AuthImage attachmentId={ID} resolver={resolver} alt="Diagram" />);
    expect(screen.getByRole("img", { name: "Diagram" })).toHaveAttribute("aria-busy", "true");
    await act(async () => resolve("https://storage.example.test/signed?token=fake"));
    const img = screen.getByRole("img", { name: "Diagram" });
    expect(img).toHaveAttribute("src", "https://storage.example.test/signed?token=fake");
    expect(img).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(img).not.toHaveAttribute("aria-busy");
    expect(resolver.url).toHaveBeenCalledWith(ID, { fresh: false });
  });

  it("shows a placeholder with an accessible retry that asks for a fresh url", async () => {
    const resolver = { url: vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValue("https://storage.example.test/second") };
    render(<AuthImage attachmentId={ID} resolver={resolver} alt="Diagram" />);
    const retry = await screen.findByRole("button", { name: "Retry loading Diagram" });
    await act(async () => fireEvent.click(retry));
    expect(resolver.url).toHaveBeenLastCalledWith(ID, { fresh: true });
    expect(await screen.findByRole("img", { name: "Diagram" })).toHaveAttribute("src", "https://storage.example.test/second");
  });

  it("falls back to the placeholder when the image itself fails to load", async () => {
    const resolver = { url: vi.fn().mockResolvedValue("https://storage.example.test/broken") };
    render(<AuthImage attachmentId={ID} resolver={resolver} alt="Diagram" />);
    await screen.findByRole("img", { name: "Diagram" });
    const img = await waitFor(() => {
      const found = document.querySelector("img");
      expect(found).not.toBeNull();
      return found as HTMLImageElement;
    });
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(await screen.findByRole("button", { name: /Retry/ })).toBeInTheDocument();
  });
});
