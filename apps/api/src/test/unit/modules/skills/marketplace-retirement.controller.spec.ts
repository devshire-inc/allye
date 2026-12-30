import { GoneException } from "@nestjs/common";
import { SkillsController } from "../../../../modules/skills/skills.controller.js";

const marketplaceRetirement = () => {
  const controller = new SkillsController(
    {
      list: jest.fn(),
      create: jest.fn(),
      importFromGithub: jest.fn(),
      fork: jest.fn(),
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return controller;
};

describe("SkillsController marketplace retirement", () => {
  it.each([
    ["list", (controller: SkillsController) => controller.listMarketplace()],
    [
      "search",
      (controller: SkillsController) => controller.searchMarketplace(),
    ],
    ["top", (controller: SkillsController) => controller.getTopMarketplace()],
  ])(
    "returns the stable retirement response for legacy marketplace %s without consulting SkillsService",
    (_name, call) => {
      const controller = marketplaceRetirement();

      expect(() => call(controller)).toThrow(GoneException);
      try {
        call(controller);
      } catch (error) {
        const response = error as GoneException;
        expect(response.getStatus()).toBe(410);
        expect(response.getResponse()).toEqual(
          expect.objectContaining({
            code: "MARKETPLACE_RETIRED",
            message:
              "The public marketplace was retired; use the internal Skills library.",
          }),
        );
      }
      expect((controller as any).service.list).not.toHaveBeenCalled();
      expect((controller as any).service.create).not.toHaveBeenCalled();
    },
  );

  it("rejects the marketplace list filter before it can be forwarded through a query, header, or tenant context", () => {
    const controller = marketplaceRetirement();
    const request = {
      user: {
        userId: "u1",
        tenantId: "tenant-1",
        teamId: "team-1",
        permissions: [],
      },
    };

    expect(() =>
      controller.findAll(request, {
        scope: "marketplace",
        team_id: "other-team",
      }),
    ).toThrow(GoneException);
    expect((controller as any).service.list).not.toHaveBeenCalled();
  });
});
