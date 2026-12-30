import { describe, expect, it } from "vitest";

import { runNewEngine, NEW_ENGINE_CONFIGURATIONS } from "./engine-harness";

// A block image keeps the blank lines around it in every editor (ALY-167.7; AC-08).

const KB = "kb-attachment:7e7e7e7e-0000-4000-8000-00000000a001";
const SAME = [`before\n\n![x](${KB})\n\nafter\n`, `![x](${KB})\n\nafter\n`, `before\n\n![x](${KB})\n`, "before\n\n![x](https://e.com/p.png)\n\nafter\n", `![a](${KB})\n\n![b](${KB})\n`];

describe("blank lines around a block image", () => {
  for (const configuration of NEW_ENGINE_CONFIGURATIONS) {
    it.each(SAME)(`${configuration}: %j`, (markdown) => {
      const out = runNewEngine(markdown, configuration);
      expect(typeof out === "string" ? out.trimEnd() : out).toBe(markdown.trimEnd());
      // A fixed point: the second save is the first.
      expect(runNewEngine(String(out), configuration)).toBe(out);
    });
  }
});
