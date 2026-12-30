// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  changeNoteSchema,
  createEpicSchema,
  createProjectSchema,
  createSpecSchema,
  parseTags,
  suggestProjectKey,
} from "@/lib/schemas/projects.schema";

describe("createProjectSchema", () => {
  it("accepts a valid project", () => {
    expect(createProjectSchema.safeParse({ name: "Allye", key: "ALY" }).success).toBe(true);
  });

  it("rejects invalid keys", () => {
    for (const key of ["A", "aly", "1AB", "ABCDEFGHIJK", "AL-Y"]) {
      expect(createProjectSchema.safeParse({ name: "x", key }).success).toBe(false);
    }
  });

  it("limits the name to 120 characters", () => {
    expect(createProjectSchema.safeParse({ name: "x".repeat(121), key: "AB" }).success).toBe(false);
    expect(createProjectSchema.safeParse({ name: " ", key: "AB" }).success).toBe(false);
  });
});

describe("createEpicSchema / createSpecSchema", () => {
  it("requires titles", () => {
    expect(createEpicSchema.safeParse({ title: "" }).success).toBe(false);
    expect(createEpicSchema.safeParse({ title: "Auth" }).success).toBe(true);
  });

  it("validates spec type and priority", () => {
    expect(createSpecSchema.safeParse({ title: "Login", type: "functional", priority: "high" }).success).toBe(true);
    expect(createSpecSchema.safeParse({ title: "Login", type: "epic", priority: "high" }).success).toBe(false);
    expect(createSpecSchema.safeParse({ title: "Login", type: "bugfix", priority: "urgent" }).success).toBe(false);
  });

  it("change note is required", () => {
    expect(changeNoteSchema.safeParse(" ").success).toBe(false);
    expect(changeNoteSchema.safeParse("fix typo").success).toBe(true);
  });
});

describe("suggestProjectKey", () => {
  it("uses initials of multiple words", () => {
    expect(suggestProjectKey("Allye Core Platform")).toBe("ACP");
    expect(suggestProjectKey("Mobile app")).toBe("MA");
  });

  it("uses the first letters of a single word", () => {
    expect(suggestProjectKey("Allye")).toBe("ALL");
    expect(suggestProjectKey("ção")).toBe("CAO");
  });

  it("skips leading digits and returns empty without letters", () => {
    expect(suggestProjectKey("2026 roadmap")).toBe("ROA");
    expect(suggestProjectKey("123")).toBe("");
  });
});

describe("parseTags", () => {
  it("splits, trims and dedupes", () => {
    expect(parseTags(" auth, api ,auth,, ")).toEqual(["auth", "api"]);
  });
});
