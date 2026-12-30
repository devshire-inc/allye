import { findLegacyTarget } from "../../../../../modules/projects/shared/legacy-key.js";

describe("findLegacyTarget", () => {
  const row = { target_type: "spec_section", target_id: "spec-1", target_key: "TEMA-10" };

  it("returns the mapped target when the type is accepted", async () => {
    const client = { $queryRaw: jest.fn().mockResolvedValue([row]) };
    await expect(findLegacyTarget(client as any, "t1", " tema-15 ", ["spec", "spec_section"])).resolves.toEqual(row);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("ignores other target types, UUIDs and empty keys", async () => {
    const client = { $queryRaw: jest.fn().mockResolvedValue([row]) };
    await expect(findLegacyTarget(client as any, "t1", "TEMA-15", ["task"])).resolves.toBeNull();
    await expect(findLegacyTarget(client as any, "t1", "8b0f8a8e-6a3c-4c1e-9b7a-2f9d0d3c1a11", ["spec"])).resolves.toBeNull();
    await expect(findLegacyTarget(client as any, "t1", "", ["spec"])).resolves.toBeNull();
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("returns null when the map table does not exist, rethrows other errors", async () => {
    const missing = { $queryRaw: jest.fn().mockRejectedValue(Object.assign(new Error("x"), { meta: { code: "42P01" } })) };
    await expect(findLegacyTarget(missing as any, "t1", "TEMA-1", ["epic"])).resolves.toBeNull();
    const broken = { $queryRaw: jest.fn().mockRejectedValue(new Error("connection lost")) };
    await expect(findLegacyTarget(broken as any, "t1", "TEMA-1", ["epic"])).rejects.toThrow("connection lost");
  });
});
