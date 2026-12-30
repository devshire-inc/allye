import { getTeamHeaderScope, resetTeamHeaderScopeWarning } from "../../../config/environments.js";

describe("getTeamHeaderScope (ALY-222 D-02)", () => {
  const original = process.env.TEAM_HEADER_SCOPE;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    delete process.env.TEAM_HEADER_SCOPE;
    resetTeamHeaderScopeWarning();
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    if (original === undefined) delete process.env.TEAM_HEADER_SCOPE;
    else process.env.TEAM_HEADER_SCOPE = original;
  });

  it("is all when unset or empty", () => {
    for (const value of [undefined, "", "   "]) {
      if (value === undefined) delete process.env.TEAM_HEADER_SCOPE;
      else process.env.TEAM_HEADER_SCOPE = value;
      expect(getTeamHeaderScope()).toBe("all");
    }
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("honours memories and all, trimmed and case-insensitive", () => {
    process.env.TEAM_HEADER_SCOPE = "  ALL ";
    expect(getTeamHeaderScope()).toBe("all");
    process.env.TEAM_HEADER_SCOPE = "Memories";
    expect(getTeamHeaderScope()).toBe("memories");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("an invalid value is all, with one fixed warning that never echoes the value", () => {
    process.env.TEAM_HEADER_SCOPE = "everything-secret";
    expect(getTeamHeaderScope()).toBe("all");
    expect(getTeamHeaderScope()).toBe("all");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).not.toContain("everything-secret");
  });
});
