// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { OAuthGrant } from "@/services/oauth.service";

import {
  DEFAULT_HARNESS,
  HARNESS_IDS,
  HARNESS_NAMES,
  clientLabel,
  matchHarness,
  parseHarnessId,
  summarizeGrants,
} from "../match-harness";

function grant(clientName: string, createdAt = "2026-10-01T10:00:00.000Z", id = clientName): OAuthGrant {
  return {
    id,
    clientId: `client-${id}`,
    clientName,
    tenantId: "t1",
    tenantName: "Acme Dev",
    resource: "https://mcp.allye.app/mcp",
    scopes: [],
    createdAt,
    expiresAt: "2099-01-01T00:00:00.000Z",
    revokedAt: null,
  };
}

describe("harness set (BR-02)", () => {
  it("is exactly the six choices in order, default claude-code", () => {
    expect([...HARNESS_IDS]).toEqual(["claude-code", "codex", "opencode", "pi", "omp", "openbot"]);
    expect(DEFAULT_HARNESS).toBe("claude-code");
    expect(HARNESS_NAMES).toEqual({
      "claude-code": "Claude Code",
      codex: "Codex",
      opencode: "OpenCode",
      pi: "Pi",
      omp: "OMP",
      openbot: "OpenBot",
    });
  });

  it("parseHarnessId whitelists and falls back to the default", () => {
    expect(parseHarnessId("codex")).toBe("codex");
    expect(parseHarnessId("omp")).toBe("omp");
    expect(parseHarnessId("openbot")).toBe("openbot"); // deep link and stored choice (ALY-335 AC-10)
    expect(parseHarnessId("cursor")).toBe("claude-code");
    expect(parseHarnessId("")).toBe("claude-code");
    expect(parseHarnessId(null)).toBe("claude-code");
    expect(parseHarnessId(undefined)).toBe("claude-code");
    expect(parseHarnessId(["codex"])).toBe("claude-code");
    expect(parseHarnessId("__proto__")).toBe("claude-code");
  });
});

describe("matchHarness (BR-04)", () => {
  it.each([
    ["Claude Code", "claude-code"],
    ["CLAUDE", "claude-code"],
    ["Claude Desktop", "claude-code"],
    ["claude-code (my laptop)", "claude-code"],
    ["Codex CLI", "codex"],
    ["codex", "codex"],
    ["OpenCode", "opencode"],
    ["opencode", "opencode"],
    ["omp", "omp"],
    ["OMP client", "omp"],
    ["oh my pi", "omp"],
    ["Oh-My-Pi", "omp"],
    ["Oh My Pi (plugin)", "omp"],
    ["pi", "pi"],
    ["Pi coding agent", "pi"],
    ["allye-pi", "pi"],
    ["OpenBot", "openbot"],
    ["My OPENBOT server", "openbot"],
  ] as const)("%s -> %s", (name, expected) => {
    expect(matchHarness(name)).toBe(expected);
  });

  it.each(["Cursor", "VS Code", "", "   ", "pipeline", "compiler", "opinion", "ompa", "Gemini CLI"])(
    "%j matches nothing",
    (name) => {
      expect(matchHarness(name)).toBeNull();
    },
  );

  it("opencode never matches pi, and claude wins over the others", () => {
    expect(matchHarness("opencode pi")).toBe("opencode");
    expect(matchHarness("claude codex")).toBe("claude-code");
    expect(matchHarness("codex omp")).toBe("codex");
    expect(matchHarness("omp pi")).toBe("omp");
    // The older rules keep their precedence over "openbot" (ALY-335 BR-04).
    expect(matchHarness("openbot claude")).toBe("claude-code");
    expect(matchHarness("openbot pi")).toBe("pi");
  });
});

describe("clientLabel", () => {
  it("trims, cuts to 32 characters and names an empty client", () => {
    expect(clientLabel("  Cursor  ")).toBe("Cursor");
    expect(clientLabel("x".repeat(40))).toBe("x".repeat(32));
    expect(clientLabel("")).toBe("unknown client");
    expect(clientLabel("   ")).toBe("unknown client");
  });

  it("returns the text unescaped (React escapes it)", () => {
    expect(clientLabel("<b>x</b>")).toBe("<b>x</b>");
  });
});

describe("summarizeGrants", () => {
  it("counts every grant, lists matched harnesses in harness order and unmatched by label", () => {
    const summary = summarizeGrants([
      grant("Codex CLI", "2026-10-01T10:00:00.000Z", "a"),
      grant("Cursor", "2026-10-02T10:00:00.000Z", "b"),
      grant("Claude Code", "2026-10-03T10:00:00.000Z", "c"),
      grant("Codex CLI", "2026-10-05T10:00:00.000Z", "d"),
      grant("Cursor", "2026-10-06T10:00:00.000Z", "e"),
    ]);
    expect(summary.count).toBe(5);
    expect(summary.matched).toEqual(["claude-code", "codex"]);
    expect(summary.unmatched).toEqual(["Cursor"]);
    expect(summary.newestByHarness).toEqual({
      "claude-code": "2026-10-03T10:00:00.000Z",
      codex: "2026-10-05T10:00:00.000Z",
    });
  });

  it("is empty for no grants", () => {
    expect(summarizeGrants([])).toEqual({ count: 0, matched: [], unmatched: [], newestByHarness: {} });
  });

  it("labels an unmatched grant with the 32-character cut", () => {
    expect(summarizeGrants([grant("y".repeat(50))]).unmatched).toEqual(["y".repeat(32)]);
  });
});
