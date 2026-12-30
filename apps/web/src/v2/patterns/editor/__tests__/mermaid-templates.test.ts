// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { MERMAID_TEMPLATES } from "../mermaid/templates";

// ALY-138.1 (AC-01): the five starter diagrams must parse with the REAL mermaid under the hardened options of
// render.ts. `mermaid.parse` needs a DOM (DOMPurify), so the environment is asserted first: a missing DOM fails
// this file loudly, it never skips.

describe("Mermaid templates", () => {
  it("run in a DOM environment", () => {
    expect(typeof document).toBe("object");
    expect(typeof window.DOMParser).toBe("function");
  });

  it("are the five documented templates", () => {
    expect(MERMAID_TEMPLATES.map((t) => t.label)).toEqual(["Flowchart", "Sequence", "State", "Entity relationship", "Gantt"]);
    for (const template of MERMAID_TEMPLATES) expect(template.source.trim().length).toBeGreaterThan(10);
  });

  it("all parse under the hardened configuration", async () => {
    const mermaid = (await import("mermaid")).default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "default",
      suppressErrorRendering: true,
      logLevel: "fatal",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      maxTextSize: 50_000,
      maxEdges: 500,
    });
    for (const template of MERMAID_TEMPLATES) {
      await expect(mermaid.parse(template.source), template.id).resolves.toBeTruthy();
    }
  });
});
