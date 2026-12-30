import { LoggerService } from "../../../../common/logging/logger.service.js";
import { MissionRefResolver } from "../../../../modules/kb/context/mission-ref.resolver.js";
import type { MissionRefPrincipal } from "../../../../modules/kb/context/mission-ref.resolver.js";
import { buildSourceContext } from "../../../../modules/kb/context/source-context.js";

const principal: MissionRefPrincipal = {
  tenantId: "t1",
  teamIds: ["team-a"],
  permissions: new Set(["projects:select"]),
};

function setup() {
  const repository = { specExists: jest.fn(), taskExists: jest.fn() };
  return { repository, resolver: new MissionRefResolver(repository as never) };
}

describe("MissionRefResolver (AC-10, D-21)", () => {
  it("returns null without touching the database for null, empty, malformed or too long values", async () => {
    const { repository, resolver } = setup();
    for (const value of [undefined, null, "", "x", "aly-1", "ALY-1;DROP", "ALY-1.2.3", 42, {}, "ALY-" + "1".repeat(40)]) {
      await expect(resolver.validate(principal, value)).resolves.toBeNull();
    }
    expect(repository.specExists).not.toHaveBeenCalled();
    expect(repository.taskExists).not.toHaveBeenCalled();
  });

  it("accepts a spec key the caller can read", async () => {
    const { repository, resolver } = setup();
    repository.specExists.mockResolvedValue(true);
    await expect(resolver.validate(principal, "ALY-42")).resolves.toBe("ALY-42");
    expect(repository.specExists).toHaveBeenCalledWith({
      tenantId: "t1",
      key: "ALY-42",
      teamIds: ["team-a"],
      canManageProjects: false,
    });
    expect(repository.taskExists).not.toHaveBeenCalled();
  });

  it("accepts a task key the caller can read and looks it up as a task", async () => {
    const { repository, resolver } = setup();
    repository.taskExists.mockResolvedValue(true);
    await expect(resolver.validate(principal, "ALY-42.4")).resolves.toBe("ALY-42.4");
    expect(repository.taskExists).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1", key: "ALY-42.4" }));
    expect(repository.specExists).not.toHaveBeenCalled();
  });

  it("projects:manage widens the project filter (same predicate as the policy)", async () => {
    const { repository, resolver } = setup();
    repository.specExists.mockResolvedValue(true);
    await resolver.validate({ ...principal, permissions: new Set(["projects:manage"]) }, "ALY-1");
    expect(repository.specExists).toHaveBeenCalledWith(expect.objectContaining({ canManageProjects: true }));
  });

  it("returns null when the key does not exist or is unreadable, never throws", async () => {
    const { repository, resolver } = setup();
    repository.specExists.mockResolvedValue(false);
    await expect(resolver.validate(principal, "ALY-9")).resolves.toBeNull();
  });

  it("returns null when the caller holds neither projects:select nor projects:manage, without a lookup", async () => {
    const { repository, resolver } = setup();
    repository.specExists.mockResolvedValue(true);
    const noProjects = { ...principal, permissions: new Set(["documentation_items:select", "specs:select"]) };
    await expect(resolver.validate(noProjects, "ALY-42")).resolves.toBeNull();
    expect(repository.specExists).not.toHaveBeenCalled();
    await expect(resolver.validate({ ...principal, permissions: new Set(["projects:manage"]) }, "ALY-42")).resolves.toBe("ALY-42");
  });

  it("returns null when the lookup errors and logs a code-only warning once per 100 failures", async () => {
    const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    try {
      const { repository, resolver } = setup();
      repository.specExists.mockRejectedValue(Object.assign(new Error("secret content ALY-9"), { code: "P1001" }));
      for (let i = 0; i < 101; i++) await expect(resolver.validate(principal, "ALY-9")).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(2);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain("P1001");
      expect(logged).not.toContain("secret content");
      expect(logged).not.toContain("ALY-9");
    } finally {
      warn.mockRestore();
    }
  });

  it("withMissionRef keeps the channel and sets the validated ref only for the agent source", async () => {
    const { repository, resolver } = setup();
    repository.specExists.mockResolvedValue(true);
    const agent = buildSourceContext({ user: { userId: "u", tenantId: "t1", teamIds: ["team-a"], isMcpDelegation: true, clientId: "c" } });
    const withRef = await resolver.withMissionRef(agent, principal, "ALY-42");
    expect(withRef).toMatchObject({ source: "agent", actorClient: "c", missionRef: "ALY-42" });
    expect(Object.isFrozen(withRef)).toBe(true);

    const human = buildSourceContext({ user: { userId: "u", tenantId: "t1", teamIds: ["team-a"] } });
    repository.specExists.mockClear();
    const noRef = await resolver.withMissionRef(human, principal, "ALY-42");
    expect(noRef.missionRef).toBeNull();
    expect(repository.specExists).not.toHaveBeenCalled();
  });
});
