import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { AxiosError, CanceledError, type AxiosResponse } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Logger } from "@/services/logger.service";

import { notifyError, pathToHref } from "../errors/notify-error";
import { Toaster } from "../Toaster";

function apiError(status: number, message: unknown): AxiosError {
  const config = { url: "/x", method: "post" } as never;
  const response = {
    status,
    data: { error: { statusCode: status, message } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

describe("notifyError (AC-14)", () => {
  afterEach(() => {
    act(() => {
      toast.dismiss();
    });
    vi.restoreAllMocks();
  });

  it("shows one toast with title, detail and action, and returns its id", async () => {
    const navigate = vi.fn();
    render(<Toaster />);
    let id: string | number | undefined;
    act(() => {
      id = notifyError(
        apiError(422, { code: "SPEC_EMPTY_CONTENT", message: "Spec has no content" }),
        { projectKey: "ALY", entityKey: "ALY-1" },
        { navigate },
      );
    });
    expect(id).toBeDefined();
    expect(
      await screen.findByText("This spec has no content yet. Write it before sending for review."),
    ).toBeInTheDocument();
    expect(screen.getByText("Spec has no content")).toBeInTheDocument();
    expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Edit content" }));
    expect(navigate).toHaveBeenCalledWith("/projects/ALY/specs/ALY-1?edit=1");
  });

  it("does nothing for a cancelled request", () => {
    const spy = vi.spyOn(toast, "error");
    expect(notifyError(new CanceledError("c"))).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it("unexpected error: generic toast and a single log", async () => {
    const log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    render(<Toaster />);
    act(() => {
      notifyError(new Error("kaboom"));
    });
    expect(await screen.findByText("Something went wrong.")).toBeInTheDocument();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("without navigate the action does a full-page load of the href", async () => {
    vi.stubEnv("BASE_URL", "/hq/");
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    render(<Toaster />);
    act(() => {
      notifyError(apiError(422, { code: "SPEC_EMPTY_CONTENT", message: "m" }), {
        projectKey: "ALY",
        entityKey: "ALY-1",
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit content" }));
    expect(assign).toHaveBeenCalledWith("/hq/projects/ALY/specs/ALY-1?edit=1");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
});

describe("pathToHref", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["/hq/", "/a/b", "/hq/a/b"],
    ["/", "/a", "/a"],
    ["./", "/a", "#/a"],
  ])("BASE_URL %s + %s", (base, path, href) => {
    vi.stubEnv("BASE_URL", base);
    expect(pathToHref(path)).toBe(href);
  });

  it.each(["//x", "/\\x", "x", ""])("unsafe %j gives #", (path) => {
    vi.stubEnv("BASE_URL", "/hq/");
    expect(pathToHref(path)).toBe("#");
  });
});
