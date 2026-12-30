import { OPTION_TABLE, isOfferedPair, isOptionId, offeredOptions, optionBehavior, optionWire } from "../../../../modules/live/requests/options.js";

/** ALY-289.2 (D-02, D-05, D-20): the option table and its helpers. */
describe("option table", () => {
  it("holds the seven ids of D-02 in wire order with fixed labels, behaviors and scopes", () => {
    expect(OPTION_TABLE.map((o) => [o.id, o.label, o.behavior, o.scope])).toEqual([
      ["allow_once", "Yes", "allow", "once"],
      ["allow_edits_session", "Yes, allow all edits this session", "allow", "mode"],
      ["allow_session", "Yes, allow for this session", "allow", "session"],
      ["allow_folder", "Yes, allow this folder", "allow", "folder"],
      ["allow_always", "Yes, always allow", "allow", "persistent"],
      ["switch_auto", "Yes, switch to auto mode", "allow", "mode"],
      ["deny", "No", "deny", "once"],
    ]);
  });

  it("isOptionId is closed", () => {
    expect(isOptionId("deny")).toBe(true);
    for (const v of ["", "Deny", "allow", 1, null, undefined, {}, "__proto__", "constructor"]) expect(isOptionId(v)).toBe(false);
  });

  it("isOfferedPair needs the known id with its own label", () => {
    expect(isOfferedPair({ id: "allow_once", label: "Yes" })).toBe(true);
    expect(isOfferedPair({ id: "allow_once", label: "No" })).toBe(false);
    expect(isOfferedPair({ id: "nope", label: "Yes" })).toBe(false);
    expect(isOfferedPair({ id: "allow_once", label: 1 })).toBe(false);
    expect(isOfferedPair({ id: "constructor", label: "x" })).toBe(false);
  });

  it("optionWire and optionBehavior read the table by id and give null outside it", () => {
    expect(optionWire("allow_always")).toEqual({ id: "allow_always", label: "Yes, always allow", scope: "persistent" });
    expect(optionWire("x")).toBeNull();
    expect(optionBehavior("deny")).toBe("deny");
    expect(optionBehavior("switch_auto")).toBe("allow");
    expect(optionBehavior("x")).toBeNull();
  });

  describe("offeredOptions", () => {
    it("filters the table in D-02 order whatever the stored order, ignoring ids outside it", () => {
      const got = offeredOptions({ options: ["deny", "bogus", 7, "allow_always", "allow_once"], risk: "high" });
      expect(got.map((o) => o.id)).toEqual(["allow_once", "allow_always", "deny"]);
    });
    it("legacy row at risk normal: allow_once and deny", () => {
      expect(offeredOptions({ options: null, risk: "normal" }).map((o) => o.id)).toEqual(["allow_once", "deny"]);
    });
    it.each(["high", "unknown", "", "Normal"])("legacy row at risk %s: deny only", (risk) => {
      expect(offeredOptions({ options: null, risk }).map((o) => o.id)).toEqual(["deny"]);
    });
    it("a non-array stored value counts as legacy", () => {
      expect(offeredOptions({ options: undefined, risk: "normal" }).map((o) => o.id)).toEqual(["allow_once", "deny"]);
    });
  });
});
