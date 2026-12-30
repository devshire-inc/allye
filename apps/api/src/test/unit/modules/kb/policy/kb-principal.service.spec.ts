import { KbPrincipalService } from "../../../../../modules/kb/policy/kb-principal.service.js";

const req = (user: Record<string, unknown> = {}) => ({
  user: { userId: "u1", tenantId: "t1", teamId: "team-1", teamIds: ["team-1", "team-2"], ...user },
});

describe("KbPrincipalService", () => {
  let permissions: { getPermissionsAsStrings: jest.Mock };
  let prisma: { tenantUser: { findFirst: jest.Mock } };
  let service: KbPrincipalService;

  beforeEach(() => {
    permissions = { getPermissionsAsStrings: jest.fn().mockResolvedValue(["documentation_items:select", "projects:manage"]) };
    prisma = { tenantUser: { findFirst: jest.fn().mockResolvedValue({ id: "tu1" }) } };
    service = new KbPrincipalService(permissions as any, prisma as any);
  });

  it("builds the principal from req.user, an active membership and the consolidated permissions", async () => {
    const principal = await service.fromRequest(req());
    expect(prisma.tenantUser.findFirst).toHaveBeenCalledWith({
      where: { user_id: "u1", tenant_id: "t1", status: "active", user: { status: "active" } },
      select: { id: true },
    });
    expect(permissions.getPermissionsAsStrings).toHaveBeenCalledWith("u1", "t1");
    expect(principal).toMatchObject({ userId: "u1", tenantId: "t1", teamIds: ["team-1", "team-2"], active: true });
    expect(principal.permissions.has("documentation_items:select")).toBe(true);
  });

  it("a removed or inactive member with a valid token is flagged inactive with no teams or permissions", async () => {
    prisma.tenantUser.findFirst.mockResolvedValue(null);
    const principal = await service.fromRequest(req());
    expect(principal).toMatchObject({ userId: "u1", tenantId: "t1", active: false, teamIds: [] });
    expect(principal.permissions.size).toBe(0);
    expect(permissions.getPermissionsAsStrings).not.toHaveBeenCalled();
  });

  it("requires BOTH the tenant membership and the global user status to be active (suspended, inactive, deleted users)", async () => {
    // The single query filters on both; a row that fails either filter is not returned (null).
    await service.fromRequest(req());
    const where = prisma.tenantUser.findFirst.mock.calls[0][0].where;
    expect(where.status).toBe("active");
    expect(where.user).toEqual({ status: "active" });
    for (const reason of ["suspended", "inactive", "deleted", "tenant member active but globally inactive"]) {
      prisma.tenantUser.findFirst.mockResolvedValueOnce(null);
      const principal = await service.fromRequest(req({ userId: `u-${reason}` }));
      expect({ reason, active: principal.active, perms: principal.permissions.size }).toEqual({ reason, active: false, perms: 0 });
    }
  });

  it("loads once per request, however many times it is asked", async () => {
    const r = req();
    const [a, b] = await Promise.all([service.fromRequest(r), service.fromRequest(r)]);
    await service.fromRequest(r);
    expect(permissions.getPermissionsAsStrings).toHaveBeenCalledTimes(1);
    expect(prisma.tenantUser.findFirst).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("never caches across requests: a new request loads again (permission revoked in between)", async () => {
    await service.fromRequest(req());
    permissions.getPermissionsAsStrings.mockResolvedValue([]);
    const second = await service.fromRequest(req());
    expect(permissions.getPermissionsAsStrings).toHaveBeenCalledTimes(2);
    expect(second.permissions.size).toBe(0);
  });

  it("uses membership only: without teamIds there are no teams, the active team is never consulted", async () => {
    expect((await service.fromRequest(req({ teamIds: undefined }))).teamIds).toEqual([]);
  });

  it("carries the MCP delegation context through without interpreting it", async () => {
    const principal = await service.fromRequest(
      req({ isMcpDelegation: true, scopes: ["mcp:tools"], grantId: "g1", clientId: "c1" }),
    );
    expect(principal).toMatchObject({ isMcpDelegation: true, scopes: ["mcp:tools"], grantId: "g1", clientId: "c1" });
    expect(principal.permissions.has("documentation_items:select")).toBe(true);
    const plain = await service.fromRequest(req());
    expect(plain.isMcpDelegation).toBe(false);
  });

  it("rejects a request without identity instead of building an empty principal", async () => {
    await expect(service.fromRequest({ user: { tenantId: "t1" } })).rejects.toThrow();
    await expect(service.fromRequest({})).rejects.toThrow();
  });

  it("does not memoize a failed load", async () => {
    const r = req();
    prisma.tenantUser.findFirst.mockRejectedValueOnce(new Error("db down"));
    await expect(service.fromRequest(r)).rejects.toThrow("db down");
    await expect(service.fromRequest(r)).resolves.toMatchObject({ userId: "u1" });
  });

  describe("refresh (ALY-158 R2: the policy re-read of a long purge)", () => {
    it("re-reads the active membership and the permissions of the same identity on EVERY call (never memoized)", async () => {
      const r = req();
      const principal = await service.fromRequest(r);
      permissions.getPermissionsAsStrings.mockResolvedValue(["documentation_items:select"]);
      const first = await service.refresh(principal);
      const second = await service.refresh(principal);
      expect(prisma.tenantUser.findFirst).toHaveBeenCalledTimes(3);
      expect(prisma.tenantUser.findFirst).toHaveBeenLastCalledWith({
        where: { user_id: "u1", tenant_id: "t1", status: "active", user: { status: "active" } },
        select: { id: true },
      });
      expect(permissions.getPermissionsAsStrings).toHaveBeenCalledTimes(3);
      expect(permissions.getPermissionsAsStrings).toHaveBeenLastCalledWith("u1", "t1");
      expect([...first.permissions]).toEqual(["documentation_items:select"]);
      expect(second).not.toBe(first);
      // the request principal itself is left as it was
      expect(principal.permissions.has("projects:manage")).toBe(true);
      expect(await service.fromRequest(r)).toBe(principal);
    });

    it("copies the teams and the delegation context from the given principal (teams come from the token, D-22)", async () => {
      const principal = await service.fromRequest(req({ isMcpDelegation: true, scopes: ["mcp:tools"], grantId: "g1", clientId: "c1" }));
      const fresh = await service.refresh(principal);
      expect(fresh).toMatchObject({
        userId: "u1",
        tenantId: "t1",
        teamIds: ["team-1", "team-2"],
        active: true,
        isMcpDelegation: true,
        scopes: ["mcp:tools"],
        grantId: "g1",
        clientId: "c1",
      });
    });

    it("a membership removed since the request started gives an inactive principal with no teams or permissions", async () => {
      const principal = await service.fromRequest(req());
      prisma.tenantUser.findFirst.mockResolvedValue(null);
      const fresh = await service.refresh(principal);
      expect(fresh).toMatchObject({ userId: "u1", tenantId: "t1", active: false, teamIds: [] });
      expect(fresh.permissions.size).toBe(0);
      expect(permissions.getPermissionsAsStrings).toHaveBeenCalledTimes(1);
    });
  });
});
