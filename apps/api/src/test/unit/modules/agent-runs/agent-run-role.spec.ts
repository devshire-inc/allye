import { deriveSubagentRole } from "../../../../modules/agent-runs/agent-run-role.js";
import { AGENT_SUBAGENT_ROLES } from "../../../../modules/agent-runs/agent-run-vocabulary.js";

describe("deriveSubagentRole (BR-13, AC-20)", () => {
  it.each([
    ["allye:bridge-pilot", "pilot"],
    ["pilot", "pilot"],
    ["allye:bridge-unknown", null],
    ["Explore", null],
  ])("maps %s to %s", (type, role) => {
    expect(deriveSubagentRole(type)).toBe(role);
  });

  it.each(AGENT_SUBAGENT_ROLES)("maps both forms of %s", (role) => {
    expect(deriveSubagentRole(role)).toBe(role);
    expect(deriveSubagentRole(`allye:bridge-${role}`)).toBe(role);
  });

  it("strips the prefix once and is case-sensitive", () => {
    expect(deriveSubagentRole("allye:bridge-allye:bridge-pilot")).toBeNull();
    expect(deriveSubagentRole("Pilot")).toBeNull();
    expect(deriveSubagentRole("allye:bridge-")).toBeNull();
    expect(deriveSubagentRole("")).toBeNull();
    expect(deriveSubagentRole("other:bridge-pilot")).toBeNull();
  });

  const ALIASES = [
    ["pathfinder", "architect"],
    ["engineer", "pilot"],
    ["inspector", "watcher"],
    ["archivist", "navigator"],
    ["scout", "recon"],
  ];
  it.each(ALIASES)("ALY-349: maps allye:bridge-%s to %s, and the bare word to no role", (name, role) => {
    expect(deriveSubagentRole(`allye:bridge-${name}`)).toBe(role);
    expect(deriveSubagentRole(name)).toBeNull();
  });

  it.each([
    "other:bridge-inspector",
    "allye:bridge-Inspector",
    "allye:bridge-allye:bridge-inspector",
    "allye:bridge-constructor",
    "allye:bridge-toString",
    "allye:bridge-__proto__",
    "constructor",
    "toString",
    "__proto__",
  ])("ALY-349: gives no role to %s", (type) => {
    expect(deriveSubagentRole(type)).toBeNull();
  });
});
