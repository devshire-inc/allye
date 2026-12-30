import {
  parseMergedDecisionFlag,
  parseSaveDeadlineSettings,
} from "../../../modules/memories/domain/save-deadline.js";

/**
 * ALY-37 AC-22: the save deadline settings are validated at boot by the
 * SmartMemoryService constructor through these parsers (the NestJS bootstrap
 * fails on construction). The constructor wiring is covered in
 * smart-memory.save-deadline.spec.ts.
 */
const fromEnv = (env: Record<string, string | undefined>) =>
  parseSaveDeadlineSettings({
    deadlineMs: env.MEMORY_SAVE_DEADLINE_MS,
    toleranceMs: env.MEMORY_SAVE_DEADLINE_TOLERANCE_MS,
  });

describe("memory save deadline environment (ALY-37 AC-22)", () => {
  it("defaults to 20000 ms + 500 ms", () => {
    expect(fromEnv({})).toEqual({ deadlineMs: 20000, toleranceMs: 500 });
  });

  it("reads both variables as plain decimal integers", () => {
    expect(
      fromEnv({
        MEMORY_SAVE_DEADLINE_MS: "10000",
        MEMORY_SAVE_DEADLINE_TOLERANCE_MS: "300",
      }),
    ).toEqual({ deadlineMs: 10000, toleranceMs: 300 });
  });

  it("fails when deadline + tolerance reach the MCP timeout, without echoing values", () => {
    const env = {
      MEMORY_SAVE_DEADLINE_MS: "29600",
      MEMORY_SAVE_DEADLINE_TOLERANCE_MS: "500",
    };
    expect(() => fromEnv(env)).toThrow(
      /MEMORY_SAVE_DEADLINE_MS plus MEMORY_SAVE_DEADLINE_TOLERANCE_MS/,
    );
    try {
      fromEnv(env);
    } catch (err) {
      expect((err as Error).message).not.toContain("29600");
    }
  });

  it("rejects a hex or exponent deadline", () => {
    expect(() => fromEnv({ MEMORY_SAVE_DEADLINE_MS: "0x4E20" })).toThrow(
      /MEMORY_SAVE_DEADLINE_MS/,
    );
    expect(() => fromEnv({ MEMORY_SAVE_DEADLINE_MS: "2e4" })).toThrow(
      /MEMORY_SAVE_DEADLINE_MS/,
    );
  });

  it("MEMORY_SAVE_MERGED_DECISION accepts only true/false or unset", () => {
    expect(parseMergedDecisionFlag("true")).toBe(true);
    expect(parseMergedDecisionFlag(undefined)).toBe(false);
    expect(() => parseMergedDecisionFlag("1")).toThrow(/MEMORY_SAVE_MERGED_DECISION/);
  });
});
