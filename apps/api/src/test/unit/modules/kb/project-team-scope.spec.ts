import { projectTeamScope } from "../../../../modules/kb/policy/project-team-scope.js";
import { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";

const TEAM_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const TEAM_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const FOREIGN = "cccccccc-0000-4000-8000-00000000000c";

const principal = (over: Partial<KbPrincipal> = {}): KbPrincipal => ({
  userId: "u1",
  tenantId: "t1",
  teamIds: [TEAM_A, TEAM_B],
  permissions: new Set(["documentation_items:select"]),
  active: true,
  ...over,
});

class InvalidTeamId extends Error {}
const invalid = () => new InvalidTeamId("invalid team_id");

describe("projectTeamScope (ALY-155 BR-01, BR-02, BR-04, D-05)", () => {
  it.each([[undefined], [null], [""]])("an absent team_id (%p) is no filter (BR-09)", (raw) => {
    expect(projectTeamScope(principal(), raw, invalid)).toBeNull();
  });

  it.each([
    ["a repeated parameter", [TEAM_A, TEAM_B]],
    ["a one-element array", [TEAM_A]],
    ["an object", { id: TEAM_A }],
    ["a number", 42],
    ["a boolean", true],
  ])("%s is rejected with the caller's error, never treated as no filter", (_name, raw) => {
    expect(() => projectTeamScope(principal(), raw, invalid)).toThrow(InvalidTeamId);
  });

  it.each([
    ["not a UUID", "nope"],
    ["a UUID with surrounding spaces (no trim)", ` ${TEAM_A} `],
    ["a UUID without dashes", TEAM_A.replace(/-/g, "")],
    ["a UUID with a non-hex character", `${TEAM_A.slice(0, -1)}g`],
    ["a whitespace-only value", " "],
  ])("%s is rejected (BR-04)", (_name, raw) => {
    expect(() => projectTeamScope(principal(), raw, invalid)).toThrow(InvalidTeamId);
  });

  it("a team of the caller narrows to that team, as stored in the principal", () => {
    expect(projectTeamScope(principal(), TEAM_A, invalid)).toEqual([TEAM_A]);
    expect(projectTeamScope(principal(), TEAM_B, invalid)).toEqual([TEAM_B]);
  });

  it("membership is compared case-insensitively and returns the stored id", () => {
    expect(projectTeamScope(principal(), TEAM_A.toUpperCase(), invalid)).toEqual([TEAM_A]);
    const upperStored = principal({ teamIds: [TEAM_A.toUpperCase()] });
    expect(projectTeamScope(upperStored, TEAM_A, invalid)).toEqual([TEAM_A.toUpperCase()]);
  });

  it("a team the caller is not a member of narrows to no team (BR-02)", () => {
    expect(projectTeamScope(principal(), FOREIGN, invalid)).toEqual([]);
    expect(projectTeamScope(principal({ teamIds: [] }), TEAM_A, invalid)).toEqual([]);
  });

  it("projects:manage does not widen a foreign team_id (BR-02)", () => {
    const manager = principal({ teamIds: [TEAM_A], permissions: new Set(["documentation_items:manage", "projects:manage"]) });
    expect(projectTeamScope(manager, FOREIGN, invalid)).toEqual([]);
  });

  it("never reads anything but the membership: the active team of the request is not an input (D-05)", () => {
    const withActive = { ...principal({ teamIds: [TEAM_B] }), teamId: TEAM_A } as KbPrincipal;
    expect(projectTeamScope(withActive, TEAM_A, invalid)).toEqual([]);
  });
});
