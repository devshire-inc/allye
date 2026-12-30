import { StrictMode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { AxiosError, CanceledError, type AxiosResponse } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Logger } from "@/services/logger.service";

import { ErrorState } from "../ErrorState";
import type { UserError } from "../errors/to-user-error";

function apiError(status: number, message: unknown, headers: Record<string, string> = {}): AxiosError {
  const config = { url: "/x", method: "post" } as never;
  const response = {
    status,
    data: { requestId: "req-7", error: { statusCode: status, message } },
    headers,
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

const known: UserError = {
  title: "Resolve the open items",
  message: "Server detail",
  fields: { name: "too short" },
  links: [{ label: "Q-01 (line 4)", path: "/projects/ALY/specs/ALY-1#Q-01" }],
  action: { label: "Edit content", path: "/projects/ALY/specs/ALY-1?edit=1" },
  isUnexpected: false,
};

describe("ErrorState (AC-14)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("renders role=alert with title, message, fields, links and action", () => {
    render(<ErrorState error={known} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Resolve the open items");
    expect(alert).toHaveTextContent("Server detail");
    expect(alert).toHaveTextContent("name");
    expect(alert).toHaveTextContent("too short");
    expect(screen.getByRole("link", { name: "Q-01 (line 4)" })).toHaveAttribute(
      "href",
      expect.stringContaining("/projects/ALY/specs/ALY-1#Q-01"),
    );
    expect(screen.getByRole("link", { name: "Edit content" })).toBeInTheDocument();
  });

  it("keeps Retry for every status by default, 401 and 403 included (AC-05)", () => {
    for (const status of [401, 403, 404, 500]) {
      const { unmount } = render(<ErrorState error={apiError(status, "nope")} onRetry={() => undefined} />);
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
      unmount();
    }
  });

  it("hides Retry only when the caller passes retryable={false} (BR-04)", () => {
    const { rerender } = render(<ErrorState error={apiError(404, "gone")} onRetry={() => undefined} retryable={false} />);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    rerender(<ErrorState error={apiError(404, "gone")} onRetry={() => undefined} retryable />);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("retryable={false} keeps the action link", () => {
    render(<ErrorState error={known} onRetry={() => undefined} retryable={false} />);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByRole("link", { name: "Edit content" })).toBeInTheDocument();
  });

  it("onNavigate handles link clicks", () => {
    const onNavigate = vi.fn();
    render(<ErrorState error={known} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByRole("link", { name: "Edit content" }));
    expect(onNavigate).toHaveBeenCalledWith("/projects/ALY/specs/ALY-1?edit=1");
  });

  it("Retry only with onRetry", () => {
    const { rerender } = render(<ErrorState error={known} />);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    const onRetry = vi.fn();
    rerender(<ErrorState error={known} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("variants differ in layout", () => {
    const { rerender } = render(<ErrorState error={known} variant="inline" />);
    const inline = screen.getByRole("alert").className;
    rerender(<ErrorState error={known} variant="section" />);
    expect(screen.getByRole("alert").className).not.toBe(inline);
    expect(screen.getByRole("alert")).toHaveAttribute("data-variant", "section");
  });

  it("hides the request id for known errors, shows and copies it for unexpected ones", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
    const { rerender } = render(<ErrorState error={{ ...known, requestId: "req-hidden" }} />);
    expect(screen.queryByText(/req-hidden/)).toBeNull();
    rerender(
      <ErrorState error={{ title: "Something went wrong.", isUnexpected: true, requestId: "req-42" }} />,
    );
    expect(screen.getByText(/req-42/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /copy request id/i }));
    expect(write).toHaveBeenCalledWith("req-42");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  it("accepts a raw error: converts once, logs once across re-renders", () => {
    const log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    const err = apiError(500, "Internal Server Error", { "x-request-id": "hdr-1" });
    const { rerender } = render(<ErrorState error={err} />);
    rerender(<ErrorState error={err} onRetry={() => undefined} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong.");
    expect(screen.getByText(/hdr-1/)).toBeInTheDocument();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("renders nothing for a cancelled request", () => {
    const { container } = render(<ErrorState error={new CanceledError("c")} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("re-validates a plain UserError-shaped object: unsafe paths dropped, text capped", () => {
    render(
      <ErrorState
        error={{
          title: "x".repeat(600),
          links: [{ label: "evil", path: "//evil.com" }],
          action: { label: "bad", path: "javascript:alert(1)" },
          isUnexpected: false,
        }}
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByRole("alert").textContent?.length).toBeLessThan(400);
  });

  it("no request id line when unexpected but the id is unknown", () => {
    render(<ErrorState error={{ title: "Something went wrong.", isUnexpected: true }} />);
    expect(screen.queryByRole("button", { name: /copy request id/i })).toBeNull();
  });

  it("logs once under StrictMode and once across re-renders with the same error", () => {
    const log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    const err = new Error("boom");
    const { rerender } = render(
      <StrictMode>
        <ErrorState error={err} />
      </StrictMode>,
    );
    rerender(
      <StrictMode>
        <ErrorState error={err} variant="inline" />
      </StrictMode>,
    );
    expect(log).toHaveBeenCalledTimes(1);
  });
});
