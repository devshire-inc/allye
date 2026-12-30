import { PurgeContributorRegistry } from "../../../../modules/kb/purge/purge-contributor.js";

describe("PurgeContributorRegistry", () => {
  it("keeps registration order and lists contributors", () => {
    const registry = new PurgeContributorRegistry();
    const a = { name: "versions", purge: jest.fn() };
    const b = { name: "links", purge: jest.fn(), afterCommit: jest.fn() };
    registry.register(a);
    registry.register(b);
    expect(registry.list().map((c) => c.name)).toEqual(["versions", "links"]);
  });

  it("rejects an empty or duplicate name", () => {
    const registry = new PurgeContributorRegistry();
    registry.register({ name: "versions", purge: jest.fn() });
    expect(() => registry.register({ name: "versions", purge: jest.fn() })).toThrow(/already registered/);
    expect(() => registry.register({ name: "", purge: jest.fn() })).toThrow();
  });

  it("list returns a copy", () => {
    const registry = new PurgeContributorRegistry();
    registry.list().push({ name: "x", purge: jest.fn() });
    expect(registry.list()).toHaveLength(0);
  });

  it("is sealed at application bootstrap: registering afterwards throws, listing keeps working", () => {
    const registry = new PurgeContributorRegistry();
    registry.register({ name: "versions", purge: jest.fn() });
    registry.onApplicationBootstrap();
    expect(() => registry.register({ name: "late", purge: jest.fn() })).toThrow(/after application bootstrap/);
    expect(registry.list().map((c) => c.name)).toEqual(["versions"]);
  });
});
