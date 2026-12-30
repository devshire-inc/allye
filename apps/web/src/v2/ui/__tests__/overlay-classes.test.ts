// @vitest-environment node
import { describe, expect, it } from "vitest";

import * as classes from "../overlay-classes";

describe("overlay-classes", () => {
  it("exports non-empty token class strings", () => {
    for (const [name, value] of Object.entries(classes)) {
      expect(value, name).toMatch(/\S/);
      expect(value, name).toContain("ay-");
    }
  });
});
