// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isHttpUrl } from "../shared/safe-http-url";

describe("isHttpUrl", () => {
  it("accepts absolute http and https URLs", () => {
    expect(isHttpUrl("https://github.com/allye-app/allye-app/pull/1")).toBe(true);
    expect(isHttpUrl("http://localhost:3000")).toBe(true);
  });

  it("rejects script, data, relative and malformed values", () => {
    for (const value of ["javascript:alert(1)", "data:text/html,<b>x</b>", "/relative", "github.com/x", "", "ht!tp://x"]) {
      expect(isHttpUrl(value)).toBe(false);
    }
  });
});
