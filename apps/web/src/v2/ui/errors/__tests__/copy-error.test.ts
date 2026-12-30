import { AxiosError } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/services/logger.service", () => ({ Logger: logger }));

import { toUserError } from "../to-user-error";

// ALY-254.1 (AC-15, user rule: expected failures get specific, actionable errors): a blocked or missing
// clipboard is an expected failure of the "copy" operation, with its own copy and no error log.

const COPY_TITLE = "Couldn't copy";
const COPY_MESSAGE = "Your browser blocked clipboard access. Select the text and copy it manually.";

beforeEach(() => {
  logger.error.mockClear();
});

describe("toUserError with operation copy", () => {
  it.each(["NotAllowedError", "SecurityError"])("maps a %s DOMException to the manual-copy hint, not unexpected", (name) => {
    const mapped = toUserError(new DOMException("Write permission denied.", name), { operation: "copy" });
    expect(mapped).toEqual({ title: COPY_TITLE, message: COPY_MESSAGE, isUnexpected: false });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("maps the TypeError of a missing Clipboard API the same way", () => {
    const missing = (() => {
      try {
        (undefined as unknown as { writeText: () => void }).writeText();
      } catch (cause) {
        return cause;
      }
    })();
    expect(missing).toBeInstanceOf(TypeError);
    expect(toUserError(missing, { operation: "copy" })).toMatchObject({ title: COPY_TITLE, message: COPY_MESSAGE, isUnexpected: false });
  });

  it("keeps the generic unexpected path (and its one log) for any other error", () => {
    const mapped = toUserError(new Error("boom"), { operation: "copy" });
    expect(mapped?.isUnexpected).toBe(true);
    expect(mapped?.title).not.toBe(COPY_TITLE);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("does not apply to an HTTP error even with operation copy", () => {
    const http = new AxiosError("Network Error", "ERR_NETWORK");
    expect(toUserError(http, { operation: "copy" })?.title).not.toBe(COPY_TITLE);
  });

  it("does not apply to other operations: the same DOMException stays unexpected", () => {
    const mapped = toUserError(new DOMException("denied", "NotAllowedError"), { operation: "settings.pat.copy" });
    expect(mapped?.isUnexpected).toBe(true);
    expect(mapped?.title).not.toBe(COPY_TITLE);
  });

  it("still ignores a cancelled request", () => {
    expect(toUserError(new DOMException("aborted", "AbortError"), { operation: "copy" })).toBeNull();
  });
});
