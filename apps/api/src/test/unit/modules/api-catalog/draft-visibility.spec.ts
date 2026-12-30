import {
  canSeeDraft,
  normalizeTeamIds,
  DraftVisibility,
} from "../../../../modules/api-catalog/domain/draft-visibility.js";

describe("draft-visibility", () => {
  const draft = {
    lifecycle_status: "draft",
    created_by: "creator",
    team_id: "team-a",
  };
  const vis = (over: Partial<DraftVisibility> = {}): DraftVisibility => ({
    userId: "someone",
    teamIds: [],
    hasManagePermission: false,
    ...over,
  });

  describe("canSeeDraft", () => {
    it.each(["published", "deprecated", "retired"])(
      "shows %s APIs to everyone",
      (status) => {
        expect(canSeeDraft({ ...draft, lifecycle_status: status }, vis())).toBe(
          true,
        );
      },
    );

    it("shows a draft to its creator", () => {
      expect(canSeeDraft(draft, vis({ userId: "creator" }))).toBe(true);
    });

    it("shows a draft to a member of the API team who has other active team", () => {
      expect(canSeeDraft(draft, vis({ teamIds: ["team-z", "team-a"] }))).toBe(
        true,
      );
    });

    it("shows a draft to a manager", () => {
      expect(canSeeDraft(draft, vis({ hasManagePermission: true }))).toBe(true);
    });

    it("hides a draft from an outsider", () => {
      expect(canSeeDraft(draft, vis({ teamIds: ["team-b"] }))).toBe(false);
    });

    it.each([
      ["empty", []],
      ["undefined", undefined],
      ["null", null],
      ["non-array", "team-a"],
    ])("hides a draft when teamIds is %s", (_n, teamIds) => {
      const v = vis({ teamIds: teamIds as unknown as string[] });
      expect(canSeeDraft(draft, v)).toBe(false);
    });

    it("still shows the draft to creator/manager when teamIds is undefined", () => {
      const t = undefined as unknown as string[];
      expect(canSeeDraft(draft, vis({ userId: "creator", teamIds: t }))).toBe(
        true,
      );
      expect(
        canSeeDraft(draft, vis({ hasManagePermission: true, teamIds: t })),
      ).toBe(true);
    });

    it("hides a draft with null team_id from a non-creator non-manager", () => {
      expect(
        canSeeDraft({ ...draft, team_id: null }, vis({ teamIds: ["", "x"] })),
      ).toBe(false);
    });

    it("treats a non-true manage flag as false", () => {
      expect(
        canSeeDraft(
          draft,
          vis({ hasManagePermission: undefined as unknown as boolean }),
        ),
      ).toBe(false);
    });
  });

  describe("normalizeTeamIds", () => {
    it("returns [] for undefined, null and non-arrays", () => {
      expect(normalizeTeamIds(undefined)).toEqual([]);
      expect(normalizeTeamIds(null)).toEqual([]);
      expect(normalizeTeamIds("a")).toEqual([]);
    });

    it("drops non-string and empty entries", () => {
      expect(normalizeTeamIds(["a", "", 3, null, "b"])).toEqual(["a", "b"]);
    });
  });
});
