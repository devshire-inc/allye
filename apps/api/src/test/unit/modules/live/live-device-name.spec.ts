import { normalizeDeviceName } from "../../../../modules/live/live-device-name.js";

describe("normalizeDeviceName (ALY-202 BR-11, AC-16)", () => {
  it.each([
    ["control characters", "Lap\u0000top\u0007\u007f", "Laptop"],
    ["bidirectional controls", "A‮evil‬ ⁦x⁩", "Aevil x"],
    ["zero-width characters", "de​sk‍top﻿⁠", "desktop"],
    ["tabs and newlines become one space", "my\t\n  mac\r\nbook", "my mac book"],
    ["extra whitespace is collapsed and trimmed", "   a    b   ", "a b"],
    ["line and paragraph separators count as whitespace", "a b c", "a b c"],
    ["a BOM between words (not whitespace)", "ab\uFEFFcd", "abcd"],
    ["only invisible characters leave an empty name", "​‮\u0000", ""],
  ])("removes %s", (_label, input, expected) => {
    expect(normalizeDeviceName(input)).toBe(expected);
  });

  it("caps the name at 64 characters and re-trims the cut", () => {
    const long = `${"a".repeat(63)} ${"b".repeat(10)}`;
    const out = normalizeDeviceName(long);
    expect(out).toBe("a".repeat(63));
    expect(Array.from(normalizeDeviceName("x".repeat(200))).length).toBe(64);
  });

  it("counts code points, never splitting a surrogate pair", () => {
    const out = normalizeDeviceName("😀".repeat(100));
    expect(Array.from(out)).toHaveLength(64);
    expect(out).toBe("😀".repeat(64));
  });

  it("returns an empty string for non-string input", () => {
    expect(normalizeDeviceName(undefined)).toBe("");
    expect(normalizeDeviceName(null)).toBe("");
    expect(normalizeDeviceName(42)).toBe("");
  });

  it("is idempotent", () => {
    const once = normalizeDeviceName(" ​hello\u0001   world ");
    expect(normalizeDeviceName(once)).toBe(once);
  });
});

describe("x-device-name on the decision route (ALY-268.15, AC-26)", () => {
  it("an unsafe header is sanitized and capped before the service, and an empty one is null", async () => {
    const { LiveRequestDecisionController } = await import("../../../../modules/live/requests/requests.controller.js");
    const decide = jest.fn(async () => ({ id: "r", state: "answered" }));
    const controller = new LiveRequestDecisionController({ decide } as never);
    const req = { user: { userId: "u", tenantId: "t", principal: "jwt", authTime: 1_800_000_000 } };
    const id = "00000000-0000-4000-8000-000000000001";
    await controller.decide(req, id, {} as never, `we\u0000b‮${"x".repeat(100)}`);
    expect(decide).toHaveBeenLastCalledWith({ userId: "u", tenantId: "t", principal: "jwt", authTime: 1_800_000_000 }, id, {}, `web${"x".repeat(61)}`);
    await controller.decide(req, id, {} as never, "\u0000\u0007");
    expect(decide).toHaveBeenLastCalledWith({ userId: "u", tenantId: "t", principal: "jwt", authTime: 1_800_000_000 }, id, {}, null);
  });
});
