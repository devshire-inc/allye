import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import {
  ForkSkillDto,
  InternalSkillScope,
} from "../../../../modules/skills/dto/create-skill.dto.js";
import type { SkillCorrelationResponseDto } from "../../../../modules/skills/dto/skill-correlation.dto.js";

const message =
  "The public marketplace was retired; use the internal Skills library.";
const user = {
  userId: "u1",
  tenantId: "t1",
  teamId: "team-1",
  permissions: [],
};
const historical = {
  id: "legacy",
  scope: "marketplace",
  is_active: true,
  author_id: "u1",
  tenant_id: null,
  team_id: null,
};

describe("Marketplace retirement generic read surfaces", () => {
  const make = () => {
    const repository: Pick<
      SkillsRepository,
      | "get"
      | "getLifecycleTransition"
      | "listMaintainerGrants"
      | "listMaintainerGrantAudits"
      | "findActiveEditorGrant"
      | "isSkillContainerOwner"
      | "fork"
    > = {
      get: jest.fn().mockResolvedValue(historical),
      getLifecycleTransition: jest.fn(),
      listMaintainerGrants: jest.fn(),
      listMaintainerGrantAudits: jest.fn(),
      findActiveEditorGrant: jest.fn(),
      isSkillContainerOwner: jest.fn(),
      fork: jest.fn(),
    };
    const lifecycle: Pick<
      SkillLifecycleRepository,
      | "readCanonicalArtifact"
      | "listRevisions"
      | "listReleaseHistory"
      | "getReleaseHistoryItem"
    > = {
      readCanonicalArtifact: jest.fn(),
      listRevisions: jest.fn(),
      listReleaseHistory: jest.fn(),
      getReleaseHistoryItem: jest.fn(),
    };
    return {
      repository,
      lifecycle,
      service: new SkillsService(
        repository as unknown as SkillsRepository,
        lifecycle as unknown as SkillLifecycleRepository,
      ),
    };
  };

  const cases: Array<
    [
      string,
      (service: SkillsService) => Promise<unknown>,
      (deps: ReturnType<typeof make>) => Function[],
    ]
  > = [
    [
      "canonical artifact",
      (s) =>
        s.readCanonicalArtifact(user, {
          skillId: "legacy",
          releaseId: "r1",
          canonicalHash: "a".repeat(64),
        }),
      (d) => [d.lifecycle.readCanonicalArtifact],
    ],
    [
      "maintainers",
      (s) => s.listMaintainers("legacy", user),
      (d) => [d.repository.listMaintainerGrants],
    ],
    [
      "maintainer audits",
      (s) => s.listMaintainerGrantAudits("legacy", user),
      (d) => [d.repository.listMaintainerGrantAudits],
    ],
    [
      "revisions",
      (s) => s.listRevisions("legacy", user),
      (d) => [d.lifecycle.listRevisions],
    ],
    [
      "release history",
      (s) => s.listReleaseHistory("legacy", user, { limit: 20, offset: 0 }),
      (d) => [d.lifecycle.listReleaseHistory],
    ],
    [
      "release item",
      (s) => s.getReleaseHistoryItem("legacy", "r1", user),
      (d) => [d.lifecycle.getReleaseHistoryItem],
    ],
    ["batch read", (s) => s.assertSkillsReadable(["legacy"], user), () => []],
    [
      "memory-link authorization",
      (s) => s.assertSkillReadable("legacy", user),
      () => [],
    ],
    [
      "historical-source fork",
      (s) =>
        s.fork(
          "legacy",
          user,
          Object.assign(new ForkSkillDto(), {
            scope: InternalSkillScope.PERSONAL,
            source_release_id: "r1",
          }),
        ),
      (d) => [d.repository.fork],
    ],
  ];

  it.each(cases)(
    "%s returns the exact retirement response before downstream data access",
    async (_name, invoke, downstream) => {
      const deps = make();
      await expect(invoke(deps.service)).rejects.toMatchObject({
        status: 410,
        response: expect.objectContaining({
          statusCode: 410,
          code: "MARKETPLACE_RETIRED",
          message,
        }),
      });
      expect(deps.repository.get).toHaveBeenCalled();
      downstream(deps).forEach((mock) => expect(mock).not.toHaveBeenCalled());
    },
  );

  it("filters correlations through the same guard before returning a relation", async () => {
    const deps = make();
    await expect(
      deps.service.filterReadableCorrelations(
        [
          {
            id: "correlation-1",
            skillAId: "legacy",
            skillAName: "Legacy",
            skillACategory: "other",
            skillBId: "legacy",
            skillBName: "Legacy",
            skillBCategory: "other",
            label: "Historical",
            strength: 1,
            createdBy: "u1",
            createdAt: new Date(),
          },
        ] satisfies SkillCorrelationResponseDto[],
        user,
      ),
    ).rejects.toMatchObject({
      status: 410,
      response: expect.objectContaining({
        statusCode: 410,
        code: "MARKETPLACE_RETIRED",
        message,
      }),
    });
  });
});
